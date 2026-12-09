// Built-in PLC simulator: compiles the engineering project with the IDE's compiler, runs it on the
// reference VM and serves the same Modbus map the real StamPLC would (from the device configuration
// the build produces, or the default map). The HMI talks to it through the same Modbus client as to
// the real board, so a display that works here works on the PLC.
import { buildProject, type Project } from '../plc/project';
import { VM } from '../plc/vm';
import type { DebugVar } from '../plc/compiler';
import { SoeRing, SOE_SRC } from './soe';
import { decodeRegs, encodeRegs, MbapDecoder, mbapEncode, type Table, type Transport } from './modbus';

interface MapEntry { table: Table; start: number; count: number; addr: number; bit?: number; type: string; access: 'r' | 'rw'; swap?: boolean }

const BYTES: Record<string, number> = { BOOL: 1, SINT: 1, USINT: 1, BYTE: 1, INT: 2, UINT: 2, WORD: 2, DINT: 4, UDINT: 4, DWORD: 4, REAL: 4, TIME: 4, LINT: 8, ULINT: 8, LWORD: 8, LREAL: 8 };
const REGS: Record<string, number> = { BOOL: 1, SINT: 1, USINT: 1, BYTE: 1, INT: 1, UINT: 1, WORD: 1, DINT: 2, UDINT: 2, DWORD: 2, REAL: 2, TIME: 2, LINT: 4, ULINT: 4, LWORD: 4, LREAL: 4 };

export const DEFAULT_MAP: MapEntry[] = [
  { table: 'coil', start: 0, count: 32, addr: 0x40, bit: 0, type: 'BOOL', access: 'rw' },
  { table: 'di', start: 0, count: 32, addr: 0x00, bit: 0, type: 'BOOL', access: 'r' },
  { table: 'hr', start: 0, count: 64, addr: 0x80, type: 'WORD', access: 'rw' },
  { table: 'ir', start: 0, count: 32, addr: 0x00, type: 'WORD', access: 'r' },
];

/** Compact map form (protocol.md 4.9.1a): "table:start:count:addr:bit:type:flags" joined by ",". */
export function parseMapc(s: string): MapEntry[] {
  const tables: Table[] = ['coil', 'di', 'ir', 'hr'];
  return s.split(',').filter(Boolean).map((e) => {
    const [t, start, count, addr, bit, type, flags] = e.split(':');
    const f = Number(flags);
    return { table: tables[Number(t)], start: Number(start), count: Number(count), addr: Number(addr), ...(Number(bit) >= 0 ? { bit: Number(bit) } : {}), type, access: f & 1 ? 'rw' : 'r', ...(f & 2 ? { swap: true } : {}) };
  });
}

export interface SimIO { di: boolean[]; btn: boolean[]; temp: number; vin: number; amps: number }

export class SimPlc {
  vm = new VM();
  vars: DebugVar[] = [];
  map: MapEntry[] = DEFAULT_MAP;
  io: SimIO = { di: Array(8).fill(false), btn: Array(3).fill(false), temp: 25, vin: 24, amps: 0.05 };
  requests = 0;
  /** Sequence of events, served like firmware 0.5 (IR 0x7000+). */
  soe = new SoeRing();
  private lastState = '';
  private timer: ReturnType<typeof setInterval> | undefined;

  /** Throws with the first compiler message when the project does not build. */
  constructor(project: Project) {
    const r = buildProject(project);
    if (!r.ok || !r.image) {
      const e = r.diagnostics.find((d) => d.severity === 'error');
      throw new Error(`The PLC project does not build${e ? `: ${e.file} ${e.line}: ${e.message}` : ''}`);
    }
    this.vars = r.vars ?? [];
    const doc = r.configDoc as { map?: MapEntry[]; mapc?: string } | undefined;
    const m = doc?.map ?? (doc?.mapc ? parseMapc(doc.mapc) : undefined);
    if (m?.length) this.map = m;
    this.vm.onEvent = (id, v) => this.soe.log(SOE_SRC.USER + id, v);
    this.soe.log(SOE_SRC.POWERUP, 0);
    this.vm.load(r.image);
    this.vm.start(true);
    this.timer = setInterval(() => this.tick(), 5);
  }

  dispose() { clearInterval(this.timer); }

  tick() {
    for (let guard = 0; guard < 32; guard++) if (this.vm.poll((ram) => this.readInputs(ram)) < 0) break;
    if (this.vm.state !== this.lastState) {
      const code = { NO_PROGRAM: 0, STOPPED: 1, RUNNING: 2, FAULTED: 3 }[this.vm.state] ?? 0;
      if (this.vm.state === 'FAULTED') this.soe.log(SOE_SRC.FAULT, this.vm.fault.code);
      this.soe.log(SOE_SRC.STATE, code);
      this.lastState = this.vm.state;
    }
    let di = 0; this.io.di.forEach((on, i) => { if (on) di |= 1 << i; });
    this.soe.scan(di, this.vm.ram[0x40] ?? 0);
  }

  private readInputs(ram: Uint8Array) {
    const dv = new DataView(ram.buffer);
    let b0 = 0; this.io.di.forEach((on, i) => { if (on) b0 |= 1 << i; });
    let b1 = 0; this.io.btn.forEach((on, i) => { if (on) b1 |= 1 << i; });
    ram[0] = b0; ram[1] = b1;
    dv.setFloat32(4, this.io.temp, true);
    dv.setFloat32(8, this.io.vin, true);
    dv.setFloat32(12, this.io.amps, true);
  }

  get outputs() { const q = this.vm.ram[0x40] ?? 0, l = this.vm.ram[0x41] ?? 0; return { relays: [0, 1, 2, 3].map((i) => !!(q & (1 << i))), led: [0, 1, 2].map((i) => !!(l & (1 << i))), buzzer: !!(l & 8) }; }

  // ------------------------------------------------------------ Modbus server (same rules as the firmware)
  private find(t: Table, a: number) { return this.map.find((e) => e.table === t && a >= e.start && a < e.start + e.count); }

  private getBit(t: Table, a: number): number | null {
    const e = this.find(t, a);
    if (!e) return null;
    const idx = a - e.start, ram = this.vm.ram;
    if (e.bit !== undefined) { const pos = e.bit + idx; return (ram[e.addr + (pos >> 3)] >> (pos & 7)) & 1; }
    return ram[e.addr + idx] ? 1 : 0;
  }
  private setBit(a: number, v: boolean): boolean {
    const e = this.find('coil', a);
    if (!e || e.access !== 'rw') return false;
    const idx = a - e.start, ram = this.vm.ram;
    if (e.bit !== undefined) { const pos = e.bit + idx, byte = e.addr + (pos >> 3); ram[byte] = v ? ram[byte] | (1 << (pos & 7)) : ram[byte] & ~(1 << (pos & 7)); }
    else ram[e.addr + idx] = v ? 1 : 0;
    return true;
  }
  private elemRegs(e: MapEntry, idx: number): number[] {
    const ram = this.vm.ram;
    if (e.type === 'BOOL' && e.bit !== undefined) { const pos = e.bit + idx; return [(ram[e.addr + (pos >> 3)] >> (pos & 7)) & 1]; }
    const nb = BYTES[e.type], addr = e.addr + idx * nb, dv = new DataView(ram.buffer, addr, nb);
    let v: number | boolean;
    switch (e.type) {
      case 'BOOL': v = ram[addr] !== 0; break;
      case 'SINT': v = dv.getInt8(0); break;
      case 'USINT': case 'BYTE': v = dv.getUint8(0); break;
      case 'INT': v = dv.getInt16(0, true); break;
      case 'UINT': case 'WORD': v = dv.getUint16(0, true); break;
      case 'DINT': case 'TIME': v = dv.getInt32(0, true); break;
      case 'UDINT': case 'DWORD': v = dv.getUint32(0, true); break;
      case 'REAL': v = dv.getFloat32(0, true); break;
      case 'LREAL': v = dv.getFloat64(0, true); break;
      default: v = Number(dv.getBigInt64(0, true));
    }
    return encodeRegs(e.type, v, !!e.swap);
  }
  private getReg(t: Table, a: number): number | null {
    const e = this.find(t, a);
    if (!e) return t === 'ir' ? this.soe.reg(a) : null;
    const n = REGS[e.type], off = a - e.start;
    return this.elemRegs(e, Math.floor(off / n))[off % n];
  }
  private setReg(a: number, v: number, pending: Map<string, number[]>): boolean {
    const e = this.find('hr', a);
    if (!e || e.access !== 'rw') return false;
    const n = REGS[e.type], off = a - e.start, idx = Math.floor(off / n), key = `${e.start}:${idx}`;
    const regs = pending.get(key) ?? this.elemRegs(e, idx);
    regs[off % n] = v;
    pending.set(key, regs);
    return true;
  }
  private commit(pending: Map<string, number[]>) {
    for (const [key, regs] of pending) {
      const [start, idxS] = key.split(':');
      const e = this.find('hr', parseInt(start))!, idx = parseInt(idxS), ram = this.vm.ram;
      if (e.type === 'BOOL' && e.bit !== undefined) { const pos = e.bit + idx, b = e.addr + (pos >> 3); ram[b] = regs[0] ? ram[b] | (1 << (pos & 7)) : ram[b] & ~(1 << (pos & 7)); continue; }
      const nb = BYTES[e.type], addr = e.addr + idx * nb, dv = new DataView(ram.buffer, addr, nb);
      const v = decodeRegs(e.type, regs, !!e.swap);
      const num = typeof v === 'boolean' ? (v ? 1 : 0) : v;
      switch (e.type) {
        case 'BOOL': case 'SINT': case 'USINT': case 'BYTE': ram[addr] = num & 0xff; break;
        case 'INT': case 'UINT': case 'WORD': dv.setUint16(0, num & 0xffff, true); break;
        case 'REAL': dv.setFloat32(0, num, true); break;
        case 'LREAL': dv.setFloat64(0, num, true); break;
        case 'DINT': case 'UDINT': case 'DWORD': case 'TIME': dv.setUint32(0, num >>> 0, true); break;
        default: dv.setBigInt64(0, BigInt.asIntN(64, BigInt(Math.trunc(num))), true);
      }
    }
  }

  handle(req: Uint8Array): Uint8Array {
    this.requests++;
    const fc = req[0];
    const exc = (code: number) => Uint8Array.of(fc | 0x80, code);
    const a = (req[1] << 8) | req[2], n = (req[3] << 8) | req[4];
    switch (fc) {
      case 1: case 2: {
        if (n < 1 || n > 2000) return exc(3);
        const out = new Uint8Array(2 + Math.ceil(n / 8));
        out[0] = fc; out[1] = out.length - 2;
        for (let i = 0; i < n; i++) { const b = this.getBit(fc === 1 ? 'coil' : 'di', a + i); if (b === null) return exc(2); if (b) out[2 + (i >> 3)] |= 1 << (i & 7); }
        return out;
      }
      case 3: case 4: {
        if (n < 1 || n > 125) return exc(3);
        const out = new Uint8Array(2 + n * 2);
        out[0] = fc; out[1] = n * 2;
        for (let i = 0; i < n; i++) { const r = this.getReg(fc === 3 ? 'hr' : 'ir', a + i); if (r === null) return exc(2); out[2 + 2 * i] = r >> 8; out[3 + 2 * i] = r & 0xff; }
        return out;
      }
      case 5: {
        if (!(req[3] === 0xff || req[3] === 0) || req[4]) return exc(3);
        if (!this.find('coil', a)) return exc(2);
        return this.setBit(a, req[3] === 0xff) ? req.slice(0, 5) : exc(2);
      }
      case 6: {
        const pending = new Map<string, number[]>();
        if (!this.setReg(a, n, pending)) return exc(2);
        this.commit(pending);
        return req.slice(0, 5);
      }
      case 15: {
        for (let i = 0; i < n; i++) { const e = this.find('coil', a + i); if (!e || e.access !== 'rw') return exc(2); }
        for (let i = 0; i < n; i++) this.setBit(a + i, !!((req[6 + (i >> 3)] >> (i & 7)) & 1));
        return req.slice(0, 5);
      }
      case 16: {
        const pending = new Map<string, number[]>();
        for (let i = 0; i < n; i++) if (!this.setReg(a + i, (req[6 + 2 * i] << 8) | req[7 + 2 * i], pending)) return exc(2);
        this.commit(pending);
        return req.slice(0, 5);
      }
    }
    return exc(1);
  }

  /** A Modbus TCP byte stream into the simulator (what the TCP socket is for the real board). */
  transport(): Transport & { close(): void } {
    const dec = new MbapDecoder();
    let cb: (d: Uint8Array) => void = () => undefined;
    let open = true;
    return {
      write: (d) => {
        for (const f of dec.push(d)) {
          const resp = this.handle(f.pdu);
          setTimeout(() => open && cb(mbapEncode(f.tid, f.unit, resp)), 1);
        }
      },
      onData: (c) => { cb = c; },
      close: () => { open = false; },
    };
  }
}

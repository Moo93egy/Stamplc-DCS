import { decodeStr, encodeStr } from '../core/vm';
// Execution targets for the IDE: the built-in simulator and a real StamPLC over the protocol.
import { VM, FAULT_NAME } from '../core/vm';
import { PlcClient, DeviceInfo, DeviceStatus, DeviceDiag, ProtocolError, STATUS } from '../core/protocol';
import type { DebugVar } from '../core/compiler';
import type { Link } from './host';

export type Value = boolean | number | bigint | string;
/** STRING variables are written from their length byte on (the capacity byte stays). */
export const writeAddr = (v: { type: string; addr: number }) => v.addr + (v.type === 'STRING' ? 1 : 0);
export interface SimIO { di: boolean[]; btn: boolean[]; temp: number; vin: number; amps: number }
export interface ForceView { path: string; value: string }

export interface TargetStatus {
  kind: 'sim' | 'device';
  state: string;
  fault?: string;
  tasks: { cycles: number; lastUs: number; maxUs: number }[];
  info?: string;
  sameProgram?: boolean;
  buildHash?: number;
  layoutHash?: number;
}

export function decodeVar(ram: Uint8Array, v: { type: string; addr: number; bit: number | null }): Value {
  const dv = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  if (v.addr >= ram.length) return 0;
  if (v.bit !== null) return ((ram[v.addr] >> v.bit) & 1) === 1;
  switch (v.type) {
    case 'STRING': return decodeStr(ram, v.addr);
    case 'BOOL': return ram[v.addr] !== 0;
    case 'SINT': return dv.getInt8(v.addr);
    case 'USINT': case 'BYTE': return dv.getUint8(v.addr);
    case 'INT': return dv.getInt16(v.addr, true);
    case 'UINT': case 'WORD': return dv.getUint16(v.addr, true);
    case 'DINT': case 'TIME': return dv.getInt32(v.addr, true);
    case 'UDINT': case 'DWORD': return dv.getUint32(v.addr, true);
    case 'LINT': return dv.getBigInt64(v.addr, true);
    case 'ULINT': case 'LWORD': return dv.getBigUint64(v.addr, true);
    case 'REAL': return dv.getFloat32(v.addr, true);
    case 'LREAL': return dv.getFloat64(v.addr, true);
  }
  return 0;
}

export function encodeVar(v: { type: string; bit: number | null; size?: number }, val: Value): Uint8Array {
  if (v.type === 'STRING') return encodeStr(Math.max(0, (v.size ?? 82) - 2), String(val));
  if (typeof val === 'string') val = Number(val);
  const size = v.bit !== null ? 1 : ({ BOOL: 1, SINT: 1, USINT: 1, BYTE: 1, INT: 2, UINT: 2, WORD: 2, DINT: 4, UDINT: 4, DWORD: 4, TIME: 4, REAL: 4, LINT: 8, ULINT: 8, LWORD: 8, LREAL: 8 } as Record<string, number>)[v.type] ?? 1;
  const b = new Uint8Array(size);
  const dv = new DataView(b.buffer);
  const n = typeof val === 'boolean' ? (val ? 1 : 0) : val;
  switch (v.type) {
    case 'REAL': dv.setFloat32(0, Number(n), true); break;
    case 'LREAL': dv.setFloat64(0, Number(n), true); break;
    default: {
      const big = BigInt.asIntN(64, typeof n === 'bigint' ? n : BigInt(Math.trunc(Number(n))));
      for (let i = 0; i < size; i++) b[i] = Number((big >> BigInt(8 * i)) & 0xffn);
    }
  }
  return b;
}

export function formatValue(type: string, v: Value | undefined): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return `'${v}'`;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (type === 'TIME') { const ms = Number(v); return ms % 1000 === 0 ? `T#${ms / 1000}s` : `T#${ms}ms`; }
  if (type === 'REAL' || type === 'LREAL') return Number(v).toFixed(type === 'REAL' ? 3 : 6).replace(/\.?0+$/, '') || '0';
  if (['BYTE', 'WORD', 'DWORD', 'LWORD'].includes(type)) return '16#' + v.toString(16).toUpperCase();
  return v.toString();
}

export function parseValue(type: string, text: string): Value {
  if (type === 'STRING') { const m = /^'(.*)'$/s.exec(text.trim()); return m ? m[1] : text; }
  const t = text.trim().toUpperCase();
  if (type === 'BOOL') return t === 'TRUE' || t === '1';
  if (type === 'REAL' || type === 'LREAL') return parseFloat(t);
  if (type === 'TIME') {
    const m = /^(?:T#|TIME#)?(\d+(?:\.\d+)?)(MS|S|M|H)?$/.exec(t);
    if (!m) return 0;
    const mult = { MS: 1, S: 1000, M: 60000, H: 3600000 }[m[2] ?? 'MS']!;
    return Math.round(parseFloat(m[1]) * mult);
  }
  if (t.startsWith('16#')) return parseInt(t.slice(3), 16);
  if (/^-?\d+$/.test(t) && ['LINT', 'ULINT', 'LWORD'].includes(type)) return BigInt(t);
  return parseInt(t, 10) || 0;
}

export interface Target {
  kind: 'sim' | 'device';
  /** Load/download a program image. */
  download(image: Uint8Array, opts: { online: boolean; archive?: Uint8Array; config?: Uint8Array; progress?: (p: number) => void }): Promise<string>;
  /** Hardware and communication diagnostics; null if the firmware does not support DIAG. */
  diag(): Promise<DeviceDiag | null>;
  wifi(): Promise<{ state: string; ip: string; rssi: number; ssid: string } | null>;
  readLog(): Promise<string>;
  start(cold: boolean): Promise<void>;
  stop(): Promise<void>;
  resetFault(): Promise<void>;
  status(): Promise<TargetStatus>;
  /** Fresh RAM snapshot covering the given variables (sim: the live RAM). */
  snapshot(vars: DebugVar[]): Promise<Uint8Array>;
  write(v: DebugVar, val: Value): Promise<void>;
  force(v: DebugVar, val: Value): Promise<void>;
  unforce(v: DebugVar | null): Promise<void>;
  forcedAddrs(): Promise<Set<number>>;
  dispose(): Promise<void>;
}

function forceEntries(v: DebugVar, val: Value) {
  if (v.bit !== null) return [{ addr: v.addr, mask: 1 << v.bit, value: val ? 1 << v.bit : 0 }];
  const bytes = encodeVar(v, val);
  return [...bytes].map((b, i) => ({ addr: writeAddr(v) + i, mask: 0xff, value: b }));
}

// ---------------------------------------------------------------- simulator
export class SimTarget implements Target {
  kind = 'sim' as const;
  vm = new VM();
  io: SimIO = { di: Array(8).fill(false), btn: Array(3).fill(false), temp: 25, vin: 24, amps: 0.05 };
  private timer: ReturnType<typeof setInterval> | undefined;
  private pendingWrites: { addr: number; bytes: Uint8Array }[] = [];

  constructor() {
    this.vm.nowUsIsReal = false; // no watchdog faults from browser jank
    this.timer = setInterval(() => this.tick(), 2);
  }

  private tick() {
    for (let guard = 0; guard < 16; guard++) {
      const ran = this.vm.poll((ram) => this.readInputs(ram), undefined);
      if (ran < 0) break;
    }
    if (this.pendingWrites.length) { for (const w of this.pendingWrites) this.vm.ram.set(w.bytes, w.addr); this.pendingWrites = []; }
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

  private boot = Date.now();
  config: Record<string, unknown> | null = null;
  async diag(): Promise<DeviceDiag> {
    const poll = Array.isArray(this.config?.poll) ? (this.config!.poll as unknown[]) : [];
    const can = this.config?.can as { enabled?: boolean } | undefined;
    return {
      freeHeap: 182_000, minFreeHeap: 171_500, cpuLoad: this.vm.state === 'RUNNING' ? 6 : 1, chipTemp: 40 + (this.io.temp - 25) / 4, resetReason: 1,
      uptimeMs: Date.now() - this.boot, hwOk: 0b0111111, wifiRssi: -52,
      rtu: { rx: 0, tx: 0, err: 0 }, tcp: { clients: 0, req: 0, err: 0 }, can: { state: can?.enabled ? 1 : 0, rx: 0, tx: 0, err: 0 },
      poll: poll.map(() => ({ ok: 0, err: 0, lastExc: 0xff })),
    };
  }
  async wifi() { return { state: 'simulated', ip: '127.0.0.1', rssi: -52, ssid: '' }; }
  async readLog() { const t = this.vm.trace.join('\n'); this.vm.trace = []; return t; }
  async download(image: Uint8Array, opts: { online: boolean; config?: Uint8Array }) {
    if (opts.config) this.config = JSON.parse(new TextDecoder().decode(opts.config));
    if (opts.online && this.vm.img) {
      const kept = this.vm.onlineChange(image);
      return kept ? 'Online change: code replaced, variable values kept.' : 'Data layout changed: cold start performed.';
    }
    const wasRunning = this.vm.state === 'RUNNING';
    this.vm.load(image);
    this.vm.start(true);
    return wasRunning ? 'Program loaded, cold start.' : 'Program loaded and started.';
  }
  async start(cold: boolean) { this.vm.start(cold); }
  async stop() { this.vm.stop(); }
  async resetFault() { this.vm.resetFault(); }
  async status(): Promise<TargetStatus> {
    return {
      kind: 'sim', state: this.vm.state,
      fault: this.vm.fault.code ? `${FAULT_NAME[this.vm.fault.code]} in task ${this.vm.fault.task} at pc ${this.vm.fault.pc}` : undefined,
      tasks: this.vm.tasks.map((t) => ({ cycles: t.cycles, lastUs: t.lastUs, maxUs: t.maxUs })), info: 'Simulator', sameProgram: true,
    };
  }
  async snapshot() { return this.vm.ram; }
  async write(v: DebugVar, val: Value) {
    if (v.bit !== null) {
      const cur = this.vm.ram[v.addr];
      this.pendingWrites.push({ addr: v.addr, bytes: Uint8Array.of(val ? cur | (1 << v.bit) : cur & ~(1 << v.bit)) });
    } else this.pendingWrites.push({ addr: writeAddr(v), bytes: encodeVar(v, val) });
    if (this.vm.state !== 'RUNNING') this.tick();
  }
  async force(v: DebugVar, val: Value) {
    for (const e of forceEntries(v, val)) {
      const k = this.vm.forces.findIndex((f) => f.addr === e.addr);
      if (k >= 0) { const f = this.vm.forces[k]; this.vm.forces[k] = { addr: e.addr, mask: f.mask | e.mask, value: (f.value & ~e.mask) | e.value }; }
      else this.vm.forces.push(e);
    }
    this.vm.applyForces();
  }
  async unforce(v: DebugVar | null) {
    if (!v) { this.vm.forces = []; return; }
    const ents = forceEntries(v, 0);
    this.vm.forces = this.vm.forces.map((f) => { const e = ents.find((x) => x.addr === f.addr); return e ? { ...f, mask: f.mask & ~e.mask } : f; }).filter((f) => f.mask);
  }
  async forcedAddrs() { return new Set(this.vm.forces.map((f) => f.addr)); }
  async dispose() { clearInterval(this.timer); }
}

// ---------------------------------------------------------------- real device
export class DeviceTarget implements Target {
  kind = 'device' as const;
  client: PlcClient;
  info?: DeviceInfo;
  private mirror = new Uint8Array(0x100 + 32 * 1024);
  private forces: { addr: number; mask: number; value: number }[] = [];
  expectedBuild?: number;

  constructor(public link: Link) { this.client = new PlcClient(link); }

  async connect() {
    this.info = await this.client.hello();
    this.forces = await this.client.listForces().catch(() => []);
    return this.info;
  }

  diagSupported = true;
  async diag() {
    if (!this.diagSupported) return null;
    try { return await this.client.diag(); }
    catch (e) { if ((e as ProtocolError).status === STATUS.UNKNOWN_CMD) { this.diagSupported = false; return null; } throw e; }
  }
  async wifi() { return this.client.wifiStatus().catch(() => null); }
  async readLog() { return this.client.logRead(); }
  configNote = '';
  async download(image: Uint8Array, opts: { online: boolean; archive?: Uint8Array; config?: Uint8Array; progress?: (p: number) => void }) {
    if (this.info) {  // the PLC's own limits (firmware before 0.5: 96 KiB code, 32 KiB data)
      const dv = new DataView(image.buffer, image.byteOffset, image.byteLength);
      const code = dv.getUint32(44, true), data = dv.getUint16(58, true);
      if (code > this.info.maxCode) throw new Error(`program code is ${code} bytes, this PLC (firmware ${this.info.fwVersion}) takes at most ${this.info.maxCode}. Update the firmware to 0.5 or later.`);
      if (data > this.info.maxData) throw new Error(`program data is ${data} bytes, this PLC (firmware ${this.info.fwVersion}) takes at most ${this.info.maxData}. Update the firmware to 0.5 or later.`);
    }
    if (!opts.online) await this.client.stop();
    const res = await this.client.download(0, image, opts.online ? 1 : 2, (d, t) => opts.progress?.(d / t));
    this.configNote = '';
    if (opts.config) {
      try { await this.client.download(2, opts.config, 0); this.configNote = ' Communication settings applied.'; }
      catch (e) {
        const st = (e as ProtocolError).status;
        this.configNote = st === STATUS.BAD_ARG || st === STATUS.UNKNOWN_CMD ? ' This firmware does not take communication settings yet (update to 0.2).' : ` Communication settings rejected: ${(e as Error).message}.`;
      }
    }
    if (opts.archive) await this.client.download(1, opts.archive, 0).catch(() => undefined);
    return (res === 1 ? 'Online change done on the device; variable values kept.' : res === 2 ? 'Program downloaded, cold start.' : 'Program stored.') + this.configNote;
  }
  async start(cold: boolean) { await this.client.start(cold); }
  async stop() { await this.client.stop(); }
  async resetFault() { await this.client.resetFault(); }
  async status(): Promise<TargetStatus> {
    const s: DeviceStatus = await this.client.status();
    return {
      kind: 'device', state: s.state,
      fault: s.faultCode ? `${FAULT_NAME[s.faultCode] ?? s.faultCode} in task ${s.faultTask} at pc ${s.faultPc}` : undefined,
      tasks: s.tasks, info: `${this.info?.deviceName ?? 'StamPLC'} fw ${this.info?.fwVersion ?? '?'} via ${this.link.name}`,
      sameProgram: this.expectedBuild === undefined ? undefined : s.buildHash === this.expectedBuild,
      buildHash: s.buildHash, layoutHash: s.layoutHash,
    };
  }
  async snapshot(vars: DebugVar[]) {
    // I/O image plus the byte ranges of the watched variables, merged into READ_MULTI requests
    const spans = [{ a: 0, e: 0x80 }, ...vars.map((v) => ({ a: v.addr, e: v.addr + Math.max(1, v.size) }))].sort((x, y) => x.a - y.a);
    const merged: { a: number; e: number }[] = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (last && s.a <= last.e + 16) last.e = Math.max(last.e, s.e); else merged.push({ ...s });
    }
    const ranges: { addr: number; len: number }[] = [];
    for (const m of merged) for (let a = m.a; a < m.e; a += 255) ranges.push({ addr: a, len: Math.min(255, m.e - a) });
    let batch: typeof ranges = [], bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const data = await this.client.readMulti(batch);
      let o = 0;
      for (const r of batch) { this.mirror.set(data.subarray(o, o + r.len), r.addr); o += r.len; }
      batch = []; bytes = 0;
    };
    for (const r of ranges) {
      if (batch.length >= 60 || bytes + r.len > 1000) await flush();
      batch.push(r); bytes += r.len;
    }
    await flush();
    return this.mirror;
  }
  async write(v: DebugVar, val: Value) {
    if (v.bit !== null) {
      // read-modify-write of the byte; close enough for monitoring use
      const cur = (await this.client.readMem(v.addr, 1))[0];
      await this.client.writeMem(v.addr, Uint8Array.of(val ? cur | (1 << v.bit) : cur & ~(1 << v.bit)));
    } else await this.client.writeMem(writeAddr(v), encodeVar(v, val));
  }
  async force(v: DebugVar, val: Value) {
    const ents = forceEntries(v, val).map((e) => {
      const f = this.forces.find((x) => x.addr === e.addr);
      return f ? { addr: e.addr, mask: f.mask | e.mask, value: (f.value & ~e.mask) | e.value } : e;
    });
    await this.client.setForces(ents);
    this.forces = await this.client.listForces();
  }
  async unforce(v: DebugVar | null) {
    if (!v) { await this.client.clearForces(); this.forces = []; return; }
    const ents = forceEntries(v, 0);
    const keep: typeof this.forces = [], clear: number[] = [];
    for (const f of this.forces) {
      const e = ents.find((x) => x.addr === f.addr);
      if (!e) continue;
      const mask = f.mask & ~e.mask;
      if (mask) keep.push({ ...f, mask }); else clear.push(f.addr);
    }
    if (clear.length) await this.client.clearForces(clear);
    if (keep.length) await this.client.setForces(keep);
    this.forces = await this.client.listForces();
  }
  async forcedAddrs() { return new Set(this.forces.map((f) => f.addr)); }
  async dispose() { await this.link.close(); }
}

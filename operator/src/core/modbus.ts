// Modbus TCP client for the operator station, plus register <-> value conversion that matches the
// StamPLC firmware (spec/protocol.md 4.9.1: registers big-endian, multi-register values high word first
// unless "swap"; 1-byte types take one register, sign-extended for SINT).

export type Table = 'coil' | 'di' | 'ir' | 'hr';
export type Value = boolean | number;

export const TABLE_LABEL: Record<Table, string> = { coil: 'COIL', di: 'DI', ir: 'IR', hr: 'HR' };
export const EXC_NAME: Record<number, string> = {
  1: 'illegal function', 2: 'illegal data address', 3: 'illegal data value', 4: 'server device failure',
  6: 'server busy', 10: 'gateway path unavailable', 11: 'gateway target failed',
};

const REGS: Record<string, number> = { BOOL: 1, SINT: 1, USINT: 1, BYTE: 1, INT: 1, UINT: 1, WORD: 1, DINT: 2, UDINT: 2, DWORD: 2, REAL: 2, TIME: 2, LINT: 4, ULINT: 4, LWORD: 4, LREAL: 4 };
export const isElementary = (t: string) => t.toUpperCase() in REGS;

/** Registers (hr/ir) or bits (coil/di) one value of this type takes. */
export function widthOf(type: string, table: Table): number {
  if (table === 'coil' || table === 'di') return 1;
  return REGS[type.toUpperCase()] ?? 1;
}

/** Registers -> value. regs[0] is the first register on the wire. */
export function decodeRegs(type: string, regs: number[], swap = false): number | boolean {
  const t = type.toUpperCase();
  const n = REGS[t] ?? 1;
  if (n === 1) {
    const r = regs[0] & 0xffff;
    switch (t) {
      case 'BOOL': return r !== 0;
      case 'SINT': return ((r & 0xff) << 24) >> 24;
      case 'USINT': case 'BYTE': return r & 0xff;
      case 'INT': return (r << 16) >> 16;
      default: return r;
    }
  }
  // little-endian byte image as in PLC RAM
  const b = new Uint8Array(n * 2);
  for (let i = 0; i < n; i++) {
    const lw = swap ? i : n - 1 - i;
    b[2 * lw] = regs[i] & 0xff;
    b[2 * lw + 1] = (regs[i] >> 8) & 0xff;
  }
  const dv = new DataView(b.buffer);
  switch (t) {
    case 'DINT': case 'TIME': return dv.getInt32(0, true);
    case 'UDINT': case 'DWORD': return dv.getUint32(0, true);
    case 'REAL': return dv.getFloat32(0, true);
    case 'LINT': return Number(dv.getBigInt64(0, true));
    case 'ULINT': case 'LWORD': return Number(dv.getBigUint64(0, true));
    case 'LREAL': return dv.getFloat64(0, true);
  }
  return 0;
}

/** Value -> registers (wire order). */
export function encodeRegs(type: string, v: Value, swap = false): number[] {
  const t = type.toUpperCase();
  const n = REGS[t] ?? 1;
  const num = typeof v === 'boolean' ? (v ? 1 : 0) : v;
  if (n === 1) {
    if (t === 'BOOL') return [num ? 1 : 0];
    return [Math.trunc(num) & 0xffff];
  }
  const b = new Uint8Array(n * 2);
  const dv = new DataView(b.buffer);
  switch (t) {
    case 'DINT': case 'TIME': dv.setInt32(0, Math.trunc(num) | 0, true); break;
    case 'UDINT': case 'DWORD': dv.setUint32(0, Math.trunc(num) >>> 0, true); break;
    case 'REAL': dv.setFloat32(0, num, true); break;
    case 'LINT': case 'ULINT': case 'LWORD': dv.setBigInt64(0, BigInt.asIntN(64, BigInt(Math.trunc(num))), true); break;
    case 'LREAL': dv.setFloat64(0, num, true); break;
  }
  const regs: number[] = [];
  for (let i = 0; i < n; i++) {
    const lw = swap ? i : n - 1 - i;
    regs.push(b[2 * lw] | (b[2 * lw + 1] << 8));
  }
  return regs;
}

// ---------------------------------------------------------------- PDUs
export const FC = { READ_COILS: 1, READ_DI: 2, READ_HR: 3, READ_IR: 4, WRITE_COIL: 5, WRITE_REG: 6, WRITE_COILS: 15, WRITE_REGS: 16 } as const;
export const READ_FC: Record<Table, number> = { coil: 1, di: 2, hr: 3, ir: 4 };

export function readPdu(table: Table, start: number, count: number): Uint8Array {
  return Uint8Array.of(READ_FC[table], start >> 8, start & 0xff, count >> 8, count & 0xff);
}
export function writeCoilPdu(addr: number, on: boolean): Uint8Array {
  return Uint8Array.of(FC.WRITE_COIL, addr >> 8, addr & 0xff, on ? 0xff : 0, 0);
}
export function writeRegsPdu(addr: number, regs: number[]): Uint8Array {
  if (regs.length === 1) return Uint8Array.of(FC.WRITE_REG, addr >> 8, addr & 0xff, regs[0] >> 8, regs[0] & 0xff);
  const p = new Uint8Array(6 + regs.length * 2);
  p.set([FC.WRITE_REGS, addr >> 8, addr & 0xff, regs.length >> 8, regs.length & 0xff, regs.length * 2]);
  regs.forEach((r, i) => { p[6 + 2 * i] = (r >> 8) & 0xff; p[7 + 2 * i] = r & 0xff; });
  return p;
}

export class ModbusException extends Error {
  constructor(public fc: number, public code: number) { super(`Modbus exception ${code} (${EXC_NAME[code] ?? 'unknown'}) to function ${fc}`); }
}
export class ModbusTimeout extends Error { constructor() { super('no answer from the PLC (timeout)'); } }

/** Bits or registers from a read response PDU. */
export function parseReadResponse(table: Table, count: number, pdu: Uint8Array): number[] {
  const fc = READ_FC[table];
  if (pdu[0] === (fc | 0x80)) throw new ModbusException(fc, pdu[1]);
  if (pdu[0] !== fc) throw new Error(`unexpected function ${pdu[0]} in response`);
  const n = pdu[1];
  const out: number[] = [];
  if (table === 'coil' || table === 'di') {
    for (let i = 0; i < count; i++) out.push((pdu[2 + (i >> 3)] >> (i & 7)) & 1);
  } else {
    if (n < count * 2) throw new Error('short response');
    for (let i = 0; i < count; i++) out.push((pdu[2 + 2 * i] << 8) | pdu[3 + 2 * i]);
  }
  return out;
}

// ---------------------------------------------------------------- MBAP / TCP client
export interface Transport {
  write(d: Uint8Array): void | Promise<void>;
  onData(cb: (d: Uint8Array) => void): void;
}

export function mbapEncode(tid: number, unit: number, pdu: Uint8Array): Uint8Array {
  const f = new Uint8Array(7 + pdu.length);
  f.set([tid >> 8, tid & 0xff, 0, 0, (pdu.length + 1) >> 8, (pdu.length + 1) & 0xff, unit]);
  f.set(pdu, 7);
  return f;
}

/** Splits a byte stream into MBAP frames. */
export class MbapDecoder {
  private buf = new Uint8Array(0);
  push(d: Uint8Array): { tid: number; unit: number; pdu: Uint8Array }[] {
    const nb = new Uint8Array(this.buf.length + d.length);
    nb.set(this.buf); nb.set(d, this.buf.length);
    this.buf = nb;
    const out: { tid: number; unit: number; pdu: Uint8Array }[] = [];
    while (this.buf.length >= 7) {
      const len = (this.buf[4] << 8) | this.buf[5];
      if (this.buf[2] || this.buf[3] || len < 2 || len > 254) { this.buf = new Uint8Array(0); break; }
      if (this.buf.length < 6 + len) break;
      out.push({ tid: (this.buf[0] << 8) | this.buf[1], unit: this.buf[6], pdu: this.buf.slice(7, 6 + len) });
      this.buf = this.buf.slice(6 + len);
    }
    return out;
  }
}

export class ModbusClient {
  private dec = new MbapDecoder();
  private tid = 0;
  private pending = new Map<number, (pdu: Uint8Array) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  timeoutMs = 1000;
  stats = { req: 0, err: 0, timeouts: 0, lastRttMs: 0 };

  constructor(private t: Transport, public unit = 1) {
    t.onData((d) => {
      for (const f of this.dec.push(d)) {
        const p = this.pending.get(f.tid);
        if (p) { this.pending.delete(f.tid); p(f.pdu); }
      }
    });
  }

  /** One request at a time; resolves with the response PDU (exceptions included). */
  request(pdu: Uint8Array): Promise<Uint8Array> {
    const run = () => new Promise<Uint8Array>((resolve, reject) => {
      const tid = (this.tid = (this.tid + 1) & 0xffff);
      const t0 = Date.now();
      this.stats.req++;
      const timer = setTimeout(() => { this.pending.delete(tid); this.stats.timeouts++; reject(new ModbusTimeout()); }, this.timeoutMs);
      this.pending.set(tid, (r) => { clearTimeout(timer); this.stats.lastRttMs = Date.now() - t0; resolve(r); });
      Promise.resolve(this.t.write(mbapEncode(tid, this.unit, pdu))).catch((e) => { clearTimeout(timer); this.pending.delete(tid); reject(e); });
    });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  async read(table: Table, start: number, count: number): Promise<number[]> {
    try { return parseReadResponse(table, count, await this.request(readPdu(table, start, count))); }
    catch (e) { this.stats.err++; throw e; }
  }

  async writeCoil(addr: number, on: boolean) { return this.checkWrite(await this.request(writeCoilPdu(addr, on)), FC.WRITE_COIL); }
  async writeRegs(addr: number, regs: number[]) { return this.checkWrite(await this.request(writeRegsPdu(addr, regs)), regs.length === 1 ? FC.WRITE_REG : FC.WRITE_REGS); }
  private checkWrite(pdu: Uint8Array, fc: number) {
    if (pdu[0] === (fc | 0x80)) { this.stats.err++; throw new ModbusException(fc, pdu[1]); }
  }

  /** Reject everything outstanding (connection lost). */
  abort() { this.pending.clear(); }
}

// ---------------------------------------------------------------- read planning
export interface PollItem { key: string; table: Table; reg: number; width: number }
export interface Block { table: Table; start: number; count: number; items: PollItem[] }

/** Group items into contiguous read blocks. The StamPLC answers exception 02 for any gap, so a block never spans one. */
export function planBlocks(items: PollItem[], maxRegs = 120, maxBits = 1600): Block[] {
  const blocks: Block[] = [];
  for (const table of ['coil', 'di', 'hr', 'ir'] as Table[]) {
    const its = items.filter((i) => i.table === table).sort((a, b) => a.reg - b.reg || b.width - a.width);
    const max = table === 'coil' || table === 'di' ? maxBits : maxRegs;
    let cur: Block | null = null;
    for (const it of its) {
      const end = cur ? cur.start + cur.count : -1;
      if (cur && it.reg <= end && it.reg + it.width <= cur.start + max) {
        cur.count = Math.max(cur.count, it.reg + it.width - cur.start);
        cur.items.push(it);
      } else {
        cur = { table, start: it.reg, count: it.width, items: [it] };
        blocks.push(cur);
      }
    }
  }
  return blocks;
}

// Sequence of events (SOE) recorded in the controller (firmware 0.5+): DI and relay edges, PLC
// state changes, faults, downloads and program events (SOE_LOG), each with the PLC's own
// millisecond time stamp. Served as Modbus input registers (spec/protocol.md 4.11):
//   IR 0x7000..0x7001 last sequence number (u32), 0x7002 events held, 0x7003 ring size, 0x7004 layout 1
//   IR 0x7010 + 8*k   slot k = (seq-1) % size: seq u32, unix ms u64, source u16, value u16
import type { HmiTag } from './model';
import { ModbusException } from './modbus';

export const SOE_BASE = 0x7000;
export const SOE_SLOTS = 0x7010;
export const SOE_SRC = { DI: 0x0001, RELAY: 0x0010, STATE: 0x0100, FAULT: 0x0101, POWERUP: 0x0102, DOWNLOAD: 0x0103, USER: 0x1000 } as const;
const STATES = ['NO PROGRAM', 'STOP', 'RUN', 'FAULT'];
const FAULTS = ['none', 'division by zero', 'array bounds', 'stack overflow', 'stack underflow', 'bad opcode', 'bad address', 'watchdog', 'call depth', 'bad system call'];
const DL = ['program stored', 'online change', 'program loaded and started'];

export interface SoeRecord {
  plc: string;        // controller id
  seq: number;
  t: number;          // PLC time stamp (Unix ms), 0 when the PLC clock was not set
  rx: number;         // when the station read it
  source: number;
  value: number;
  text: string;
}

/** Operator text for an event. tags: the controller's tags (DI/relay names), texts: program event texts by id. */
export function soeText(source: number, value: number, tags: HmiTag[] = [], texts: Record<string, string> = {}): string {
  const tagAt = (io: string) => tags.find((t) => t.io?.toUpperCase() === io)?.name;
  if (source >= SOE_SRC.DI && source < SOE_SRC.DI + 8) {
    const n = source - SOE_SRC.DI, name = tagAt(`%IX0.${n}`);
    return `DI${n + 1}${name ? ` ${name}` : ''} ${value ? 'ON' : 'OFF'}`;
  }
  if (source >= SOE_SRC.RELAY && source < SOE_SRC.RELAY + 4) {
    const n = source - SOE_SRC.RELAY, name = tagAt(`%QX0.${n}`);
    return `Relay ${n + 1}${name ? ` ${name}` : ''} ${value ? 'ON' : 'OFF'}`;
  }
  if (source === SOE_SRC.STATE) return `PLC state ${STATES[value] ?? value}`;
  if (source === SOE_SRC.FAULT) return `PLC fault: ${FAULTS[value] ?? value}`;
  if (source === SOE_SRC.POWERUP) return 'PLC power-up';
  if (source === SOE_SRC.DOWNLOAD) return `Download: ${DL[value] ?? value}`;
  if (source >= SOE_SRC.USER) {
    const id = source - SOE_SRC.USER, txt = texts[String(id)];
    return txt ? txt.replace('{v}', String(value)) : `Program event ${id} = ${value}`;
  }
  return `Event ${source.toString(16)} = ${value}`;
}

export function decodeSlot(r: number[], off = 0): { seq: number; t: number; source: number; value: number } {
  const seq = r[off] * 65536 + r[off + 1];
  const t = ((r[off + 2] * 65536 + r[off + 3]) * 65536 + r[off + 4]) * 65536 + r[off + 5];
  return { seq, t, source: r[off + 6], value: r[off + 7] };
}

type Reader = (table: 'ir', start: number, count: number) => Promise<number[]>;

/** Follows one controller's SOE ring. A Modbus exception on the first read means the firmware has no SOE (before 0.5). */
export class SoeFollower {
  last = 0;           // highest sequence number taken
  supported: boolean | undefined;
  size = 512;
  lost = 0;           // events overwritten before the station could read them
  async poll(read: Reader): Promise<{ seq: number; t: number; source: number; value: number }[]> {
    let head: number[];
    try { head = await read('ir', SOE_BASE, 5); }
    catch (e) { if (e instanceof ModbusException) { this.supported = false; return []; } throw e; }
    this.supported = true;
    const lastSeq = head[0] * 65536 + head[1];
    this.size = head[3] || 512;
    if (lastSeq < this.last) this.last = 0;  // PLC restarted: numbering starts again
    if (lastSeq === this.last) return [];
    let from = this.last + 1;
    const oldest = Math.max(1, lastSeq - this.size + 1);
    if (from < oldest) { this.lost += oldest - from; from = oldest; }
    const out: { seq: number; t: number; source: number; value: number }[] = [];
    let s = from;
    while (s <= lastSeq) {
      const slot = (s - 1) % this.size;
      const n = Math.min(15, lastSeq - s + 1, this.size - slot);  // 15 events = 120 registers per request
      const regs = await read('ir', SOE_SLOTS + 8 * slot, 8 * n);
      for (let k = 0; k < n; k++) {
        const ev = decodeSlot(regs, 8 * k);
        if (ev.seq === s + k) out.push(ev);  // else overwritten meanwhile
      }
      s += n;
    }
    this.last = lastSeq;
    return out;
  }
}

/** SOE ring as the firmware keeps it (used by the built-in simulator). */
export class SoeRing {
  seq = 0;
  ring: { seq: number; t: number; source: number; value: number }[] = [];
  constructor(public size = 512) {}
  private di = -1;
  private rl = -1;
  log(source: number, value: number, t = Date.now()) {
    this.seq++;
    this.ring[(this.seq - 1) % this.size] = { seq: this.seq, t, source, value };
  }
  scan(di: number, relays: number) {
    relays &= 0x0f;
    if (this.di < 0) { this.di = di; this.rl = relays; return; }
    const d = di ^ this.di, r = relays ^ this.rl;
    this.di = di; this.rl = relays;
    for (let i = 0; i < 8; i++) if (d & (1 << i)) this.log(SOE_SRC.DI + i, (di >> i) & 1);
    for (let i = 0; i < 4; i++) if (r & (1 << i)) this.log(SOE_SRC.RELAY + i, (relays >> i) & 1);
  }
  reg(a: number): number | null {
    if (a >= SOE_BASE && a < SOE_SLOTS) {
      const i = a - SOE_BASE;
      return [this.seq >>> 16, this.seq & 0xffff, Math.min(this.seq, this.size), this.size, 1][i] ?? 0;
    }
    if (a < SOE_SLOTS || a >= SOE_SLOTS + 8 * this.size) return null;
    const off = a - SOE_SLOTS, e = this.ring[Math.floor(off / 8)];
    if (!e) return 0;
    const t = e.t;
    const w = [Math.floor(e.seq / 65536), e.seq % 65536, Math.floor(t / 2 ** 48) % 65536, Math.floor(t / 2 ** 32) % 65536, Math.floor(t / 65536) % 65536, t % 65536, e.source, e.value];
    return w[off % 8];
  }
}

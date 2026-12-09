// Reference VM for SPLC bytecode v1. Used by the IDE simulator and as the executable spec for the firmware.
import { OP_BY_CODE, SYSID, NFB } from './opcodes';
import { parseImage, ParsedImage } from './image';
import { nativeFbTypes } from './types';

export const FAULT = { DIV0: 1, BOUNDS: 2, STACK_OVERFLOW: 3, STACK_UNDERFLOW: 4, BAD_OPCODE: 5, BAD_ADDRESS: 6, WATCHDOG: 7, CALL_DEPTH: 8, BAD_SYS: 9 } as const;
export const FAULT_NAME: Record<number, string> = Object.fromEntries(Object.entries(FAULT).map(([k, v]) => [v, k]));

export type VmState = 'NO_PROGRAM' | 'STOPPED' | 'RUNNING' | 'FAULTED';

class Fault extends Error { constructor(public code: number, public pc: number) { super(FAULT_NAME[code]); } }

const STACK_CELLS = 256;
const CALL_DEPTH = 32;

export interface ForceEntry { addr: number; mask: number; value: number }

export interface TaskStats { cycles: number; lastUs: number; maxUs: number; overruns: number; nextDueUs: number; firstScan: boolean }

export class VM {
  img?: ParsedImage;
  ram = new Uint8Array(0);
  private rv = new DataView(this.ram.buffer);
  private stackBuf = new ArrayBuffer(STACK_CELLS * 8);
  private si = new BigInt64Array(this.stackBuf);
  private sf = new Float64Array(this.stackBuf);
  private sp = 0;
  state: VmState = 'NO_PROGRAM';
  fault = { code: 0, pc: 0, task: 0 };
  forces: ForceEntry[] = [];
  tasks: TaskStats[] = [];
  trace: string[] = [];
  /** Microsecond clock; replace for deterministic tests. */
  nowUs: () => bigint = () => BigInt(Math.round(performance.now() * 1000));
  rtcUnix: () => bigint = () => BigInt(Math.floor(Date.now() / 1000));
  /** Instruction budget per task run (guards against endless loops in the simulator). */
  maxSteps = 5_000_000;
  private nfbOffsets = new Map<number, Record<string, number>>();
  private curTask = 0;

  constructor() {
    for (const t of nativeFbTypes().values()) {
      this.nfbOffsets.set(t.native!, Object.fromEntries(t.fields.map((f) => [f.name, f.offset])));
    }
  }

  load(image: Uint8Array) {
    const img = parseImage(image);
    if (img.dataBase !== 0x100) throw new Error('unsupported data base');
    this.img = img;
    this.ram = new Uint8Array(img.dataBase + img.dataSize);
    this.rv = new DataView(this.ram.buffer);
    this.coldInit();
    this.state = 'STOPPED';
  }

  /** Online change: keep data if the layout hash matches, else cold start. Returns true when data was kept. */
  onlineChange(image: Uint8Array): boolean {
    const img = parseImage(image);
    if (this.img && img.layoutHash === this.img.layoutHash && img.dataSize === this.img.dataSize) {
      this.img = img;
      this.tasks = img.tasks.map((_, i) => this.tasks[i] ?? this.newStats());
      return true;
    }
    const wasRunning = this.state === 'RUNNING';
    this.load(image);
    if (wasRunning) this.start(true);
    return false;
  }

  private newStats(): TaskStats { return { cycles: 0, lastUs: 0, maxUs: 0, overruns: 0, nextDueUs: 0, firstScan: true }; }

  coldInit() {
    const img = this.img!;
    this.ram.fill(0, 0x80);
    this.ram.set(img.init, img.dataBase);
    this.tasks = img.tasks.map(() => this.newStats());
  }

  start(cold: boolean) {
    if (!this.img || this.state === 'FAULTED') return false;
    if (cold) this.coldInit();
    const now = Number(this.nowUs());
    for (const t of this.tasks) { t.firstScan = true; t.nextDueUs = now; }
    this.state = 'RUNNING';
    return true;
  }
  stop() { if (this.state === 'RUNNING') this.state = 'STOPPED'; this.ram.fill(0, 0x40, 0x80); }
  resetFault() { if (this.state === 'FAULTED') { this.state = 'STOPPED'; this.fault = { code: 0, pc: 0, task: 0 }; } }

  applyForces() {
    for (const f of this.forces) this.ram[f.addr] = (this.ram[f.addr] & ~f.mask) | (f.value & f.mask);
  }

  /**
   * Run every task that is due at `now` (highest priority first), one task per call like the firmware loop.
   * `readInputs`/`writeOutputs` are the I/O hooks. Returns the index of the task run, or -1.
   */
  poll(readInputs?: (ram: Uint8Array) => void, writeOutputs?: (ram: Uint8Array) => void): number {
    if (this.state !== 'RUNNING' || !this.img) return -1;
    const now = Number(this.nowUs());
    let best = -1;
    this.img.tasks.forEach((t, i) => {
      if (this.tasks[i].nextDueUs <= now && (best < 0 || t.priority < this.img!.tasks[best].priority)) best = i;
    });
    if (best < 0) return -1;
    const st = this.tasks[best];
    const interval = this.img.tasks[best].intervalMs * 1000;
    if (now - st.nextDueUs > interval) st.overruns++;
    st.nextDueUs = Math.max(st.nextDueUs + interval, now - interval);
    readInputs?.(this.ram);
    this.applyForces();
    this.runTask(best);
    this.applyForces();
    writeOutputs?.(this.ram);
    return best;
  }

  /** Execute one task body to HALT. */
  runTask(index: number) {
    const img = this.img!;
    const st = this.tasks[index];
    this.curTask = index;
    const t0 = this.nowUs();
    try {
      this.exec(img.tasks[index].entry, st.firstScan);
    } catch (e) {
      if (e instanceof Fault) {
        this.state = 'FAULTED';
        this.fault = { code: e.code, pc: e.pc, task: index };
        this.ram.fill(0, 0x40, 0x80);
        return;
      }
      throw e;
    }
    st.firstScan = false;
    st.cycles++;
    const dt = Number(this.nowUs() - t0);
    st.lastUs = dt;
    st.maxUs = Math.max(st.maxUs, dt);
    const wd = (img.tasks[index].watchdogMs || img.tasks[index].intervalMs * 2) * 1000;
    if (dt > wd && this.nowUsIsReal) {
      this.state = 'FAULTED';
      this.fault = { code: FAULT.WATCHDOG, pc: 0, task: index };
      this.ram.fill(0, 0x40, 0x80);
    }
  }
  nowUsIsReal = false;
  /** SYS SOE_LOG (program event); the simulator records it in its event log. */
  onEvent?: (id: number, value: number) => void;

  // ------------------------------------------------------------------ STRING services (SYS 0x40..0x4E)
  private strSys(id: number, at: number) {
    const ram = this.ram, lim = ram.length;
    const addr = (v: bigint) => { const a = Number(BigInt.asUintN(64, v)); if (a + 2 > lim) throw new Fault(FAULT.BAD_ADDRESS, at); return a; };
    const src = (v: bigint): Uint8Array => {
      const a = addr(v); const len = Math.min(ram[a + 1], ram[a]);
      if (a + 2 + len > lim) throw new Fault(FAULT.BAD_ADDRESS, at);
      return ram.slice(a + 2, a + 2 + len);
    };
    const put = (v: bigint, parts: Uint8Array[]) => {
      const a = addr(v), cap = ram[a];
      if (a + 2 + cap > lim) throw new Fault(FAULT.BAD_ADDRESS, at);
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
      const n = Math.min(all.length, cap, 512);
      ram.set(all.subarray(0, n), a + 2);
      ram[a + 1] = n;
    };
    const clamp = (v: bigint, lo: number, hi: number) => { const x = BigInt.asIntN(64, v); return x < BigInt(lo) ? lo : x > BigInt(hi) ? hi : Number(x); };
    const enc = (s: string) => new TextEncoder().encode(s);
    switch (id) {
      case 0x40: { const b = this.pop(at), a = this.pop(at); put(a, [src(b)]); return; }
      case 0x41: { const c = this.pop(at), b = this.pop(at), a = this.pop(at); put(a, [src(b), src(c)]); return; }
      case 0x42: { this.push(BigInt(src(this.pop(at)).length), at); return; }
      case 0x43: {
        const b = src(this.pop(at)), a = src(this.pop(at));
        let k = 0;
        for (let i = 0; i < Math.min(a.length, b.length) && !k; i++) k = a[i] - b[i];
        if (!k) k = a.length - b.length;
        this.push(BigInt(Math.sign(k)), at); return;
      }
      case 0x44: case 0x45: {
        const n0 = this.pop(at), s = src(this.pop(at)), a = this.pop(at);
        const n = Math.min(clamp(n0, 0, 255), s.length);
        put(a, [id === 0x44 ? s.subarray(0, n) : s.subarray(s.length - n)]); return;
      }
      case 0x46: {
        const p = clamp(this.pop(at), 1, 256) - 1, n = clamp(this.pop(at), 0, 255), s = src(this.pop(at)), a = this.pop(at);
        put(a, [p < s.length ? s.subarray(p, p + Math.min(n, s.length - p)) : new Uint8Array(0)]); return;
      }
      case 0x47: {
        const b = src(this.pop(at)), a = src(this.pop(at));
        let pos = 0;
        if (b.length && b.length <= a.length) outer: for (let i = 0; i + b.length <= a.length; i++) { for (let j = 0; j < b.length; j++) if (a[i + j] !== b[j]) continue outer; pos = i + 1; break; }
        this.push(BigInt(pos), at); return;
      }
      case 0x48: {
        const p0 = clamp(this.pop(at), 0, 255), b = src(this.pop(at)), a = src(this.pop(at)), d = this.pop(at);
        const p = Math.min(p0, a.length);
        put(d, [a.subarray(0, p), b, a.subarray(p)]); return;
      }
      case 0x49: {
        const p = clamp(this.pop(at), 1, 256) - 1, n = clamp(this.pop(at), 0, 255), s = src(this.pop(at)), d = this.pop(at);
        const st = Math.min(p, s.length), en = Math.min(st + n, s.length);
        put(d, [s.subarray(0, st), s.subarray(en)]); return;
      }
      case 0x4a: {
        const p = clamp(this.pop(at), 1, 256) - 1, n = clamp(this.pop(at), 0, 255), b = src(this.pop(at)), a = src(this.pop(at)), d = this.pop(at);
        const st = Math.min(p, a.length), en = Math.min(st + n, a.length);
        put(d, [a.subarray(0, st), b, a.subarray(en)]); return;
      }
      case 0x4b: { const v = this.pop(at), d = this.pop(at); put(d, [enc(BigInt.asIntN(64, v).toString())]); return; }
      case 0x4c: { const dg = clamp(this.pop(at), 1, 17), f = this.popF(at), d = this.pop(at); put(d, [enc(fmtReal(f, dg))]); return; }
      case 0x4d: {
        const s = src(this.pop(at));
        let i = 0; while (i < s.length && s[i] === 32) i++;
        let neg = false;
        if (i < s.length && (s[i] === 43 || s[i] === 45)) neg = s[i++] === 45;
        let v = 0n;
        while (i < s.length && s[i] >= 48 && s[i] <= 57) v = BigInt.asUintN(64, v * 10n + BigInt(s[i++] - 48));
        this.push(BigInt.asIntN(64, neg ? -v : v), at); return;
      }
      case 0x4e: {
        const t = new TextDecoder('latin1').decode(src(this.pop(at)));
        const m = /^ *([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(t);
        this.pushF(m ? Number(m[1]) : 0, at); return;
      }
    }
    throw new Fault(FAULT.BAD_SYS, at);
  }

  // ------------------------------------------------------------------ interpreter
  private push(v: bigint, pc: number) { if (this.sp >= STACK_CELLS) throw new Fault(FAULT.STACK_OVERFLOW, pc); this.si[this.sp++] = v; }
  private pushF(v: number, pc: number) { if (this.sp >= STACK_CELLS) throw new Fault(FAULT.STACK_OVERFLOW, pc); this.sf[this.sp++] = v; }
  private pop(pc: number): bigint { if (this.sp <= 0) throw new Fault(FAULT.STACK_UNDERFLOW, pc); return this.si[--this.sp]; }
  private popF(pc: number): number { if (this.sp <= 0) throw new Fault(FAULT.STACK_UNDERFLOW, pc); return this.sf[--this.sp]; }
  private chk(addr: number, size: number, pc: number) {
    if (addr < 0 || addr + size > this.ram.length) throw new Fault(FAULT.BAD_ADDRESS, pc);
  }

  private ld(addr: number, w: number, pc: number) {
    const dv = this.rv;
    switch (w) {
      case 0: this.chk(addr, 1, pc); this.push(BigInt(dv.getUint8(addr)), pc); return;
      case 1: this.chk(addr, 1, pc); this.push(BigInt(dv.getInt8(addr)), pc); return;
      case 2: this.chk(addr, 2, pc); this.push(BigInt(dv.getUint16(addr, true)), pc); return;
      case 3: this.chk(addr, 2, pc); this.push(BigInt(dv.getInt16(addr, true)), pc); return;
      case 4: this.chk(addr, 4, pc); this.push(BigInt(dv.getUint32(addr, true)), pc); return;
      case 5: this.chk(addr, 4, pc); this.push(BigInt(dv.getInt32(addr, true)), pc); return;
      case 6: this.chk(addr, 8, pc); this.push(dv.getBigInt64(addr, true), pc); return;
      case 7: this.chk(addr, 4, pc); this.pushF(dv.getFloat32(addr, true), pc); return;
    }
    throw new Fault(FAULT.BAD_OPCODE, pc);
  }
  private stCell(addr: number, w: number, pc: number) {
    const dv = this.rv;
    switch (w) {
      case 0: { const v = this.pop(pc); this.chk(addr, 1, pc); dv.setUint8(addr, Number(BigInt.asUintN(8, v))); return; }
      case 1: { const v = this.pop(pc); this.chk(addr, 2, pc); dv.setUint16(addr, Number(BigInt.asUintN(16, v)), true); return; }
      case 2: { const v = this.pop(pc); this.chk(addr, 4, pc); dv.setUint32(addr, Number(BigInt.asUintN(32, v)), true); return; }
      case 3: { const v = this.pop(pc); this.chk(addr, 8, pc); dv.setBigInt64(addr, v, true); return; }
      case 4: { const v = this.popF(pc); this.chk(addr, 4, pc); dv.setFloat32(addr, v, true); return; }
    }
    throw new Fault(FAULT.BAD_OPCODE, pc);
  }

  private exec(entry: number, firstScan: boolean) {
    const code = this.img!.code;
    const cv = new DataView(code.buffer, code.byteOffset, code.byteLength);
    const calls: { pc: number; th: number }[] = [];
    let pc = entry;
    let th = 0;
    this.sp = 0;
    let steps = 0;
    const s64 = (v: bigint) => BigInt.asIntN(64, v);
    for (;;) {
      if (pc < 0 || pc >= code.length) throw new Fault(FAULT.BAD_ADDRESS, pc);
      if (++steps > this.maxSteps) throw new Fault(FAULT.WATCHDOG, pc);
      const at = pc;
      const op = code[pc++];
      const u16 = () => { const v = cv.getUint16(pc, true); pc += 2; return v; };
      const u32 = () => { const v = cv.getUint32(pc, true); pc += 4; return v; };
      // grouped memory ops
      if (op >= 0x10 && op <= 0x1c) {
        const a = u16();
        if (op < 0x18) this.ld(a, op - 0x10, at); else this.stCell(a, op - 0x18, at);
        continue;
      }
      if (op >= 0x20 && op <= 0x2c) {
        const a = th + u16();
        if (op < 0x28) this.ld(a, op - 0x20, at); else this.stCell(a, op - 0x28, at);
        continue;
      }
      if (op >= 0x30 && op <= 0x3c) {
        if (op < 0x38) { const a = Number(this.pop(at)); this.ld(a, op - 0x30, at); }
        else {
          // value on top, address below
          const isF = op === 0x3c;
          const v = isF ? this.popF(at) : this.pop(at);
          const a = Number(this.pop(at));
          if (isF) this.pushF(v as number, at); else this.push(v as bigint, at);
          this.stCell(a, op - 0x38, at);
        }
        continue;
      }
      switch (op) {
        case 0x00: break; // NOP
        case 0x01: return; // HALT
        case 0x02: this.push(BigInt(cv.getInt8(pc)), at); pc += 1; break;
        case 0x03: this.push(BigInt(cv.getInt16(pc, true)), at); pc += 2; break;
        case 0x04: this.push(BigInt(cv.getInt32(pc, true)), at); pc += 4; break;
        case 0x05: this.push(cv.getBigInt64(pc, true), at); pc += 8; break;
        case 0x06: this.pushF(cv.getFloat32(pc, true), at); pc += 4; break;
        case 0x07: this.pushF(cv.getFloat64(pc, true), at); pc += 8; break;
        case 0x08: this.pop(at); break;
        case 0x09: { const a = this.pop(at); this.push(a, at); this.push(a, at); break; }
        case 0x0a: { const b = this.pop(at), a = this.pop(at); this.push(b, at); this.push(a, at); break; }
        case 0x0b: { const b = this.pop(at), a = this.pop(at); this.push(a, at); this.push(b, at); this.push(a, at); break; }
        case 0x0c: { const a = u16(); const bit = code[pc++]; this.chk(a, 1, at); this.push(BigInt((this.ram[a] >> bit) & 1), at); break; }
        case 0x0d: { const a = u16(); const bit = code[pc++]; const v = this.pop(at); this.chk(a, 1, at); this.ram[a] = v ? this.ram[a] | (1 << bit) : this.ram[a] & ~(1 << bit); break; }
        case 0x0e: this.push(BigInt(th + u16()), at); break;
        case 0x0f: {
          const size = u16(); const lo = cv.getInt32(pc, true); pc += 4; const count = u32();
          const idx = this.pop(at); const base = this.pop(at);
          const rel = idx - BigInt(lo);
          if (rel < 0n || rel >= BigInt(count)) throw new Fault(FAULT.BOUNDS, at);
          this.push(base + rel * BigInt(size), at);
          break;
        }
        case 0x1d: { const n = u16(); const src = Number(this.pop(at)), dst = Number(this.pop(at)); this.chk(src, n, at); this.chk(dst, n, at); this.ram.copyWithin(dst, src, src + n); break; }
        case 0x1e: { const bit = Number(this.pop(at)), a = Number(this.pop(at)); this.chk(a, 1, at); this.push(BigInt((this.ram[a] >> bit) & 1), at); break; }
        case 0x1f: { const v = this.pop(at), bit = Number(this.pop(at)), a = Number(this.pop(at)); this.chk(a, 1, at); this.ram[a] = v ? this.ram[a] | (1 << bit) : this.ram[a] & ~(1 << bit); break; }
        // integer
        case 0x40: { const b = this.pop(at), a = this.pop(at); this.push(s64(a + b), at); break; }
        case 0x41: { const b = this.pop(at), a = this.pop(at); this.push(s64(a - b), at); break; }
        case 0x42: { const b = this.pop(at), a = this.pop(at); this.push(s64(a * b), at); break; }
        case 0x43: { const b = this.pop(at), a = this.pop(at); if (b === 0n) throw new Fault(FAULT.DIV0, at); this.push(s64(a / b), at); break; }
        case 0x44: { const b = this.pop(at), a = this.pop(at); if (b === 0n) throw new Fault(FAULT.DIV0, at); this.push(a % b, at); break; }
        case 0x45: this.push(s64(-this.pop(at)), at); break;
        case 0x46: { const b = BigInt.asUintN(64, this.pop(at)), a = BigInt.asUintN(64, this.pop(at)); if (b === 0n) throw new Fault(FAULT.DIV0, at); this.push(s64(a / b), at); break; }
        case 0x47: { const b = BigInt.asUintN(64, this.pop(at)), a = BigInt.asUintN(64, this.pop(at)); if (b === 0n) throw new Fault(FAULT.DIV0, at); this.push(s64(a % b), at); break; }
        case 0x48: { const a = this.pop(at); this.push(s64(a < 0n ? -a : a), at); break; }
        case 0x49: { const b = this.pop(at), a = this.pop(at); this.push(a < b ? a : b, at); break; }
        case 0x4a: { const b = this.pop(at), a = this.pop(at); this.push(a > b ? a : b, at); break; }
        // compare
        case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: {
          const b = this.pop(at), a = this.pop(at);
          const r = [a === b, a !== b, a < b, a <= b, a > b, a >= b][op - 0x50];
          this.push(r ? 1n : 0n, at); break;
        }
        case 0x56: case 0x57: case 0x58: case 0x59: {
          const b = BigInt.asUintN(64, this.pop(at)), a = BigInt.asUintN(64, this.pop(at));
          const r = [a < b, a <= b, a > b, a >= b][op - 0x56];
          this.push(r ? 1n : 0n, at); break;
        }
        // bitwise
        case 0x60: { const b = this.pop(at), a = this.pop(at); this.push(a & b, at); break; }
        case 0x61: { const b = this.pop(at), a = this.pop(at); this.push(a | b, at); break; }
        case 0x62: { const b = this.pop(at), a = this.pop(at); this.push(a ^ b, at); break; }
        case 0x63: this.push(~this.pop(at), at); break;
        case 0x64: this.push(this.pop(at) === 0n ? 1n : 0n, at); break;
        case 0x65: { const n = this.pop(at), a = this.pop(at); this.push(n < 0n || n >= 64n ? 0n : s64(a << n), at); break; }
        case 0x66: { const n = this.pop(at), a = this.pop(at); this.push(n < 0n || n >= 64n ? 0n : s64(BigInt.asUintN(64, a) >> n), at); break; }
        case 0x67: { const n = this.pop(at), a = this.pop(at); this.push(n < 0n || n >= 64n ? (a < 0n ? -1n : 0n) : a >> n, at); break; }
        case 0x68: case 0x69: {
          const w = BigInt(code[pc++]);
          const n0 = this.pop(at), a = BigInt.asUintN(Number(w), this.pop(at));
          let n = ((n0 % w) + w) % w;
          if (op === 0x69) n = (w - n) % w;
          const r = BigInt.asUintN(Number(w), (a << n) | (a >> (w - n)));
          this.push(s64(r), at); break;
        }
        case 0x6a: this.push(this.pop(at) !== 0n ? 1n : 0n, at); break;
        case 0x70: this.push(BigInt.asIntN(8, this.pop(at)), at); break;
        case 0x71: this.push(BigInt.asIntN(16, this.pop(at)), at); break;
        case 0x72: this.push(BigInt.asIntN(32, this.pop(at)), at); break;
        case 0x73: this.push(BigInt.asUintN(8, this.pop(at)), at); break;
        case 0x74: this.push(BigInt.asUintN(16, this.pop(at)), at); break;
        case 0x75: this.push(BigInt.asUintN(32, this.pop(at)), at); break;
        // float
        case 0x80: { const b = this.popF(at), a = this.popF(at); this.pushF(a + b, at); break; }
        case 0x81: { const b = this.popF(at), a = this.popF(at); this.pushF(a - b, at); break; }
        case 0x82: { const b = this.popF(at), a = this.popF(at); this.pushF(a * b, at); break; }
        case 0x83: { const b = this.popF(at), a = this.popF(at); this.pushF(a / b, at); break; }
        case 0x84: this.pushF(-this.popF(at), at); break;
        case 0x85: this.pushF(Math.abs(this.popF(at)), at); break;
        case 0x86: case 0x87: case 0x88: case 0x89: case 0x8a: case 0x8b: {
          const b = this.popF(at), a = this.popF(at);
          const r = [a === b, a !== b, a < b, a <= b, a > b, a >= b][op - 0x86];
          this.push(r ? 1n : 0n, at); break;
        }
        case 0x8c: this.pushF(Number(this.pop(at)), at); break;
        case 0x8d: this.pushF(Number(BigInt.asUintN(64, this.pop(at))), at); break;
        case 0x8e: case 0x8f: {
          const f = this.popF(at);
          let r: bigint;
          if (Number.isNaN(f)) r = 0n;
          else if (f >= 9.223372036854776e18) r = 0x7fffffffffffffffn;
          else if (f <= -9.223372036854776e18) r = -0x8000000000000000n;
          else r = BigInt(op === 0x8e ? Math.sign(f) * Math.round(Math.abs(f)) : Math.trunc(f));
          this.push(r, at); break;
        }
        case 0x90: { const b = this.popF(at), a = this.popF(at); this.pushF(Math.min(a, b), at); break; }
        case 0x91: { const b = this.popF(at), a = this.popF(at); this.pushF(Math.max(a, b), at); break; }
        case 0x92: this.pushF(Math.fround(this.popF(at)), at); break;
        // control
        case 0xa0: pc = u32(); break;
        case 0xa1: { const t = u32(); if (this.pop(at) === 0n) pc = t; break; }
        case 0xa2: { const t = u32(); if (this.pop(at) !== 0n) pc = t; break; }
        case 0xa3: case 0xa4: case 0xa5: case 0xa7: {
          const target = u32();
          let nth = th;
          if (op === 0xa4) nth = u16();
          else if (op === 0xa5) nth = th + u16();
          else if (op === 0xa7) nth = Number(this.pop(at));
          if (calls.length >= CALL_DEPTH) throw new Fault(FAULT.CALL_DEPTH, at);
          calls.push({ pc, th });
          th = nth; pc = target;
          break;
        }
        case 0xa6: {
          const f = calls.pop();
          if (!f) return; // RET from top level ends the task as HALT would
          pc = f.pc; th = f.th; break;
        }
        case 0xb0: this.sys(code[pc++], at, firstScan); break;
        case 0xb1: { const id = code[pc++]; const inst = Number(this.pop(at)); this.nfb(id, inst, at); break; }
        default:
          throw new Fault(OP_BY_CODE.has(op) ? FAULT.BAD_OPCODE : FAULT.BAD_OPCODE, at);
      }
    }
  }

  private sys(id: number, at: number, firstScan: boolean) {
    const f1 = (fn: (x: number) => number) => this.pushF(fn(this.popF(at)), at);
    switch (id) {
      case SYSID.TIME_MS: this.push(this.nowUs() / 1000n, at); return;
      case SYSID.TIME_US: this.push(this.nowUs(), at); return;
      case SYSID.CYCLE_US: this.push(BigInt(this.tasks[this.curTask]?.lastUs ?? 0), at); return;
      case SYSID.RTC_UNIX: this.push(this.rtcUnix(), at); return;
      case SYSID.FIRST_SCAN: this.push(firstScan ? 1n : 0n, at); return;
      case SYSID.TASK_INDEX: this.push(BigInt(this.curTask), at); return;
      case SYSID.SQRT: return f1(Math.sqrt);
      case SYSID.SIN: return f1(Math.sin);
      case SYSID.COS: return f1(Math.cos);
      case SYSID.TAN: return f1(Math.tan);
      case SYSID.ASIN: return f1(Math.asin);
      case SYSID.ACOS: return f1(Math.acos);
      case SYSID.ATAN: return f1(Math.atan);
      case SYSID.EXP: return f1(Math.exp);
      case SYSID.LN: return f1(Math.log);
      case SYSID.LOG: return f1(Math.log10);
      case SYSID.EXPT: { const b = this.popF(at), a = this.popF(at); this.pushF(Math.pow(a, b), at); return; }
      case SYSID.TRACE_I: this.trace.push(String(this.pop(at))); return;
      case SYSID.TRACE_F: this.trace.push(String(this.popF(at))); return;
      case SYSID.SOE_LOG: { const v = this.pop(at), ev = this.pop(at); this.onEvent?.(Number(BigInt.asUintN(16, ev)), Number(BigInt.asUintN(16, v))); return; }
    }
    if (id >= 0x40 && id <= 0x4e) return this.strSys(id, at);
    throw new Fault(FAULT.BAD_SYS, at);
  }

  private nfb(id: number, inst: number, at: number) {
    const o = this.nfbOffsets.get(id);
    if (!o) throw new Fault(FAULT.BAD_SYS, at);
    const info = NFB.find((n) => n.id === id)!;
    this.chk(inst, 8, at);
    const r = this.ram, dv = this.rv;
    const b = (k: string) => r[inst + o[k]] !== 0;
    const setB = (k: string, v: boolean) => { r[inst + o[k]] = v ? 1 : 0; };
    const i32 = (k: string) => dv.getInt32(inst + o[k], true);
    const setI32 = (k: string, v: number) => dv.setInt32(inst + o[k], v, true);
    const i16 = (k: string) => dv.getInt16(inst + o[k], true);
    const setI16 = (k: string, v: number) => dv.setInt16(inst + o[k], v, true);
    const now = this.nowUs();
    const elapsedMs = () => Number((now - dv.getBigInt64(inst + o._start, true)) / 1000n);
    const startT = () => { dv.setBigInt64(inst + o._start, now, true); setB('_run', true); };
    switch (info.name) {
      case 'TON': {
        if (!b('IN')) { setB('Q', false); setI32('ET', 0); setB('_run', false); return; }
        if (!b('_run')) startT();
        const pt = i32('PT'); const et = elapsedMs();
        if (et >= pt) { setB('Q', true); setI32('ET', pt); } else { setB('Q', false); setI32('ET', et); }
        return;
      }
      case 'TOF': {
        if (b('IN')) { setB('Q', true); setI32('ET', 0); setB('_run', false); return; }
        if (!b('Q')) return;
        if (!b('_run')) startT();
        const pt = i32('PT'); const et = elapsedMs();
        if (et >= pt) { setB('Q', false); setI32('ET', pt); setB('_run', false); } else setI32('ET', et);
        return;
      }
      case 'TP': {
        const inp = b('IN');
        if (!b('_run')) {
          if (inp && !b('_prev')) { startT(); setB('Q', true); setI32('ET', 0); }
          else if (!inp) setI32('ET', 0);
        }
        if (b('_run')) {
          const pt = i32('PT'); const et = elapsedMs();
          if (et >= pt) { setB('Q', false); setI32('ET', pt); setB('_run', false); } else setI32('ET', et);
        }
        setB('_prev', inp);
        return;
      }
      case 'R_TRIG': { const c = b('CLK'); setB('Q', c && !b('_m')); setB('_m', c); return; }
      case 'F_TRIG': { const c = b('CLK'); setB('Q', !c && b('_m')); setB('_m', c); return; }
      case 'SR': setB('Q1', b('S1') || (!b('R') && b('Q1'))); return;
      case 'RS': setB('Q1', !b('R1') && (b('S') || b('Q1'))); return;
      case 'CTU': {
        const cu = b('CU');
        if (b('R')) setI16('CV', 0);
        else if (cu && !b('_m') && i16('CV') < 32767) setI16('CV', i16('CV') + 1);
        setB('Q', i16('CV') >= i16('PV')); setB('_m', cu); return;
      }
      case 'CTD': {
        const cd = b('CD');
        if (b('LD')) setI16('CV', i16('PV'));
        else if (cd && !b('_m') && i16('CV') > -32768) setI16('CV', i16('CV') - 1);
        setB('Q', i16('CV') <= 0); setB('_m', cd); return;
      }
      case 'CTUD': {
        const cu = b('CU'), cd = b('CD');
        const eu = cu && !b('_mu'), ed = cd && !b('_md');
        if (b('R')) setI16('CV', 0);
        else if (b('LD')) setI16('CV', i16('PV'));
        else if (!(eu && ed)) {
          if (eu && i16('CV') < 32767) setI16('CV', i16('CV') + 1);
          else if (ed && i16('CV') > -32768) setI16('CV', i16('CV') - 1);
        }
        setB('QU', i16('CV') >= i16('PV')); setB('QD', i16('CV') <= 0);
        setB('_mu', cu); setB('_md', cd); return;
      }
    }
  }

  // ---------------------------------------------------------------- helpers for the IDE
  readVar(v: { type: string; addr: number; bit: number | null }): number | bigint | boolean | string {
    const dv = this.rv;
    if (v.bit !== null) return ((this.ram[v.addr] >> v.bit) & 1) === 1;
    switch (v.type) {
      case 'STRING': return decodeStr(this.ram, v.addr);
      case 'BOOL': return this.ram[v.addr] !== 0;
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
  writeVar(v: { type: string; addr: number; bit: number | null }, val: number | bigint | boolean | string) {
    const dv = this.rv;
    if (v.bit !== null) { this.ram[v.addr] = val ? this.ram[v.addr] | (1 << v.bit) : this.ram[v.addr] & ~(1 << v.bit); return; }
    if (v.type === 'STRING') { this.ram.set(encodeStr(this.ram[v.addr], String(val)), v.addr + 1); return; }
    if (typeof val === 'string') val = Number(val);
    const n = typeof val === 'boolean' ? (val ? 1 : 0) : val;
    switch (v.type) {
      case 'BOOL': this.ram[v.addr] = n ? 1 : 0; return;
      case 'SINT': case 'USINT': case 'BYTE': dv.setUint8(v.addr, Number(BigInt.asUintN(8, BigInt(Math.trunc(Number(n)))))); return;
      case 'INT': case 'UINT': case 'WORD': dv.setUint16(v.addr, Number(BigInt.asUintN(16, BigInt(Math.trunc(Number(n))))), true); return;
      case 'DINT': case 'TIME': case 'UDINT': case 'DWORD': dv.setUint32(v.addr, Number(BigInt.asUintN(32, BigInt(Math.trunc(Number(n))))), true); return;
      case 'LINT': case 'ULINT': case 'LWORD': dv.setBigInt64(v.addr, BigInt.asIntN(64, BigInt(typeof n === 'bigint' ? n : Math.trunc(n))), true); return;
      case 'REAL': dv.setFloat32(v.addr, Number(n), true); return;
      case 'LREAL': dv.setFloat64(v.addr, Number(n), true); return;
    }
  }
}


/** %g-like formatting with ties rounded away from zero on the exact value (the firmware does the same). */
export function fmtReal(v: number, prec: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (!Number.isFinite(v)) return v < 0 ? '-INF' : 'INF';
  if (v === 0) return '0';
  // exact decimal digits of |v|
  const x = Math.abs(v);
  const exp = x.toExponential(40);  // JS gives up to 100 digits, exact for the leading ones
  const [mant, e] = exp.split('e');
  const d = mant.replace('.', '');
  let ex = parseInt(e, 10);
  const m = d.slice(0, prec).split('');
  if (d[prec] >= '5') {
    let i = prec - 1;
    for (; i >= 0; i--) { if (m[i] === '9') m[i] = '0'; else { m[i] = String.fromCharCode(m[i].charCodeAt(0) + 1); break; } }
    if (i < 0) { m.unshift('1'); m.pop(); ex++; }
  }
  let k = prec;
  while (k > 1 && m[k - 1] === '0') k--;
  let s = v < 0 ? '-' : '';
  if (ex < -4 || ex >= prec) {
    s += m[0];
    if (k > 1) s += '.' + m.slice(1, k).join('');
    s += 'e' + (ex < 0 ? '-' : '+') + String(Math.abs(ex)).padStart(2, '0');
  } else if (ex >= 0) {
    for (let i = 0; i <= ex; i++) s += i < k ? m[i] : '0';
    if (k > ex + 1) s += '.' + m.slice(ex + 1, k).join('');
  } else {
    s += '0.' + '0'.repeat(-ex - 1) + m.slice(0, k).join('');
  }
  return s;
}

/** STRING variable in RAM ([cap][len][chars]) as text (Latin-1). */
export function decodeStr(ram: Uint8Array, addr: number): string {
  const cap = ram[addr] ?? 0, len = Math.min(ram[addr + 1] ?? 0, cap);
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(ram[addr + 2 + i]);
  return s;
}
/** Bytes to write a STRING variable (cap kept, text truncated). */
export function encodeStr(cap: number, text: string): Uint8Array {
  const n = Math.min(text.length, cap);
  const b = new Uint8Array(n + 1);
  b[0] = n;
  for (let i = 0; i < n; i++) b[1 + i] = text.charCodeAt(i) & 0xff;
  return b;
}

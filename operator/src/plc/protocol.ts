// SPLC download/online protocol v1 (docs/spec/protocol.md): framing, client, and a simulated device.
import { crc32, parseImage } from './image';
import { VM } from './vm';
import { hmacSha256, sha256 } from './sha256';

export const CMD = {
  HELLO: 0x01, STATUS: 0x02, DIAG: 0x03, AUTH_CHALLENGE: 0x04, AUTH_RESPONSE: 0x05,
  STOP: 0x10, START: 0x11, RESET_FAULT: 0x12, REBOOT: 0x13,
  DL_BEGIN: 0x20, DL_DATA: 0x21, DL_END: 0x22, UL_BEGIN: 0x23, UL_DATA: 0x24,
  READ_MEM: 0x30, WRITE_MEM: 0x31, READ_MULTI: 0x32,
  FORCE_SET: 0x38, FORCE_CLEAR: 0x39, FORCE_LIST: 0x3a,
  WIFI_SET: 0x40, WIFI_STATUS: 0x41, PASSWORD_SET: 0x42, RTC_GET: 0x48, RTC_SET: 0x49, LOG_READ: 0x50,
} as const;
export const STATUS = { OK: 0, UNKNOWN_CMD: 1, BAD_ARG: 2, BAD_STATE: 3, CRC_MISMATCH: 4, TOO_BIG: 5, FLASH_ERROR: 6, BUSY: 7, BAD_IMAGE: 8, NOT_AUTHORIZED: 9 } as const;
/** Download/upload kinds (protocol.md 4.4). */
export const KIND = { PROGRAM: 0, ARCHIVE: 1, CONFIG: 2, HISTORY: 3, FIRMWARE: 4 } as const;
/** HELLO capability bits (v1.2). */
export const CAP = { AUTH: 1, HISTORY: 2, OTA: 4, MAPC: 8, SNTP: 16, FAILSAFE: 32, MB_ALLOW: 64, MQTT: 128, SOE: 256, STRING: 512, CODE_FLASH: 1024 } as const;
/** One download record kept on the device (kind 3). */
export interface HistoryRecord { version: number; time: string; user: string; comment?: string; build_hash: number; project: string; mode: 'cold' | 'online' }
export const STATUS_NAME: Record<number, string> = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [v, k]));
export const STATE_NAME = ['NO_PROGRAM', 'STOPPED', 'RUNNING', 'FAULTED'] as const;
export const MAX_PAYLOAD = 1024;
export const TCP_PORT = 5020;
export const DISCOVERY_PORT = 5021;

export function crc16(data: Uint8Array): number {
  let crc = 0xffff;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export interface Frame { seq: number; cmd: number; payload: Uint8Array }

export function encodeFrame(f: Frame): Uint8Array {
  if (f.payload.length > MAX_PAYLOAD) throw new Error('payload too large');
  const out = new Uint8Array(8 + f.payload.length);
  out[0] = 0xa5; out[1] = 0x5a;
  out[2] = f.payload.length & 0xff; out[3] = f.payload.length >> 8;
  out[4] = f.seq & 0xff; out[5] = f.cmd;
  out.set(f.payload, 6);
  const c = crc16(out.subarray(2, 6 + f.payload.length));
  out[6 + f.payload.length] = c & 0xff; out[7 + f.payload.length] = c >> 8;
  return out;
}

/** Incremental decoder: feed bytes, get complete frames; resynchronises on A5 5A. */
export class FrameDecoder {
  private buf = new Uint8Array(0);
  push(data: Uint8Array): Frame[] {
    const nb = new Uint8Array(this.buf.length + data.length);
    nb.set(this.buf); nb.set(data, this.buf.length);
    this.buf = nb;
    const frames: Frame[] = [];
    for (;;) {
      let i = 0;
      while (i + 1 < this.buf.length && !(this.buf[i] === 0xa5 && this.buf[i + 1] === 0x5a)) i++;
      if (i > 0) this.buf = this.buf.slice(i);
      if (this.buf.length < 8) break;
      const len = this.buf[2] | (this.buf[3] << 8);
      if (len > MAX_PAYLOAD) { this.buf = this.buf.slice(2); continue; }
      if (this.buf.length < 8 + len) break;
      const c = crc16(this.buf.subarray(2, 6 + len));
      const got = this.buf[6 + len] | (this.buf[7 + len] << 8);
      if (c === got) frames.push({ seq: this.buf[4], cmd: this.buf[5], payload: this.buf.slice(6, 6 + len) });
      this.buf = c === got ? this.buf.slice(8 + len) : this.buf.slice(2);
    }
    return frames;
  }
}

// ---------------------------------------------------------------- payload helpers
export class W {
  private a: number[] = [];
  u8(v: number) { this.a.push(v & 0xff); return this; }
  i8(v: number) { return this.u8(v); }
  u16(v: number) { this.a.push(v & 0xff, (v >> 8) & 0xff); return this; }
  u32(v: number) { this.a.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff); return this; }
  i64(v: bigint) { const d = new DataView(new ArrayBuffer(8)); d.setBigInt64(0, v, true); for (let i = 0; i < 8; i++) this.a.push(d.getUint8(i)); return this; }
  bytes(b: Uint8Array | number[]) { for (const x of b) this.a.push(x); return this; }
  str(s: string) { const b = new TextEncoder().encode(s).slice(0, 255); this.u8(b.length); return this.bytes(b); }
  done() { return Uint8Array.from(this.a); }
}
export class R {
  private o = 0;
  private dv: DataView;
  constructor(private b: Uint8Array) { this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  get left() { return this.b.length - this.o; }
  u8() { return this.dv.getUint8(this.o++); }
  i8() { return this.dv.getInt8(this.o++); }
  u16() { const v = this.dv.getUint16(this.o, true); this.o += 2; return v; }
  u32() { const v = this.dv.getUint32(this.o, true); this.o += 4; return v; }
  i64() { const v = this.dv.getBigInt64(this.o, true); this.o += 8; return v; }
  bytes(n: number) { const v = this.b.slice(this.o, this.o + n); this.o += n; return v; }
  rest() { return this.bytes(this.left); }
  str() { const n = this.u8(); return new TextDecoder().decode(this.bytes(n)); }
}

// ---------------------------------------------------------------- transport + client
export interface Transport {
  write(data: Uint8Array): void | Promise<void>;
  onData(cb: (data: Uint8Array) => void): void;
  close?(): void | Promise<void>;
}

export class ProtocolError extends Error { constructor(msg: string, public status?: number) { super(msg); } }

export interface DeviceInfo { protoVer: number; maxPayload: number; maxCode: number; maxData: number; maxRetain: number; maxArchive: number; fwVersion: string; deviceName: string; mac: string; caps: number }
export interface DeviceStatus {
  state: typeof STATE_NAME[number]; faultCode: number; faultTask: number; faultPc: number;
  projectId: Uint8Array; buildHash: number; layoutHash: number; uptimeMs: number;
  tasks: { cycles: number; lastUs: number; maxUs: number; overruns: number }[];
}

export const HW_BITS = ['AW9523 I/O expander', 'PI4IOE5V6408 I/O expander', 'INA226 power monitor', 'LM75B temperature', 'RX8130CE RTC', 'LCD', 'microSD card (not used by firmware 0.2)'] as const;
export const RESET_REASON = ['unknown', 'power-on', 'external pin', 'software restart', 'exception/panic', 'interrupt watchdog', 'task watchdog', 'other watchdog', 'deep sleep', 'brownout', 'SDIO'];
export const CAN_STATE = ['off', 'error active', 'error passive', 'bus off'] as const;
export interface DeviceDiag {
  freeHeap: number; minFreeHeap: number; cpuLoad: number; chipTemp: number; resetReason: number; uptimeMs: number; hwOk: number; wifiRssi: number;
  rtu: { rx: number; tx: number; err: number };
  tcp: { clients: number; req: number; err: number };
  can: { state: number; rx: number; tx: number; err: number };
  poll: { ok: number; err: number; lastExc: number }[];
}
export function encodeDiag(d: DeviceDiag): Uint8Array {
  const w = new W().u32(d.freeHeap).u32(d.minFreeHeap).u8(d.cpuLoad).u16(Math.round(d.chipTemp * 10) & 0xffff).u8(d.resetReason).u32(d.uptimeMs).u8(d.hwOk).i8(d.wifiRssi)
    .u32(d.rtu.rx).u32(d.rtu.tx).u32(d.rtu.err).u8(d.tcp.clients).u32(d.tcp.req).u32(d.tcp.err)
    .u8(d.can.state).u32(d.can.rx).u32(d.can.tx).u32(d.can.err).u8(d.poll.length);
  for (const p of d.poll) w.u32(p.ok).u32(p.err).u8(p.lastExc);
  return w.done();
}
export function decodeDiag(b: Uint8Array): DeviceDiag {
  const r = new R(b);
  const d: DeviceDiag = {
    freeHeap: r.u32(), minFreeHeap: r.u32(), cpuLoad: r.u8(), chipTemp: ((r.u16() << 16) >> 16) / 10, resetReason: r.u8(), uptimeMs: r.u32(), hwOk: r.u8(), wifiRssi: r.i8(),
    rtu: { rx: r.u32(), tx: r.u32(), err: r.u32() }, tcp: { clients: r.u8(), req: r.u32(), err: r.u32() },
    can: { state: r.u8(), rx: r.u32(), tx: r.u32(), err: r.u32() }, poll: [],
  };
  const n = r.u8();
  for (let i = 0; i < n; i++) d.poll.push({ ok: r.u32(), err: r.u32(), lastExc: r.u8() });
  return d;
}

export class PlcClient {
  private dec = new FrameDecoder();
  private seq = 0;
  private pending = new Map<number, { cmd: number; resolve: (f: Frame) => void }>();
  timeoutMs = 1000;
  retries = 3;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private t: Transport) {
    t.onData((d) => {
      for (const f of this.dec.push(d)) {
        const p = this.pending.get(f.seq);
        if (p && (f.cmd & 0x7f) === p.cmd && f.cmd & 0x80) { this.pending.delete(f.seq); p.resolve(f); }
      }
    });
  }

  /** Send one command and wait for its response payload (status byte stripped). Commands are serialised. */
  request(cmd: number, payload: Uint8Array = new Uint8Array(0)): Promise<Uint8Array> {
    const run = async () => {
      const seq = (this.seq = (this.seq + 1) & 0xff);
      for (let attempt = 0; attempt <= this.retries; attempt++) {
        const resp = await new Promise<Frame | null>((resolve) => {
          const timer = setTimeout(() => { this.pending.delete(seq); resolve(null); }, this.timeoutMs);
          this.pending.set(seq, { cmd, resolve: (f) => { clearTimeout(timer); resolve(f); } });
          Promise.resolve(this.t.write(encodeFrame({ seq, cmd, payload }))).catch(() => resolve(null));
        });
        if (!resp) continue;
        const status = resp.payload[0];
        if (status !== STATUS.OK) throw new ProtocolError(`device answered ${STATUS_NAME[status] ?? status} to command 0x${cmd.toString(16)}`, status);
        return resp.payload.slice(1);
      }
      throw new ProtocolError(`no answer to command 0x${cmd.toString(16)} (timeout)`);
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  async hello(): Promise<DeviceInfo> {
    const r = new R(await this.request(CMD.HELLO));
    return {
      protoVer: r.u16(), maxPayload: r.u16(), maxCode: r.u32(), maxData: r.u32(), maxRetain: r.u32(), maxArchive: r.u32(),
      fwVersion: r.str(), deviceName: r.str(), mac: [...r.bytes(6)].map((x) => x.toString(16).padStart(2, '0')).join(':'),
      caps: r.left >= 4 ? r.u32() : 0,
    };
  }
  async status(): Promise<DeviceStatus> {
    const r = new R(await this.request(CMD.STATUS));
    const st: DeviceStatus = {
      state: STATE_NAME[r.u8()] ?? 'NO_PROGRAM', faultCode: r.u8(), faultTask: r.u8(), faultPc: r.u32(),
      projectId: r.bytes(16), buildHash: r.u32(), layoutHash: r.u32(), uptimeMs: r.u32(), tasks: [],
    };
    const n = r.u8();
    for (let i = 0; i < n; i++) st.tasks.push({ cycles: r.u32(), lastUs: r.u32(), maxUs: r.u32(), overruns: r.u16() });
    return st;
  }
  async diag(): Promise<DeviceDiag> { return decodeDiag(await this.request(CMD.DIAG)); }
  stop() { return this.request(CMD.STOP); }
  start(cold: boolean) { return this.request(CMD.START, new W().u8(cold ? 1 : 0).done()); }
  resetFault() { return this.request(CMD.RESET_FAULT); }

  /** Download an image (kind 0), project archive (kind 1) or device configuration (kind 2). activate: 0 store, 1 online change, 2 cold start. */
  async download(kind: 0 | 1 | 2 | 3 | 4, data: Uint8Array, activate: 0 | 1 | 2, progress?: (done: number, total: number) => void): Promise<number> {
    await this.request(CMD.DL_BEGIN, new W().u8(kind).u32(data.length).u32(crc32(data)).done());
    const chunk = MAX_PAYLOAD - 4;
    for (let off = 0; off < data.length; off += chunk) {
      await this.request(CMD.DL_DATA, new W().u32(off).bytes(data.subarray(off, off + chunk)).done());
      progress?.(Math.min(off + chunk, data.length), data.length);
    }
    const r = await this.request(CMD.DL_END, new W().u8(activate).done());
    return r[0];
  }
  // ---- v1.2: download password, download history, firmware update
  /** Log in on this connection. Returns 'open' (no password set or trusted link), 'ok', or throws NOT_AUTHORIZED. */
  async authenticate(password: () => Promise<string | null>): Promise<'open' | 'ok' | 'cancelled'> {
    const r = new R(await this.request(CMD.AUTH_CHALLENGE));
    const required = r.u8() === 1, authorized = r.u8() === 1, nonce = r.bytes(16);
    if (!required || authorized) return 'open';
    const pw = await password();
    if (pw === null) return 'cancelled';
    const msg = new Uint8Array(25); msg.set(nonce); msg.set(new TextEncoder().encode('SPLC-AUTH'), 16);
    await this.request(CMD.AUTH_RESPONSE, hmacSha256(sha256(pw), msg));
    return 'ok';
  }
  /** Set (or with null remove) the device's download password. Needs an authorized session. */
  setPassword(pw: string | null) {
    return this.request(CMD.PASSWORD_SET, pw === null ? new W().u8(0).done() : new W().u8(32).bytes(sha256(pw)).done());
  }
  async history(): Promise<HistoryRecord[]> {
    const b = await this.upload(KIND.HISTORY as 3);
    if (!b) return [];
    try { return JSON.parse(new TextDecoder().decode(b)) as HistoryRecord[]; } catch { return []; }
  }
  addHistory(rec: HistoryRecord) { return this.download(KIND.HISTORY as 3, new TextEncoder().encode(JSON.stringify(rec)), 0); }
  /** Firmware update: writes the app image into the inactive OTA slot; reboot = restart into it. */
  updateFirmware(image: Uint8Array, reboot: boolean, progress?: (done: number, total: number) => void) {
    return this.download(KIND.FIRMWARE as 4, image, reboot ? 1 : 0, progress);
  }

  async upload(kind: 0 | 1 | 2 | 3): Promise<Uint8Array | null> {
    const r = new R(await this.request(CMD.UL_BEGIN, new W().u8(kind).done()));
    const size = r.u32(), crc = r.u32();
    if (!size) return null;
    const out = new Uint8Array(size);
    for (let off = 0; off < size; off += 1000) {
      const part = await this.request(CMD.UL_DATA, new W().u32(off).u16(Math.min(1000, size - off)).done());
      out.set(part, off);
    }
    if (crc32(out) !== crc) throw new ProtocolError('upload CRC mismatch');
    return out;
  }
  readMem(addr: number, len: number) { return this.request(CMD.READ_MEM, new W().u16(addr).u16(len).done()); }
  writeMem(addr: number, bytes: Uint8Array) { return this.request(CMD.WRITE_MEM, new W().u16(addr).bytes(bytes).done()); }
  async readMulti(ranges: { addr: number; len: number }[]): Promise<Uint8Array> {
    const w = new W().u8(ranges.length);
    for (const r of ranges) w.u16(r.addr).u8(r.len);
    return this.request(CMD.READ_MULTI, w.done());
  }
  setForces(entries: { addr: number; mask: number; value: number }[]) {
    const w = new W().u8(entries.length);
    for (const e of entries) w.u16(e.addr).u8(e.mask).u8(e.value);
    return this.request(CMD.FORCE_SET, w.done());
  }
  clearForces(addrs: number[] = []) { const w = new W().u8(addrs.length); for (const a of addrs) w.u16(a); return this.request(CMD.FORCE_CLEAR, w.done()); }
  async listForces() {
    const r = new R(await this.request(CMD.FORCE_LIST));
    const n = r.u8();
    return Array.from({ length: n }, () => ({ addr: r.u16(), mask: r.u8(), value: r.u8() }));
  }
  setWifi(ssid: string, password: string) { return this.request(CMD.WIFI_SET, new W().str(ssid).str(password).done()); }
  async wifiStatus() {
    const r = new R(await this.request(CMD.WIFI_STATUS));
    return { state: ['off', 'connecting', 'connected'][r.u8()] ?? 'off', ip: [...r.bytes(4)].join('.'), rssi: r.i8(), ssid: r.str() };
  }
  async rtcGet() { return new R(await this.request(CMD.RTC_GET)).i64(); }
  rtcSet(unix: bigint) { return this.request(CMD.RTC_SET, new W().i64(unix).done()); }
  async logRead() { return new TextDecoder().decode(await this.request(CMD.LOG_READ)); }
}

// ---------------------------------------------------------------- simulated device (protocol reference for the firmware)
export class SimDevice {
  vm = new VM();
  private dec = new FrameDecoder();
  private out: (d: Uint8Array) => void = () => undefined;
  private dl?: { kind: number; size: number; crc: number; buf: Uint8Array; got: number };
  private stored: (Uint8Array | null)[] = [null, null, null];
  /** Last valid device configuration (kind 2), parsed. */
  config: Record<string, unknown> | null = null;
  diagCounters = { rtu: { rx: 0, tx: 0, err: 0 }, tcp: { clients: 0, req: 0, err: 0 }, can: { state: 0, rx: 0, tx: 0, err: 0 } };
  private pendingWrites: { addr: number; bytes: Uint8Array }[] = [];
  private boot = Date.now();
  wifi = { ssid: '', state: 0 };
  rtcOffset = 0n;
  name = 'StamPLC (simulated)';
  authKey: Uint8Array | null = null;
  private authed = false;
  private nonce: Uint8Array | null = null;
  history: string[] = [];
  firmware: Uint8Array | null = null;
  /** Trusted link (USB): never asks for the password. */
  trusted = false;

  /** Transport pair for a PlcClient talking to this simulated device. */
  transport(): Transport {
    let cb: (d: Uint8Array) => void = () => undefined;
    this.out = (d) => setTimeout(() => cb(d), 0);
    return { write: (d) => { setTimeout(() => this.receive(d), 0); }, onData: (f) => { cb = f; } };
  }

  /** Call at the cycle boundary (from the simulation loop). */
  applyPendingWrites() {
    for (const w of this.pendingWrites) this.vm.ram.set(w.bytes, w.addr);
    this.pendingWrites = [];
  }

  receive(d: Uint8Array) {
    for (const f of this.dec.push(d)) {
      let resp: Uint8Array;
      try { resp = new W().u8(STATUS.OK).bytes(this.handle(f.cmd, new R(f.payload))).done(); }
      catch (e) { resp = new W().u8(typeof (e as { status?: number }).status === 'number' ? (e as { status: number }).status : STATUS.BAD_ARG).done(); }
      this.out(encodeFrame({ seq: f.seq, cmd: f.cmd | 0x80, payload: resp }));
    }
  }

  private fail(status: number): never { throw Object.assign(new Error('fail'), { status }); }

  private handle(cmd: number, r: R): Uint8Array {
    const vm = this.vm;
    const protectedCmds: number[] = [CMD.STOP, CMD.START, CMD.RESET_FAULT, CMD.REBOOT, CMD.DL_BEGIN, CMD.DL_DATA, CMD.DL_END, CMD.WRITE_MEM, CMD.FORCE_SET, CMD.FORCE_CLEAR, CMD.WIFI_SET, CMD.RTC_SET, CMD.PASSWORD_SET];
    if (protectedCmds.includes(cmd) && this.authKey && !this.authed && !this.trusted) this.fail(STATUS.NOT_AUTHORIZED);
    switch (cmd) {
      case CMD.AUTH_CHALLENGE: {
        this.nonce = crypto.getRandomValues(new Uint8Array(16));
        return new W().u8(this.authKey && !this.trusted ? 1 : 0).u8(this.authed || this.trusted || !this.authKey ? 1 : 0).bytes(this.nonce).done();
      }
      case CMD.AUTH_RESPONSE: {
        const mac = r.rest();
        if (!this.authKey) { this.authed = true; return new Uint8Array(0); }
        if (!this.nonce) this.fail(STATUS.BAD_STATE);
        const msg = new Uint8Array(25); msg.set(this.nonce); msg.set(new TextEncoder().encode('SPLC-AUTH'), 16);
        this.nonce = null;
        const want = hmacSha256(this.authKey, msg);
        this.authed = want.every((x, i) => x === mac[i]);
        if (!this.authed) this.fail(STATUS.NOT_AUTHORIZED);
        return new Uint8Array(0);
      }
      case CMD.PASSWORD_SET: { const n = r.u8(); this.authKey = n ? r.bytes(32) : null; return new Uint8Array(0); }
      case CMD.HELLO:
        return new W().u16(1).u16(MAX_PAYLOAD).u32(252 * 1024).u32(0x10000 - 0x100).u32(4096).u32(1024 * 1024).str('sim-0.5.0').str(this.name).bytes([0x02, 0, 0, 0, 0, 1]).u32(0x37f).done();
      case CMD.STATUS: {
        const st = ['NO_PROGRAM', 'STOPPED', 'RUNNING', 'FAULTED'].indexOf(vm.state);
        const w = new W().u8(st).u8(vm.fault.code).u8(vm.fault.task).u32(vm.fault.pc)
          .bytes(vm.img?.projectId ?? new Uint8Array(16)).u32(vm.img?.buildHash ?? 0).u32(vm.img?.layoutHash ?? 0).u32(Date.now() - this.boot)
          .u8(vm.tasks.length);
        for (const t of vm.tasks) w.u32(t.cycles).u32(t.lastUs).u32(t.maxUs).u16(t.overruns);
        return w.done();
      }
      case CMD.DIAG: {
        const poll = Array.isArray(this.config?.poll) ? (this.config!.poll as unknown[]) : [];
        const can = this.config?.can as { enabled?: boolean } | undefined;
        return encodeDiag({
          freeHeap: 182_000, minFreeHeap: 171_500, cpuLoad: vm.state === 'RUNNING' ? 7 : 1, chipTemp: 41.5, resetReason: 1, uptimeMs: Date.now() - this.boot,
          hwOk: 0b0111111, wifiRssi: this.wifi.state === 2 ? -50 : 0,
          rtu: this.diagCounters.rtu, tcp: this.diagCounters.tcp, can: { ...this.diagCounters.can, state: can?.enabled ? 1 : 0 },
          poll: poll.map(() => ({ ok: 0, err: 0, lastExc: 0xff })),
        });
      }
      case CMD.STOP: vm.stop(); return new Uint8Array(0);
      case CMD.START: { const cold = r.u8() === 1; if (!vm.start(cold)) this.fail(STATUS.BAD_STATE); return new Uint8Array(0); }
      case CMD.RESET_FAULT: vm.resetFault(); return new Uint8Array(0);
      case CMD.REBOOT: return new Uint8Array(0);
      case CMD.DL_BEGIN: {
        const kind = r.u8(), size = r.u32(), crc = r.u32();
        if (kind > 4) this.fail(STATUS.BAD_ARG);
        if (kind === 2 && size > 24 * 1024) this.fail(STATUS.TOO_BIG);
        if (kind === 3 && size > 1024) this.fail(STATUS.TOO_BIG);
        if (size > (kind === 0 ? 200 * 1024 : kind === 4 ? 2 * 1024 * 1024 : 1024 * 1024)) this.fail(STATUS.TOO_BIG);
        this.dl = { kind, size, crc, buf: new Uint8Array(size), got: 0 };
        return new Uint8Array(0);
      }
      case CMD.DL_DATA: {
        if (!this.dl) this.fail(STATUS.BAD_STATE);
        const off = r.u32(); const bytes = r.rest();
        if (off + bytes.length > this.dl.size) this.fail(STATUS.BAD_ARG);
        this.dl.buf.set(bytes, off); this.dl.got = Math.max(this.dl.got, off + bytes.length);
        return new Uint8Array(0);
      }
      case CMD.DL_END: {
        const activate = r.u8();
        const dl = this.dl;
        if (!dl) this.fail(STATUS.BAD_STATE);
        this.dl = undefined;
        if (crc32(dl.buf) !== dl.crc) this.fail(STATUS.CRC_MISMATCH);
        if (dl.kind === 1) { this.stored[1] = dl.buf; return new W().u8(0).done(); }
        if (dl.kind === 3) { this.history.push(new TextDecoder().decode(dl.buf)); this.history = this.history.slice(-20); return new W().u8(0).done(); }
        if (dl.kind === 4) { this.firmware = dl.buf; return new W().u8(activate === 1 ? 3 : 0).done(); }
        if (dl.kind === 2) {
          let doc: Record<string, unknown>;
          try { doc = JSON.parse(new TextDecoder().decode(dl.buf)); if (doc.version !== 1) throw new Error('version'); }
          catch (e) { vm.trace.push(`config rejected: ${(e as Error).message}`); this.fail(STATUS.BAD_IMAGE); }
          this.stored[2] = dl.buf; this.config = doc;
          if (vm.img && doc.build_hash !== vm.img.buildHash) vm.trace.push('config build_hash does not match the program; map/poll/can ignored');
          return new W().u8(0).done();
        }
        try { parseImage(dl.buf); } catch { this.fail(STATUS.BAD_IMAGE); }
        this.stored[0] = dl.buf;
        if (activate === 0) return new W().u8(0).done();
        if (activate === 1 && vm.img) {
          const kept = vm.onlineChange(dl.buf);
          return new W().u8(kept ? 1 : 2).done();
        }
        vm.load(dl.buf);
        vm.start(true);
        return new W().u8(2).done();
      }
      case CMD.UL_BEGIN: { const k = r.u8(); this.ulKind = k; const b = k === 3 ? new TextEncoder().encode(`[${this.history.join(',')}]`) : this.stored[k] ?? null; return new W().u32(b?.length ?? 0).u32(b ? crc32(b) : 0).done(); }
      case CMD.UL_DATA: {
        const off = r.u32(), len = r.u16();
        const src = this.lastUl(); // UL_DATA reads from the kind named in the last UL_BEGIN
        return src.slice(off, off + len);
      }
      case CMD.READ_MEM: { const a = r.u16(), n = r.u16(); if (a + n > vm.ram.length) this.fail(STATUS.BAD_ARG); return vm.ram.slice(a, a + n); }
      case CMD.WRITE_MEM: { const a = r.u16(); const b = r.rest(); if (a + b.length > vm.ram.length) this.fail(STATUS.BAD_ARG); this.pendingWrites.push({ addr: a, bytes: b }); return new Uint8Array(0); }
      case CMD.READ_MULTI: {
        const n = r.u8(); const w = new W();
        for (let i = 0; i < n; i++) { const a = r.u16(), l = r.u8(); if (a + l > vm.ram.length) this.fail(STATUS.BAD_ARG); w.bytes(vm.ram.slice(a, a + l)); }
        return w.done();
      }
      case CMD.FORCE_SET: {
        const n = r.u8();
        for (let i = 0; i < n; i++) {
          const e = { addr: r.u16(), mask: r.u8(), value: r.u8() };
          const k = vm.forces.findIndex((f) => f.addr === e.addr);
          if (e.mask === 0) { if (k >= 0) vm.forces.splice(k, 1); continue; }
          if (k >= 0) vm.forces[k] = e; else { if (vm.forces.length >= 64) this.fail(STATUS.TOO_BIG); vm.forces.push(e); }
        }
        return new Uint8Array(0);
      }
      case CMD.FORCE_CLEAR: {
        const n = r.u8();
        if (n === 0) vm.forces = [];
        for (let i = 0; i < n; i++) { const a = r.u16(); vm.forces = vm.forces.filter((f) => f.addr !== a); }
        return new Uint8Array(0);
      }
      case CMD.FORCE_LIST: { const w = new W().u8(vm.forces.length); for (const f of vm.forces) w.u16(f.addr).u8(f.mask).u8(f.value); return w.done(); }
      case CMD.WIFI_SET: { this.wifi.ssid = r.str(); r.str(); this.wifi.state = this.wifi.ssid ? 2 : 0; return new Uint8Array(0); }
      case CMD.WIFI_STATUS: return new W().u8(this.wifi.state).bytes([127, 0, 0, 1]).i8(-50).str(this.wifi.ssid).done();
      case CMD.RTC_GET: return new W().i64(BigInt(Math.floor(Date.now() / 1000)) + this.rtcOffset).done();
      case CMD.RTC_SET: { this.rtcOffset = r.i64() - BigInt(Math.floor(Date.now() / 1000)); return new Uint8Array(0); }
      case CMD.LOG_READ: { const t = vm.trace.join('\n').slice(-1000); vm.trace = []; return new TextEncoder().encode(t); }
    }
    this.fail(STATUS.UNKNOWN_CMD);
  }
  private ulKind = 0;
  private lastUl(): Uint8Array { return this.ulKind === 3 ? new TextEncoder().encode(`[${this.history.join(',')}]`) : this.stored[this.ulKind] ?? new Uint8Array(0); }
  /** A new connection: authorization is per connection. */
  reconnect() { this.authed = false; this.nonce = null; }
}

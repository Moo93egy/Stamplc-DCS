// SPLC program image container (see docs/spec/bytecode.md section 3).

export const HEADER_SIZE = 96;
export const TASK_ENTRY_SIZE = 16;
export const IMAGE_VERSION = 1;
export const DATA_BASE = 0x100;

export interface ImageTask { entry: number; intervalMs: number; priority: number; watchdogMs: number }

let CRC_TABLE: Uint32Array | undefined;
export function crc32(data: Uint8Array, crc = 0): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  crc = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

export interface BuildImageInput {
  code: Uint8Array;
  initData: Uint8Array;
  dataSize: number;
  retainStart: number;
  retainSize: number;
  tasks: ImageTask[];
  projectId?: Uint8Array;
  vars: { path: string; type: string; addr: number; bit: number | null; size: number }[];
  projectName?: string;
}

export function layoutHash(vars: BuildImageInput['vars'], dataSize: number): number {
  const s = JSON.stringify([dataSize, vars.map((v) => [v.path, v.type, v.addr, v.bit])]);
  return crc32(new TextEncoder().encode(s));
}

export function buildImage(inp: BuildImageInput): Uint8Array {
  const debug = new TextEncoder().encode(JSON.stringify({
    project: inp.projectName ?? '', build: new Date().toISOString(),
    vars: inp.vars.map((v) => ({ path: v.path, type: v.type, addr: v.addr, bit: v.bit })),
  }));
  const taskOff = HEADER_SIZE;
  const codeOff = taskOff + inp.tasks.length * TASK_ENTRY_SIZE;
  const initOff = codeOff + inp.code.length;
  const debugOff = initOff + inp.initData.length;
  const total = debugOff + debug.length;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  buf.set([0x53, 0x50, 0x4c, 0x43], 0); // "SPLC"
  dv.setUint16(4, IMAGE_VERSION, true);
  dv.setUint16(6, HEADER_SIZE, true);
  dv.setUint32(8, total, true);
  // crc at 12 later
  if (inp.projectId) buf.set(inp.projectId.slice(0, 16), 16);
  const codeAndInit = new Uint8Array(inp.code.length + inp.initData.length);
  codeAndInit.set(inp.code); codeAndInit.set(inp.initData, inp.code.length);
  dv.setUint32(32, crc32(codeAndInit), true);
  dv.setUint32(36, layoutHash(inp.vars, inp.dataSize), true);
  dv.setUint32(40, codeOff, true);
  dv.setUint32(44, inp.code.length, true);
  dv.setUint32(48, initOff, true);
  dv.setUint32(52, inp.initData.length, true);
  dv.setUint16(56, DATA_BASE, true);
  dv.setUint16(58, inp.dataSize, true);
  dv.setUint16(60, inp.retainStart, true);
  dv.setUint16(62, inp.retainSize, true);
  dv.setUint32(64, taskOff, true);
  dv.setUint16(68, inp.tasks.length, true);
  dv.setUint32(72, debug.length ? debugOff : 0, true);
  dv.setUint32(76, debug.length, true);
  dv.setUint32(80, 0, true);
  inp.tasks.forEach((t, i) => {
    const o = taskOff + i * TASK_ENTRY_SIZE;
    dv.setUint32(o, t.entry, true);
    dv.setUint32(o + 4, Math.max(1, t.intervalMs), true);
    dv.setUint8(o + 8, t.priority);
    dv.setUint32(o + 12, t.watchdogMs, true);
  });
  buf.set(inp.code, codeOff);
  buf.set(inp.initData, initOff);
  buf.set(debug, debugOff);
  dv.setUint32(12, crc32(buf), true);
  return buf;
}

export interface ParsedImage {
  version: number;
  projectId: Uint8Array;
  buildHash: number;
  layoutHash: number;
  crc: number;
  code: Uint8Array;
  init: Uint8Array;
  dataBase: number;
  dataSize: number;
  retainStart: number;
  retainSize: number;
  tasks: ImageTask[];
  debug?: { project: string; build: string; vars: { path: string; type: string; addr: number; bit: number | null }[] };
}

export function parseImage(buf: Uint8Array): ParsedImage {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < HEADER_SIZE || String.fromCharCode(...buf.slice(0, 4)) !== 'SPLC') throw new Error('not an SPLC image');
  const version = dv.getUint16(4, true);
  if (version !== IMAGE_VERSION) throw new Error(`unsupported image version ${version}`);
  const total = dv.getUint32(8, true);
  if (total !== buf.length) throw new Error('image size mismatch');
  const crc = dv.getUint32(12, true);
  const copy = buf.slice();
  new DataView(copy.buffer).setUint32(12, 0, true);
  if (crc32(copy) !== crc) throw new Error('image CRC mismatch');
  const codeOff = dv.getUint32(40, true), codeSize = dv.getUint32(44, true);
  const initOff = dv.getUint32(48, true), initSize = dv.getUint32(52, true);
  const taskOff = dv.getUint32(64, true), taskCount = dv.getUint16(68, true);
  const dbgOff = dv.getUint32(72, true), dbgSize = dv.getUint32(76, true);
  const tasks: ImageTask[] = [];
  for (let i = 0; i < taskCount; i++) {
    const o = taskOff + i * TASK_ENTRY_SIZE;
    tasks.push({ entry: dv.getUint32(o, true), intervalMs: dv.getUint32(o + 4, true), priority: dv.getUint8(o + 8), watchdogMs: dv.getUint32(o + 12, true) });
  }
  let debug: ParsedImage['debug'];
  if (dbgOff && dbgSize) {
    try { debug = JSON.parse(new TextDecoder().decode(buf.slice(dbgOff, dbgOff + dbgSize))); } catch { /* ignore */ }
  }
  return {
    version, projectId: buf.slice(16, 32), buildHash: dv.getUint32(32, true), layoutHash: dv.getUint32(36, true), crc,
    code: buf.slice(codeOff, codeOff + codeSize), init: buf.slice(initOff, initOff + initSize),
    dataBase: dv.getUint16(56, true), dataSize: dv.getUint16(58, true),
    retainStart: dv.getUint16(60, true), retainSize: dv.getUint16(62, true), tasks, debug,
  };
}

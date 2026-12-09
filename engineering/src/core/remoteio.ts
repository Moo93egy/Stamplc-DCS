// Remote I/O: Modbus RTU / TCP I/O modules engineered like I/O cards under the controller.
// The StamPLC has 8 DI and 4 relays on board and no analog I/O, so process I/O comes from Modbus modules.
// A module is expanded at build time into
//   - globals  <M>_IO : ARRAY[0..n-1] OF BOOL|INT   (the module's channels, read or written by the poll list)
//              <M>_ST : WORD                         (poll status: low byte 0 ok / exception / 16#FF timeout,
//                                                     high byte consecutive errors, protocol.md 4.9.5)
//              <M>_OK : BOOL                         (signal quality of the whole module)
//   - one poll list entry per module
//   - program RIO_IN (first program of the fastest task): status -> quality, channels -> tags / objects
//   - program RIO_OUT (last program of that task): tags -> output channels
// A channel is bound to a global tag, or for analog inputs to a DCS_AI object (RAW and BAD_IN), so the
// object shows bad quality and goes to its fail state when the module does not answer.
import type { PollEntry } from './devconfig';
import type { Tag } from './tags';

export type RioKind = 'DI' | 'DO' | 'AI' | 'AO';
export interface RioType {
  id: string; label: string; kind: RioKind; channels: number;
  fc: number;               // read FC for inputs, write FC for outputs
  start: number;            // default first register / coil
  raw?: { lo: number; hi: number; eu: [number, number]; unit: string };   // analog default scaling
  desc: string;
}

/** Generic module types (register layout as most Modbus I/O modules use it; the start address can be changed per module). */
export const RIO_TYPES: RioType[] = [
  { id: 'DI8', label: '8 digital inputs', kind: 'DI', channels: 8, fc: 2, start: 0, desc: 'Discrete inputs 0..7 (FC 02)' },
  { id: 'DI16', label: '16 digital inputs', kind: 'DI', channels: 16, fc: 2, start: 0, desc: 'Discrete inputs 0..15 (FC 02)' },
  { id: 'DO4', label: '4 relay outputs', kind: 'DO', channels: 4, fc: 15, start: 0, desc: 'Coils 0..3 (FC 15)' },
  { id: 'DO8', label: '8 relay outputs', kind: 'DO', channels: 8, fc: 15, start: 0, desc: 'Coils 0..7 (FC 15)' },
  { id: 'AI4-420', label: '4 analog inputs 4-20 mA', kind: 'AI', channels: 4, fc: 4, start: 0, raw: { lo: 4000, hi: 20000, eu: [0, 100], unit: '%' }, desc: 'Input registers 0..3 in µA (FC 04)' },
  { id: 'AI8-010', label: '8 analog inputs 0-10 V', kind: 'AI', channels: 8, fc: 4, start: 0, raw: { lo: 0, hi: 10000, eu: [0, 100], unit: '%' }, desc: 'Input registers 0..7 in mV (FC 04)' },
  { id: 'AI4-12B', label: '4 analog inputs 12 bit', kind: 'AI', channels: 4, fc: 3, start: 0, raw: { lo: 0, hi: 4095, eu: [0, 100], unit: '%' }, desc: 'Holding registers 0..3, 0..4095 (FC 03)' },
  { id: 'RTD4', label: '4 temperature inputs (Pt100)', kind: 'AI', channels: 4, fc: 4, start: 0, raw: { lo: -2000, hi: 8500, eu: [-200, 850], unit: '°C' }, desc: 'Input registers 0..3 in 0.1 °C (FC 04)' },
  { id: 'AO4-010', label: '4 analog outputs 0-10 V', kind: 'AO', channels: 4, fc: 16, start: 0, raw: { lo: 0, hi: 10000, eu: [0, 100], unit: '%' }, desc: 'Holding registers 0..3 in mV (FC 16)' },
  { id: 'AO2-420', label: '2 analog outputs 4-20 mA', kind: 'AO', channels: 2, fc: 16, start: 0, raw: { lo: 4000, hi: 20000, eu: [0, 100], unit: '%' }, desc: 'Holding registers 0..1 in µA (FC 16)' },
];
export const rioType = (id: string) => RIO_TYPES.find((t) => t.id === id);

export interface RioChannel {
  tag?: string;        // global tag (BOOL for DI/DO; INT/REAL for AI/AO, REAL is scaled)
  obj?: string;        // DCS_AI object (AI only): RAW and BAD_IN are written
  comment?: string;
  euLo?: number; euHi?: number;   // scaling for REAL tags (defaults from the module type)
}
export interface RemoteModule {
  name: string;               // identifier, e.g. RIO1
  type: string;               // RioType id
  via: 'rs485' | 'tcp';
  host?: string; port?: number;
  unit: number;
  start?: number;             // first register / coil (default from the type)
  periodMs: number;
  failInputs?: 'hold' | 'zero';    // what input tags get while the module is bad (default hold; digital: zero)
  channels: RioChannel[];
  comment?: string;
}

export interface RioDiag { index: number; message: string; severity: 'error' | 'warning' }

const ID = /^[A-Za-z_][A-Za-z0-9_]{0,23}$/;

export function checkRemoteIo(mods: RemoteModule[], tags: Tag[], objects: { name: string; type: string }[]): RioDiag[] {
  const out: RioDiag[] = [];
  const tagType = new Map(tags.map((t) => [t.name.toUpperCase(), t.type.trim().toUpperCase()]));
  const objType = new Map(objects.map((o) => [o.name.toUpperCase(), o.type]));
  const names = new Set<string>();
  mods.forEach((m, i) => {
    const t = rioType(m.type);
    const e = (message: string, severity: 'error' | 'warning' = 'error') => out.push({ index: i, message: `${m.name || `module ${i + 1}`}: ${message}`, severity });
    if (!ID.test(m.name)) e('the name must be an identifier (letters, digits, _; at most 24)');
    if (names.has(m.name.toUpperCase())) e('two modules have this name');
    names.add(m.name.toUpperCase());
    if (tagType.has(`${m.name.toUpperCase()}_IO`) || tagType.has(`${m.name.toUpperCase()}_OK`)) e(`a tag ${m.name}_IO / _OK / _ST already exists`);
    if (!t) { e(`unknown module type ${m.type}`); return; }
    if (m.unit < 1 || m.unit > 247) e('unit id must be 1 to 247');
    if (m.via === 'tcp' && !/^\d+\.\d+\.\d+\.\d+$/.test(m.host ?? '')) e('a Modbus TCP module needs an IPv4 address');
    m.channels.slice(0, t.channels).forEach((c, k) => {
      const where = `channel ${k + 1}`;
      if (c.obj) {
        if (t.kind !== 'AI') e(`${where}: only analog inputs can feed an object`);
        else if (objType.get(c.obj.toUpperCase()) !== 'DCS_AI') e(`${where}: ${c.obj} is not a DCS_AI object`);
        return;
      }
      if (!c.tag) return;
      const ty = tagType.get(c.tag.toUpperCase());
      if (!ty) { e(`${where}: tag ${c.tag} does not exist`); return; }
      if ((t.kind === 'DI' || t.kind === 'DO') && ty !== 'BOOL') e(`${where}: ${c.tag} must be BOOL`);
      if ((t.kind === 'AI' || t.kind === 'AO') && !['INT', 'DINT', 'REAL', 'LREAL'].includes(ty)) e(`${where}: ${c.tag} must be INT, DINT or REAL`);
    });
    const used = new Map<string, number>();
    for (const c of m.channels) if (c.tag && (t.kind === 'DI' || t.kind === 'AI')) used.set(c.tag.toUpperCase(), (used.get(c.tag.toUpperCase()) ?? 0) + 1);
    for (const [k, v] of used) if (v > 1) e(`${k} is written by ${v} channels`, 'warning');
  });
  return out;
}

/** Globals generated for the modules (appended to the tag list for the build). */
export function rioTags(mods: RemoteModule[]): Tag[] {
  const out: Tag[] = [];
  for (const m of mods) {
    const t = rioType(m.type);
    if (!t) continue;
    const el = t.kind === 'DI' || t.kind === 'DO' ? 'BOOL' : 'INT';
    out.push({ name: `${m.name}_IO`, type: `ARRAY[0..${t.channels - 1}] OF ${el}`, comment: `remote I/O ${m.name} (${t.label}) channels` });
    out.push({ name: `${m.name}_ST`, type: 'WORD', comment: `remote I/O ${m.name} poll status` });
    out.push({ name: `${m.name}_OK`, type: 'BOOL', comment: `remote I/O ${m.name} signal quality (TRUE = good)` });
  }
  return out;
}

/** Poll list entries for the modules (one per module). */
export function rioPoll(mods: RemoteModule[]): PollEntry[] {
  return mods.filter((m) => rioType(m.type)).map((m) => {
    const t = rioType(m.type)!;
    return { via: m.via, host: m.via === 'tcp' ? m.host : undefined, port: m.via === 'tcp' ? m.port || 502 : undefined, unit: m.unit, fc: t.fc, start: m.start ?? t.start, tag: `${m.name}_IO`, periodMs: m.periodMs || 200, statusTag: `${m.name}_ST`, comment: `remote I/O ${m.name}` };
  });
}

const num = (v: number) => (Number.isInteger(v) ? `${v}.0` : String(v));

/** ST of the generated programs. `tagTypes` gives the type of each global tag (upper-case name). */
export function rioPrograms(mods: RemoteModule[], tagTypes: Map<string, string>): { inSrc: string; outSrc: string } | null {
  const valid = mods.filter((m) => rioType(m.type));
  if (!valid.length) return null;
  const inL: string[] = ['PROGRAM RIO_IN', '(* generated from the remote I/O configuration: quality and input channels *)'];
  const outL: string[] = ['PROGRAM RIO_OUT', '(* generated from the remote I/O configuration: output channels *)'];
  for (const m of valid) {
    const t = rioType(m.type)!;
    const M = m.name;
    // the status word reads 0 before the first answer too; the high byte counts errors, so a module that never
    // answered shows 0 only until the first timeout (period + RS485/TCP timeout)
    inL.push(`${M}_OK := (${M}_ST AND 16#00FF) = 0;`);
    m.channels.slice(0, t.channels).forEach((c, k) => {
      const io = `${M}_IO[${k}]`;
      if (t.kind === 'DI' && c.tag) {
        inL.push((m.failInputs ?? 'zero') === 'hold' ? `IF ${M}_OK THEN ${c.tag} := ${io}; END_IF;` : `${c.tag} := ${io} AND ${M}_OK;`);
      } else if (t.kind === 'AI') {
        const raw = t.raw!;
        if (c.obj) {
          inL.push(`${c.obj}.RAW_LO := ${num(raw.lo)}; ${c.obj}.RAW_HI := ${num(raw.hi)};`);
          inL.push(`IF ${M}_OK THEN ${c.obj}.RAW := INT_TO_REAL(${io}); END_IF;`);
          inL.push(`${c.obj}.BAD_IN := NOT ${M}_OK;`);
        } else if (c.tag) {
          const ty = tagTypes.get(c.tag.toUpperCase()) ?? 'INT';
          const lo = c.euLo ?? raw.eu[0], hi = c.euHi ?? raw.eu[1];
          const val = ty === 'REAL' || ty === 'LREAL' ? `${num(lo)} + (INT_TO_REAL(${io}) - ${num(raw.lo)}) * ${num(hi - lo)} / ${num(raw.hi - raw.lo)}` : ty === 'DINT' ? `INT_TO_DINT(${io})` : io;
          inL.push((m.failInputs ?? 'hold') === 'hold' ? `IF ${M}_OK THEN ${c.tag} := ${val}; END_IF;` : `IF ${M}_OK THEN ${c.tag} := ${val}; ELSE ${c.tag} := ${ty === 'REAL' || ty === 'LREAL' ? '0.0' : '0'}; END_IF;`);
        }
      } else if (t.kind === 'DO' && c.tag) {
        outL.push(`${io} := ${c.tag};`);
      } else if (t.kind === 'AO' && c.tag) {
        const raw = t.raw!;
        const ty = tagTypes.get(c.tag.toUpperCase()) ?? 'INT';
        const lo = c.euLo ?? raw.eu[0], hi = c.euHi ?? raw.eu[1];
        outL.push(ty === 'REAL' || ty === 'LREAL'
          ? `${io} := REAL_TO_INT(${num(raw.lo)} + (LIMIT(${num(lo)}, ${c.tag}, ${num(hi)}) - ${num(lo)}) * ${num(raw.hi - raw.lo)} / ${num(hi - lo)});`
          : ty === 'DINT' ? `${io} := DINT_TO_INT(${c.tag});` : `${io} := ${c.tag};`);
      }
    });
  }
  inL.push('END_PROGRAM', '');
  outL.push('END_PROGRAM', '');
  return { inSrc: inL.join('\n'), outSrc: outL.join('\n') };
}

export interface LoopCheck { by: string; at: string; result: 'ok' | 'fail'; note?: string }
export interface LoopRow { key: string; module: string; channel: string; kind: string; signal: string; comment: string; check?: LoopCheck }

/** Loop-check list: every on-board channel and every remote I/O channel with its binding and check state. */
export function loopCheckRows(mods: RemoteModule[], onboard: { io: string; tag: string; comment?: string }[], checks: Record<string, LoopCheck> = {}): LoopRow[] {
  const rows: LoopRow[] = [];
  for (const o of onboard) { const key = `StamPLC:${o.io}`; rows.push({ key, module: 'StamPLC', channel: o.io, kind: o.io.startsWith('%I') ? (o.io.includes('X') ? 'DI' : 'AI') : 'DO', signal: o.tag, comment: o.comment ?? '', check: checks[key] }); }
  for (const m of mods) {
    const t = rioType(m.type);
    if (!t) continue;
    for (let k = 0; k < t.channels; k++) {
      const c = m.channels[k] ?? {};
      const key = `${m.name}:${k + 1}`;
      rows.push({ key, module: m.name, channel: `${k + 1}`, kind: t.kind, signal: c.obj ? `${c.obj}.RAW` : c.tag ?? '', comment: c.comment ?? '', check: checks[key] });
    }
  }
  return rows;
}

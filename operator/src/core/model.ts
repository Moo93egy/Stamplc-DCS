// HMI project model (.splchmi): tags imported from the engineering project, displays, alarms.
import type { Project } from '../plc/project';
import type { Table } from './modbus';
import type { UserAccount } from '../plc/users';

export interface HmiTag {
  name: string;
  type: string;              // elementary IEC type
  table?: Table;             // Modbus table the PLC serves it in (none = not reachable from the HMI)
  reg?: number;              // 0-based register / bit number
  swap?: boolean;            // low word first
  writable?: boolean;        // the PLC accepts writes (coil/hr with write permission)
  io?: string;               // direct address in the PLC, for information
  comment?: string;
  source: 'project' | 'default-map' | 'manual';
  // operator data, kept across re-imports
  unit?: string;
  decimals?: number;
  min?: number;
  max?: number;
  // process object member (OBJ.MEMBER), from the engineering project's object list
  obj?: string;
  member?: string;
  level?: 'op' | 'eng';       // eng = parameter, needs the "tune" permission
  cmd?: boolean;              // command member: written TRUE, the PLC resets it
  // historian
  hist?: boolean;             // false = not recorded (default: recorded when reachable)
  histDb?: number;            // deadband in engineering units (default 0.5 % of range or 0)
  plc?: string;               // controller id (PlcNode.id); empty = the main controller
}

/** Process object imported from the engineering project (DCS_MOTOR, DCS_AI ...). */
export interface HmiObject { name: string; type: string; area?: string; comment?: string; unit?: string; plc?: string }

export interface TrendGroup { id: string; name: string; pens: string[]; span: number }

export interface Element {
  id: string;
  type: string;
  x: number; y: number; w: number; h: number;
  rot?: number;                       // degrees, 0/90/180/270
  points?: [number, number][];        // pipes and lines, relative to x/y
  p: Record<string, unknown>;         // properties, including tag bindings
}

export type DisplayKind = 'display' | 'popup' | 'group';
export interface Display {
  id: string;
  name: string;
  w: number; h: number;
  bg: string;
  elements: Element[];
  kind?: DisplayKind;          // popup = opens in a window over the current display; group = faceplates side by side
  parent?: string;             // display hierarchy: overview -> area -> unit -> detail
  objects?: string[];          // group display: the process objects shown (up to 8)
  title?: string;              // header text in the navigation bar
}

export type AlarmCond = 'true' | 'false' | 'gt' | 'lt';
export interface AlarmDef {
  id: string;
  tag: string;
  cond: AlarmCond;
  limit?: number;
  priority: 1 | 2 | 3 | 4;      // 1 = urgent
  text: string;
  area?: string;
  delayMs?: number;
  deadband?: number;            // limit alarms clear only when the value is back by this much
  enabled?: boolean;            // false = not evaluated
  kind?: 'HH' | 'H' | 'L' | 'LL' | 'D';  // set by the tag alarm dialog
  // ISA-18.2
  suppressBy?: string;          // suppressed by design while this BOOL tag is TRUE (e.g. unit not running)
  offDelayMs?: number;          // return-to-normal delay (chattering)
  obj?: string;                 // generated from a process object
  auto?: boolean;               // generated on import; regenerated when the object list changes
}

export interface PlcSettings {
  host: string; port: number; unitId: number; pollMs: number; timeoutMs: number;
  heartbeatTag?: string;        // INT written with a counter, so the PLC can supervise the station (DCS_COMMWD)
  heartbeatS?: number;
}

/** Further controller of a multi-PLC project (the main one is HmiProject.plc). */
export interface PlcNode extends PlcSettings {
  id: string;                  // tag prefix, e.g. PLC2 (tags are named PLC2:NAME)
  name: string;
  area?: string;
  plcProject?: Project;        // engineering project of this controller (simulator, re-import)
  source?: { path?: string; projectName?: string; importedAt?: string };
}
export const MAIN_PLC = 'PLC1';

/** Operator note / shift log entry. */
export interface ShiftNote { t: number; user: string; station?: string; shift: string; text: string; tag?: string; obj?: string; kind?: 'note' | 'handover' }

/** OPC UA server of the station (publishes all tags; runs in the operator tool, not on the PLC). */
export interface OpcUaSettings { enabled: boolean; port: number; allowWrite: boolean; anonymous: boolean }
export const OPCUA_DEFAULT: OpcUaSettings = { enabled: false, port: 4840, allowWrite: false, anonymous: true };

/** Redundant operator stations: share acknowledge, shelving and notes with the partner stations. */
export interface RedundancySettings { enabled: boolean; port: number; partners: string[]; key?: string }

export interface SecuritySettings {
  defaultUser?: string;         // logged in at start (e.g. a shared operator account); empty = viewer until log-in
  autoLogoffMin?: number;       // return to the default user after this many idle minutes
}
export interface HistorianSettings { enabled: boolean; days: number; heartbeatS: number }

export interface HmiProject {
  format: 'splc-hmi';
  version: 1;
  name: string;
  plc: PlcSettings;
  source?: { path?: string; projectName?: string; importedAt?: string; from?: 'file' | 'plc' };
  plcProject?: Project;        // copy of the engineering project, used by the simulator and re-import
  tags: HmiTag[];
  displays: Display[];
  alarms: AlarmDef[];
  startDisplay?: string;
  editPasswordHash?: string;   // when set, leaving runtime mode asks for it (no user accounts)
  objects?: HmiObject[];
  users?: UserAccount[];       // when present, the station asks for log-in and checks roles
  security?: SecuritySettings;
  historian?: HistorianSettings;
  trendGroups?: TrendGroup[];
  station?: string;            // station name in audit trail and events
  controllers?: PlcNode[];     // further PLCs (multi-controller project)
  shifts?: { name: string; start: string }[];   // e.g. [{name:'Morning',start:'06:00'}, ...]
  opcua?: OpcUaSettings;
  redundancy?: RedundancySettings;
  favourites?: string[];       // display ids in the favourites bar
  soeTexts?: Record<string, string>;  // sequence of events: text per SOE_LOG id, {v} = value
}

export const HISTORIAN_DEFAULT: HistorianSettings = { enabled: true, days: 30, heartbeatS: 60 };

export const uid = (p = 'e') => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export const PRIORITY_LABEL = ['', 'Urgent', 'High', 'Medium', 'Low'];
export const PRIORITY_COLOR = ['', '#d32f2f', '#f57c00', '#f9c80e', '#4f8fd6'];

export function newProject(name = 'New HMI'): HmiProject {
  return {
    format: 'splc-hmi', version: 1, name,
    plc: { host: '192.168.4.1', port: 502, unitId: 1, pollMs: 500, timeoutMs: 1000 },
    tags: [],
    displays: [{ id: uid('d'), name: 'Overview', w: 1280, h: 720, bg: '#d4d7db', elements: [] }],
    alarms: [],
  };
}

export function parseHmi(text: string): HmiProject {
  const p = JSON.parse(text) as HmiProject;
  if (p.format !== 'splc-hmi') throw new Error('This is not a StamPLC HMI project (.splchmi).');
  p.tags ??= []; p.displays ??= []; p.alarms ??= []; p.objects ??= []; p.trendGroups ??= []; p.controllers ??= [];
  p.plc = { ...newProject().plc, ...(p.plc ?? {}) };
  if (!p.displays.length) p.displays = newProject().displays;
  return p;
}

export const tagByName = (p: HmiProject) => new Map(p.tags.map((t) => [t.name.toUpperCase(), t]));
export const isBoolTag = (t?: HmiTag) => !!t && t.type.toUpperCase() === 'BOOL';

/** Controller of a tag or object (main controller when empty). */
export const plcOf = (x: { plc?: string } | undefined) => x?.plc || MAIN_PLC;
/** All controllers of the project, the main one first. */
export function allPlcs(p: HmiProject): PlcNode[] {
  return [{ ...p.plc, id: MAIN_PLC, name: p.source?.projectName || 'PLC1', plcProject: p.plcProject }, ...(p.controllers ?? [])];
}

export const DEFAULT_SHIFTS = [{ name: 'Morning', start: '06:00' }, { name: 'Afternoon', start: '14:00' }, { name: 'Night', start: '22:00' }];
/** Shift that a time falls into. */
export function shiftAt(p: HmiProject, t: number): { name: string; start: number } {
  const shifts = (p.shifts?.length ? p.shifts : DEFAULT_SHIFTS).map((s) => { const [h, m] = s.start.split(':').map(Number); return { name: s.name, min: (h || 0) * 60 + (m || 0) }; }).sort((a, b) => a.min - b.min);
  const d = new Date(t);
  const nowMin = d.getHours() * 60 + d.getMinutes();
  let cur = shifts[shifts.length - 1], dayOff = -1;
  for (const s of shifts) if (s.min <= nowMin) { cur = s; dayOff = 0; }
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOff, Math.floor(cur.min / 60), cur.min % 60).getTime();
  return { name: cur.name, start };
}

/** Display path from the root of the hierarchy to the given display. */
export function displayPath(p: HmiProject, id: string): Display[] {
  const out: Display[] = [];
  const seen = new Set<string>();
  let d = p.displays.find((x) => x.id === id);
  while (d && !seen.has(d.id)) { out.unshift(d); seen.add(d.id); d = d.parent ? p.displays.find((x) => x.id === d!.parent) : undefined; }
  return out;
}

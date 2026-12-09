// Turns an engineering project (.splcproj, or the archive uploaded from the PLC) into HMI tags.
// The HMI talks Modbus TCP to the PLC, so a tag is reachable when the variable list gives it a Modbus
// register (column "Modbus" in the IDE). Projects without any register use the device's default map
// (protocol.md 4.9.7), which exposes the physical I/O and %MW.
import type { Project } from '../plc/project';
import { parseModbus } from '../plc/tags';
import { MAIN_PLC, plcOf, type AlarmDef, type HmiObject, type HmiProject, type HmiTag } from './model';
import { assignObjectRegisters, memberOffsets, objectType } from '../plc/objects';
import { isElementary } from './modbus';

export function parsePlcProject(text: string): Project {
  const p = JSON.parse(text) as Project;
  if (p.format !== 'splc-project') throw new Error('This is not a StamPLC engineering project (.splcproj).');
  return p;
}

/** Register in the default map for a direct address, or null. */
export function defaultMapRef(io: string | undefined, type: string): Pick<HmiTag, 'table' | 'reg' | 'writable' | 'swap'> | null {
  const a = (io ?? '').trim().toUpperCase();
  let m = /^%([IQ])X(\d+)\.(\d)$/.exec(a);
  if (m && type.toUpperCase() === 'BOOL') {
    const n = parseInt(m[2]) * 8 + parseInt(m[3]);
    if (n > 31) return null;
    return m[1] === 'I' ? { table: 'di', reg: n, writable: false } : { table: 'coil', reg: n, writable: true };
  }
  m = /^%MW(\d+)$/.exec(a);
  if (m && parseInt(m[1]) % 2 === 0 && parseInt(m[1]) <= 126) return { table: 'hr', reg: parseInt(m[1]) / 2, writable: true };
  m = /^%ID(\d+)$/.exec(a);   // input words are served little-endian word order
  if (m && parseInt(m[1]) % 2 === 0 && parseInt(m[1]) <= 60) return { table: 'ir', reg: parseInt(m[1]) / 2, writable: false, swap: true };
  m = /^%IW(\d+)$/.exec(a);
  if (m && parseInt(m[1]) % 2 === 0 && parseInt(m[1]) <= 62) return { table: 'ir', reg: parseInt(m[1]) / 2, writable: false };
  return null;
}

export interface ImportResult { tags: HmiTag[]; usesDefaultMap: boolean; skipped: string[]; swapWords: boolean; objects: HmiObject[] }

export function tagsFromProject(p: Project): ImportResult {
  const tags = p.tags ?? [];
  const objs = assignObjectRegisters(p.objects ?? []);
  const anyMapped = tags.some((t) => parseModbus(t.modbus)) || objs.length > 0;   // objects always bring a map
  const swapWords = !!p.comms?.swapWords;
  const out: HmiTag[] = [];
  const skipped: string[] = [];
  for (const t of tags) {
    if (t.constant) continue;
    const type = t.type.trim().toUpperCase();
    if (!isElementary(type)) { skipped.push(`${t.name} (${t.type})`); continue; }
    const base: HmiTag = { name: t.name, type, io: t.io?.trim().toUpperCase() || undefined, comment: t.comment, source: 'project' };
    if (anyMapped) {
      const r = parseModbus(t.modbus);
      if (r) {
        const w = ['DINT', 'UDINT', 'DWORD', 'REAL', 'TIME', 'LINT', 'ULINT', 'LWORD', 'LREAL'].includes(type);
        Object.assign(base, { table: r.table, reg: r.reg, writable: !!t.modbusWrite && (r.table === 'hr' || r.table === 'coil'), swap: swapWords && w ? true : undefined });
      }
    } else {
      const d = defaultMapRef(t.io, type);
      if (d) Object.assign(base, d, { source: 'default-map' });
    }
    out.push(base);
  }
  // process objects: one tag per interface member, in the object's holding register block
  const objects: HmiObject[] = [];
  for (const o of objs) {
    const t = objectType(o.type);
    if (!t || o.hr === undefined) { skipped.push(`${o.name} (${o.type})`); continue; }
    objects.push({ name: o.name, type: t.name, area: o.area, comment: o.comment, unit: o.unit });
    for (const { member, offset } of memberOffsets(t)) {
      const w = ['DINT', 'REAL', 'TIME'].includes(member.type);
      out.push({
        name: `${o.name}.${member.name}`, type: member.type, table: 'hr', reg: o.hr + offset, writable: member.access !== 'r',
        swap: swapWords && w ? true : undefined, comment: `${o.name}: ${member.text}`, source: 'project',
        obj: o.name, member: member.name, level: member.access === 'r' ? undefined : member.level ?? 'op', cmd: member.access === 'cmd' || undefined,
        unit: member.unit === 'ms' ? 'ms' : member.unit ?? (['PV', 'SP', 'RAW', 'LIM_HH', 'LIM_H', 'LIM_L', 'LIM_LL', 'EU_LO', 'EU_HI', 'SIM_VAL', 'TOTAL', 'FLOW', 'PRESET'].includes(member.name) ? o.unit : undefined),
        hist: member.access === 'cmd' ? false : undefined,
      });
    }
  }
  return { tags: out, usesDefaultMap: !anyMapped, skipped, swapWords, objects };
}

/** Alarms the object types raise (motor failure, AI limits ...), one per object and alarm member. */
export function objectAlarms(objects: HmiObject[]): AlarmDef[] {
  const out: AlarmDef[] = [];
  for (const o of objects) {
    const t = objectType(o.type);
    for (const a of t?.alarms ?? []) {
      out.push({ id: `obj:${o.name}.${a.member}`, tag: `${o.name}.${a.member}`, cond: 'true', priority: a.priority, text: `${o.name} ${a.text}`, area: o.area, obj: o.name, auto: true });
    }
  }
  return out;
}

/** Merge generated object alarms: keep the engineer's changes (priority, text, delay, suppression) of existing ones. */
export function mergeObjectAlarms(old: AlarmDef[], gen: AlarmDef[]): AlarmDef[] {
  const genIds = new Set(gen.map((a) => a.id));
  const byId = new Map(old.map((a) => [a.id, a]));
  const kept = old.filter((a) => !a.auto || genIds.has(a.id));
  const added = gen.filter((a) => !byId.has(a.id));
  return [...kept, ...added];
}

/** Merge a fresh import into the existing list: keep operator data (unit, limits) and manual tags. */
export function mergeTags(old: HmiTag[], fresh: HmiTag[]): { tags: HmiTag[]; added: string[]; removed: string[]; changed: string[] } {
  const byName = new Map(old.map((t) => [t.name.toUpperCase(), t]));
  const added: string[] = [], changed: string[] = [];
  const tags = fresh.map((f) => {
    const o = byName.get(f.name.toUpperCase());
    if (!o) { added.push(f.name); return f; }
    if (o.type !== f.type || o.table !== f.table || o.reg !== f.reg || !!o.writable !== !!f.writable) changed.push(f.name);
    return { ...f, unit: o.unit ?? f.unit, decimals: o.decimals, min: o.min, max: o.max, hist: o.hist ?? f.hist, histDb: o.histDb };
  });
  const freshNames = new Set(fresh.map((f) => f.name.toUpperCase()));
  const removed = old.filter((o) => o.source !== 'manual' && !freshNames.has(o.name.toUpperCase())).map((o) => o.name);
  tags.push(...old.filter((o) => o.source === 'manual' && !freshNames.has(o.name.toUpperCase())));
  return { tags, added, removed, changed };
}

/** Tags and objects of a further controller get its id as prefix (PLC2:FLOW, PLC2:P101.PV). */
export function prefixImport(imp: ImportResult, plcId: string): ImportResult {
  if (plcId === MAIN_PLC) return imp;
  const pre = (n: string) => `${plcId}:${n}`;
  return {
    ...imp,
    tags: imp.tags.map((t) => ({ ...t, name: pre(t.name), obj: t.obj ? pre(t.obj) : undefined, plc: plcId })),
    objects: imp.objects.map((o) => ({ ...o, name: pre(o.name), plc: plcId })),
  };
}

/**
 * Imports (or re-imports) the engineering project of one controller into the HMI project.
 * Tags, objects and generated alarms of the other controllers stay as they are.
 */
export function importController(p: HmiProject, plc: Project, plcId: string, src: { from?: 'file' | 'plc'; path?: string } = {}): { project: HmiProject; added: string[]; removed: string[]; changed: string[]; usesDefaultMap: boolean; skipped: string[] } {
  const imp = prefixImport(tagsFromProject(plc), plcId);
  const mine = (x: { plc?: string }) => plcOf(x) === plcId;
  const merged = mergeTags(p.tags.filter(mine), imp.tags);
  const others = p.tags.filter((t) => !mine(t));
  const objects = [...(p.objects ?? []).filter((o) => !mine(o)), ...imp.objects];
  const genAll = objectAlarms(objects);
  const source = { projectName: plc.name, importedAt: new Date().toISOString(), from: src.from ?? 'file', path: src.path };
  let next: HmiProject = { ...p, tags: [...others, ...merged.tags], objects, alarms: mergeObjectAlarms(p.alarms, genAll) };
  if (plcId === MAIN_PLC) next = { ...next, plcProject: plc, source };
  else next = { ...next, controllers: (p.controllers ?? []).map((c) => (c.id === plcId ? { ...c, plcProject: plc, source, name: c.name || plc.name } : c)) };
  return { project: next, added: merged.added, removed: merged.removed, changed: merged.changed, usesDefaultMap: imp.usesDefaultMap, skipped: imp.skipped };
}

/** Next free controller id (PLC2, PLC3 ...). */
export function nextPlcId(p: HmiProject): string {
  const used = new Set([MAIN_PLC, ...(p.controllers ?? []).map((c) => c.id)]);
  for (let i = 2; ; i++) if (!used.has(`PLC${i}`)) return `PLC${i}`;
}

/** Removes a further controller with its tags, objects and generated alarms. */
export function removeController(p: HmiProject, plcId: string): HmiProject {
  if (plcId === MAIN_PLC) return p;
  const objs = new Set((p.objects ?? []).filter((o) => o.plc === plcId).map((o) => o.name));
  return {
    ...p,
    controllers: (p.controllers ?? []).filter((c) => c.id !== plcId),
    tags: p.tags.filter((t) => t.plc !== plcId),
    objects: (p.objects ?? []).filter((o) => o.plc !== plcId),
    alarms: p.alarms.filter((a) => !(a.obj && objs.has(a.obj)) && !a.tag.toUpperCase().startsWith(`${plcId}:`)),
  };
}

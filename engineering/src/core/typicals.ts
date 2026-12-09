// Typicals: reusable engineering templates ("a pump", "a tank with level control") made of tags,
// process objects and an ST program, with placeholders such as {TAG} or {AREA}. Each instance gives the
// placeholder values; "Apply" materializes the instances into the project (so the variable list,
// cross references, the HMI import and the build see ordinary items), and marks every generated item
// with the instance id so a later change of the typical updates all instances in one step.
import type { Tag } from './tags';
import type { ProcessObject } from './objects';
import type { Project, ProjectPou } from './project';

export interface TypicalParam { name: string; default?: string; comment?: string }
export interface TypicalProgram { name: string; vars: string; st: string; task?: string }
export interface Typical {
  id: string;
  name: string;
  description?: string;
  params: TypicalParam[];   // besides the implicit {TAG} = instance name
  tags: Tag[];
  objects: ProcessObject[];
  program?: TypicalProgram; // one ST program per instance; name pattern, e.g. "{TAG}_CTRL"
}
export interface TypicalInstance { id: string; typical: string; name: string; values: Record<string, string>; task?: string; comment?: string }

/** Marker on generated items: the instance id. */
export interface FromTypical { typical?: string }

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Placeholder names used in a typical (without TAG). */
export function placeholdersOf(t: Typical): string[] {
  const s = new Set<string>();
  const scan = (x?: string) => { for (const m of (x ?? '').matchAll(PLACEHOLDER)) if (m[1].toUpperCase() !== 'TAG') s.add(m[1].toUpperCase()); };
  for (const g of t.tags) Object.values(g).forEach((v) => typeof v === 'string' && scan(v));
  for (const o of t.objects) Object.values(o).forEach((v) => typeof v === 'string' && scan(v));
  if (t.program) { scan(t.program.name); scan(t.program.vars); scan(t.program.st); }
  return [...s];
}

export function substitute(text: string, values: Record<string, string>, missing?: Set<string>): string {
  return text.replace(PLACEHOLDER, (all, n: string) => {
    const v = values[n.toUpperCase()];
    if (v === undefined) { missing?.add(n); return all; }
    return v;
  });
}

const subObj = <T extends object>(o: T, values: Record<string, string>, missing: Set<string>): T =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? substitute(v, values, missing) : v])) as T;

export interface Expanded { tags: (Tag & FromTypical)[]; objects: (ProcessObject & FromTypical)[]; pou?: ProjectPou & FromTypical; task?: string; errors: string[] }

/** Items one instance generates. */
export function expandInstance(t: Typical, inst: TypicalInstance): Expanded {
  const errors: string[] = [];
  const values: Record<string, string> = { TAG: inst.name };
  for (const p of t.params) values[p.name.toUpperCase()] = inst.values[p.name] ?? inst.values[p.name.toUpperCase()] ?? p.default ?? '';
  for (const [k, v] of Object.entries(inst.values)) if (values[k.toUpperCase()] === undefined) values[k.toUpperCase()] = v;
  const missing = new Set<string>();
  const tags = t.tags.map((g) => ({ ...subObj(g, values, missing), typical: inst.id }));
  const objects = t.objects.map((o) => ({ ...subObj(o, values, missing), typical: inst.id }));
  let pou: Expanded['pou'];
  if (t.program && (t.program.st.trim() || t.program.vars.trim())) {
    const name = substitute(t.program.name || '{TAG}_CTRL', values, missing);
    pou = { id: `typ-${inst.id}`, name, kind: 'PROGRAM', lang: 'ST', vars: substitute(t.program.vars, values, missing), st: substitute(t.program.st, values, missing), comment: `Generated from typical ${t.name} (instance ${inst.name}). Edit the typical, not this program.`, typical: inst.id };
  }
  if (missing.size) errors.push(`${inst.name}: no value for ${[...missing].map((m) => `{${m}}`).join(', ')}`);
  for (const n of [...tags.map((x) => x.name), ...objects.map((x) => x.name), ...(pou ? [pou.name] : [])]) if (!IDENT.test(n)) errors.push(`${inst.name}: "${n}" is not a valid name`);
  return { tags, objects, pou, task: inst.task ?? t.program?.task, errors };
}

export interface ApplyReport { added: number; updated: number; removed: number; errors: string[] }

/** Materialize every instance into the project. Values set by hand on generated items that the typical does not set (Modbus register, object register block) are kept. */
export function applyTypicals(p: Project): { project: Project; report: ApplyReport } {
  const typs = p.typicals ?? [], insts = p.typicalInstances ?? [];
  const report: ApplyReport = { added: 0, updated: 0, removed: 0, errors: [] };
  const oldTags = new Map((p.tags ?? []).filter((t) => t.typical).map((t) => [`${t.typical}|${t.name.toUpperCase()}`, t]));
  const oldObjs = new Map((p.objects ?? []).filter((o) => o.typical).map((o) => [`${o.typical}|${o.name.toUpperCase()}`, o]));
  const oldPous = new Map(p.pous.filter((x) => x.typical).map((x) => [x.typical!, x]));
  // hand-made items keep priority: a generated name that clashes with one is an error
  const manual = new Set([...(p.tags ?? []).filter((t) => !t.typical).map((t) => t.name.toUpperCase()), ...(p.objects ?? []).filter((o) => !o.typical).map((o) => o.name.toUpperCase()), ...p.pous.filter((x) => !x.typical).map((x) => x.name.toUpperCase())]);
  const seen = new Map<string, string>();
  const newTags: Tag[] = [], newObjs: ProcessObject[] = [], newPous: ProjectPou[] = [];
  const taskOf = new Map<string, string | undefined>();
  const kept = new Set<string>();
  for (const inst of insts) {
    const t = typs.find((x) => x.id === inst.typical);
    if (!t) { report.errors.push(`${inst.name}: typical not found`); continue; }
    const e = expandInstance(t, inst);
    const names = [...e.tags.map((x) => x.name), ...e.objects.map((x) => x.name), ...(e.pou ? [e.pou.name] : [])];
    for (const n of names) {
      const u = n.toUpperCase();
      if (manual.has(u)) e.errors.push(`${inst.name}: ${n} already exists in the project (not from a typical)`);
      else if (seen.has(u) && seen.get(u) !== inst.id) e.errors.push(`${inst.name}: ${n} is also generated by instance ${insts.find((i) => i.id === seen.get(u))?.name}`);
    }
    if (e.errors.length) { report.errors.push(...e.errors); kept.add(inst.id); continue; }
    for (const n of names) seen.set(n.toUpperCase(), inst.id);
    for (const g of e.tags) {
      const old = oldTags.get(`${inst.id}|${g.name.toUpperCase()}`);
      const merged: Tag = old ? { ...g, modbus: g.modbus ?? old.modbus, modbusWrite: g.modbusWrite ?? old.modbusWrite } : g;
      if (!old) report.added++; else if (JSON.stringify(old) !== JSON.stringify(merged)) report.updated++;
      newTags.push(merged);
    }
    for (const o of e.objects) {
      const old = oldObjs.get(`${inst.id}|${o.name.toUpperCase()}`);
      const merged: ProcessObject = old ? { ...o, hr: o.hr ?? old.hr } : o;
      if (!old) report.added++; else if (JSON.stringify(old) !== JSON.stringify(merged)) report.updated++;
      newObjs.push(merged);
    }
    if (e.pou) {
      const old = oldPous.get(inst.id);
      const pou = { ...e.pou, id: old?.id ?? e.pou.id };
      if (!old) report.added++; else if (JSON.stringify(old) !== JSON.stringify(pou)) report.updated++;
      newPous.push(pou);
      taskOf.set(pou.name, e.task);
    }
  }
  // items of instances that failed stay as they were
  const keepT = (p.tags ?? []).filter((t) => t.typical && kept.has(t.typical));
  const keepO = (p.objects ?? []).filter((o) => o.typical && kept.has(o.typical));
  const keepP = p.pous.filter((x) => x.typical && kept.has(x.typical));
  const genNames = new Set([...newTags, ...newObjs, ...newPous].map((x) => x.name.toUpperCase()));
  for (const t of p.tags ?? []) if (t.typical && !kept.has(t.typical) && !genNames.has(t.name.toUpperCase())) report.removed++;
  for (const o of p.objects ?? []) if (o.typical && !kept.has(o.typical) && !genNames.has(o.name.toUpperCase())) report.removed++;
  for (const x of p.pous) if (x.typical && !kept.has(x.typical) && !genNames.has(x.name.toUpperCase())) report.removed++;
  // hand-made items first as they were, then generated ones by instance; items of deleted instances go
  const tags = [...(p.tags ?? []).filter((t) => !t.typical), ...keepT, ...newTags];
  const objects = [...(p.objects ?? []).filter((o) => !o.typical), ...keepO, ...newObjs];
  const pous = [...p.pous.filter((x) => !x.typical), ...keepP, ...newPous];
  const pouNames = new Set(pous.map((x) => x.name));
  const genPous = new Set(newPous.map((x) => x.name));
  const oldGen = new Set(p.pous.filter((x) => x.typical && !kept.has(x.typical)).map((x) => x.name));
  let tasks = p.tasks.map((t) => ({ ...t, programs: t.programs.filter((n) => pouNames.has(n) && !(oldGen.has(n) && !genPous.has(n))) }));
  for (const [name, task] of taskOf) {
    if (tasks.some((t) => t.programs.includes(name))) {
      // move when the instance names another task
      if (task && !tasks.find((t) => t.name === task)?.programs.includes(name)) tasks = tasks.map((t) => ({ ...t, programs: t.programs.filter((n) => n !== name) }));
      else continue;
    }
    const ti = Math.max(0, tasks.findIndex((t) => t.name === task));
    if (tasks[ti]) tasks = tasks.map((t, i) => (i === ti ? { ...t, programs: [...t.programs, name] } : t));
  }
  return { project: { ...p, tags, objects, pous, tasks }, report };
}

/** Instances whose generated items differ from what the typical gives now (shown as a build warning). */
export function outOfDateInstances(p: Project): string[] {
  if (!p.typicalInstances?.length) return [];
  const { project, report } = applyTypicals(p);
  if (report.added + report.updated + report.removed === 0) return [];
  const sig = (q: Project, id: string) => JSON.stringify([(q.tags ?? []).filter((t) => t.typical === id), (q.objects ?? []).filter((o) => o.typical === id), q.pous.filter((x) => x.typical === id)]);
  return p.typicalInstances.filter((i) => sig(p, i.id) !== sig(project, i.id)).map((i) => i.name);
}

/** Make a typical from existing items whose names contain `base` (e.g. "P101"): base -> {TAG}. */
export function typicalFromExisting(p: Project, name: string, base: string, id: string): Typical {
  const re = new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const has = (s?: string) => !!s && s.toUpperCase().includes(base.toUpperCase());
  const rep = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'typical' && k !== 'modbus' && k !== 'hr' && k !== 'id').map(([k, v]) => [k, typeof v === 'string' ? v.replace(re, '{TAG}') : v])) as T;
  const prog = p.pous.find((x) => x.kind === 'PROGRAM' && x.lang === 'ST' && has(x.name));
  return {
    id, name, description: `Made from ${base}`, params: [],
    tags: (p.tags ?? []).filter((t) => has(t.name)).map(rep),
    objects: (p.objects ?? []).filter((o) => has(o.name)).map(rep),
    program: prog ? { name: prog.name.replace(re, '{TAG}'), vars: prog.vars.replace(re, '{TAG}'), st: (prog.st ?? '').replace(re, '{TAG}'), task: p.tasks.find((t) => t.programs.includes(prog.name))?.name } : undefined,
  };
}

/** Example: motor-driven pump with run feedback, a DCS_MOTOR object and a dry-run interlock on a level. */
export function examplePumpTypical(id = 'typ-pump'): Typical {
  return {
    id, name: 'Pump', description: 'Pump with DCS_MOTOR object, run feedback input and dry-run protection',
    params: [
      { name: 'RUN_OUT', default: '%QX0.0', comment: 'Relay that starts the pump' },
      { name: 'FB_IN', default: '%IX0.0', comment: 'Run feedback input' },
      { name: 'LEVEL', default: 'Level', comment: 'Level variable for dry-run protection' },
      { name: 'MIN_LEVEL', default: '5.0', comment: 'Dry-run trip level' },
      { name: 'AREA', default: 'Area1' },
    ],
    tags: [
      { name: '{TAG}_Run', type: 'BOOL', io: '{RUN_OUT}', comment: '{TAG} run command' },
      { name: '{TAG}_Fb', type: 'BOOL', io: '{FB_IN}', comment: '{TAG} running feedback' },
      { name: '{TAG}_DryRun', type: 'BOOL', comment: '{TAG} dry-run trip', mqtt: true },
      { name: '{TAG}_AutoRun', type: 'BOOL', comment: '{TAG} run request from the sequence' },
    ],
    objects: [{ name: '{TAG}', type: 'DCS_MOTOR', area: '{AREA}', comment: 'Pump {TAG}' }],
    program: {
      name: '{TAG}_CTRL',
      vars: 'VAR\nEND_VAR',
      st: '(* dry-run protection: trip below the minimum level *)\n{TAG}_DryRun := {LEVEL} < {MIN_LEVEL};\n{TAG}(FB_RUN := {TAG}_Fb, AUTO_RUN := {TAG}_AutoRun, ILK := {TAG}_DryRun);\n{TAG}_Run := {TAG}.OUT;\n',
    },
  };
}

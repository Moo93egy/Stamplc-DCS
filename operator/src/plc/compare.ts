// Online/offline compare: the project in the engineering tool against the one stored in the PLC (project archive).
import { generateSources, Project } from './project';

export type Change = 'added' | 'removed' | 'changed';
export interface CompareItem { area: string; name: string; change: Change; detail?: string; left?: string; right?: string }

const stable = (v: unknown) => JSON.stringify(v, Object.keys(v as object ?? {}).sort());

/** Differences between `local` (PC) and `plc` (uploaded archive). 'added' = only on the PC. */
export function compareProjects(local: Project, plc: Project): CompareItem[] {
  const out: CompareItem[] = [];
  const src = (p: Project) => new Map(generateSources(p).sources.map((s) => [s.name.toUpperCase(), s.text]));
  const ls = src(local), ps = src(plc);
  const byName = <T,>(xs: T[] | undefined, key: (x: T) => string) => new Map((xs ?? []).map((x) => [key(x).toUpperCase(), x]));
  // POUs: compare generated ST so graphical edits that change nothing do not count
  const lp = byName(local.pous, (x) => x.name), pp = byName(plc.pous, (x) => x.name);
  for (const [k, p] of lp) {
    const q = pp.get(k);
    if (!q) out.push({ area: 'Program units', name: p.name, change: 'added', detail: `${p.kind} in ${p.lang}` });
    else {
      const a = ls.get(k) ?? '', b = ps.get(k) ?? '';
      if (a !== b || p.lang !== q.lang) out.push({ area: 'Program units', name: p.name, change: 'changed', detail: p.lang !== q.lang ? `${q.lang} → ${p.lang}` : `${countChanged(diffLines(b, a))} lines differ`, left: a, right: b });
      else if (stable(p) !== stable(q) && p.lang !== 'ST') out.push({ area: 'Program units', name: p.name, change: 'changed', detail: 'layout only (same code)' });
    }
  }
  for (const [k, q] of pp) if (!lp.has(k)) out.push({ area: 'Program units', name: q.name, change: 'removed', detail: `${q.kind} in ${q.lang}` });
  // tags
  const lt = byName(local.tags, (x) => x.name), pt = byName(plc.tags, (x) => x.name);
  for (const [k, t] of lt) {
    const u = pt.get(k);
    if (!u) out.push({ area: 'Variable list', name: t.name, change: 'added', detail: t.type });
    else {
      const diffs = (['type', 'io', 'init', 'retain', 'constant', 'modbus', 'modbusWrite'] as const).filter((f) => String(t[f] ?? '') !== String(u[f] ?? ''))
        .map((f) => `${f}: ${String(u[f] ?? '—')} → ${String(t[f] ?? '—')}`);
      if (diffs.length) out.push({ area: 'Variable list', name: t.name, change: 'changed', detail: diffs.join('; ') });
    }
  }
  for (const [k, u] of pt) if (!lt.has(k)) out.push({ area: 'Variable list', name: u.name, change: 'removed', detail: u.type });
  // process objects
  const lo = byName(local.objects, (x) => x.name), po = byName(plc.objects, (x) => x.name);
  for (const [k, o] of lo) {
    const q = po.get(k);
    if (!q) out.push({ area: 'Process objects', name: o.name, change: 'added', detail: o.type });
    else if (stable(o) !== stable(q)) out.push({ area: 'Process objects', name: o.name, change: 'changed', detail: (['type', 'area', 'unit', 'retain', 'hr'] as const).filter((f) => String(o[f] ?? '') !== String(q[f] ?? '')).map((f) => `${f}: ${String(q[f] ?? '—')} → ${String(o[f] ?? '—')}`).join('; ') || 'description' });
  }
  for (const [k, q] of po) if (!lo.has(k)) out.push({ area: 'Process objects', name: q.name, change: 'removed', detail: q.type });
  // tasks
  const lk = byName(local.tasks, (x) => x.name), pk = byName(plc.tasks, (x) => x.name);
  for (const [k, t] of lk) {
    const u = pk.get(k);
    if (!u) out.push({ area: 'Tasks', name: t.name, change: 'added', detail: `${t.intervalMs} ms` });
    else if (stable(t) !== stable(u)) out.push({ area: 'Tasks', name: t.name, change: 'changed', detail: `${u.intervalMs} ms → ${t.intervalMs} ms; ${u.programs.join(', ')} → ${t.programs.join(', ')}` });
  }
  for (const [k, u] of pk) if (!lk.has(k)) out.push({ area: 'Tasks', name: u.name, change: 'removed' });
  if (local.types.trim() !== plc.types.trim()) out.push({ area: 'Data types', name: 'TYPE declarations', change: 'changed', left: local.types, right: plc.types, detail: `${countChanged(diffLines(plc.types, local.types))} lines differ` });
  if (local.globals.trim() !== plc.globals.trim()) out.push({ area: 'Variable list', name: 'Advanced declarations', change: 'changed', left: local.globals, right: plc.globals });
  if (stable(local.comms ?? {}) !== stable(plc.comms ?? {})) out.push({ area: 'Communication', name: 'Device configuration', change: 'changed', left: JSON.stringify(local.comms ?? {}, null, 1), right: JSON.stringify(plc.comms ?? {}, null, 1) });
  return out;
}

export type DiffLine = { op: '=' | '+' | '-'; text: string; a?: number; b?: number };
/** Line diff (LCS). `a` = old (PLC), `b` = new (PC). */
export function diffLines(a: string, b: string): DiffLine[] {
  const A = a.split('\n'), B = b.split('\n');
  const n = A.length, m = B.length;
  if (n * m > 4_000_000) return [...A.map((t, i) => ({ op: '-' as const, text: t, a: i + 1 })), ...B.map((t, i) => ({ op: '+' as const, text: t, b: i + 1 }))];
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ op: '=', text: A[i], a: i + 1, b: j + 1 }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) { out.push({ op: '-', text: A[i], a: i + 1 }); i++; }
    else { out.push({ op: '+', text: B[j], b: j + 1 }); j++; }
  }
  while (i < n) { out.push({ op: '-', text: A[i], a: i + 1 }); i++; }
  while (j < m) { out.push({ op: '+', text: B[j], b: j + 1 }); j++; }
  return out;
}
export const countChanged = (d: DiffLine[]) => d.filter((x) => x.op !== '=').length;

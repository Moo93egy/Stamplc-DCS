// Cross reference: where every global and local variable is read, written or called, across all four languages.
import { lex, Token } from './lexer';
import { declaredNames, Project, ProjectPou, userBlocks } from './project';
import { findBlock } from './library';

export type Access = 'read' | 'write' | 'call';
export interface XrefUse { pou: string; pouId: string; lang: ProjectPou['lang']; access: Access; line?: number; element?: string; where: string }
export interface XrefEntry { key: string; name: string; scope: string; uses: XrefUse[] }

function scanSt(text: string, resolve: (name: string) => string | null, push: (key: string, access: Access, line: number) => void, lineOffset = 0) {
  let toks: Token[];
  try { toks = lex(text); } catch { return; }
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind !== 'id') continue;
    const prev = toks[i - 1], next = toks[i + 1];
    if (prev && prev.kind === 'op' && prev.text === '.') continue; // member name
    // parameter names inside a call: (IN := x, Q => y)
    if (next && next.kind === 'op' && (next.text === ':=' || next.text === '=>') && prev && prev.kind === 'op' && (prev.text === '(' || prev.text === ',')) {
      if (next.text === '=>') {
        const tgt = toks[i + 2];
        if (tgt?.kind === 'id') { const k = resolve(tgt.text); if (k) push(k, 'write', tgt.line + lineOffset); i += 2; }
      }
      continue;
    }
    const key = resolve(t.text);
    if (!key) continue;
    // walk a.b[i].c to see whether the whole designator is assigned
    let j = i + 1, depth = 0;
    while (j < toks.length) {
      const x = toks[j];
      if (depth === 0 && x.kind === 'op' && x.text === '.' && toks[j + 1]?.kind === 'id') { j += 2; continue; }
      if (x.kind === 'op' && x.text === '[') { depth++; j++; continue; }
      if (x.kind === 'op' && x.text === ']') { depth--; j++; continue; }
      if (depth > 0) { j++; continue; }
      break;
    }
    const after = toks[j];
    const access: Access = after?.kind === 'op' && after.text === ':=' ? 'write' : next?.kind === 'op' && next.text === '(' ? 'call' : 'read';
    push(key, access, t.line + lineOffset);
  }
}

/** Identifiers referenced by an expression or a single variable field of a graphical element. */
function idsOf(expr: string): string[] {
  try { return lex(expr).filter((t, i, a) => t.kind === 'id' && !(a[i - 1]?.kind === 'op' && a[i - 1].text === '.')).map((t) => t.text); } catch { return []; }
}

export function crossReference(p: Project, tagNames: string[] = []): Map<string, XrefEntry> {
  const out = new Map<string, XrefEntry>();
  const globals = new Set<string>([...tagNames.map((n) => n.toUpperCase()), ...(p.objects ?? []).map((o) => o.name.toUpperCase()), ...declaredNames(p.globals)]);
  const display = new Map<string, string>();
  for (const n of tagNames) display.set(n.toUpperCase(), n);
  const user = userBlocks(p);
  for (const g of globals) out.set(g, { key: g, name: display.get(g) ?? g, scope: 'Global', uses: [] });
  for (const pou of p.pous) {
    const locals = declaredNames(pou.vars);
    const localDisplay = new Map<string, string>();
    for (const m of pou.vars.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) localDisplay.set(m[1].toUpperCase(), m[1]);
    for (const l of locals) {
      const k = `${pou.name.toUpperCase()}.${l}`;
      out.set(k, { key: k, name: localDisplay.get(l) ?? l, scope: pou.name, uses: [] });
    }
    const resolve = (name: string) => {
      const n = name.toUpperCase();
      if (locals.has(n)) return `${pou.name.toUpperCase()}.${n}`;
      if (globals.has(n)) return n;
      return null;
    };
    const add = (key: string, access: Access, where: string, extra: Partial<XrefUse> = {}) =>
      out.get(key)?.uses.push({ pou: pou.name, pouId: pou.id, lang: pou.lang, access, where, ...extra });
    const addIds = (expr: string, access: Access, where: string, element?: string) => {
      for (const id of idsOf(expr)) { const k = resolve(id); if (k) add(k, access, where, { element }); }
    };
    const addTarget = (expr: string, where: string, element?: string) => {
      const ids = idsOf(expr);
      ids.forEach((id, i) => { const k = resolve(id); if (k) add(k, i === 0 ? 'write' : 'read', where, { element }); });
    };
    if (pou.lang === 'ST') scanSt(pou.st ?? '', resolve, (k, a, line) => add(k, a, `line ${line}`, { line }));
    else if (pou.lang === 'FBD') {
      for (const b of pou.fbd?.blocks ?? []) {
        if (b.kind === 'input' && b.expr) addIds(b.expr, 'read', 'input', b.id);
        else if (b.kind === 'output' && b.expr) addTarget(b.expr, 'output', b.id);
        else if (b.kind === 'fb' && b.instance) addIds(b.instance, 'call', `${b.type} block`, b.id);
      }
    } else if (pou.lang === 'LD') {
      (pou.ld?.rungs ?? []).forEach((r, ri) => {
        const where = `rung ${ri + 1}`;
        const walk = (els: typeof r.elements) => {
          for (const e of els) {
            if (e.type === 'contact' && e.var) addIds(e.var, 'read', `${where}, contact`, e.id);
            else if (e.type === 'parallel') e.branches.forEach(walk);
            else if (e.type === 'block') {
              if (e.instance) addIds(e.instance, 'call', `${where}, ${e.fbType}`, e.id);
              const def = findBlock(e.fbType, user);
              for (const [pin, v] of Object.entries(e.params)) {
                if (!v?.trim()) continue;
                if (def?.outputs.some((o) => o.name.toUpperCase() === pin.toUpperCase())) addTarget(v, `${where}, ${e.fbType}.${pin}`, e.id);
                else addIds(v, 'read', `${where}, ${e.fbType}.${pin}`, e.id);
              }
            }
          }
        };
        walk(r.elements);
        for (const c of r.coils) if (c.var) addTarget(c.var, `${where}, coil`, c.id);
      });
    } else if (pou.lang === 'SFC') {
      const sfc = pou.sfc;
      for (const t of sfc?.transitions ?? []) if (t.condition) addIds(t.condition, 'read', `transition ${t.from.join(',')}→${t.to.join(',')}`, t.id);
      for (const a of sfc?.actions ?? []) scanSt(a.body, resolve, (k, acc, line) => add(k, acc, `action ${a.name}, line ${line}`));
      for (const s of sfc?.steps ?? []) for (const a of s.actions) {
        if (sfc?.actions.some((x) => x.name.toUpperCase() === a.action.toUpperCase())) continue;
        const k = resolve(a.action);
        if (k) add(k, 'write', `step ${s.name} (${a.qualifier})`, { element: s.id });
      }
    }
  }
  return out;
}

export interface XrefSummary { reads: number; writes: number; calls: number; pous: string[]; writerPous: string[] }
export function summarize(e: XrefEntry | undefined): XrefSummary {
  const s: XrefSummary = { reads: 0, writes: 0, calls: 0, pous: [], writerPous: [] };
  if (!e) return s;
  for (const u of e.uses) {
    if (u.access === 'read') s.reads++; else if (u.access === 'write') s.writes++; else s.calls++;
    if (!s.pous.includes(u.pou)) s.pous.push(u.pou);
    if (u.access === 'write' && !s.writerPous.includes(u.pou)) s.writerPous.push(u.pou);
  }
  return s;
}

/** Replace a global identifier in ST text, leaving member names (a.NAME), comments and strings alone. */
export function renameInSt(text: string, oldName: string, newName: string, locals: Set<string> = new Set()): string {
  if (locals.has(oldName.toUpperCase())) return text;
  let toks: Token[];
  try { toks = lex(text); } catch { return text; }
  let out = '', last = 0;
  toks.forEach((t, i) => {
    if (t.kind !== 'id' || t.text !== oldName.toUpperCase()) return;
    const prev = toks[i - 1];
    if (prev && prev.kind === 'op' && prev.text === '.') return;
    const next = toks[i + 1];
    if (next && next.kind === 'op' && (next.text === ':=' || next.text === '=>') && prev && prev.kind === 'op' && (prev.text === '(' || prev.text === ',')) return;
    out += text.slice(last, t.pos) + newName;
    last = t.pos + t.raw.length;
  });
  return out + text.slice(last);
}

/** Rename a global variable in the tag list, the communication settings and every program unit. */
export function renameGlobal(p: Project, oldName: string, newName: string): Project {
  const O = oldName.toUpperCase();
  const r = (s: string | undefined, locals: Set<string>) => (s === undefined ? s : renameInSt(s, oldName, newName, locals));
  const pous = p.pous.map((pou) => {
    const L = declaredNames(pou.vars);
    if (L.has(O)) return pou;
    const n: ProjectPou = JSON.parse(JSON.stringify(pou));
    if (n.st !== undefined) n.st = r(n.st, L);
    for (const b of n.fbd?.blocks ?? []) { if (b.kind === 'input' || b.kind === 'output') b.expr = r(b.expr, L); if (b.instance) b.instance = r(b.instance, L); }
    const walk = (els: NonNullable<ProjectPou['ld']>['rungs'][number]['elements']) => {
      for (const e of els) {
        if (e.type === 'contact') e.var = r(e.var, L)!;
        else if (e.type === 'parallel') e.branches.forEach(walk);
        else { e.instance = r(e.instance, L)!; for (const k of Object.keys(e.params)) e.params[k] = r(e.params[k], L)!; }
      }
    };
    for (const rung of n.ld?.rungs ?? []) { walk(rung.elements); for (const c of rung.coils) c.var = r(c.var, L)!; }
    if (n.sfc) {
      for (const t of n.sfc.transitions) t.condition = r(t.condition, L)!;
      for (const a of n.sfc.actions) a.body = r(a.body, L)!;
      for (const s of n.sfc.steps) for (const a of s.actions) if (a.action.toUpperCase() === O) a.action = newName;
    }
    return n;
  });
  const tags = p.tags?.map((t) => (t.name.toUpperCase() === O ? { ...t, name: newName } : t));
  const ren = (s?: string) => (s && s.toUpperCase() === O ? newName : s);
  const comms = p.comms && {
    ...p.comms,
    poll: p.comms.poll.map((x) => ({ ...x, tag: ren(x.tag)!, statusTag: ren(x.statusTag) })),
    can: { ...p.comms.can, rx: p.comms.can.rx.map((x) => ({ ...x, tag: ren(x.tag)!, statusTag: ren(x.statusTag) })), tx: p.comms.can.tx.map((x) => ({ ...x, tag: ren(x.tag)! })) },
  };
  const objects = p.objects?.map((o) => (o.name.toUpperCase() === O ? { ...o, name: newName } : o));
  return { ...p, pous, tags, objects, comms, globals: renameInSt(p.globals, oldName, newName) };
}

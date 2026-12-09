// ST compiler: CompilationUnit(s) -> SPLC program image.
import type { CompilationUnit, Pou, VarDecl, TypeRef, Initializer, Expr, Stmt, CallArg, Pos, TypeDecl } from './ast';
import { parseST } from './parser';
import { CompileError } from './lexer';
import { Emitter } from './emitter';
import { SYSID } from './opcodes';
import {
  Type, ElemName, ElemType, FbType, StructType, Field, ELEM, elem, isElemName, sizeOf, alignOf, alignUp,
  layoutFields, nativeFbTypes, typeName, isInt, isFloat, isBool, sameType,
  StringType, isString, str, STRING_MAX_LEN,
} from './types';
import { buildImage, ImageTask } from './image';

export const DATA_BASE = 0x100;
export const MAX_DATA = 0x10000 - 0x100; // 65280: u16 addresses, data_base 0x100 (firmware 0.5+; older firmware: 32 KiB)
export const MAX_CODE = 252 * 1024; // firmware 0.5+ runs code from flash (older firmware: 96 KiB)

export interface SourceFile { name: string; text: string }
export interface TaskDef {
  name: string;
  intervalMs: number;
  priority?: number;
  watchdogMs?: number;
  programs: { instance: string; pou: string }[];
}
export interface CompileInput { sources: SourceFile[]; tasks: TaskDef[]; projectId?: Uint8Array; projectName?: string }

export interface Diagnostic { file: string; line: number; col: number; message: string; severity: 'error' | 'warning' }
export interface DebugVar { path: string; type: string; addr: number; bit: number | null; size: number }
export interface CompileResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  image?: Uint8Array;
  code?: Uint8Array;
  vars?: DebugVar[];
  labels?: Map<number, string>;
  stats?: { codeSize: number; dataSize: number; retainSize: number };
}

// ---------------- locations
type Loc =
  | { mode: 'abs'; addr: number }
  | { mode: 'this'; off: number }
  | { mode: 'bit'; addr: number; bit: number }
  | { mode: 'ind' } // address already on the stack
  | { mode: 'indbit' }; // byte address and bit number on the stack (VAR_IN_OUT BOOL)

interface VarSym {
  name: string;
  type: Type;
  loc?: Loc; // undefined for constants
  constValue?: ConstVal;
  dir: 'in' | 'out' | 'inout' | 'local' | 'global' | 'return' | 'temp';
  readonly?: boolean;
  /** VAR_IN_OUT: loc holds a UDINT pointer (BOOL: address * 8 + bit) to a variable of `type`. */
  ref?: boolean;
}

type ConstVal = { t: Type; v: bigint | number | boolean };

interface PouInfo {
  ast: Pou;
  file: string;
  kind: Pou['kind'];
  type?: FbType; // FB/program layout
  vars: Map<string, VarSym>;
  // functions
  frameAddr?: number;
  frameSize?: number;
  localsStart?: number; // offset in frame where locals (re-initialised each call) start
  templateAddr?: number;
  returnType?: Type;
  params?: { name: string; type: Type; dir: 'in' | 'out' | 'inout' }[];
  label: string;
  hiddenCounter: number;
  /** VAR_IN_OUT names -> referenced type */
  refTypes?: Map<string, Type>;
  /** STRING temporaries of this POU (one per string-valued call in a statement, reused across statements) */
  strTemps?: number[];
}

interface Lv { loc: Loc; type: Type; readonly?: boolean }

const SIGNED_UNSIGNED_RANK: ElemName[] = ['SINT', 'USINT', 'BYTE', 'INT', 'UINT', 'WORD', 'DINT', 'UDINT', 'DWORD', 'TIME', 'LINT', 'ULINT', 'LWORD'];

export function compileProject(input: CompileInput): CompileResult {
  const c = new Compiler(input);
  return c.run();
}

class Compiler {
  diags: Diagnostic[] = [];
  units: { file: string; unit: CompilationUnit }[] = [];
  typeDecls = new Map<string, { decl: TypeDecl; file: string }>();
  types = new Map<string, Type>();
  enumValues = new Map<string, ConstVal>();
  pous = new Map<string, PouInfo>();
  globals = new Map<string, VarSym>();
  natives = nativeFbTypes();
  em = new Emitter();
  init: Uint8Array = new Uint8Array(MAX_DATA);
  dataTop = DATA_BASE;
  retainStart = DATA_BASE;
  retainSize = 0;
  debugVars: DebugVar[] = [];
  file = '';
  cur!: PouInfo;
  loops: { exit: string; cont: string }[] = [];
  epilogue = '';
  resolving = new Set<string>();
  calledFunctions = new Map<string, Set<string>>();

  constructor(private input: CompileInput) {
    // identifiers are case-insensitive; the parser upper-cases them
    this.input = { ...input, tasks: input.tasks.map((t) => ({ ...t, programs: t.programs.map((p) => ({ instance: p.instance.toUpperCase(), pou: p.pou.toUpperCase() })) })) };
  }

  err(msg: string, pos?: Pos): never { throw new CompileError(msg, pos?.line ?? 0, pos?.col ?? 0); }

  run(): CompileResult {
    try {
      for (const s of this.input.sources) {
        this.file = s.name;
        try { this.units.push({ file: s.name, unit: parseST(s.text) }); }
        catch (e) { this.report(e); }
      }
      if (this.diags.length) return { ok: false, diagnostics: this.diags };
      this.collect();
      this.layoutGlobals();
      this.layoutPous();
      if (this.diags.length) return { ok: false, diagnostics: this.diags };
      const tasks = this.genAll();
      if (this.diags.length) return { ok: false, diagnostics: this.diags };
      this.checkRecursion();
      if (this.diags.length) return { ok: false, diagnostics: this.diags };
      const code = this.em.finish();
      const dataSize = this.dataTop - DATA_BASE;
      if (code.length > MAX_CODE) this.diags.push({ file: '', line: 0, col: 0, severity: 'error', message: `code size ${code.length} exceeds ${MAX_CODE}` });
      if (this.diags.length) return { ok: false, diagnostics: this.diags };
      const initData = this.init.slice(0, dataSize);
      const labels = new Map<number, string>();
      for (const p of this.pous.values()) { const a = this.em.labelAddr(p.label); if (a !== undefined) labels.set(a, p.ast.name); }
      tasks.forEach((t, i) => labels.set(t.entry, `TASK ${this.input.tasks[i].name}`));
      const image = buildImage({
        code, initData, dataSize, retainStart: this.retainSize ? this.retainStart : 0, retainSize: this.retainSize,
        tasks, projectId: this.input.projectId, vars: this.debugVars, projectName: this.input.projectName,
      });
      return {
        ok: true, diagnostics: this.diags, image, code, vars: this.debugVars, labels,
        stats: { codeSize: code.length, dataSize, retainSize: this.retainSize },
      };
    } catch (e) {
      this.report(e);
      return { ok: false, diagnostics: this.diags };
    }
  }

  report(e: unknown) {
    if (e instanceof CompileError) this.diags.push({ file: this.file, line: e.line, col: e.col, message: e.message, severity: 'error' });
    else this.diags.push({ file: this.file, line: 0, col: 0, message: 'internal error: ' + (e as Error).message + '\n' + (e as Error).stack, severity: 'error' });
  }

  // ---------------------------------------------------------------- declarations
  collect() {
    for (const { file, unit } of this.units) {
      for (const t of unit.types) {
        if (this.typeDecls.has(t.name) || isElemName(t.name)) { this.file = file; this.report(new CompileError(`type ${t.name} declared twice`, t.pos.line, t.pos.col)); }
        this.typeDecls.set(t.name, { decl: t, file });
      }
      for (const p of unit.pous) {
        if (this.pous.has(p.name) || this.natives.has(p.name)) { this.file = file; this.report(new CompileError(`POU ${p.name} declared twice`, p.pos.line, p.pos.col)); continue; }
        this.pous.set(p.name, { ast: p, file, kind: p.kind, vars: new Map(), label: `POU_${p.name}`, hiddenCounter: 0 });
      }
    }
    // enums first so constants are available
    for (const [name, { decl, file }] of this.typeDecls) {
      if (decl.kind !== 'enum') continue;
      this.file = file;
      let next = 0n;
      for (const v of decl.values) {
        if (v.value) next = BigInt(this.constInt(v.value));
        this.enumValues.set(v.name, { t: elem('INT'), v: next });
        this.enumValues.set(`${name}#${v.name}`, { t: elem('INT'), v: next });
        next++;
      }
      this.types.set(name, elem('INT'));
    }
  }

  resolveTypeName(name: string, pos: Pos): Type {
    if (isElemName(name)) return elem(name);
    if (name === 'STRING') return str();
    if (name === 'WSTRING') this.err('WSTRING is not supported; use STRING', pos);
    const known = this.types.get(name);
    if (known) return known;
    const nat = this.natives.get(name);
    if (nat) return nat;
    const td = this.typeDecls.get(name);
    if (td) {
      if (this.resolving.has(name)) this.err(`type ${name} contains itself`, pos);
      this.resolving.add(name);
      const saveFile = this.file;
      this.file = td.file;
      let t: Type;
      if (td.decl.kind === 'alias') t = this.resolveType(td.decl.type);
      else if (td.decl.kind === 'struct') {
        const fs: { name: string; type: Type; init?: Initializer }[] = [];
        for (const d of td.decl.fields) {
          const ft = this.resolveType(d.type);
          for (const n of d.names) fs.push({ name: n, type: ft, init: d.init });
        }
        const { fields, size } = layoutFields(fs);
        t = { kind: 'struct', name, fields, size };
      } else t = elem('INT');
      this.file = saveFile;
      this.resolving.delete(name);
      this.types.set(name, t);
      return t;
    }
    const pou = this.pous.get(name);
    if (pou && (pou.kind === 'FUNCTION_BLOCK' || pou.kind === 'PROGRAM')) return this.fbType(pou, pos);
    this.err(`unknown type '${name}'`, pos);
  }

  resolveType(r: TypeRef): Type {
    if (r.kind === 'named') return this.resolveTypeName(r.name, r.pos);
    if (r.kind === 'string') {
      const n = Number(this.constInt(r.len));
      if (n < 1 || n > STRING_MAX_LEN) this.err(`STRING length must be 1..${STRING_MAX_LEN}`, r.pos);
      return str(n);
    }
    let t = this.resolveType(r.elem);
    for (let i = r.ranges.length - 1; i >= 0; i--) {
      const lo = Number(this.constInt(r.ranges[i][0]));
      const hi = Number(this.constInt(r.ranges[i][1]));
      if (hi < lo) this.err('array upper bound below lower bound', r.pos);
      t = { kind: 'array', elem: t, lo, hi };
    }
    return t;
  }

  /** Layout of an FB or PROGRAM instance (lazily, with recursion check). */
  fbType(p: PouInfo, pos: Pos): FbType {
    if (p.type) return p.type;
    const key = 'POU:' + p.ast.name;
    if (this.resolving.has(key)) this.err(`function block ${p.ast.name} contains an instance of itself`, pos);
    this.resolving.add(key);
    const saveFile = this.file;
    this.file = p.file;
    this.addHiddenVars(p);
    const fs: { name: string; type: Type; dir: Field['dir']; init?: Initializer }[] = [];
    for (const sec of p.ast.sections) {
      if (sec.kind === 'VAR_EXTERNAL' || sec.kind === 'VAR_GLOBAL') continue;
      if (sec.kind === 'VAR_IN_OUT') {
        p.refTypes ??= new Map();
        for (const d of sec.decls) {
          if (d.init) this.err('VAR_IN_OUT cannot have an initial value', d.pos);
          const t = this.resolveType(d.type);
          for (const n of d.names) { p.refTypes.set(n, t); fs.push({ name: n, type: elem('UDINT'), dir: 'inout' }); }
        }
        continue;
      }
      for (const d of sec.decls) {
        if (d.at) this.err('AT is only allowed in VAR_GLOBAL', d.pos);
        if (sec.constant) continue;
        const t = this.resolveType(d.type);
        const dir: Field['dir'] = sec.kind === 'VAR_INPUT' ? 'in' : sec.kind === 'VAR_OUTPUT' ? 'out' : 'local';
        for (const n of d.names) fs.push({ name: n, type: t, dir, init: d.init });
      }
    }
    const { fields, size } = layoutFields(fs);
    p.type = { kind: 'fb', name: p.ast.name, fields, size, isProgram: p.kind === 'PROGRAM' };
    this.file = saveFile;
    this.resolving.delete(key);
    return p.type;
  }

  /** FOR loops with non-constant bounds need hidden variables; add their declarations. */
  addHiddenVars(p: PouInfo) {
    const extra: VarDecl[] = [];
    const visit = (stmts: Stmt[]) => {
      for (const s of stmts) {
        switch (s.kind) {
          case 'if': s.branches.forEach((b) => visit(b.body)); if (s.else) visit(s.else); break;
          case 'case': s.cases.forEach((c) => visit(c.body)); if (s.else) visit(s.else); break;
          case 'while': case 'repeat': visit(s.body); break;
          case 'for': {
            const id = p.hiddenCounter++;
            (s as Stmt & { hid?: number }).hid = id;
            extra.push({ names: [`__FOR_TO_${id}`, `__FOR_BY_${id}`], type: { kind: 'named', name: 'LINT', pos: s.pos }, pos: s.pos });
            visit(s.body);
            break;
          }
        }
      }
    };
    visit(p.ast.body);
    if (extra.length) p.ast.sections.push({ kind: 'VAR', constant: false, retain: false, decls: extra });
  }

  // ---------------------------------------------------------------- memory layout
  alloc(t: Type): number {
    this.dataTop = alignUp(this.dataTop, alignOf(t));
    const a = this.dataTop;
    this.dataTop += sizeOf(t);
    if (this.dataTop - DATA_BASE > MAX_DATA) this.err(`data size exceeds ${MAX_DATA} bytes`);
    return a;
  }

  layoutGlobals() {
    const secs: { file: string; sec: CompilationUnit['globals'][number] }[] = [];
    for (const { file, unit } of this.units) for (const sec of unit.globals) secs.push({ file, sec });
    // retain globals first, contiguous
    const ordered = [...secs.filter((s) => s.sec.retain), ...secs.filter((s) => !s.sec.retain)];
    let retainEnd = DATA_BASE;
    for (const { file, sec } of ordered) {
      this.file = file;
      try {
        for (const d of sec.decls) {
          const t = this.resolveType(d.type);
          for (const n of d.names) {
            if (this.globals.has(n)) this.err(`global ${n} declared twice`, d.pos);
            if (sec.constant && isString(t)) {  // string constant: read-only variable
              const a = this.alloc(t);
              this.writeInit(a, t, d.init, d.pos);
              this.globals.set(n, { name: n, type: t, loc: { mode: 'abs', addr: a }, dir: 'global', readonly: true });
              continue;
            }
            if (sec.constant) {
              if (!d.init || d.init.kind !== 'expr') this.err(`constant ${n} needs an initial value`, d.pos);
              this.globals.set(n, { name: n, type: t, dir: 'global', constValue: this.constValue(d.init.expr, t), readonly: true });
              continue;
            }
            let loc: Loc;
            if (d.at) {
              loc = this.directLoc(d.at, t, d.pos);
            } else {
              const a = this.alloc(t);
              loc = { mode: 'abs', addr: a };
              this.writeInit(a, t, d.init, d.pos);
              if (sec.retain) retainEnd = this.dataTop;
            }
            this.globals.set(n, { name: n, type: t, loc, dir: 'global', readonly: false });
            this.addDebug(n, t, loc);
          }
        }
      } catch (e) { this.report(e); }
    }
    this.retainStart = DATA_BASE;
    this.retainSize = retainEnd - DATA_BASE;
    this.dataTop = alignUp(this.dataTop, 8);
  }

  directLoc(addr: string, t: Type, pos: Pos): Loc {
    const m = /^%([IQM])([XBWDL]?)(\d+)(?:\.(\d+))?$/.exec(addr);
    if (!m) this.err(`bad direct address ${addr}`, pos);
    const base = { I: 0, Q: 0x40, M: 0x80 }[m[1] as 'I' | 'Q' | 'M'];
    const limit = m[1] === 'M' ? 128 : 64;
    const size = m[2] || (m[4] !== undefined ? 'X' : '');
    const byte = parseInt(m[3]);
    if (size === 'X') {
      if (m[4] === undefined) this.err(`bit address needs .bit: ${addr}`, pos);
      const bit = parseInt(m[4]);
      if (bit > 7) this.err(`bit number must be 0..7: ${addr}`, pos);
      if (!isBool(t)) this.err(`${addr} is a bit address; the variable must be BOOL`, pos);
      if (byte >= limit) this.err(`${addr} out of range`, pos);
      return { mode: 'bit', addr: base + byte, bit };
    }
    const sz = { B: 1, W: 2, D: 4, L: 8, '': 0 }[size as 'B']!;
    if (t.kind !== 'elem') this.err('located variables must have an elementary type', pos);
    if (sz && ELEM[t.name].size !== sz) this.err(`${addr} is ${sz} byte(s) but ${t.name} is ${ELEM[t.name].size}`, pos);
    if (byte + sizeOf(t) > limit) this.err(`${addr} out of range`, pos);
    return { mode: 'abs', addr: base + byte };
  }

  layoutPous() {
    // program instances from task config
    for (const task of this.input.tasks) {
      for (const pr of task.programs) {
        const p = this.pous.get(pr.pou);
        this.file = 'tasks';
        try {
          if (!p || p.kind !== 'PROGRAM') this.err(`task ${task.name}: '${pr.pou}' is not a PROGRAM`);
          if (this.globals.has(pr.instance)) this.err(`program instance name ${pr.instance} clashes with a global`);
          const t = this.fbType(p, p.ast.pos);
          const a = this.alloc(t);
          this.writeInit(a, t, undefined, p.ast.pos);
          const loc: Loc = { mode: 'abs', addr: a };
          this.globals.set(pr.instance, { name: pr.instance, type: t, loc, dir: 'global', readonly: true });
          this.addDebug(pr.instance, t, loc);
        } catch (e) { this.report(e); }
      }
    }
    // per-POU symbol tables, function frames
    for (const p of this.pous.values()) {
      this.file = p.file;
      try { this.buildScope(p); } catch (e) { this.report(e); }
    }
  }

  buildScope(p: PouInfo) {
    if (p.kind === 'FUNCTION') {
      this.addHiddenVars(p);
      p.returnType = this.resolveType(p.ast.returnType!);
      p.params = [];
      const frameFields: { name: string; type: Type; dir: Field['dir']; init?: Initializer; pos: Pos }[] = [];
      frameFields.push({ name: p.ast.name, type: p.returnType, dir: 'out', pos: p.ast.pos });
      const locals: typeof frameFields = [];
      for (const sec of p.ast.sections) {
        if (sec.kind === 'VAR_EXTERNAL' || sec.kind === 'VAR_GLOBAL') continue;
        if (sec.kind === 'VAR_IN_OUT') {
          p.refTypes ??= new Map();
          for (const d of sec.decls) {
            if (d.init) this.err('VAR_IN_OUT cannot have an initial value', d.pos);
            const t = this.resolveType(d.type);
            for (const n of d.names) { p.refTypes.set(n, t); frameFields.push({ name: n, type: elem('UDINT'), dir: 'in', pos: d.pos }); p.params.push({ name: n, type: t, dir: 'inout' }); }
          }
          continue;
        }
        for (const d of sec.decls) {
          const t = this.resolveType(d.type);
          for (const n of d.names) {
            if (sec.constant) {
              if (!d.init || d.init.kind !== 'expr') this.err(`constant ${n} needs an initial value`, d.pos);
              p.vars.set(n, { name: n, type: t, dir: 'local', constValue: this.constValue(d.init.expr, t), readonly: true });
              continue;
            }
            if (sec.kind === 'VAR_INPUT') { frameFields.push({ name: n, type: t, dir: 'in', init: d.init, pos: d.pos }); p.params.push({ name: n, type: t, dir: 'in' }); }
            else if (sec.kind === 'VAR_OUTPUT') { frameFields.push({ name: n, type: t, dir: 'out', init: d.init, pos: d.pos }); p.params.push({ name: n, type: t, dir: 'out' }); }
            else locals.push({ name: n, type: t, dir: 'local', init: d.init, pos: d.pos });
          }
        }
      }
      // outputs are re-initialised too, so put them with locals
      const ins = frameFields.filter((f) => f.dir === 'in');
      const reinit = [...frameFields.filter((f) => f.dir !== 'in'), ...locals];
      const lay = layoutFields([...ins, ...reinit]);
      const frameAddr = this.alloc({ kind: 'struct', name: '', fields: [], size: lay.size });
      p.frameAddr = frameAddr;
      p.frameSize = lay.size;
      const firstReinit = lay.fields.find((f) => f.dir !== 'in');
      p.localsStart = firstReinit ? firstReinit.offset : lay.size;
      for (const f of lay.fields) {
        const src = [...ins, ...reinit].find((x) => x.name === f.name)!;
        const rt = p.refTypes?.get(f.name);
        const sym: VarSym = rt
          ? { name: f.name, type: rt, loc: { mode: 'abs', addr: frameAddr + f.offset }, dir: 'inout', ref: true }
          : { name: f.name, type: f.type, loc: { mode: 'abs', addr: frameAddr + f.offset }, dir: f.name === p.ast.name ? 'return' : (f.dir as VarSym['dir']) };
        p.vars.set(f.name, sym);
        this.writeInit(frameAddr + f.offset, f.type, src.init, src.pos);
      }
      // template copy of the re-initialised part
      const reinitSize = lay.size - p.localsStart;
      if (reinitSize > 0) {
        const tpl = this.alloc({ kind: 'struct', name: '', fields: [], size: reinitSize });
        this.init.copyWithin(tpl - DATA_BASE, frameAddr + p.localsStart - DATA_BASE, frameAddr + lay.size - DATA_BASE);
        p.templateAddr = tpl;
      }
      return;
    }
    const t = this.fbType(p, p.ast.pos);
    for (const f of t.fields) {
      const rt = p.refTypes?.get(f.name);
      if (rt) p.vars.set(f.name, { name: f.name, type: rt, loc: { mode: 'this', off: f.offset }, dir: 'inout', ref: true });
      else p.vars.set(f.name, { name: f.name, type: f.type, loc: { mode: 'this', off: f.offset }, dir: f.dir === 'in' ? 'in' : f.dir === 'out' ? 'out' : 'local' });
    }
    for (const sec of p.ast.sections) {
      if (!sec.constant) continue;
      for (const d of sec.decls) {
        const ty = this.resolveType(d.type);
        for (const n of d.names) {
          if (!d.init || d.init.kind !== 'expr') this.err(`constant ${n} needs an initial value`, d.pos);
          p.vars.set(n, { name: n, type: ty, dir: 'local', constValue: this.constValue(d.init.expr, ty), readonly: true });
        }
      }
    }
  }

  addDebug(path: string, t: Type, loc: Loc, depth = 0) {
    if (depth > 6 || this.debugVars.length > 4000) return;
    if (loc.mode === 'bit') { this.debugVars.push({ path, type: 'BOOL', addr: loc.addr, bit: loc.bit, size: 1 }); return; }
    if (loc.mode !== 'abs') return;
    if (t.kind === 'elem') { this.debugVars.push({ path, type: t.name, addr: loc.addr, bit: null, size: sizeOf(t) }); return; }
    if (t.kind === 'string') { this.debugVars.push({ path, type: 'STRING', addr: loc.addr, bit: null, size: sizeOf(t) }); return; }
    if (t.kind === 'array') {
      const es = sizeOf(t.elem);
      const n = Math.min(t.hi - t.lo + 1, 256);
      for (let i = 0; i < n; i++) this.addDebug(`${path}[${t.lo + i}]`, t.elem, { mode: 'abs', addr: loc.addr + i * es }, depth + 1);
      return;
    }
    for (const f of t.fields) {
      if (f.dir === 'hidden' || f.dir === 'inout' || f.name.startsWith('__')) continue;
      this.addDebug(`${path}.${f.name}`, f.type, { mode: 'abs', addr: loc.addr + f.offset }, depth + 1);
    }
  }

  // ---------------------------------------------------------------- init image
  writeInit(addr: number, t: Type, init: Initializer | undefined, pos: Pos) {
    const off = addr - DATA_BASE;
    if (t.kind === 'string') {
      this.init[off] = t.len;
      this.init[off + 1] = 0;
      if (!init) return;
      if (init.kind !== 'expr' || init.expr.kind !== 'str') this.err('a STRING needs a string literal as initial value', pos);
      const b = this.strBytes(init.expr.value, pos);
      if (b.length > t.len) this.err(`initial value is longer than STRING[${t.len}]`, pos);
      this.init[off + 1] = b.length;
      this.init.set(b, off + 2);
      return;
    }
    if (t.kind === 'elem') {
      if (!init) return;
      if (init.kind !== 'expr') this.err('initializer does not match type', pos);
      this.writeConst(off, t, this.constValue(init.expr, t));
      return;
    }
    if (t.kind === 'array') {
      const es = sizeOf(t.elem);
      const count = t.hi - t.lo + 1;
      if (init) {
        if (init.kind !== 'array') this.err('array initializer must be [ ... ]', pos);
        let i = 0;
        for (const it of init.items) {
          const reps = it.count ? Number(this.constInt(it.count)) : 1;
          for (let r = 0; r < reps; r++) {
            if (i >= count) this.err('too many array initializer values', pos);
            this.writeInit(addr + i * es, t.elem, it.value, pos);
            i++;
          }
        }
      } else if (t.elem.kind !== 'elem') {
        for (let i = 0; i < count; i++) this.writeInit(addr + i * es, t.elem, undefined, pos);
      }
      return;
    }
    // struct or fb: field defaults then overrides
    const overrides = new Map<string, Initializer>();
    if (init) {
      if (init.kind !== 'struct') this.err('struct initializer must be (field := value, ...)', pos);
      for (const f of init.fields) overrides.set(f.name, f.value);
    }
    const defaults = this.fieldDefaults(t);
    for (const f of t.fields) {
      const ov = overrides.get(f.name) ?? defaults.get(f.name);
      overrides.delete(f.name);
      this.writeInit(addr + f.offset, f.type, ov, pos);
    }
    if (overrides.size) this.err(`unknown field ${[...overrides.keys()][0]} in initializer`, pos);
  }

  strBytes(s: string, pos: Pos): Uint8Array {
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c > 255) this.err('STRING holds 8-bit characters (Latin-1) only', pos);
      b[i] = c;
    }
    if (b.length > STRING_MAX_LEN) this.err(`string literal longer than ${STRING_MAX_LEN} characters`, pos);
    return b;
  }
  private strLits = new Map<string, number>();
  /** Address of a read-only string constant in the data area. */
  strConst(s: string, pos: Pos): number {
    const hit = this.strLits.get(s);
    if (hit !== undefined) return hit;
    const b = this.strBytes(s, pos);
    const t = str(Math.max(1, b.length));
    const a = this.alloc(t);
    this.init[a - DATA_BASE] = t.len;
    this.init[a - DATA_BASE + 1] = b.length;
    this.init.set(b, a - DATA_BASE + 2);
    this.strLits.set(s, a);
    return a;
  }
  strTempIdx = 0;
  /** A STRING[254] temporary for the current statement. */
  strTemp(): number {
    const p = this.cur;
    p.strTemps ??= [];
    if (this.strTempIdx >= p.strTemps.length) {
      const a = this.alloc(str(STRING_MAX_LEN));
      this.init[a - DATA_BASE] = STRING_MAX_LEN;
      p.strTemps.push(a);
    }
    return p.strTemps[this.strTempIdx++];
  }

  fieldDefaults(t: StructType | FbType): Map<string, Initializer> {
    const m = new Map<string, Initializer>();
    if (t.kind === 'struct') {
      const td = this.typeDecls.get(t.name);
      if (td && td.decl.kind === 'struct') for (const d of td.decl.fields) if (d.init) for (const n of d.names) m.set(n, d.init);
    } else if (!t.native) {
      const p = this.pous.get(t.name);
      if (p) for (const sec of p.ast.sections) for (const d of sec.decls) if (d.init) for (const n of d.names) m.set(n, d.init);
    }
    return m;
  }

  writeConst(off: number, t: ElemType, cv: ConstVal) {
    const dv = new DataView(this.init.buffer);
    const v = cv.v;
    const num = typeof v === 'boolean' ? (v ? 1 : 0) : v;
    switch (t.name) {
      case 'REAL': dv.setFloat32(off, Number(num), true); return;
      case 'LREAL': dv.setFloat64(off, Number(num), true); return;
    }
    const big = BigInt.asIntN(64, typeof num === 'number' ? BigInt(Math.trunc(num)) : num);
    const size = ELEM[t.name].size;
    if (size === 8) dv.setBigInt64(off, big, true);
    else if (size === 4) dv.setUint32(off, Number(BigInt.asUintN(32, big)), true);
    else if (size === 2) dv.setUint16(off, Number(BigInt.asUintN(16, big)), true);
    else dv.setUint8(off, Number(BigInt.asUintN(8, big)));
  }

  // ---------------------------------------------------------------- constants
  constInt(e: Expr): bigint {
    const cv = this.evalConst(e);
    if (!cv || typeof cv.v === 'number' && !Number.isInteger(cv.v)) this.err('expected a constant integer expression', e.pos);
    return typeof cv.v === 'boolean' ? (cv.v ? 1n : 0n) : BigInt(cv.v);
  }

  constValue(e: Expr, t: Type): ConstVal {
    const cv = this.evalConst(e);
    if (!cv) this.err('initial value must be a constant expression', e.pos);
    if (t.kind !== 'elem') this.err(`cannot initialise ${typeName(t)} with a single value`, e.pos);
    if (isFloat(t)) return { t, v: typeof cv.v === 'boolean' ? (cv.v ? 1 : 0) : Number(cv.v) };
    if (isBool(t)) {
      if (!isBool(cv.t) && !(typeof cv.v === 'bigint' && (cv.v === 0n || cv.v === 1n))) this.err('BOOL needs TRUE or FALSE', e.pos);
      return { t, v: typeof cv.v === 'boolean' ? cv.v : cv.v !== 0n };
    }
    if (isFloat(cv.t)) this.err(`cannot initialise ${t.name} with a REAL value`, e.pos);
    const big = typeof cv.v === 'boolean' ? (cv.v ? 1n : 0n) : BigInt(cv.v);
    return { t, v: big };
  }

  evalConst(e: Expr): ConstVal | undefined {
    switch (e.kind) {
      case 'int': return { t: e.typePrefix && isElemName(e.typePrefix) ? elem(e.typePrefix) : elem('DINT'), v: e.value };
      case 'real': return { t: elem(e.typePrefix === 'LREAL' ? 'LREAL' : 'REAL'), v: e.value };
      case 'bool': return { t: elem('BOOL'), v: e.value };
      case 'time': return { t: elem('TIME'), v: BigInt(e.value) };
      case 'name': {
        const s = this.cur?.vars.get(e.name) ?? this.globals.get(e.name);
        if (s?.constValue) return s.constValue;
        return this.enumValues.get(e.name);
      }
      case 'unary': {
        const v = this.evalConst(e.expr);
        if (!v) return undefined;
        if (e.op === '-') return { t: v.t, v: typeof v.v === 'bigint' ? -v.v : -(v.v as number) };
        if (e.op === 'NOT' && typeof v.v === 'boolean') return { t: v.t, v: !v.v };
        return e.op === '+' ? v : undefined;
      }
      case 'binary': {
        const a = this.evalConst(e.left), b = this.evalConst(e.right);
        if (!a || !b) return undefined;
        if (typeof a.v === 'bigint' && typeof b.v === 'bigint') {
          const x = a.v, y = b.v;
          const r = ({ '+': x + y, '-': x - y, '*': x * y, '/': y !== 0n ? x / y : undefined, MOD: y !== 0n ? x % y : undefined } as Record<string, bigint | undefined>)[e.op];
          return r === undefined ? undefined : { t: a.t, v: r };
        }
        if (typeof a.v !== 'boolean' && typeof b.v !== 'boolean') {
          const x = Number(a.v), y = Number(b.v);
          const r = ({ '+': x + y, '-': x - y, '*': x * y, '/': x / y } as Record<string, number>)[e.op];
          return r === undefined ? undefined : { t: elem('LREAL'), v: r };
        }
        return undefined;
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------- code generation driver
  genAll(): ImageTask[] {
    // bodies
    for (const p of this.pous.values()) {
      this.file = p.file;
      this.cur = p;
      try { this.genPou(p); } catch (e) { this.report(e); }
    }
    // task entries
    const tasks: ImageTask[] = [];
    this.input.tasks.forEach((task, i) => {
      if (task.programs.length === 0) { this.file = 'tasks'; this.report(new CompileError(`task ${task.name} has no programs`)); }
      const lbl = `TASK_${i}`;
      this.em.mark(lbl);
      for (const pr of task.programs) {
        const g = this.globals.get(pr.instance);
        const p = this.pous.get(pr.pou);
        if (!g || !p || g.loc?.mode !== 'abs') continue;
        this.em.emit('CALLFB', p.label, g.loc.addr);
      }
      this.em.emit('HALT');
      tasks.push({ entry: this.em.labelAddr(lbl)!, intervalMs: task.intervalMs, priority: task.priority ?? i, watchdogMs: task.watchdogMs ?? 0 });
    });
    if (tasks.length < 1 || tasks.length > 8) { this.file = 'tasks'; this.report(new CompileError('a resource needs 1 to 8 tasks')); }
    return tasks;
  }

  genPou(p: PouInfo) {
    const em = this.em;
    em.mark(p.label);
    this.epilogue = em.newLabel('RET');
    if (p.kind === 'FUNCTION' && p.templateAddr !== undefined) {
      em.pushInt(p.frameAddr! + p.localsStart!);
      em.pushInt(p.templateAddr);
      em.emit('MEMCPY', p.frameSize! - p.localsStart!);
    }
    this.genStmts(p.ast.body);
    em.mark(this.epilogue);
    em.emit('RET');
  }

  checkRecursion() {
    const visiting = new Set<string>(), done = new Set<string>();
    const visit = (f: string, path: string[]) => {
      if (done.has(f)) return;
      if (visiting.has(f)) { this.diags.push({ file: this.pous.get(f)?.file ?? '', line: 0, col: 0, severity: 'error', message: `recursion is not allowed: ${[...path, f].join(' -> ')}` }); return; }
      visiting.add(f);
      for (const g of this.calledFunctions.get(f) ?? []) visit(g, [...path, f]);
      visiting.delete(f);
      done.add(f);
    };
    for (const f of this.calledFunctions.keys()) visit(f, []);
  }

  // ---------------------------------------------------------------- statements
  genStmts(ss: Stmt[]) { for (const s of ss) this.genStmt(s); }

  genStmt(s: Stmt) {
    const em = this.em;
    this.strTempIdx = 0;
    switch (s.kind) {
      case 'assign': {
        const lv = this.lvalue(s.target, true);
        if (lv.readonly) this.err('cannot assign to a constant or read-only variable', s.pos);
        if (isString(lv.type)) {
          if (lv.loc.mode !== 'ind') this.addrOf(lv.loc);
          this.genStrAddr(s.value);
          em.emit('SYS', SYSID.STR_ASSIGN);
          return;
        }
        if (lv.type.kind !== 'elem') {
          // aggregate copy
          if (lv.loc.mode !== 'ind') this.addrOf(lv.loc); // dst (an 'ind' address is already on the stack)
          const rt = this.lvalue(s.value, false);
          if (!sameType(rt.type, lv.type)) this.err(`type mismatch: ${typeName(rt.type)} to ${typeName(lv.type)}`, s.pos);
          if (rt.loc.mode !== 'ind') this.addrOf(rt.loc); // src
          em.emit('MEMCPY', sizeOf(lv.type));
          return;
        }
        this.genExpr(s.value, lv.type);
        this.store(lv.loc, lv.type);
        return;
      }
      case 'call': this.genCallStmt(s.callee, s.args, s.pos); return;
      case 'if': {
        const end = em.newLabel();
        for (const b of s.branches) {
          const next = em.newLabel();
          this.genCond(b.cond);
          em.emit('JZ', next);
          this.genStmts(b.body);
          em.emit('JMP', end);
          em.mark(next);
        }
        if (s.else) this.genStmts(s.else);
        em.mark(end);
        return;
      }
      case 'case': {
        const selT = this.genExpr(s.selector);
        if (!isInt(selT)) this.err('CASE selector must be an integer or enum', s.pos);
        const end = em.newLabel();
        const bodies = s.cases.map(() => em.newLabel());
        s.cases.forEach((c, i) => {
          for (const l of c.labels) {
            if (l.kind === 'value') {
              em.emit('DUP'); em.pushInt(this.constInt(l.value)); em.emit('EQ');
            } else {
              em.emit('DUP'); em.pushInt(this.constInt(l.lo)); em.emit('GE');
              em.emit('OVER'); em.pushInt(this.constInt(l.hi)); em.emit('LE');
              em.emit('AND');
            }
            em.emit('JNZ', bodies[i]);
          }
        });
        em.emit('DROP');
        if (s.else) this.genStmts(s.else);
        em.emit('JMP', end);
        s.cases.forEach((c, i) => {
          em.mark(bodies[i]);
          em.emit('DROP');
          this.genStmts(c.body);
          em.emit('JMP', end);
        });
        em.mark(end);
        return;
      }
      case 'for': {
        const hid = (s as Stmt & { hid?: number }).hid!;
        const v = this.lookup(s.var, s.pos);
        if (!v.loc || v.readonly || !isInt(v.type)) this.err('FOR variable must be a writable integer variable', s.pos);
        const vt = v.type;
        const toSym = this.lookup(`__FOR_TO_${hid}`, s.pos), bySym = this.lookup(`__FOR_BY_${hid}`, s.pos);
        const byConst = s.by ? this.evalConst(s.by) : { t: elem('DINT'), v: 1n };
        this.genExpr(s.from, vt); this.store(v.loc, vt);
        this.genExpr(s.to, vt); this.store(toSym.loc!, toSym.type);
        if (!byConst) { this.genExpr(s.by!, vt); this.store(bySym.loc!, bySym.type); }
        const top = em.newLabel(), cont = em.newLabel(), exit = em.newLabel();
        em.mark(top);
        this.load(v.loc, vt);
        this.load(toSym.loc!, toSym.type);
        if (byConst) {
          const neg = BigInt(byConst.v as bigint) < 0n;
          em.emit(neg ? 'GE' : 'LE');
        } else {
          // (by >= 0 AND v <= to) OR (by < 0 AND v >= to)
          em.emit('LE');
          this.load(bySym.loc!, bySym.type); em.pushInt(0); em.emit('GE'); em.emit('AND');
          this.load(v.loc, vt); this.load(toSym.loc!, toSym.type); em.emit('GE');
          this.load(bySym.loc!, bySym.type); em.pushInt(0); em.emit('LT'); em.emit('AND');
          em.emit('OR');
        }
        em.emit('JZ', exit);
        this.loops.push({ exit, cont });
        this.genStmts(s.body);
        this.loops.pop();
        em.mark(cont);
        this.load(v.loc, vt);
        if (byConst) em.pushInt(byConst.v as bigint); else this.load(bySym.loc!, bySym.type);
        em.emit('ADD');
        // stop if the increment wrapped past the type range
        this.store(v.loc, vt);
        em.emit('JMP', top);
        em.mark(exit);
        return;
      }
      case 'while': {
        const top = em.newLabel(), exit = em.newLabel();
        em.mark(top);
        this.genCond(s.cond);
        em.emit('JZ', exit);
        this.loops.push({ exit, cont: top });
        this.genStmts(s.body);
        this.loops.pop();
        em.emit('JMP', top);
        em.mark(exit);
        return;
      }
      case 'repeat': {
        const top = em.newLabel(), exit = em.newLabel(), cont = em.newLabel();
        em.mark(top);
        this.loops.push({ exit, cont });
        this.genStmts(s.body);
        this.loops.pop();
        em.mark(cont);
        this.genCond(s.cond);
        em.emit('JZ', top);
        em.mark(exit);
        return;
      }
      case 'exit': {
        const l = this.loops[this.loops.length - 1];
        if (!l) this.err('EXIT outside a loop', s.pos);
        em.emit('JMP', l.exit); return;
      }
      case 'continue': {
        const l = this.loops[this.loops.length - 1];
        if (!l) this.err('CONTINUE outside a loop', s.pos);
        em.emit('JMP', l.cont); return;
      }
      case 'return': em.emit('JMP', this.epilogue); return;
      case 'empty': return;
    }
  }

  genCond(e: Expr) {
    const t = this.genExpr(e, elem('BOOL'));
    if (!isBool(t)) this.err(`condition must be BOOL, found ${typeName(t)}`, e.pos);
  }

  // ---------------------------------------------------------------- names and lvalues
  lookup(name: string, pos: Pos): VarSym {
    const s = this.cur.vars.get(name) ?? this.globals.get(name);
    if (s) return s;
    const ev = this.enumValues.get(name);
    if (ev) return { name, type: ev.t, constValue: ev, dir: 'global', readonly: true };
    this.err(`unknown variable '${name}'`, pos);
  }

  /** Resolve an lvalue. May emit code (for 'ind' locations the address is left on the stack). */
  lvalue(e: Expr, forWrite: boolean): Lv {
    switch (e.kind) {
      case 'name': {
        const s = this.lookup(e.name, e.pos);
        if (!s.loc) this.err(`'${e.name}' is a constant`, e.pos);
        if (s.ref) return { loc: this.deref(s), type: s.type };
        return { loc: s.loc, type: s.type, readonly: s.readonly || (forWrite && this.cur.kind === 'FUNCTION' && s.dir === 'in') };
      }
      case 'addr': {
        const m = /^%([IQM])([XBWDL]?)/.exec(e.addr)!;
        const size = m[2] || 'X';
        const t = elem(({ X: 'BOOL', B: 'BYTE', W: 'WORD', D: 'DWORD', L: 'LWORD' } as Record<string, ElemName>)[size]);
        return { loc: this.directLoc(e.addr, t, e.pos), type: t, readonly: forWrite && m[1] === 'I' };
      }
      case 'member': {
        const base = this.lvalue(e.obj, forWrite);
        const t = base.type;
        if (t.kind !== 'struct' && t.kind !== 'fb') this.err(`'${typeName(t)}' has no member '${e.name}'`, e.pos);
        const f = t.fields.find((x) => x.name === e.name);
        if (!f || f.dir === 'hidden') this.err(`'${t.name}' has no member '${e.name}'`, e.pos);
        if (f.dir === 'inout') this.err(`VAR_IN_OUT ${t.name}.${e.name} can only be used inside ${t.name}`, e.pos);
        let readonly = base.readonly;
        if (t.kind === 'fb' && forWrite && !this.isOwnInstance(e.obj) && f.dir !== 'in') readonly = true;
        if (t.kind === 'fb' && forWrite && f.dir === 'local' && !this.isOwnInstance(e.obj)) this.err(`cannot access internal variable ${t.name}.${e.name}`, e.pos);
        return { loc: this.offsetLoc(base.loc, f.offset), type: f.type, readonly };
      }
      case 'index': {
        let lv = this.lvalue(e.obj, forWrite);
        for (const ix of e.indices) {
          const t = lv.type;
          if (t.kind !== 'array') this.err('indexing a non-array', e.pos);
          const es = sizeOf(t.elem);
          const cv = this.evalConst(ix);
          if (cv && typeof cv.v === 'bigint' && lv.loc.mode !== 'ind') {
            const i = Number(cv.v);
            if (i < t.lo || i > t.hi) this.err(`index ${i} out of bounds ${t.lo}..${t.hi}`, ix.pos);
            lv = { loc: this.offsetLoc(lv.loc, (i - t.lo) * es), type: t.elem, readonly: lv.readonly };
            continue;
          }
          this.addrOf(lv.loc);
          const it = this.genExpr(ix, elem('DINT'));
          if (!isInt(it)) this.err('array index must be an integer', ix.pos);
          this.em.emit('INDEX', es, t.lo, t.hi - t.lo + 1);
          lv = { loc: { mode: 'ind' }, type: t.elem, readonly: lv.readonly };
        }
        return lv;
      }
    }
    this.err('expression is not assignable', e.pos);
  }

  isOwnInstance(e: Expr): boolean { return false && !!e; }

  /** Type of an lvalue expression, without emitting code. */
  lvType(e: Expr): Type {
    switch (e.kind) {
      case 'name': return this.lookup(e.name, e.pos).type;
      case 'addr': {
        const m = /^%([IQM])([XBWDL]?)/.exec(e.addr)!;
        return elem(({ X: 'BOOL', '': 'BOOL', B: 'BYTE', W: 'WORD', D: 'DWORD', L: 'LWORD' } as Record<string, ElemName>)[m[2]]);
      }
      case 'member': {
        const t = this.lvType(e.obj);
        if (t.kind !== 'struct' && t.kind !== 'fb') this.err(`'${typeName(t)}' has no member '${e.name}'`, e.pos);
        const f = t.fields.find((x) => x.name === e.name);
        if (!f || f.dir === 'hidden') this.err(`'${t.name}' has no member '${e.name}'`, e.pos);
        return f.type;
      }
      case 'index': {
        let t = this.lvType(e.obj);
        for (let i = 0; i < e.indices.length; i++) {
          if (t.kind !== 'array') this.err('indexing a non-array', e.pos);
          t = t.elem;
        }
        return t;
      }
    }
    this.err('expression is not a variable', e.pos);
  }

  /** Load a VAR_IN_OUT pointer; returns the location of the referenced variable. */
  deref(s: VarSym): Loc {
    this.load(s.loc!, elem('UDINT'));
    if (isBool(s.type)) {  // address * 8 + bit -> address, bit
      const em = this.em;
      em.emit('DUP'); em.pushInt(3); em.emit('SHR'); em.emit('SWAP'); em.pushInt(7); em.emit('AND');
      return { mode: 'indbit' };
    }
    return { mode: 'ind' };
  }

  /** Push the VAR_IN_OUT pointer value for argument e (must be a variable of type t). */
  refOf(e: Expr, t: Type, pos: Pos) {
    const em = this.em;
    if (!['name', 'member', 'index', 'addr'].includes(e.kind)) this.err('a VAR_IN_OUT argument must be a variable', pos);
    const lv = this.lvalue(e, true);
    if (lv.readonly) this.err('a VAR_IN_OUT argument must be writable (not a constant or input)', pos);
    if (!sameType(lv.type, t)) this.err(`VAR_IN_OUT type mismatch: ${typeName(lv.type)} for ${typeName(t)}`, pos);
    const l = lv.loc;
    if (isBool(t)) {
      switch (l.mode) {
        case 'abs': em.pushInt(l.addr * 8); return;
        case 'bit': em.pushInt(l.addr * 8 + l.bit); return;
        case 'this': em.emit('ADDR_T', l.off); em.pushInt(3); em.emit('SHL'); return;
        case 'ind': em.pushInt(3); em.emit('SHL'); return;
        case 'indbit': em.emit('SWAP'); em.pushInt(3); em.emit('SHL'); em.emit('ADD'); return;
      }
    }
    this.addrOf(l);
  }

  /** Push the address of a STRING value (variable, literal or string function result). */
  genStrAddr(e: Expr) {
    const em = this.em;
    if (e.kind === 'str') { em.pushInt(this.strConst(e.value, e.pos)); return; }
    if (e.kind === 'call') { this.genStrCall(e); return; }
    if (e.kind === 'name' || e.kind === 'member' || e.kind === 'index') {
      const lv = this.lvalue(e, false);
      if (!isString(lv.type)) this.err(`expected a STRING, found ${typeName(lv.type)}`, e.pos);
      this.addrOf(lv.loc);
      return;
    }
    if (e.kind === 'binary' && e.op === '+') this.err('operator + is not defined for STRING (use CONCAT)', e.pos);
    this.err('expected a STRING value', e.pos);
  }

  static STR_FNS = ['CONCAT', 'LEFT', 'RIGHT', 'MID', 'INSERT', 'DELETE', 'REPLACE'];

  /** String-valued call: result in a temporary; its address is left on the stack. */
  genStrCall(e: Extract<Expr, { kind: 'call' }>) {
    const em = this.em;
    const args = e.args, pos = e.pos;
    const want = (n: number) => { if (args.length !== n) this.err(`${e.name} expects ${n} argument(s)`, pos); };
    const arg = (name: string, i: number) => args.find((a) => a.name === name)?.value ?? (args[i] && !args[i].name ? args[i].value : undefined) ?? this.err(`${e.name}: missing ${name}`, pos);
    const int = (x: Expr) => { const t = this.genExpr(x, elem('DINT')); if (!isInt(t)) this.err(`${e.name}: expected an integer`, x.pos); };
    const p = this.pous.get(e.name);
    if (p && p.kind === 'FUNCTION') {
      if (!p.returnType || !isString(p.returnType)) this.err(`${e.name} does not return a STRING`, pos);
      const tmp = this.strTemp();  // reserve before the call: arguments may use temporaries too
      this.genUserFunctionCall(p, args, pos);
      const rv = p.vars.get(p.ast.name)!;
      em.pushInt(tmp); this.addrOf(rv.loc!); em.emit('SYS', SYSID.STR_ASSIGN);
      em.pushInt(tmp);
      return;
    }
    const conv = /^([A-Z]+)_TO_STRING$/.exec(e.name);
    const tmp = this.strTemp();
    if (conv) {
      want(1);
      if (!isElemName(conv[1])) this.err(`unknown conversion ${e.name}`, pos);
      const from = elem(conv[1]);
      em.pushInt(tmp);
      if (isBool(from)) {
        const t1 = em.newLabel(), end = em.newLabel();
        this.genExpr(args[0].value, from);
        em.emit('JNZ', t1); em.pushInt(this.strConst('FALSE', pos)); em.emit('JMP', end);
        em.mark(t1); em.pushInt(this.strConst('TRUE', pos)); em.mark(end);
        em.emit('SYS', SYSID.STR_ASSIGN);
      } else if (isFloat(from)) {
        this.genExpr(args[0].value, from);
        em.pushInt(from.name === 'REAL' ? 7 : 15);
        em.emit('SYS', SYSID.STR_FROM_REAL);
      } else {
        this.genExpr(args[0].value, from);
        if (from.name === 'ULINT' || from.name === 'LWORD') this.err(`${e.name}: 64-bit unsigned values are not supported`, pos);
        em.emit('SYS', SYSID.STR_FROM_INT);
      }
      em.pushInt(tmp);
      return;
    }
    em.pushInt(tmp);
    switch (e.name) {
      case 'CONCAT': {
        if (args.length < 2) this.err('CONCAT needs at least 2 arguments', pos);
        this.genStrAddr(args[0].value); this.genStrAddr(args[1].value); em.emit('SYS', SYSID.STR_CONCAT);
        for (const a of args.slice(2)) { em.pushInt(tmp); em.pushInt(tmp); this.genStrAddr(a.value); em.emit('SYS', SYSID.STR_CONCAT); }
        break;
      }
      case 'LEFT': case 'RIGHT': want(2); this.genStrAddr(arg('IN', 0)); int(arg('L', 1)); em.emit('SYS', e.name === 'LEFT' ? SYSID.STR_LEFT : SYSID.STR_RIGHT); break;
      case 'MID': want(3); this.genStrAddr(arg('IN', 0)); int(arg('L', 1)); int(arg('P', 2)); em.emit('SYS', SYSID.STR_MID); break;
      case 'INSERT': want(3); this.genStrAddr(arg('IN1', 0)); this.genStrAddr(arg('IN2', 1)); int(arg('P', 2)); em.emit('SYS', SYSID.STR_INSERT); break;
      case 'DELETE': want(3); this.genStrAddr(arg('IN', 0)); int(arg('L', 1)); int(arg('P', 2)); em.emit('SYS', SYSID.STR_DELETE); break;
      case 'REPLACE': want(4); this.genStrAddr(arg('IN1', 0)); this.genStrAddr(arg('IN2', 1)); int(arg('L', 2)); int(arg('P', 3)); em.emit('SYS', SYSID.STR_REPLACE); break;
      case 'MOVE': want(1); this.genStrAddr(args[0].value); em.emit('SYS', SYSID.STR_ASSIGN); break;
      case 'SEL': {
        want(3);
        const l1 = em.newLabel(), end = em.newLabel();
        this.genExpr(args[0].value, elem('BOOL'));
        em.emit('JNZ', l1); this.genStrAddr(args[1].value); em.emit('JMP', end);
        em.mark(l1); this.genStrAddr(args[2].value); em.mark(end);
        em.emit('SYS', SYSID.STR_ASSIGN);
        break;
      }
      default: this.err(`'${e.name}' does not return a STRING`, pos);
    }
    em.pushInt(tmp);
  }

  offsetLoc(l: Loc, off: number): Loc {
    switch (l.mode) {
      case 'abs': return { mode: 'abs', addr: l.addr + off };
      case 'this': return { mode: 'this', off: l.off + off };
      case 'ind': if (off) { this.em.pushInt(off); this.em.emit('ADD'); } return l;
      case 'bit': case 'indbit': this.err('cannot take a member of a bit');
    }
  }

  /** Push the address of a location (for 'ind' it is already on the stack). */
  addrOf(l: Loc) {
    switch (l.mode) {
      case 'abs': this.em.pushInt(l.addr); return;
      case 'this': this.em.emit('ADDR_T', l.off); return;
      case 'ind': return;
      case 'bit': case 'indbit': this.err('cannot take the address of a bit');
    }
  }

  loadSuffix(t: ElemType): string {
    switch (t.name) {
      case 'BOOL': case 'USINT': case 'BYTE': return 'U8';
      case 'SINT': return 'S8';
      case 'INT': return 'S16';
      case 'UINT': case 'WORD': return 'U16';
      case 'DINT': case 'TIME': return 'S32';
      case 'UDINT': case 'DWORD': return 'U32';
      case 'REAL': return 'F32';
      default: return '64';
    }
  }
  storeSuffix(t: ElemType): string {
    if (t.name === 'REAL') return 'F32';
    return String(ELEM[t.name].size * 8);
  }

  load(l: Loc, t: Type) {
    if (t.kind !== 'elem') this.err(`cannot use ${typeName(t)} as a value`);
    const s = this.loadSuffix(t);
    switch (l.mode) {
      case 'abs': this.em.emit(`LD_${s}`, l.addr); return;
      case 'this': this.em.emit(`LDT_${s}`, l.off); return;
      case 'ind': this.em.emit(`LDI_${s}`); return;
      case 'indbit': this.em.emit('LDI_BIT'); return;
      case 'bit': this.em.emit('LD_BIT', l.addr, l.bit); return;
    }
  }
  store(l: Loc, t: Type) {
    if (t.kind !== 'elem') this.err(`cannot assign ${typeName(t)} here`);
    const s = this.storeSuffix(t);
    switch (l.mode) {
      case 'abs': this.em.emit(`ST_${s}`, l.addr); return;
      case 'this': this.em.emit(`STT_${s}`, l.off); return;
      case 'ind': this.em.emit(`STI_${s}`); return;
      case 'indbit': this.em.emit('STI_BIT'); return;
      case 'bit': this.em.emit('ST_BIT', l.addr, l.bit); return;
    }
  }

  // ---------------------------------------------------------------- expressions
  /** Static type of an expression without emitting code. `lit` marks untyped integer literals. */
  typeOf(e: Expr): { t: Type; lit?: 'int' | 'real' } {
    switch (e.kind) {
      case 'int': return e.typePrefix ? { t: this.prefixType(e.typePrefix, e.pos) } : { t: elem('DINT'), lit: 'int' };
      case 'real': return e.typePrefix ? { t: elem(e.typePrefix as ElemName) } : { t: elem('REAL'), lit: 'real' };
      case 'bool': return { t: elem('BOOL') };
      case 'time': return { t: elem('TIME') };
      case 'str': return { t: str(Math.max(1, e.value.length)) };
      case 'name': {
        const s = this.lookup(e.name, e.pos);
        if (s.constValue && !s.loc && this.enumValues.has(e.name)) return { t: s.type, lit: 'int' };
        return { t: s.type };
      }
      case 'addr': case 'member': case 'index': {
        if (e.kind === 'member' && /^\d+$/.test(e.name)) return { t: elem('BOOL') };
        return { t: this.lvType(e) };
      }
      case 'unary': {
        const r = this.typeOf(e.expr);
        return r;
      }
      case 'binary': {
        if (['=', '<>', '<', '>', '<=', '>='].includes(e.op)) return { t: elem('BOOL') };
        const a = this.typeOf(e.left), b = this.typeOf(e.right);
        return this.unify(a, b, e.pos);
      }
      case 'call': return { t: this.callType(e) };
    }
  }

  prefixType(p: string, pos: Pos): Type {
    if (isElemName(p)) return elem(p);
    if (this.typeDecls.get(p)?.decl.kind === 'enum') return elem('INT');
    this.err(`unknown literal type ${p}`, pos);
  }

  unify(a: { t: Type; lit?: 'int' | 'real' }, b: { t: Type; lit?: 'int' | 'real' }, pos: Pos): { t: Type; lit?: 'int' | 'real' } {
    if (a.lit && b.lit) return a.lit === 'real' || b.lit === 'real' ? { t: elem('REAL'), lit: 'real' } : { t: elem('DINT'), lit: 'int' };
    if (a.lit === 'int' && b.t.kind === 'elem') return { t: b.t };
    if (b.lit === 'int' && a.t.kind === 'elem') return { t: a.t };
    if (a.lit === 'real') return { t: isFloat(b.t) ? b.t : elem('REAL') };
    if (b.lit === 'real') return { t: isFloat(a.t) ? a.t : elem('REAL') };
    const x = a.t, y = b.t;
    if (x.kind !== 'elem' || y.kind !== 'elem') this.err('operands must be elementary values', pos);
    if (x.name === y.name) return { t: x };
    if (isFloat(x) || isFloat(y)) return { t: x.name === 'LREAL' || y.name === 'LREAL' ? elem('LREAL') : elem('REAL') };
    if (isBool(x) || isBool(y)) {
      const other = isBool(x) ? y : x;
      return { t: other };
    }
    // both ints: wider wins
    const rx = ELEM[x.name].size, ry = ELEM[y.name].size;
    if (x.name === 'TIME' || y.name === 'TIME') return { t: elem('TIME') };
    if (rx !== ry) return { t: rx > ry ? x : y };
    return { t: SIGNED_UNSIGNED_RANK.indexOf(x.name) > SIGNED_UNSIGNED_RANK.indexOf(y.name) ? x : y };
  }

  /** Emit code for e, converting to `want` when given. Returns the type left on the stack. */
  genExpr(e: Expr, want?: Type): Type {
    const em = this.em;
    const t = this.genExprRaw(e, want);
    if (want && want.kind === 'elem' && t.kind === 'elem' && t.name !== want.name) {
      this.convert(t, want, e.pos, e);
      return want;
    }
    void em;
    return t;
  }

  genExprRaw(e: Expr, want?: Type): Type {
    const em = this.em;
    switch (e.kind) {
      case 'int': {
        let t: Type = e.typePrefix ? this.prefixType(e.typePrefix, e.pos) : (want && want.kind === 'elem' && !isBool(want) ? want : elem(e.value > 2147483647n || e.value < -2147483648n ? 'LINT' : 'DINT'));
        if (isFloat(t)) { em.pushFloat(Number(e.value), (t as ElemType).name === 'REAL'); return t; }
        if (isBool(t)) t = elem('DINT');
        em.pushInt(this.wrapConst(e.value, t as ElemType));
        return t;
      }
      case 'real': {
        const t = e.typePrefix ? elem(e.typePrefix as ElemName) : (want && isFloat(want) ? want : elem('REAL'));
        em.pushFloat(e.value, (t as ElemType).name === 'REAL');
        return t;
      }
      case 'bool': em.pushInt(e.value ? 1 : 0); return elem('BOOL');
      case 'time': em.pushInt(e.value); return elem('TIME');
      case 'str': this.err('a STRING is not a number; use STRING_TO_... or string functions', e.pos);
      // eslint-disable-next-line no-fallthrough
      case 'name': {
        const s = this.lookup(e.name, e.pos);
        if (s.constValue) return this.pushConst(s.constValue, want);
        if (s.type.kind !== 'elem') this.err(`'${e.name}' is a ${typeName(s.type)}, not a value`, e.pos);
        if (s.ref) { const lv = this.lvalue(e, false); this.load(lv.loc, lv.type); return s.type; }
        this.load(s.loc!, s.type);
        return s.type;
      }
      case 'member': {
        if (/^\d+$/.test(e.name)) {
          // bit access on ANY_BIT
          const t = this.genExpr(e.obj);
          if (t.kind !== 'elem' || !ELEM[t.name].bits || t.name === 'BOOL') this.err('bit access needs BYTE/WORD/DWORD/LWORD', e.pos);
          const bit = parseInt(e.name);
          if (bit >= ELEM[t.name].size * 8) this.err('bit number out of range', e.pos);
          em.pushInt(bit); em.emit('SHR'); em.pushInt(1); em.emit('AND');
          return elem('BOOL');
        }
        const lv = this.lvalue(e, false);
        if (lv.type.kind !== 'elem') this.err(`'${typeName(lv.type)}' is not a value`, e.pos);
        this.load(lv.loc, lv.type);
        return lv.type;
      }
      case 'addr': case 'index': {
        const lv = this.lvalue(e, false);
        if (lv.type.kind !== 'elem') this.err(`'${typeName(lv.type)}' is not a value`, e.pos);
        this.load(lv.loc, lv.type);
        return lv.type;
      }
      case 'unary': {
        if (e.op === 'NOT') {
          const t = this.genExpr(e.expr, want && want.kind === 'elem' && ELEM[want.name].bits ? want : undefined);
          if (isBool(t)) { em.emit('LNOT'); return t; }
          if (t.kind === 'elem' && ELEM[t.name].bits) { em.emit('NOT'); this.normalize(t); return t; }
          this.err(`NOT needs BOOL or a bit string, found ${typeName(t)}`, e.pos);
        }
        const t = this.genExpr(e.expr, want);
        if (isFloat(t)) { em.emit('FNEG'); return t; }
        if (isInt(t)) { em.emit('NEG'); this.normalize(t as ElemType); return t; }
        this.err(`'-' needs a number, found ${typeName(t)}`, e.pos);
      }
      // eslint-disable-next-line no-fallthrough
      case 'binary': return this.genBinary(e.op, e.left, e.right, e.pos, want);
      case 'call': return this.genCallExpr(e, want);
    }
  }

  wrapConst(v: bigint, t: ElemType): bigint {
    const size = ELEM[t.name].size * 8;
    if (size >= 64) return BigInt.asIntN(64, v);
    return ELEM[t.name].signed ? BigInt.asIntN(size, v) : BigInt.asUintN(size, v);
  }

  pushConst(cv: ConstVal, want?: Type): Type {
    const t = cv.t as ElemType;
    if (isFloat(t) || (want && isFloat(want) && typeof cv.v !== 'boolean')) {
      const ft = isFloat(t) ? t : (want as ElemType);
      this.em.pushFloat(Number(cv.v), ft.name === 'REAL');
      return ft;
    }
    if (typeof cv.v === 'boolean') { this.em.pushInt(cv.v ? 1 : 0); return elem('BOOL'); }
    this.em.pushInt(cv.v as bigint);
    return t;
  }

  genBinary(op: string, l: Expr, r: Expr, pos: Pos, want?: Type): Type {
    const em = this.em;
    const lt = this.typeOf(l), rt = this.typeOf(r);
    const isCmp = ['=', '<>', '<', '>', '<=', '>='].includes(op);
    if (isString(lt.t) || isString(rt.t)) {
      if (!isCmp) this.err(`operator ${op} is not defined for STRING (use CONCAT)`, pos);
      if (!isString(lt.t) || !isString(rt.t)) this.err('cannot compare a STRING with a number', pos);
      this.genStrAddr(l); this.genStrAddr(r);
      em.emit('SYS', SYSID.STR_CMP);
      em.pushInt(0);
      em.emit({ '=': 'EQ', '<>': 'NE', '<': 'LT', '>': 'GT', '<=': 'LE', '>=': 'GE' }[op]!);
      return elem('BOOL');
    }
    let ot = this.unify(lt, rt, pos);
    if (ot.lit && want && want.kind === 'elem' && !isCmp && !isBool(want)) ot = { t: want };
    const t = ot.t as ElemType;
    if (t.kind !== 'elem') this.err('operands must be elementary values', pos);
    if (['AND', 'OR', 'XOR'].includes(op)) {
      if (!ELEM[t.name].bits) this.err(`${op} needs BOOL or bit strings, found ${t.name}`, pos);
      this.genExpr(l, t); this.genExpr(r, t);
      em.emit(op);
      return t;
    }
    this.genExpr(l, t);
    this.genExpr(r, t);
    const f = isFloat(t);
    const u64 = t.name === 'ULINT' || t.name === 'LWORD';
    if (isCmp) {
      const map: Record<string, [string, string, string]> = {
        '=': ['EQ', 'FEQ', 'EQ'], '<>': ['NE', 'FNE', 'NE'], '<': ['LT', 'FLT', 'LTU'], '>': ['GT', 'FGT', 'GTU'], '<=': ['LE', 'FLE', 'LEU'], '>=': ['GE', 'FGE', 'GEU'],
      };
      em.emit(map[op][f ? 1 : u64 ? 2 : 0]);
      return elem('BOOL');
    }
    if (isBool(t)) this.err(`operator ${op} is not defined for BOOL`, pos);
    if (f) {
      const m: Record<string, string> = { '+': 'FADD', '-': 'FSUB', '*': 'FMUL', '/': 'FDIV' };
      if (!m[op]) this.err(`operator ${op} is not defined for ${t.name}`, pos);
      em.emit(m[op]);
      if (t.name === 'REAL') em.emit('FROUND32');
      return t;
    }
    const m: Record<string, string> = { '+': 'ADD', '-': 'SUB', '*': 'MUL', '/': u64 ? 'DIVU' : 'DIV', MOD: u64 ? 'MODU' : 'MOD' };
    if (!m[op]) this.err(`unknown operator ${op}`, pos);
    em.emit(m[op]);
    this.normalize(t);
    return t;
  }

  normalize(t: ElemType) {
    const n: Partial<Record<ElemName, string>> = {
      SINT: 'SEXT8', INT: 'SEXT16', DINT: 'SEXT32', TIME: 'SEXT32', USINT: 'ZEXT8', BYTE: 'ZEXT8', UINT: 'ZEXT16', WORD: 'ZEXT16', UDINT: 'ZEXT32', DWORD: 'ZEXT32',
    };
    const o = n[t.name];
    if (o) this.em.emit(o);
  }

  convert(from: ElemType, to: ElemType, pos: Pos, e?: Expr, explicit = false) {
    const em = this.em;
    if (from.name === to.name) return;
    const ff = isFloat(from), tf = isFloat(to);
    if (ff && tf) { if (to.name === 'REAL') em.emit('FROUND32'); return; }
    if (!ff && tf) {
      if (isBool(from) && !explicit) this.err(`cannot use BOOL as ${to.name}`, pos);
      em.emit(from.name === 'ULINT' || from.name === 'LWORD' ? 'U2F' : 'I2F');
      if (to.name === 'REAL') em.emit('FROUND32');
      return;
    }
    if (ff && !tf) {
      if (!explicit) this.err(`implicit conversion from ${from.name} to ${to.name} loses precision; use ${from.name}_TO_${to.name}`, pos);
      if (isBool(to)) { em.pushFloat(0, true); em.emit('FNE'); return; }
      em.emit('F2I'); this.normalize(to); return;
    }
    if (isBool(to)) {
      if (!explicit) this.err(`cannot use ${from.name} as BOOL`, pos);
      em.emit('TOBOOL'); return;
    }
    if (isBool(from)) {
      if (!explicit && !ELEM[to.name].bits) this.err(`cannot use BOOL as ${to.name}; use BOOL_TO_${to.name}`, pos);
      return;
    }
    // int -> int
    if (!explicit) {
      const narrowing = ELEM[to.name].size < ELEM[from.name].size;
      if (narrowing && !(e && this.evalConst(e))) this.err(`implicit narrowing from ${from.name} to ${to.name}; use ${from.name}_TO_${to.name}`, pos);
    }
    this.normalize(to);
  }

  // ---------------------------------------------------------------- calls
  callType(e: Extract<Expr, { kind: 'call' }>): Type {
    const p = this.pous.get(e.name);
    if (p && p.kind === 'FUNCTION') return p.returnType ?? this.resolveType(p.ast.returnType!);
    if (p) this.err(`${e.name} is a ${p.kind.toLowerCase().replace('_', ' ')}; call an instance of it`, e.pos);
    const conv = /^([A-Z]+)_TO_([A-Z]+)$/.exec(e.name);
    if (conv && conv[2] === 'STRING') return str(STRING_MAX_LEN);
    if (conv && isElemName(conv[2])) return elem(conv[2]);
    if (Compiler.STR_FNS.includes(e.name)) return str(STRING_MAX_LEN);
    if (e.name === 'LEN' || e.name === 'FIND') return elem('INT');
    if (e.name === 'SOE_LOG') return elem('BOOL');
    const args = e.args.map((a) => this.typeOf(a.value));
    if ((e.name === 'MOVE' && args[0] && isString(args[0].t)) || (e.name === 'SEL' && args[1] && isString(args[1].t))) return str(STRING_MAX_LEN);
    const firstNonLit = () => args.find((a) => !a.lit)?.t ?? args[0]?.t ?? elem('DINT');
    switch (e.name) {
      case 'TRUNC': case 'ROUND': return elem('DINT');
      case 'ABS': case 'MOVE': case 'SHL': case 'SHR': case 'ROL': case 'ROR': return args[0]?.t ?? elem('DINT');
      case 'SQRT': case 'LN': case 'LOG': case 'EXP': case 'SIN': case 'COS': case 'TAN': case 'ASIN': case 'ACOS': case 'ATAN': case 'EXPT':
        return args[0] && (args[0].t as ElemType).name === 'LREAL' ? elem('LREAL') : elem('REAL');
      case 'MIN': case 'MAX': case 'ADD': case 'MUL': case 'SUB': case 'DIV': case 'MOD': case 'AND': case 'OR': case 'XOR':
        return args.slice(1).reduce((acc, a) => this.unify(acc, a, e.pos), args[0] ?? { t: elem('DINT') }).t;
      case 'NOT': return args[0]?.t ?? elem('BOOL');
      case 'LIMIT': return this.unify(this.unify(args[0], args[1], e.pos), args[2], e.pos).t;
      case 'SEL': return this.unify(args[1], args[2], e.pos).t;
      case 'MUX': return args.slice(2).reduce((acc, a) => this.unify(acc, a, e.pos), args[1]).t;
      case 'GT': case 'GE': case 'EQ': case 'LE': case 'LT': case 'NE': return elem('BOOL');
      case 'TIME_MS': return elem('LINT');
      case 'FIRST_SCAN': return elem('BOOL');
    }
    void firstNonLit;
    this.err(`unknown function '${e.name}'`, e.pos);
  }

  genCallExpr(e: Extract<Expr, { kind: 'call' }>, want?: Type): Type {
    const em = this.em;
    const p = this.pous.get(e.name);
    if (p && p.kind === 'FUNCTION') {
      if (p.returnType && isString(p.returnType)) this.err(`${e.name} returns a STRING; use it where a STRING is expected`, e.pos);
      this.genUserFunctionCall(p, e.args, e.pos);
      const rv = p.vars.get(p.ast.name)!;
      this.load(rv.loc!, rv.type);
      return rv.type;
    }
    const args = e.args;
    const pos = e.pos;
    const pos1 = (n: number) => { if (args.length !== n) this.err(`${e.name} expects ${n} argument(s)`, pos); };
    const conv = /^([A-Z]+)_TO_([A-Z]+)$/.exec(e.name);
    if (isString(this.callType(e))) this.err(`${e.name} returns a STRING; use it where a STRING is expected`, pos);
    if (conv && conv[1] === 'STRING') {
      pos1(1);
      if (!isElemName(conv[2])) this.err(`unknown conversion ${e.name}`, pos);
      const to = elem(conv[2]);
      this.genStrAddr(args[0].value);
      if (isFloat(to)) { em.emit('SYS', SYSID.STR_TO_REAL); if (to.name === 'REAL') em.emit('FROUND32'); return to; }
      em.emit('SYS', SYSID.STR_TO_INT);
      if (isBool(to)) { em.emit('TOBOOL'); return to; }
      this.normalize(to);
      return to;
    }
    if (e.name === 'LEN') { pos1(1); this.genStrAddr(args[0].value); em.emit('SYS', SYSID.STR_LEN); return elem('INT'); }
    if (e.name === 'FIND') {
      pos1(2);
      const a1 = args.find((a) => a.name === 'IN1')?.value ?? args[0].value, a2 = args.find((a) => a.name === 'IN2')?.value ?? args[1].value;
      this.genStrAddr(a1); this.genStrAddr(a2); em.emit('SYS', SYSID.STR_FIND); return elem('INT');
    }
    if (conv) {
      pos1(1);
      if (!isElemName(conv[1]) || !isElemName(conv[2])) this.err(`unknown conversion ${e.name}`, pos);
      const from = elem(conv[1]), to = elem(conv[2]);
      const at = this.genExpr(args[0].value, from);
      void at;
      this.convert(from, to, pos, undefined, true);
      return to;
    }
    let rt = this.callType(e);
    const FLOAT_FNS = ['SQRT', 'LN', 'LOG', 'EXP', 'SIN', 'COS', 'TAN', 'ASIN', 'ACOS', 'ATAN', 'EXPT'];
    if (FLOAT_FNS.includes(e.name) && want && isFloat(want) && args.every((a) => this.typeOf(a.value).lit)) rt = want;
    if (['MIN', 'MAX', 'LIMIT', 'SEL', 'MUX'].includes(e.name) && want && want.kind === 'elem' && !isBool(want)) {
      const valueArgs = e.name === 'SEL' || e.name === 'MUX' ? args.slice(1) : args;
      if (valueArgs.every((a) => this.typeOf(a.value).lit)) rt = want;
    }
    switch (e.name) {
      case 'TRUNC': {
        pos1(1); const t = this.genExpr(args[0].value);
        if (!isFloat(t)) this.err('TRUNC needs a REAL', pos);
        em.emit('FTRUNC'); em.emit('SEXT32'); return elem('DINT');
      }
      case 'ROUND': {
        pos1(1); const t = this.genExpr(args[0].value);
        if (!isFloat(t)) this.err('ROUND needs a REAL', pos);
        em.emit('F2I'); em.emit('SEXT32'); return elem('DINT');
      }
      case 'ABS': {
        pos1(1); const t = this.genExpr(args[0].value, want);
        if (isFloat(t)) em.emit('FABS'); else if (isInt(t)) { em.emit('ABS'); this.normalize(t as ElemType); } else this.err('ABS needs a number', pos);
        return t;
      }
      case 'MOVE': pos1(1); return this.genExpr(args[0].value, want);
      case 'SQRT': case 'LN': case 'LOG': case 'EXP': case 'SIN': case 'COS': case 'TAN': case 'ASIN': case 'ACOS': case 'ATAN': {
        pos1(1); this.genExpr(args[0].value, rt);
        em.emit('SYS', SYSID[e.name]);
        if ((rt as ElemType).name === 'REAL') em.emit('FROUND32');
        return rt;
      }
      case 'EXPT': {
        pos1(2); this.genExpr(args[0].value, rt); this.genExpr(args[1].value, rt);
        em.emit('SYS', SYSID.EXPT);
        if ((rt as ElemType).name === 'REAL') em.emit('FROUND32');
        return rt;
      }
      case 'MIN': case 'MAX': {
        if (args.length < 2) this.err(`${e.name} needs at least 2 arguments`, pos);
        const t = rt as ElemType;
        this.genExpr(args[0].value, t);
        for (const a of args.slice(1)) {
          this.genExpr(a.value, t);
          if (isFloat(t)) em.emit(e.name === 'MIN' ? 'FMIN' : 'FMAX');
          else if (t.name === 'ULINT' || t.name === 'LWORD') {
            // unsigned 64-bit min/max via compare
            em.emit('OVER'); em.emit('OVER'); em.emit(e.name === 'MIN' ? 'GTU' : 'LTU');
            const keep = em.newLabel(), end = em.newLabel();
            em.emit('JZ', keep); em.emit('SWAP'); em.mark(keep); em.emit('DROP'); em.mark(end);
          } else em.emit(e.name);
        }
        return t;
      }
      case 'LIMIT': {
        pos1(3);
        const t = rt as ElemType;
        this.genExpr(args[1].value, t); this.genExpr(args[0].value, t);
        em.emit(isFloat(t) ? 'FMAX' : 'MAX');
        this.genExpr(args[2].value, t);
        em.emit(isFloat(t) ? 'FMIN' : 'MIN');
        return t;
      }
      case 'SEL': {
        pos1(3);
        const t = rt;
        const l1 = em.newLabel(), end = em.newLabel();
        this.genExpr(args[0].value, elem('BOOL'));
        em.emit('JNZ', l1);
        this.genExpr(args[1].value, t); em.emit('JMP', end);
        em.mark(l1); this.genExpr(args[2].value, t);
        em.mark(end);
        return t;
      }
      case 'MUX': {
        if (args.length < 3) this.err('MUX needs K and at least 2 inputs', pos);
        const t = rt;
        const end = em.newLabel();
        this.genExpr(args[0].value, elem('DINT'));
        const ins = args.slice(1);
        const labels = ins.map(() => em.newLabel());
        ins.forEach((_, i) => { em.emit('DUP'); em.pushInt(i); em.emit('EQ'); em.emit('JNZ', labels[i]); });
        // out of range: last input (clamp)
        em.emit('DROP'); this.genExpr(ins[ins.length - 1].value, t); em.emit('JMP', end);
        ins.forEach((a, i) => { em.mark(labels[i]); em.emit('DROP'); this.genExpr(a.value, t); em.emit('JMP', end); });
        em.mark(end);
        return t;
      }
      case 'SHL': case 'SHR': case 'ROL': case 'ROR': {
        pos1(2);
        const t = this.genExpr(args[0].value, want) as ElemType;
        if (!ELEM[t.name]?.bits && !isInt(t)) this.err(`${e.name} needs a bit string`, pos);
        this.genExpr(args[1].value, elem('DINT'));
        const w = ELEM[t.name].size * 8;
        if (e.name === 'ROL' || e.name === 'ROR') em.emit(e.name, w);
        else em.emit(e.name);
        this.normalize(t);
        return t;
      }
      case 'ADD': case 'MUL': case 'AND': case 'OR': case 'XOR': {
        if (args.length < 2) this.err(`${e.name} needs at least 2 arguments`, pos);
        const op = { ADD: '+', MUL: '*', AND: 'AND', OR: 'OR', XOR: 'XOR' }[e.name]!;
        let expr: Expr = args[0].value;
        for (const a of args.slice(1)) expr = { kind: 'binary', op, left: expr, right: a.value, pos };
        return this.genExpr(expr, want);
      }
      case 'SUB': case 'DIV': case 'MOD': case 'GT': case 'GE': case 'EQ': case 'LE': case 'LT': case 'NE': {
        pos1(2);
        const op = { SUB: '-', DIV: '/', MOD: 'MOD', GT: '>', GE: '>=', EQ: '=', LE: '<=', LT: '<', NE: '<>' }[e.name]!;
        return this.genBinary(op, args[0].value, args[1].value, pos, want);
      }
      case 'NOT': pos1(1); return this.genExpr({ kind: 'unary', op: 'NOT', expr: args[0].value, pos }, want);
      case 'TIME_MS': pos1(0); em.emit('SYS', SYSID.TIME_MS); return elem('LINT');
      case 'FIRST_SCAN': pos1(0); em.emit('SYS', SYSID.FIRST_SCAN); return elem('BOOL');
    }
    this.err(`unknown function '${e.name}'`, pos);
  }

  genUserFunctionCall(p: PouInfo, args: CallArg[], pos: Pos) {
    if (!p.params) this.err(`function ${p.ast.name} could not be compiled`, pos);
    const set = this.calledFunctions.get(this.cur.ast.name) ?? new Set();
    if (this.cur.kind === 'FUNCTION') { set.add(p.ast.name); this.calledFunctions.set(this.cur.ast.name, set); }
    else if (!this.calledFunctions.has(p.ast.name)) this.calledFunctions.set(p.ast.name, new Set());
    const inputs = p.params.filter((x) => x.dir === 'in' || x.dir === 'inout');
    const outs: { arg: CallArg; param: { name: string; type: Type } }[] = [];
    // evaluate inputs into the frame. Evaluating an argument may itself call this function,
    // so inputs are pushed first and stored afterwards (STRING inputs as addresses, VAR_IN_OUT as pointers).
    const stores: { name: string; type: Type; dir: string }[] = [];
    let positional = 0;
    for (const a of args) {
      if (a.output) {
        const prm = p.params.find((x) => x.name === a.name && x.dir === 'out');
        if (!prm) this.err(`${p.ast.name} has no output ${a.name}`, pos);
        outs.push({ arg: a, param: prm });
        continue;
      }
      const prm = a.name ? inputs.find((x) => x.name === a.name) : inputs[positional++];
      if (!prm) this.err(a.name ? `${p.ast.name} has no input ${a.name}` : `too many arguments for ${p.ast.name}`, pos);
      if (prm.dir === 'inout') this.refOf(a.value, prm.type, pos);
      else if (isString(prm.type)) this.genStrAddr(a.value);
      else {
        if (prm.type.kind !== 'elem') this.err('function inputs must be elementary or STRING (use VAR_IN_OUT for structures and arrays)', pos);
        this.genExpr(a.value, prm.type);
      }
      stores.push(prm);
    }
    for (const prm of inputs) if (prm.dir === 'inout' && !stores.includes(prm)) this.err(`VAR_IN_OUT ${prm.name} of ${p.ast.name} must be connected`, pos);
    for (let i = stores.length - 1; i >= 0; i--) {
      const sym = p.vars.get(stores[i].name)!;
      if (stores[i].dir === 'inout') this.store(sym.loc!, elem('UDINT'));
      else if (isString(sym.type)) { this.addrOf(sym.loc!); this.em.emit('SWAP'); this.em.emit('SYS', SYSID.STR_ASSIGN); }
      else this.store(sym.loc!, sym.type);
    }
    this.em.emit('CALL', p.label);
    for (const o of outs) {
      const sym = p.vars.get(o.param.name)!;
      const lv = this.lvalue(o.arg.value, true);
      if (isString(sym.type)) {
        if (!isString(lv.type)) this.err(`${o.param.name} is a STRING`, pos);
        if (lv.loc.mode !== 'ind') this.addrOf(lv.loc);
        this.addrOf(sym.loc!); this.em.emit('SYS', SYSID.STR_ASSIGN);
        continue;
      }
      this.load(sym.loc!, sym.type);
      if (o.arg.negate) this.em.emit('LNOT');
      this.convert(sym.type as ElemType, lv.type as ElemType, pos);
      this.store(lv.loc, lv.type);
    }
  }

  genCallStmt(callee: Expr, args: CallArg[], pos: Pos) {
    if (callee.kind === 'name') {
      const p = this.pous.get(callee.name);
      if (p && p.kind === 'FUNCTION') { this.genUserFunctionCall(p, args, pos); return; }
      if (callee.name === 'SOE_LOG' && !this.cur.vars.has('SOE_LOG') && !this.globals.has('SOE_LOG')) {
        if (args.length !== 2) this.err('SOE_LOG expects 2 arguments (ID, VALUE)', pos);
        const id = args.find((a) => a.name === 'ID')?.value ?? args[0].value, v = args.find((a) => a.name === 'VALUE')?.value ?? args[1].value;
        this.genExpr(id, elem('UINT')); this.genExpr(v, elem('INT'));
        this.em.emit('SYS', SYSID.SOE_LOG);
        return;
      }
      if (!this.cur.vars.has(callee.name) && !this.globals.has(callee.name)) {
        // builtin used as a statement: evaluate and drop
        if (isString(this.callType({ kind: 'call', name: callee.name, args, pos }))) { this.genStrCall({ kind: 'call', name: callee.name, args, pos }); this.em.emit('DROP'); return; }
        if (!['TIME_MS', 'FIRST_SCAN'].includes(callee.name) && !this.isBuiltinName(callee.name)) this.err(`unknown function or function block instance '${callee.name}'`, pos);
        this.genCallExpr({ kind: 'call', name: callee.name, args, pos }, undefined);
        this.em.emit('DROP');
        return;
      }
    }
    // FB instance call
    const t = this.lvType(callee);
    if (t.kind !== 'fb') this.err(`'${this.exprText(callee)}' is not a function block instance`, pos);
    if (t.isProgram) this.err('programs are called by tasks, not from code', pos);
    const outs: CallArg[] = [];
    const fbPou = t.native === undefined ? this.pous.get(t.name) : undefined;
    const bound = new Set<string>();
    for (const a of args) {
      if (!a.name) this.err('function block arguments must be named (IN := ...)', pos);
      const f = t.fields.find((x) => x.name === a.name);
      if (!f) this.err(`${t.name} has no parameter ${a.name}`, pos);
      if (a.output) { if (f.dir !== 'out') this.err(`${a.name} is not an output of ${t.name}`, pos); outs.push(a); continue; }
      if (f.dir === 'inout') {
        const base = this.lvalue(callee, false);
        const rt = fbPou?.refTypes?.get(f.name);
        if (!rt) this.err(`${a.name}: unknown VAR_IN_OUT`, pos);
        if (base.loc.mode === 'ind') { this.em.pushInt(f.offset); this.em.emit('ADD'); this.refOf(a.value, rt, pos); this.store({ mode: 'ind' }, elem('UDINT')); }
        else { this.refOf(a.value, rt, pos); this.store(this.offsetLoc(base.loc, f.offset), elem('UDINT')); }
        bound.add(f.name);
        continue;
      }
      if (f.dir !== 'in') this.err(`${a.name} is not an input of ${t.name}`, pos);
      if (isString(f.type)) {
        const base = this.lvalue(callee, false);
        if (base.loc.mode === 'ind') { this.em.pushInt(f.offset); this.em.emit('ADD'); }
        else this.addrOf(this.offsetLoc(base.loc, f.offset));
        this.genStrAddr(a.value);
        this.em.emit('SYS', SYSID.STR_ASSIGN);
        continue;
      }
      const base = this.lvalue(callee, false);
      if (base.loc.mode === 'ind') {
        this.em.pushInt(f.offset); this.em.emit('ADD');
        this.genExpr(a.value, f.type);
        this.store({ mode: 'ind' }, f.type);
      } else {
        this.genExpr(a.value, f.type);
        this.store(this.offsetLoc(base.loc, f.offset), f.type);
      }
    }
    for (const n of fbPou?.refTypes?.keys() ?? []) if (!bound.has(n)) this.err(`VAR_IN_OUT ${n} of ${t.name} must be connected in every call`, pos);
    const base = this.lvalue(callee, false);
    if (t.native !== undefined) {
      this.addrOf(base.loc);
      this.em.emit('NFB', t.native);
    } else {
      const p = this.pous.get(t.name)!;
      if (base.loc.mode === 'abs') this.em.emit('CALLFB', p.label, base.loc.addr);
      else if (base.loc.mode === 'this') this.em.emit('CALLFB_T', p.label, base.loc.off);
      else this.em.emit('CALLFB_I', p.label);
    }
    for (const a of outs) {
      const f = t.fields.find((x) => x.name === a.name)!;
      const lv = this.lvalue(a.value, true);
      if (isString(f.type)) {
        if (!isString(lv.type)) this.err(`${a.name} is a STRING`, pos);
        if (lv.loc.mode !== 'ind') this.addrOf(lv.loc);
        const src = this.lvalue(callee, false);
        if (src.loc.mode === 'ind') { this.em.pushInt(f.offset); this.em.emit('ADD'); } else this.addrOf(this.offsetLoc(src.loc, f.offset));
        this.em.emit('SYS', SYSID.STR_ASSIGN);
        continue;
      }
      const src = this.lvalue(callee, false);
      if (src.loc.mode === 'ind') { this.em.pushInt(f.offset); this.em.emit('ADD'); }
      this.load(src.loc.mode === 'ind' ? src.loc : this.offsetLoc(src.loc, f.offset), f.type);
      if (a.negate) this.em.emit('LNOT');
      this.convert(f.type as ElemType, lv.type as ElemType, pos);
      this.store(lv.loc, lv.type);
    }
  }

  isBuiltinName(n: string): boolean {
    return /^[A-Z]+_TO_[A-Z]+$/.test(n) || ['LEN', 'FIND', 'SOE_LOG', ...Compiler.STR_FNS, 'TRUNC', 'ROUND', 'ABS', 'MOVE', 'SQRT', 'LN', 'LOG', 'EXP', 'SIN', 'COS', 'TAN', 'ASIN', 'ACOS', 'ATAN', 'EXPT', 'MIN', 'MAX', 'LIMIT', 'SEL', 'MUX', 'SHL', 'SHR', 'ROL', 'ROR', 'ADD', 'MUL', 'SUB', 'DIV', 'MOD', 'AND', 'OR', 'XOR', 'NOT', 'GT', 'GE', 'EQ', 'LE', 'LT', 'NE'].includes(n);
  }

  exprText(e: Expr): string {
    switch (e.kind) {
      case 'name': return e.name;
      case 'member': return `${this.exprText(e.obj)}.${e.name}`;
      case 'index': return `${this.exprText(e.obj)}[...]`;
      default: return e.kind;
    }
  }
}

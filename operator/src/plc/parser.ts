import { lex, Token, CompileError } from './lexer';
import type { CompilationUnit, Pou, VarSection, VarDecl, TypeRef, Initializer, Expr, Stmt, CallArg, CaseLabel, TypeDecl, Pos, VarSectionKind } from './ast';

const VAR_KINDS = new Set(['VAR', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR_GLOBAL', 'VAR_EXTERNAL', 'VAR_TEMP']);

export class Parser {
  private t: Token[];
  private i = 0;
  constructor(src: string) { this.t = lex(src); }

  private get cur() { return this.t[this.i]; }
  private peek(k = 1) { return this.t[Math.min(this.i + k, this.t.length - 1)]; }
  private pos(): Pos { return { line: this.cur.line, col: this.cur.col }; }
  private err(msg: string, tok = this.cur): never { throw new CompileError(msg, tok.line, tok.col); }
  private is(text: string) { const c = this.cur; return (c.kind === 'kw' || c.kind === 'op') && c.text === text; }
  private accept(text: string) { if (this.is(text)) { this.i++; return true; } return false; }
  private expect(text: string) {
    if (!this.accept(text)) this.err(`expected '${text}' but found '${this.cur.raw || this.cur.text}'`);
  }
  private ident(): string {
    const c = this.cur;
    if (c.kind !== 'id') this.err(`expected identifier but found '${c.raw || c.text}'`);
    this.i++;
    return c.text;
  }

  parseUnit(): CompilationUnit {
    const unit: CompilationUnit = { pous: [], types: [], globals: [] };
    while (this.cur.kind !== 'eof') {
      if (this.is('PROGRAM') || this.is('FUNCTION_BLOCK') || this.is('FUNCTION')) unit.pous.push(this.parsePou());
      else if (this.is('TYPE')) unit.types.push(...this.parseTypes());
      else if (this.is('VAR_GLOBAL')) unit.globals.push(this.parseVarSection());
      else this.err(`unexpected '${this.cur.raw}' at top level`);
    }
    return unit;
  }

  /** Parse only a statement list (body of a graphical action or an ST POU body editor). */
  parseStatementsOnly(): Stmt[] {
    const s = this.parseStmts(() => this.cur.kind === 'eof');
    return s;
  }
  parseExprOnly(): Expr {
    const e = this.parseExpr();
    if (this.cur.kind !== 'eof') this.err(`unexpected '${this.cur.raw}' after expression`);
    return e;
  }
  parseVarSectionsOnly(): VarSection[] {
    const out: VarSection[] = [];
    while (this.cur.kind !== 'eof') out.push(this.parseVarSection());
    return out;
  }

  private parsePou(): Pou {
    const pos = this.pos();
    const kw = this.cur.text as Pou['kind'];
    this.i++;
    const name = this.ident();
    let returnType: TypeRef | undefined;
    if (kw === 'FUNCTION') { this.expect(':'); returnType = this.parseTypeRef(); }
    const sections: VarSection[] = [];
    while (VAR_KINDS.has(this.cur.text) && this.cur.kind === 'kw') sections.push(this.parseVarSection());
    const end = 'END_' + kw;
    const body = this.parseStmts(() => this.is(end));
    this.expect(end);
    return { kind: kw, name, returnType, sections, body, pos };
  }

  private parseTypes(): TypeDecl[] {
    this.expect('TYPE');
    const out: TypeDecl[] = [];
    while (!this.is('END_TYPE')) {
      const pos = this.pos();
      const name = this.ident();
      this.expect(':');
      if (this.accept('STRUCT')) {
        const fields: VarDecl[] = [];
        while (!this.is('END_STRUCT')) fields.push(...this.parseDecl(false));
        this.expect('END_STRUCT');
        out.push({ kind: 'struct', name, fields, pos });
      } else if (this.is('(')) {
        this.i++;
        const values: { name: string; value?: Expr }[] = [];
        do {
          const n = this.ident();
          let value: Expr | undefined;
          if (this.accept(':=')) value = this.parseExpr();
          values.push({ name: n, value });
        } while (this.accept(','));
        this.expect(')');
        if (this.accept(':=')) this.parseExpr(); // default value ignored (first value is default)
        out.push({ kind: 'enum', name, values, pos });
      } else {
        out.push({ kind: 'alias', name, type: this.parseTypeRef(), pos });
      }
      this.accept(';');
    }
    this.expect('END_TYPE');
    return out;
  }

  private parseVarSection(): VarSection {
    const kind = this.cur.text as VarSectionKind;
    if (!VAR_KINDS.has(kind)) this.err(`expected VAR section, found '${this.cur.raw}'`);
    this.i++;
    let constant = false, retain = false;
    for (;;) {
      if (this.accept('CONSTANT')) constant = true;
      else if (this.accept('RETAIN')) retain = true;
      else if (this.accept('NON_RETAIN')) retain = false;
      else break;
    }
    const decls: VarDecl[] = [];
    while (!this.is('END_VAR')) decls.push(...this.parseDecl(true));
    this.expect('END_VAR');
    return { kind, constant, retain, decls };
  }

  private parseDecl(allowAt: boolean): VarDecl[] {
    const pos = this.pos();
    const names = [this.ident()];
    while (this.accept(',')) names.push(this.ident());
    let at: string | undefined;
    if (allowAt && this.accept('AT')) {
      if (this.cur.kind !== 'addr') this.err('expected direct address after AT');
      at = this.cur.text; this.i++;
    }
    this.expect(':');
    const type = this.parseTypeRef();
    let init: Initializer | undefined;
    if (this.accept(':=')) init = this.parseInitializer();
    this.expect(';');
    return [{ names, type, init, at, pos }];
  }

  private parseInitializer(): Initializer {
    if (this.is('[')) {
      this.i++;
      const items: { count?: Expr; value: Initializer }[] = [];
      if (!this.is(']')) {
        do {
          // n(value) repetition
          if (this.cur.kind === 'int' && this.peek().kind === 'op' && this.peek().text === '(') {
            const count = this.parsePrimary();
            this.expect('(');
            const value = this.parseInitializer();
            this.expect(')');
            items.push({ count, value });
          } else items.push({ value: this.parseInitializer() });
        } while (this.accept(','));
      }
      this.expect(']');
      return { kind: 'array', items };
    }
    if (this.is('(') && this.peek().kind === 'id' && this.peek(2).kind === 'op' && this.peek(2).text === ':=') {
      this.i++;
      const fields: { name: string; value: Initializer }[] = [];
      do {
        const name = this.ident();
        this.expect(':=');
        fields.push({ name, value: this.parseInitializer() });
      } while (this.accept(','));
      this.expect(')');
      return { kind: 'struct', fields };
    }
    return { kind: 'expr', expr: this.parseExpr() };
  }

  parseTypeRef(): TypeRef {
    const pos = this.pos();
    if (this.accept('ARRAY')) {
      this.expect('[');
      const ranges: [Expr, Expr][] = [];
      do {
        const lo = this.parseExpr();
        this.expect('..');
        const hi = this.parseExpr();
        ranges.push([lo, hi]);
      } while (this.accept(','));
      this.expect(']');
      this.expect('OF');
      return { kind: 'array', ranges, elem: this.parseTypeRef(), pos };
    }
    const name = this.ident();
    if (name === 'STRING' && (this.is('[') || this.is('('))) {  // STRING[n] / STRING(n)
      const close = this.is('[') ? ']' : ')';
      this.i++;
      const len = this.parseExpr();
      this.expect(close);
      return { kind: 'string', len, pos };
    }
    return { kind: 'named', name, pos };
  }

  // ---------------- statements
  private parseStmts(stop: () => boolean): Stmt[] {
    const out: Stmt[] = [];
    while (!stop()) {
      if (this.cur.kind === 'eof') this.err('unexpected end of input');
      const s = this.parseStmt();
      if (s.kind !== 'empty') out.push(s);
    }
    return out;
  }

  private parseStmt(): Stmt {
    const pos = this.pos();
    if (this.accept(';')) return { kind: 'empty', pos };
    if (this.accept('IF')) {
      const branches: { cond: Expr; body: Stmt[] }[] = [];
      let cond = this.parseExpr();
      this.expect('THEN');
      let body = this.parseStmts(() => this.is('ELSIF') || this.is('ELSE') || this.is('END_IF'));
      branches.push({ cond, body });
      let els: Stmt[] | undefined;
      while (this.accept('ELSIF')) {
        cond = this.parseExpr();
        this.expect('THEN');
        body = this.parseStmts(() => this.is('ELSIF') || this.is('ELSE') || this.is('END_IF'));
        branches.push({ cond, body });
      }
      if (this.accept('ELSE')) els = this.parseStmts(() => this.is('END_IF'));
      this.expect('END_IF');
      this.accept(';');
      return { kind: 'if', branches, else: els, pos };
    }
    if (this.accept('CASE')) {
      const selector = this.parseExpr();
      this.expect('OF');
      const cases: { labels: CaseLabel[]; body: Stmt[] }[] = [];
      let els: Stmt[] | undefined;
      while (!this.is('END_CASE') && !this.is('ELSE')) {
        const labels: CaseLabel[] = [];
        do {
          const lo = this.parseExpr();
          if (this.accept('..')) labels.push({ kind: 'range', lo, hi: this.parseExpr() });
          else labels.push({ kind: 'value', value: lo });
        } while (this.accept(','));
        this.expect(':');
        const body = this.parseStmts(() => this.is('END_CASE') || this.is('ELSE') || this.isCaseLabelStart());
        cases.push({ labels, body });
      }
      if (this.accept('ELSE')) els = this.parseStmts(() => this.is('END_CASE'));
      this.expect('END_CASE');
      this.accept(';');
      return { kind: 'case', selector, cases, else: els, pos };
    }
    if (this.accept('FOR')) {
      const v = this.ident();
      this.expect(':=');
      const from = this.parseExpr();
      this.expect('TO');
      const to = this.parseExpr();
      let by: Expr | undefined;
      if (this.accept('BY')) by = this.parseExpr();
      this.expect('DO');
      const body = this.parseStmts(() => this.is('END_FOR'));
      this.expect('END_FOR');
      this.accept(';');
      return { kind: 'for', var: v, from, to, by, body, pos };
    }
    if (this.accept('WHILE')) {
      const cond = this.parseExpr();
      this.expect('DO');
      const body = this.parseStmts(() => this.is('END_WHILE'));
      this.expect('END_WHILE');
      this.accept(';');
      return { kind: 'while', cond, body, pos };
    }
    if (this.accept('REPEAT')) {
      const body = this.parseStmts(() => this.is('UNTIL'));
      this.expect('UNTIL');
      const cond = this.parseExpr();
      this.expect('END_REPEAT');
      this.accept(';');
      return { kind: 'repeat', body, cond, pos };
    }
    if (this.accept('EXIT')) { this.expect(';'); return { kind: 'exit', pos }; }
    if (this.accept('CONTINUE')) { this.expect(';'); return { kind: 'continue', pos }; }
    if (this.accept('RETURN')) { this.expect(';'); return { kind: 'return', pos }; }

    const target = this.parsePostfix();
    if (this.accept(':=')) {
      const value = this.parseExpr();
      this.expect(';');
      return { kind: 'assign', target, value, pos };
    }
    if (target.kind === 'call') {
      this.expect(';');
      return { kind: 'call', callee: { kind: 'name', name: target.name, pos: target.pos }, args: target.args, pos };
    }
    if (this.is('(')) {
      const args = this.parseArgs();
      this.expect(';');
      return { kind: 'call', callee: target, args, pos };
    }
    this.err(`expected ':=' or call after '${this.t[this.i - 1].raw}'`);
  }

  private isCaseLabelStart(): boolean {
    // a case label is: expr (',' expr | '..' expr)* ':'  — but not ':='
    let j = this.i;
    let depth = 0;
    for (; j < this.t.length; j++) {
      const k = this.t[j];
      if (k.kind === 'eof') return false;
      if (k.kind === 'op' && k.text === '(') depth++;
      else if (k.kind === 'op' && k.text === ')') depth--;
      else if (depth === 0 && k.kind === 'op' && k.text === ':') return true;
      else if (depth === 0 && (k.kind === 'op' && (k.text === ';' || k.text === ':=')) ) return false;
      else if (k.kind === 'kw' && !['TRUE', 'FALSE', 'NOT', 'MOD', 'AND', 'OR', 'XOR'].includes(k.text)) return false;
    }
    return false;
  }

  private parseArgs(): CallArg[] {
    this.expect('(');
    const args: CallArg[] = [];
    if (!this.is(')')) {
      do {
        if (this.cur.kind === 'id' && this.peek().kind === 'op' && (this.peek().text === ':=' || this.peek().text === '=>')) {
          const name = this.ident();
          const output = this.cur.text === '=>';
          this.i++;
          args.push({ name, output, value: output ? this.parsePostfix() : this.parseExpr() });
        } else if (this.is('NOT') && this.peek().kind === 'id' && this.peek(2).kind === 'op' && this.peek(2).text === '=>') {
          this.i++;
          const name = this.ident();
          this.i++;
          args.push({ name, output: true, negate: true, value: this.parsePostfix() });
        } else {
          args.push({ value: this.parseExpr() });
        }
      } while (this.accept(','));
    }
    this.expect(')');
    return args;
  }

  // ---------------- expressions
  parseExpr(): Expr { return this.parseOr(); }
  private bin(next: () => Expr, ops: string[]): Expr {
    let left = next();
    for (;;) {
      const c = this.cur;
      if ((c.kind === 'op' || c.kind === 'kw') && ops.includes(c.text)) {
        this.i++;
        const right = next();
        left = { kind: 'binary', op: c.text === '&' ? 'AND' : c.text, left, right, pos: { line: c.line, col: c.col } };
      } else return left;
    }
  }
  private parseOr(): Expr { return this.bin(() => this.parseXor(), ['OR']); }
  private parseXor(): Expr { return this.bin(() => this.parseAnd(), ['XOR']); }
  private parseAnd(): Expr { return this.bin(() => this.parseEq(), ['AND', '&']); }
  private parseEq(): Expr { return this.bin(() => this.parseRel(), ['=', '<>']); }
  private parseRel(): Expr { return this.bin(() => this.parseAdd(), ['<', '>', '<=', '>=']); }
  private parseAdd(): Expr { return this.bin(() => this.parseMul(), ['+', '-']); }
  private parseMul(): Expr { return this.bin(() => this.parseUnary(), ['*', '/', 'MOD']); }
  private parseUnary(): Expr {
    const pos = this.pos();
    if (this.accept('-')) {
      // fold negative literals so INT#-5 / -32768 work
      const e = this.parseUnary();
      if (e.kind === 'int') return { ...e, value: -e.value, pos };
      if (e.kind === 'real') return { ...e, value: -e.value, pos };
      return { kind: 'unary', op: '-', expr: e, pos };
    }
    if (this.accept('+')) return this.parseUnary();
    if (this.accept('NOT')) return { kind: 'unary', op: 'NOT', expr: this.parseUnary(), pos };
    return this.parsePow();
  }
  private parsePow(): Expr {
    const left = this.parsePostfix();
    if (this.is('**')) {
      const pos = this.pos();
      this.i++;
      const right = this.parseUnary();
      return { kind: 'call', name: 'EXPT', args: [{ value: left }, { value: right }], pos };
    }
    return left;
  }
  private parsePostfix(): Expr {
    let e = this.parsePrimary();
    for (;;) {
      const pos = this.pos();
      if (this.accept('.')) {
        // bit access x.3
        if (this.cur.kind === 'int') { const n = this.cur.text; this.i++; e = { kind: 'member', obj: e, name: n, pos }; continue; }
        e = { kind: 'member', obj: e, name: this.ident(), pos };
      } else if (this.accept('[')) {
        const indices = [this.parseExpr()];
        while (this.accept(',')) indices.push(this.parseExpr());
        this.expect(']');
        e = { kind: 'index', obj: e, indices, pos };
      } else return e;
    }
  }
  private parsePrimary(): Expr {
    const c = this.cur;
    const pos = { line: c.line, col: c.col };
    switch (c.kind) {
      case 'int': this.i++;
        if (c.typePrefix === 'BOOL') return { kind: 'bool', value: (c.value as bigint) !== 0n, pos };
        if (c.typePrefix && ['REAL', 'LREAL'].includes(c.typePrefix)) return { kind: 'real', value: Number(c.value), typePrefix: c.typePrefix, pos };
        return { kind: 'int', value: c.value as bigint, typePrefix: c.typePrefix, pos };
      case 'real': this.i++; return { kind: 'real', value: c.value as number, typePrefix: c.typePrefix, pos };
      case 'time': this.i++; return { kind: 'time', value: c.value as number, pos };
      case 'str': this.i++; return { kind: 'str', value: c.value as string, pos };
      case 'addr': this.i++; return { kind: 'addr', addr: c.text, pos };
      case 'kw':
        if (c.text === 'TRUE' || c.text === 'FALSE') { this.i++; return { kind: 'bool', value: c.text === 'TRUE', pos }; }
        // allow keyword-named functions like AND(a,b), OR, XOR, NOT, MOD in call form
        if (['AND', 'OR', 'XOR', 'NOT', 'MOD'].includes(c.text) && this.peek().kind === 'op' && this.peek().text === '(') {
          this.i++;
          return { kind: 'call', name: c.text, args: this.parseArgs(), pos };
        }
        break;
      case 'id': {
        this.i++;
        if (this.is('(')) return { kind: 'call', name: c.text, args: this.parseArgs(), pos };
        return { kind: 'name', name: c.text, pos };
      }
      case 'op':
        if (c.text === '(') { this.i++; const e = this.parseExpr(); this.expect(')'); return e; }
        break;
    }
    this.err(`unexpected '${c.raw || c.text}' in expression`);
  }
}

export function parseST(src: string): CompilationUnit { return new Parser(src).parseUnit(); }

// Structured Text lexer (IEC 61131-3, 3rd edition subset).

export type TokKind = 'id' | 'kw' | 'int' | 'real' | 'time' | 'str' | 'addr' | 'op' | 'eof';

export interface Token {
  kind: TokKind;
  text: string; // upper-cased for id/kw
  raw: string;
  value?: number | bigint | string;
  typePrefix?: string; // INT#5 -> 'INT'
  line: number;
  col: number;
  pos: number;
}

export class CompileError extends Error {
  constructor(msg: string, public line = 0, public col = 0, public pou = '') {
    super(msg);
  }
}

export const KEYWORDS = new Set([
  'PROGRAM', 'END_PROGRAM', 'FUNCTION', 'END_FUNCTION', 'FUNCTION_BLOCK', 'END_FUNCTION_BLOCK',
  'VAR', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR_GLOBAL', 'VAR_EXTERNAL', 'VAR_TEMP', 'END_VAR',
  'CONSTANT', 'RETAIN', 'NON_RETAIN', 'AT', 'TYPE', 'END_TYPE', 'STRUCT', 'END_STRUCT', 'ARRAY', 'OF',
  'IF', 'THEN', 'ELSIF', 'ELSE', 'END_IF', 'CASE', 'END_CASE', 'FOR', 'TO', 'BY', 'DO', 'END_FOR',
  'WHILE', 'END_WHILE', 'REPEAT', 'UNTIL', 'END_REPEAT', 'EXIT', 'RETURN', 'CONTINUE',
  'AND', 'OR', 'XOR', 'NOT', 'MOD', 'TRUE', 'FALSE',
]);

// Words that start a typed literal like INT#5, T#1s, TIME#1s
const TIME_PREFIX = new Set(['T', 'TIME']);

const OPS3 = ['**'];
const OPS2 = [':=', '=>', '<=', '>=', '<>', '..'];
const OPS1 = ['+', '-', '*', '/', '(', ')', '[', ']', ',', ';', ':', '.', '=', '<', '>', '&', '^', '#'];

export function parseTimeLiteral(body: string, line = 0, col = 0): number {
  // body like 1h2m3s4ms or 1.5s or 1d; returns milliseconds
  const s = body.toLowerCase().replace(/_/g, '');
  const re = /(\d+(?:\.\d+)?)(ms|us|ns|d|h|m|s)/g;
  let total = 0;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index !== consumed) throw new CompileError(`bad TIME literal '${body}'`, line, col);
    consumed = re.lastIndex;
    const v = parseFloat(m[1]);
    const unit = m[2];
    const mult = { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1, us: 0.001, ns: 0.000001 }[unit]!;
    total += v * mult;
  }
  if (consumed !== s.length || consumed === 0) throw new CompileError(`bad TIME literal '${body}'`, line, col);
  return Math.round(total);
}

export function lex(src: string): Token[] {
  const toks: Token[] = [];
  let i = 0, line = 1, lineStart = 0;
  const n = src.length;
  const err = (msg: string): never => { throw new CompileError(msg, line, i - lineStart + 1); };
  const push = (t: Omit<Token, 'line' | 'col' | 'pos'>, start: number, sline: number, scol: number) =>
    toks.push({ ...t, line: sline, col: scol, pos: start });

  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; lineStart = i; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    // comments
    if (c === '(' && src[i + 1] === '*') {
      let depth = 0;
      while (i < n) {
        if (src[i] === '(' && src[i + 1] === '*') { depth++; i += 2; continue; }
        if (src[i] === '*' && src[i + 1] === ')') { depth--; i += 2; if (depth === 0) break; continue; }
        if (src[i] === '\n') { line++; lineStart = i + 1; }
        i++;
      }
      if (depth !== 0) err('unterminated comment');
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      if (e < 0) err('unterminated comment');
      for (let k = i; k < e; k++) if (src[k] === '\n') { line++; lineStart = k + 1; }
      i = e + 2; continue;
    }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }

    const start = i, sline = line, scol = i - lineStart + 1;

    // direct address %IX0.1, %QW2, %MD4, %I0.1 (X implied)
    if (c === '%') {
      const m = /^%([IQM])([XBWDL]?)(\d+(?:\.\d+)*)/i.exec(src.slice(i));
      if (!m) err('bad direct address');
      i += m![0].length;
      push({ kind: 'addr', text: m![0].toUpperCase(), raw: m![0] }, start, sline, scol);
      continue;
    }

    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const word = src.slice(i, j);
      const up = word.toUpperCase();
      // typed literal prefix
      if (src[j] === '#') {
        if (TIME_PREFIX.has(up)) {
          let k = j + 1;
          let neg = false;
          if (src[k] === '-') { neg = true; k++; }
          const m = /^[0-9_.]+[A-Za-z0-9_.]*/.exec(src.slice(k));
          if (!m) err('bad TIME literal');
          const ms = parseTimeLiteral(m![0], sline, scol);
          i = k + m![0].length;
          push({ kind: 'time', text: src.slice(start, i), raw: src.slice(start, i), value: neg ? -ms : ms }, start, sline, scol);
          continue;
        }
        // INT#5, REAL#1.5, BOOL#TRUE, BYTE#16#FF ... : emit prefix then parse number normally
        i = j + 1;
        const after = lexNumberOrBool(src, i);
        if (!after) err(`bad typed literal after ${word}#`);
        const a = after!;
        i = a.end;
        push({ kind: a.kind, text: src.slice(start, i), raw: src.slice(start, i), value: a.value, typePrefix: up }, start, sline, scol);
        continue;
      }
      i = j;
      push({ kind: KEYWORDS.has(up) ? 'kw' : 'id', text: up, raw: word }, start, sline, scol);
      continue;
    }

    if (/[0-9]/.test(c)) {
      const a = lexNumberOrBool(src, i);
      if (!a) err('bad number');
      i = a!.end;
      push({ kind: a!.kind, text: src.slice(start, i), raw: src.slice(start, i), value: a!.value }, start, sline, scol);
      continue;
    }

    if (c === "'" || c === '"') {
      let j = i + 1;
      let s = '';
      while (j < n && src[j] !== c) {
        if (src[j] === '$' && j + 1 < n) {
          const e = src[j + 1].toUpperCase();
          s += e === 'N' || e === 'L' ? '\n' : e === 'T' ? '\t' : e === 'R' ? '\r' : src[j + 1];
          j += 2; continue;
        }
        s += src[j++];
      }
      if (j >= n) err('unterminated string');
      i = j + 1;
      push({ kind: 'str', text: s, raw: src.slice(start, i), value: s }, start, sline, scol);
      continue;
    }

    const three = src.substr(i, 2);
    const op = OPS3.find((o) => src.startsWith(o, i)) ?? OPS2.find((o) => src.startsWith(o, i)) ?? OPS1.find((o) => o === c);
    if (op) {
      i += op.length;
      push({ kind: 'op', text: op, raw: op }, start, sline, scol);
      void three;
      continue;
    }
    err(`unexpected character '${c}'`);
  }
  toks.push({ kind: 'eof', text: '<eof>', raw: '', line, col: i - lineStart + 1, pos: i });
  return toks;
}

function lexNumberOrBool(src: string, i: number): { kind: TokKind; value: number | bigint; end: number } | null {
  const rest = src.slice(i);
  let m = /^(TRUE|FALSE)\b/i.exec(rest);
  if (m) return { kind: 'int', value: m[1].toUpperCase() === 'TRUE' ? 1n : 0n, end: i + m[0].length };
  m = /^(2|8|16)#([0-9A-Fa-f_]+)/.exec(rest);
  if (m) {
    const radix = parseInt(m[1]);
    const digits = m[2].replace(/_/g, '');
    const v = BigInt.asIntN(64, BigInt((radix === 16 ? '0x' : radix === 8 ? '0o' : '0b') + digits));
    return { kind: 'int', value: v, end: i + m[0].length };
  }
  m = /^[0-9][0-9_]*(\.[0-9][0-9_]*)?([eE][+-]?[0-9]+)?/.exec(rest);
  if (!m) return null;
  // do not treat "1..5" as real
  if (m[1] === undefined && !m[2]) {
    return { kind: 'int', value: BigInt(m[0].replace(/_/g, '')), end: i + m[0].length };
  }
  return { kind: 'real', value: parseFloat(m[0].replace(/_/g, '')), end: i + m[0].length };
}

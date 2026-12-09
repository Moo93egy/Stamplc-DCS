// Block catalog used by the FBD and LD editors (pins of standard functions, native FBs and user POUs).
import { NFB } from './opcodes';
import { Parser } from './parser';

export interface Pin { name: string; type: string; dir: 'in' | 'out' }
export interface BlockDef {
  name: string;
  kind: 'func' | 'fb';
  category: string;
  inputs: Pin[];
  outputs: Pin[];
  extensible?: boolean; // n-ary: IN1..INn
  doc?: string;
}

const P = (name: string, type = 'ANY', dir: Pin['dir'] = 'in'): Pin => ({ name, type, dir });
const OUT = (type = 'ANY') => [P('OUT', type, 'out')];
const nary = (name: string, cat: string, type = 'ANY', out = type, doc = ''): BlockDef =>
  ({ name, kind: 'func', category: cat, inputs: [P('IN1', type), P('IN2', type)], outputs: OUT(out), extensible: true, doc });
const bin = (name: string, cat: string, type = 'ANY', out = type, doc = ''): BlockDef =>
  ({ name, kind: 'func', category: cat, inputs: [P('IN1', type), P('IN2', type)], outputs: OUT(out), doc });
const un = (name: string, cat: string, type = 'ANY', out = type, doc = ''): BlockDef =>
  ({ name, kind: 'func', category: cat, inputs: [P('IN', type)], outputs: OUT(out), doc });

export const STANDARD_FUNCTIONS: BlockDef[] = [
  nary('AND', 'Logic', 'ANY_BIT'), nary('OR', 'Logic', 'ANY_BIT'), nary('XOR', 'Logic', 'ANY_BIT'), un('NOT', 'Logic', 'ANY_BIT'),
  nary('ADD', 'Arithmetic', 'ANY_NUM'), bin('SUB', 'Arithmetic', 'ANY_NUM'), nary('MUL', 'Arithmetic', 'ANY_NUM'), bin('DIV', 'Arithmetic', 'ANY_NUM'), bin('MOD', 'Arithmetic', 'ANY_INT'),
  un('ABS', 'Arithmetic', 'ANY_NUM'), un('SQRT', 'Arithmetic', 'ANY_REAL'), un('MOVE', 'Arithmetic'),
  { name: 'EXPT', kind: 'func', category: 'Arithmetic', inputs: [P('IN1', 'ANY_REAL'), P('IN2', 'ANY_REAL')], outputs: OUT('ANY_REAL') },
  bin('GT', 'Compare', 'ANY', 'BOOL'), bin('GE', 'Compare', 'ANY', 'BOOL'), bin('EQ', 'Compare', 'ANY', 'BOOL'),
  bin('LE', 'Compare', 'ANY', 'BOOL'), bin('LT', 'Compare', 'ANY', 'BOOL'), bin('NE', 'Compare', 'ANY', 'BOOL'),
  nary('MIN', 'Selection', 'ANY_NUM'), nary('MAX', 'Selection', 'ANY_NUM'),
  { name: 'LIMIT', kind: 'func', category: 'Selection', inputs: [P('MN', 'ANY_NUM'), P('IN', 'ANY_NUM'), P('MX', 'ANY_NUM')], outputs: OUT('ANY_NUM') },
  { name: 'SEL', kind: 'func', category: 'Selection', inputs: [P('G', 'BOOL'), P('IN0'), P('IN1')], outputs: OUT() },
  { name: 'MUX', kind: 'func', category: 'Selection', inputs: [P('K', 'ANY_INT'), P('IN0'), P('IN1')], outputs: OUT(), extensible: true },
  { name: 'SHL', kind: 'func', category: 'Bit shift', inputs: [P('IN', 'ANY_BIT'), P('N', 'ANY_INT')], outputs: OUT('ANY_BIT') },
  { name: 'SHR', kind: 'func', category: 'Bit shift', inputs: [P('IN', 'ANY_BIT'), P('N', 'ANY_INT')], outputs: OUT('ANY_BIT') },
  { name: 'ROL', kind: 'func', category: 'Bit shift', inputs: [P('IN', 'ANY_BIT'), P('N', 'ANY_INT')], outputs: OUT('ANY_BIT') },
  { name: 'ROR', kind: 'func', category: 'Bit shift', inputs: [P('IN', 'ANY_BIT'), P('N', 'ANY_INT')], outputs: OUT('ANY_BIT') },
  un('SIN', 'Trigonometry', 'ANY_REAL'), un('COS', 'Trigonometry', 'ANY_REAL'), un('TAN', 'Trigonometry', 'ANY_REAL'),
  un('LN', 'Arithmetic', 'ANY_REAL'), un('LOG', 'Arithmetic', 'ANY_REAL'), un('EXP', 'Arithmetic', 'ANY_REAL'),
  un('TRUNC', 'Conversion', 'ANY_REAL', 'DINT'), un('ROUND', 'Conversion', 'ANY_REAL', 'DINT'),
  un('INT_TO_REAL', 'Conversion', 'INT', 'REAL'), un('REAL_TO_INT', 'Conversion', 'REAL', 'INT'),
  un('DINT_TO_REAL', 'Conversion', 'DINT', 'REAL'), un('REAL_TO_DINT', 'Conversion', 'REAL', 'DINT'),
  un('INT_TO_DINT', 'Conversion', 'INT', 'DINT'), un('DINT_TO_INT', 'Conversion', 'DINT', 'INT'),
  un('BOOL_TO_INT', 'Conversion', 'BOOL', 'INT'), un('INT_TO_BOOL', 'Conversion', 'INT', 'BOOL'),
  un('TIME_TO_DINT', 'Conversion', 'TIME', 'DINT'), un('DINT_TO_TIME', 'Conversion', 'DINT', 'TIME'),
  nary('CONCAT', 'String', 'STRING', 'STRING', 'Joins strings'),
  un('LEN', 'String', 'STRING', 'INT', 'Length of a string'),
  { name: 'LEFT', kind: 'func', category: 'String', inputs: [P('IN', 'STRING'), P('L', 'ANY_INT')], outputs: OUT('STRING'), doc: 'Leftmost L characters' },
  { name: 'RIGHT', kind: 'func', category: 'String', inputs: [P('IN', 'STRING'), P('L', 'ANY_INT')], outputs: OUT('STRING'), doc: 'Rightmost L characters' },
  { name: 'MID', kind: 'func', category: 'String', inputs: [P('IN', 'STRING'), P('L', 'ANY_INT'), P('P', 'ANY_INT')], outputs: OUT('STRING'), doc: 'L characters from position P (1-based)' },
  { name: 'FIND', kind: 'func', category: 'String', inputs: [P('IN1', 'STRING'), P('IN2', 'STRING')], outputs: OUT('INT'), doc: 'Position of IN2 in IN1, 0 if not found' },
  { name: 'INSERT', kind: 'func', category: 'String', inputs: [P('IN1', 'STRING'), P('IN2', 'STRING'), P('P', 'ANY_INT')], outputs: OUT('STRING') },
  { name: 'DELETE', kind: 'func', category: 'String', inputs: [P('IN', 'STRING'), P('L', 'ANY_INT'), P('P', 'ANY_INT')], outputs: OUT('STRING') },
  { name: 'REPLACE', kind: 'func', category: 'String', inputs: [P('IN1', 'STRING'), P('IN2', 'STRING'), P('L', 'ANY_INT'), P('P', 'ANY_INT')], outputs: OUT('STRING') },
  un('INT_TO_STRING', 'String', 'INT', 'STRING'), un('DINT_TO_STRING', 'String', 'DINT', 'STRING'),
  un('REAL_TO_STRING', 'String', 'REAL', 'STRING'), un('BOOL_TO_STRING', 'String', 'BOOL', 'STRING'),
  un('STRING_TO_INT', 'String', 'STRING', 'INT'), un('STRING_TO_DINT', 'String', 'STRING', 'DINT'), un('STRING_TO_REAL', 'String', 'STRING', 'REAL'),
];

export const NATIVE_FBS: BlockDef[] = NFB.map((n) => ({
  name: n.name, kind: 'fb', category: n.name.includes('T') && n.name.startsWith('T') ? 'Timers' : n.name.startsWith('CT') ? 'Counters' : n.name.endsWith('TRIG') ? 'Edges' : 'Bistables',
  inputs: n.fields.filter((f) => f.dir === 'in').map((f) => P(f.name, f.type)),
  outputs: n.fields.filter((f) => f.dir === 'out').map((f) => P(f.name, f.type, 'out')),
  doc: n.doc,
}));

/** Pins of a user POU from its declaration text. */
export function userBlockDef(name: string, kind: 'FUNCTION' | 'FUNCTION_BLOCK', varsText: string, returnType?: string): BlockDef | undefined {
  try {
    const secs = new Parser(varsText).parseVarSectionsOnly();
    const ins: Pin[] = [], outs: Pin[] = [];
    for (const s of secs) {
      for (const d of s.decls) {
        const t = d.type.kind === 'named' ? d.type.name : 'ARRAY';
        for (const n of d.names) {
          if (s.kind === 'VAR_INPUT') ins.push(P(n, t));
          if (s.kind === 'VAR_OUTPUT') outs.push(P(n, t, 'out'));
        }
      }
    }
    if (kind === 'FUNCTION') outs.unshift(P('OUT', returnType ?? 'ANY', 'out'));
    return { name: name.toUpperCase(), kind: kind === 'FUNCTION' ? 'func' : 'fb', category: 'Project', inputs: ins, outputs: outs };
  } catch {
    return undefined;
  }
}

export function findBlock(name: string, user: BlockDef[] = []): BlockDef | undefined {
  const up = name.toUpperCase();
  return user.find((b) => b.name === up) ?? STANDARD_FUNCTIONS.find((b) => b.name === up) ?? NATIVE_FBS.find((b) => b.name === up);
}

/** Input pins for a block with `n` inputs (extensible blocks grow IN1..INn / IN0..INn-1). */
export function blockInputs(def: BlockDef, n?: number): Pin[] {
  if (!def.extensible || !n || n <= def.inputs.length) return def.inputs;
  if (def.name === 'MUX') return [def.inputs[0], ...Array.from({ length: n - 1 }, (_, i) => P(`IN${i}`))];
  return Array.from({ length: n }, (_, i) => P(`IN${i + 1}`, def.inputs[0].type));
}

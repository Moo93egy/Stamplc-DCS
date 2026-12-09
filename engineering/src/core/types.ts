import { NFB } from './opcodes';

export type ElemName =
  | 'BOOL' | 'SINT' | 'INT' | 'DINT' | 'LINT' | 'USINT' | 'UINT' | 'UDINT' | 'ULINT'
  | 'BYTE' | 'WORD' | 'DWORD' | 'LWORD' | 'REAL' | 'LREAL' | 'TIME';

export interface ElemType { kind: 'elem'; name: ElemName }
export interface ArrayType { kind: 'array'; elem: Type; lo: number; hi: number }
export interface Field { name: string; type: Type; offset: number; dir?: 'in' | 'out' | 'inout' | 'local' | 'hidden'; init?: unknown }
export interface StructType { kind: 'struct'; name: string; fields: Field[]; size: number }
export interface FbType { kind: 'fb'; name: string; fields: Field[]; size: number; native?: number; isProgram?: boolean }
/** STRING[len]: [cap = len][current length][len bytes] (v0.5). */
export interface StringType { kind: 'string'; len: number }
export type Type = ElemType | ArrayType | StructType | FbType | StringType;
export const STRING_DEFAULT_LEN = 80;
export const STRING_MAX_LEN = 254;
export const str = (len = STRING_DEFAULT_LEN): StringType => ({ kind: 'string', len });
export const isString = (t: Type): t is StringType => t.kind === 'string';

export const ELEM: Record<ElemName, { size: number; signed: boolean; float: boolean; bits: boolean }> = {
  BOOL: { size: 1, signed: false, float: false, bits: true },
  SINT: { size: 1, signed: true, float: false, bits: false },
  INT: { size: 2, signed: true, float: false, bits: false },
  DINT: { size: 4, signed: true, float: false, bits: false },
  LINT: { size: 8, signed: true, float: false, bits: false },
  USINT: { size: 1, signed: false, float: false, bits: false },
  UINT: { size: 2, signed: false, float: false, bits: false },
  UDINT: { size: 4, signed: false, float: false, bits: false },
  ULINT: { size: 8, signed: false, float: false, bits: false },
  BYTE: { size: 1, signed: false, float: false, bits: true },
  WORD: { size: 2, signed: false, float: false, bits: true },
  DWORD: { size: 4, signed: false, float: false, bits: true },
  LWORD: { size: 8, signed: false, float: false, bits: true },
  REAL: { size: 4, signed: true, float: true, bits: false },
  LREAL: { size: 8, signed: true, float: true, bits: false },
  TIME: { size: 4, signed: true, float: false, bits: false },
};

export const elem = (name: ElemName): ElemType => ({ kind: 'elem', name });
export const isElemName = (s: string): s is ElemName => s in ELEM;

export function sizeOf(t: Type): number {
  switch (t.kind) {
    case 'elem': return ELEM[t.name].size;
    case 'string': return t.len + 2;
    case 'array': return sizeOf(t.elem) * (t.hi - t.lo + 1);
    case 'struct': case 'fb': return t.size;
  }
}
export function alignOf(t: Type): number {
  switch (t.kind) {
    case 'elem': return ELEM[t.name].size;
    case 'string': return 1;
    case 'array': return alignOf(t.elem);
    default: return 8;
  }
}
export const alignUp = (n: number, a: number) => Math.ceil(n / a) * a;

export function typeName(t: Type): string {
  switch (t.kind) {
    case 'elem': return t.name;
    case 'string': return t.len === STRING_DEFAULT_LEN ? 'STRING' : `STRING[${t.len}]`;
    case 'array': return `ARRAY[${t.lo}..${t.hi}] OF ${typeName(t.elem)}`;
    default: return t.name;
  }
}

export function layoutFields(fields: { name: string; type: Type; dir?: Field['dir']; init?: unknown }[]): { fields: Field[]; size: number } {
  let off = 0;
  const out: Field[] = [];
  for (const f of fields) {
    off = alignUp(off, alignOf(f.type));
    out.push({ ...f, offset: off });
    off += sizeOf(f.type);
  }
  return { fields: out, size: alignUp(Math.max(off, 1), 8) };
}

export function nativeFbTypes(): Map<string, FbType> {
  const m = new Map<string, FbType>();
  for (const n of NFB) {
    const { fields, size } = layoutFields(n.fields.map((f) => ({ name: f.name, type: elem(f.type as ElemName), dir: f.dir })));
    m.set(n.name, { kind: 'fb', name: n.name, fields, size, native: n.id });
  }
  return m;
}

export const isInt = (t: Type) => t.kind === 'elem' && !ELEM[t.name].float && t.name !== 'BOOL';
export const isFloat = (t: Type) => t.kind === 'elem' && ELEM[t.name].float;
export const isBool = (t: Type) => t.kind === 'elem' && t.name === 'BOOL';
export const isNumeric = (t: Type) => isInt(t) || isFloat(t);
export const sameType = (a: Type, b: Type): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'elem') return a.name === (b as ElemType).name;
  if (a.kind === 'string') return true;  // any lengths: assignment truncates
  if (a.kind === 'array') { const bb = b as ArrayType; return a.lo === bb.lo && a.hi === bb.hi && sameType(a.elem, bb.elem); }
  return a.name === (b as StructType).name;
};

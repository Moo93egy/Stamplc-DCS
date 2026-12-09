// SPLC bytecode v1 — single source of truth for opcodes, system calls and native FB layouts.
// docs/spec/bytecode.md tables are generated from this file (npm run gen:spec).
//
// Cells are 64 bits: either int64 or float64 (double). Loads widen to the cell, stores narrow.
// REAL values live as double on the stack and are rounded to binary32 by the F32 stores.

export type OperandKind = 'i8' | 'u8' | 'i16' | 'u16' | 'i32' | 'u32' | 'i64' | 'f32' | 'f64';

export interface OpInfo {
  code: number;
  name: string;
  operands: OperandKind[];
  stack: string;
  doc: string;
}

const T: OpInfo[] = [];
function op(code: number, name: string, operands: OperandKind[], stack: string, doc: string) {
  if (T.some((o) => o.code === code)) throw new Error(`duplicate opcode ${code.toString(16)}`);
  T.push({ code, name, operands, stack, doc });
}

// --- stack / misc
op(0x00, 'NOP', [], '--', 'No operation.');
op(0x01, 'HALT', [], '--', 'End of task body. The VM ends this task for the current cycle.');
op(0x02, 'PUSH_I8', ['i8'], '-- v', 'Push sign-extended 8-bit immediate.');
op(0x03, 'PUSH_I16', ['i16'], '-- v', 'Push sign-extended 16-bit immediate.');
op(0x04, 'PUSH_I32', ['i32'], '-- v', 'Push sign-extended 32-bit immediate (also used for addresses).');
op(0x05, 'PUSH_I64', ['i64'], '-- v', 'Push 64-bit immediate.');
op(0x06, 'PUSH_F32', ['f32'], '-- f', 'Push binary32 immediate, widened to double.');
op(0x07, 'PUSH_F64', ['f64'], '-- f', 'Push binary64 immediate.');
op(0x08, 'DROP', [], 'a --', 'Discard top of stack.');
op(0x09, 'DUP', [], 'a -- a a', 'Duplicate top.');
op(0x0a, 'SWAP', [], 'a b -- b a', 'Swap top two.');
op(0x0b, 'OVER', [], 'a b -- a b a', 'Copy second to top.');
op(0x0c, 'LD_BIT', ['u16', 'u8'], '-- b', 'Push bit n (0..7) of the byte at RAM address as 0/1.');
op(0x0d, 'ST_BIT', ['u16', 'u8'], 'b --', 'Set (b != 0) or clear bit n of the byte at RAM address.');
op(0x0e, 'ADDR_T', ['u16'], '-- addr', 'Push THIS+off (address of a member).');
op(0x0f, 'INDEX', ['u16', 'i32', 'u32'], 'base idx -- addr',
  'Array element address. Operands: element size, lower bound, element count. Faults BOUNDS if idx < lo or idx >= lo+count. Pushes base + (idx-lo)*size.');

// --- memory access. Three addressing modes share one width layout:
//   absolute  (operand u16 = RAM address)          base 0x10
//   THIS-rel  (operand u16 = offset from THIS)      base 0x20
//   indirect  (address popped from the stack)       base 0x30
// loads  +0 U8, +1 S8, +2 U16, +3 S16, +4 U32, +5 S32, +6 64 (raw), +7 F32 (binary32 -> double)
// stores +8 8,  +9 16, +A 32, +B 64 (raw), +C F32 (double -> binary32)
export const LOAD_WIDTHS = ['U8', 'S8', 'U16', 'S16', 'U32', 'S32', '64', 'F32'] as const;
export const STORE_WIDTHS = ['8', '16', '32', '64', 'F32'] as const;
const MODES: [number, string, OperandKind[], string][] = [
  [0x10, '', ['u16'], 'RAM[addr]'],
  [0x20, 'T', ['u16'], 'RAM[THIS+off]'],
  [0x30, 'I', [], 'RAM[popped addr]'],
];
for (const [base, m, ops, where] of MODES) {
  LOAD_WIDTHS.forEach((w, i) =>
    op(base + i, `LD${m}_${w}`, ops, m === 'I' ? 'addr -- v' : '-- v', `Load ${w} from ${where}, widen to cell.`));
  STORE_WIDTHS.forEach((w, i) =>
    op(base + 8 + i, `ST${m}_${w}`, ops, m === 'I' ? 'addr v --' : 'v --', `Store ${w} to ${where}.`));
}
op(0x1d, 'MEMCPY', ['u16'], 'dst src --', 'Copy n bytes from src to dst (struct/array assignment).');
op(0x1e, 'LDI_BIT', [], 'addr bit -- b', 'Indirect bit read.');
op(0x1f, 'STI_BIT', [], 'addr bit b --', 'Indirect bit write.');

// --- integer arithmetic (int64 two's complement, wraps; the compiler re-normalises narrower types)
op(0x40, 'ADD', [], 'a b -- a+b', '');
op(0x41, 'SUB', [], 'a b -- a-b', '');
op(0x42, 'MUL', [], 'a b -- a*b', 'Low 64 bits of product.');
op(0x43, 'DIV', [], 'a b -- a/b', 'Signed, truncates toward zero. b=0 faults DIV0.');
op(0x44, 'MOD', [], 'a b -- a%b', 'Signed remainder (sign of a). b=0 faults DIV0.');
op(0x45, 'NEG', [], 'a -- -a', '');
op(0x46, 'DIVU', [], 'a b -- a/b', 'Unsigned 64-bit divide. b=0 faults DIV0.');
op(0x47, 'MODU', [], 'a b -- a%b', 'Unsigned 64-bit remainder. b=0 faults DIV0.');
op(0x48, 'ABS', [], 'a -- |a|', 'Signed absolute value.');
op(0x49, 'MIN', [], 'a b -- min', 'Signed.');
op(0x4a, 'MAX', [], 'a b -- max', 'Signed.');

// --- integer compare -> 0/1
op(0x50, 'EQ', [], 'a b -- a=b', '');
op(0x51, 'NE', [], 'a b -- a<>b', '');
op(0x52, 'LT', [], 'a b -- a<b', 'Signed.');
op(0x53, 'LE', [], 'a b -- a<=b', 'Signed.');
op(0x54, 'GT', [], 'a b -- a>b', 'Signed.');
op(0x55, 'GE', [], 'a b -- a>=b', 'Signed.');
op(0x56, 'LTU', [], 'a b -- a<b', 'Unsigned 64-bit (only ULINT/LWORD need these; narrower unsigned values are zero-extended).');
op(0x57, 'LEU', [], 'a b -- a<=b', 'Unsigned 64-bit.');
op(0x58, 'GTU', [], 'a b -- a>b', 'Unsigned 64-bit.');
op(0x59, 'GEU', [], 'a b -- a>=b', 'Unsigned 64-bit.');

// --- bitwise / logic
op(0x60, 'AND', [], 'a b -- a&b', 'Bitwise (also logical AND of 0/1 BOOLs).');
op(0x61, 'OR', [], 'a b -- a|b', '');
op(0x62, 'XOR', [], 'a b -- a^b', '');
op(0x63, 'NOT', [], 'a -- ~a', 'Bitwise complement (the compiler masks to the type width).');
op(0x64, 'LNOT', [], 'a -- a==0', 'Logical not, result 0/1 (BOOL NOT).');
op(0x65, 'SHL', [], 'a n -- a<<n', 'n >= 64 gives 0.');
op(0x66, 'SHR', [], 'a n -- a>>>n', 'Logical shift right of the 64-bit cell. n >= 64 gives 0.');
op(0x67, 'SAR', [], 'a n -- a>>n', 'Arithmetic shift right. n >= 64 gives 0 or -1.');
op(0x68, 'ROL', ['u8'], 'a n -- r', 'Rotate left within width w (8, 16, 32 or 64); a is zero-extended, n taken mod w.');
op(0x69, 'ROR', ['u8'], 'a n -- r', 'Rotate right within width w.');
op(0x6a, 'TOBOOL', [], 'a -- a!=0', 'Normalise int to 0/1.');

// --- width normalisation of an int cell
op(0x70, 'SEXT8', [], 'a -- a', 'Sign-extend low 8 bits.');
op(0x71, 'SEXT16', [], 'a -- a', 'Sign-extend low 16 bits.');
op(0x72, 'SEXT32', [], 'a -- a', 'Sign-extend low 32 bits.');
op(0x73, 'ZEXT8', [], 'a -- a', 'a & 0xFF.');
op(0x74, 'ZEXT16', [], 'a -- a', 'a & 0xFFFF.');
op(0x75, 'ZEXT32', [], 'a -- a', 'a & 0xFFFFFFFF.');

// --- floating point on double cells
op(0x80, 'FADD', [], 'a b -- a+b', '');
op(0x81, 'FSUB', [], 'a b -- a-b', '');
op(0x82, 'FMUL', [], 'a b -- a*b', '');
op(0x83, 'FDIV', [], 'a b -- a/b', 'IEEE semantics (division by 0 gives inf/NaN, no fault).');
op(0x84, 'FNEG', [], 'a -- -a', '');
op(0x85, 'FABS', [], 'a -- |a|', '');
op(0x86, 'FEQ', [], 'a b -- a=b', '');
op(0x87, 'FNE', [], 'a b -- a<>b', '');
op(0x88, 'FLT', [], 'a b -- a<b', '');
op(0x89, 'FLE', [], 'a b -- a<=b', '');
op(0x8a, 'FGT', [], 'a b -- a>b', '');
op(0x8b, 'FGE', [], 'a b -- a>=b', '');
op(0x8c, 'I2F', [], 'i -- f', 'Signed int64 to double.');
op(0x8d, 'U2F', [], 'u -- f', 'Unsigned int64 to double.');
op(0x8e, 'F2I', [], 'f -- i', 'Double to int64, round half away from zero, saturating. NaN gives 0.');
op(0x8f, 'FTRUNC', [], 'f -- i', 'Double to int64 toward zero, saturating. NaN gives 0.');
op(0x90, 'FMIN', [], 'a b -- min', '');
op(0x91, 'FMAX', [], 'a b -- max', '');
op(0x92, 'FROUND32', [], 'f -- f', 'Round double to the nearest binary32 value (LREAL_TO_REAL).');

// --- control flow, operands are absolute code offsets
op(0xa0, 'JMP', ['u32'], '--', 'Jump.');
op(0xa1, 'JZ', ['u32'], 'c --', 'Jump if c == 0.');
op(0xa2, 'JNZ', ['u32'], 'c --', 'Jump if c != 0.');
op(0xa3, 'CALL', ['u32'], '--', 'Call function. Pushes (return pc, THIS) on the call stack; THIS unchanged.');
op(0xa4, 'CALLFB', ['u32', 'u16'], '--', 'Call FB/program body with THIS = absolute instance address.');
op(0xa5, 'CALLFB_T', ['u32', 'u16'], '--', 'Call FB body with THIS = THIS + off (nested instance).');
op(0xa6, 'RET', [], '--', 'Return; restores pc and THIS.');
op(0xa7, 'CALLFB_I', ['u32'], 'inst --', 'Call FB body with THIS = popped address (arrays of FBs).');

// --- system and native function blocks
op(0xb0, 'SYS', ['u8'], 'varies', 'System service / native function, see SYS table.');
op(0xb1, 'NFB', ['u8'], 'inst --', 'Execute native function block id on the instance at the popped address (layouts in the NFB table).');

export const OPS: readonly OpInfo[] = T;
export const OP: Record<string, number> = Object.fromEntries(T.map((o) => [o.name, o.code]));
export const OP_BY_CODE: Map<number, OpInfo> = new Map(T.map((o) => [o.code, o]));
export const OPERAND_SIZE: Record<OperandKind, number> = { i8: 1, u8: 1, i16: 2, u16: 2, i32: 4, u32: 4, i64: 8, f32: 4, f64: 8 };

export interface SysInfo { id: number; name: string; stack: string; doc: string }
export const SYS: SysInfo[] = [
  { id: 0x00, name: 'TIME_MS', stack: '-- ms', doc: 'Monotonic milliseconds since boot, int64.' },
  { id: 0x01, name: 'CYCLE_US', stack: '-- us', doc: 'Duration of the previous cycle of this task in microseconds.' },
  { id: 0x02, name: 'RTC_UNIX', stack: '-- s', doc: 'RTC time as Unix seconds (int64), 0 if the RTC is not set.' },
  { id: 0x03, name: 'FIRST_SCAN', stack: '-- b', doc: '1 during the first cycle of this task after a start, else 0.' },
  { id: 0x04, name: 'TIME_US', stack: '-- us', doc: 'Monotonic microseconds since boot, int64.' },
  { id: 0x05, name: 'TASK_INDEX', stack: '-- n', doc: 'Index of the running task.' },
  { id: 0x10, name: 'SQRT', stack: 'f -- f', doc: '' },
  { id: 0x11, name: 'SIN', stack: 'f -- f', doc: '' },
  { id: 0x12, name: 'COS', stack: 'f -- f', doc: '' },
  { id: 0x13, name: 'TAN', stack: 'f -- f', doc: '' },
  { id: 0x14, name: 'ASIN', stack: 'f -- f', doc: '' },
  { id: 0x15, name: 'ACOS', stack: 'f -- f', doc: '' },
  { id: 0x16, name: 'ATAN', stack: 'f -- f', doc: '' },
  { id: 0x17, name: 'EXP', stack: 'f -- f', doc: '' },
  { id: 0x18, name: 'LN', stack: 'f -- f', doc: '' },
  { id: 0x19, name: 'LOG', stack: 'f -- f', doc: 'Base 10.' },
  { id: 0x1a, name: 'EXPT', stack: 'a b -- a^b', doc: 'Double power.' },
  { id: 0x30, name: 'TRACE_I', stack: 'v --', doc: 'Debug: print signed int to the log/console.' },
  { id: 0x31, name: 'TRACE_F', stack: 'v --', doc: 'Debug: print a double to the log/console.' },
  // v0.5 STRING services. A STRING[n] occupies n+2 bytes: [cap = n][len][n characters], 1 <= n <= 254.
  // Addresses are RAM addresses. Results are truncated to the destination's cap; the destination may
  // be one of the sources. Positions are 1-based; counts and positions are clamped (negative = 0).
  { id: 0x40, name: 'STR_ASSIGN', stack: 'dst src --', doc: 'Copy a string.' },
  { id: 0x41, name: 'STR_CONCAT', stack: 'dst a b --', doc: 'dst := a followed by b.' },
  { id: 0x42, name: 'STR_LEN', stack: 's -- n', doc: 'Length.' },
  { id: 0x43, name: 'STR_CMP', stack: 'a b -- c', doc: 'Byte-wise compare: -1, 0 or 1 (a shorter prefix is smaller).' },
  { id: 0x44, name: 'STR_LEFT', stack: 'dst s n --', doc: 'First n characters.' },
  { id: 0x45, name: 'STR_RIGHT', stack: 'dst s n --', doc: 'Last n characters.' },
  { id: 0x46, name: 'STR_MID', stack: 'dst s n p --', doc: 'n characters from position p.' },
  { id: 0x47, name: 'STR_FIND', stack: 'a b -- p', doc: 'Position of the first b in a, 0 if none (or b empty).' },
  { id: 0x48, name: 'STR_INSERT', stack: 'dst a b p --', doc: 'b inserted after the p-th character of a.' },
  { id: 0x49, name: 'STR_DELETE', stack: 'dst s n p --', doc: 'n characters deleted from position p.' },
  { id: 0x4a, name: 'STR_REPLACE', stack: 'dst a b n p --', doc: 'n characters of a from position p replaced by b.' },
  { id: 0x4b, name: 'STR_FROM_INT', stack: 'dst v --', doc: 'Signed decimal.' },
  { id: 0x4c, name: 'STR_FROM_REAL', stack: 'dst f digits --', doc: 'Like C %.{digits}g but ties round away from zero on the exact value; NaN, INF, -INF.' },
  { id: 0x4d, name: 'STR_TO_INT', stack: 's -- v', doc: 'Leading spaces, optional sign, decimal digits up to the first other character (none: 0); wraps at 64 bits.' },
  { id: 0x4e, name: 'STR_TO_REAL', stack: 's -- f', doc: 'Leading spaces, [sign] digits [. digits] [e [sign] digits]; anything else: 0.' },
  { id: 0x50, name: 'SOE_LOG', stack: 'id v --', doc: 'Program event into the controller event log (SOE), source 16#1000 + id.' },
];
export const SYSID: Record<string, number> = Object.fromEntries(SYS.map((s) => [s.name, s.id]));

// Native function blocks. The compiler lays out instances exactly as listed: fields in order,
// natural alignment (1/2/4/8), instance size rounded up to 8. Hidden fields belong to the
// runtime and start zeroed. TIME is a 32-bit signed millisecond count. _start is int64 microseconds.
export interface NfbField { name: string; type: string; dir: 'in' | 'out' | 'hidden' }
export interface NfbInfo { id: number; name: string; fields: NfbField[]; doc: string }
const fl = (name: string, type: string, dir: NfbField['dir']): NfbField => ({ name, type, dir });
const timerFields = (extra: NfbField[] = []) => [
  fl('IN', 'BOOL', 'in'), fl('PT', 'TIME', 'in'), fl('Q', 'BOOL', 'out'), fl('ET', 'TIME', 'out'),
  fl('_start', 'LINT', 'hidden'), fl('_run', 'BOOL', 'hidden'), ...extra,
];
export const NFB: NfbInfo[] = [
  { id: 0x01, name: 'TON', doc: 'On-delay timer.', fields: timerFields() },
  { id: 0x02, name: 'TOF', doc: 'Off-delay timer.', fields: timerFields() },
  { id: 0x03, name: 'TP', doc: 'Pulse timer.', fields: timerFields([fl('_prev', 'BOOL', 'hidden')]) },
  { id: 0x04, name: 'R_TRIG', doc: 'Rising edge detector.', fields: [fl('CLK', 'BOOL', 'in'), fl('Q', 'BOOL', 'out'), fl('_m', 'BOOL', 'hidden')] },
  { id: 0x05, name: 'F_TRIG', doc: 'Falling edge detector.', fields: [fl('CLK', 'BOOL', 'in'), fl('Q', 'BOOL', 'out'), fl('_m', 'BOOL', 'hidden')] },
  { id: 0x06, name: 'SR', doc: 'Set-dominant bistable.', fields: [fl('S1', 'BOOL', 'in'), fl('R', 'BOOL', 'in'), fl('Q1', 'BOOL', 'out')] },
  { id: 0x07, name: 'RS', doc: 'Reset-dominant bistable.', fields: [fl('S', 'BOOL', 'in'), fl('R1', 'BOOL', 'in'), fl('Q1', 'BOOL', 'out')] },
  { id: 0x08, name: 'CTU', doc: 'Up counter.', fields: [fl('CU', 'BOOL', 'in'), fl('R', 'BOOL', 'in'), fl('PV', 'INT', 'in'), fl('Q', 'BOOL', 'out'), fl('CV', 'INT', 'out'), fl('_m', 'BOOL', 'hidden')] },
  { id: 0x09, name: 'CTD', doc: 'Down counter.', fields: [fl('CD', 'BOOL', 'in'), fl('LD', 'BOOL', 'in'), fl('PV', 'INT', 'in'), fl('Q', 'BOOL', 'out'), fl('CV', 'INT', 'out'), fl('_m', 'BOOL', 'hidden')] },
  { id: 0x0a, name: 'CTUD', doc: 'Up/down counter.', fields: [fl('CU', 'BOOL', 'in'), fl('CD', 'BOOL', 'in'), fl('R', 'BOOL', 'in'), fl('LD', 'BOOL', 'in'), fl('PV', 'INT', 'in'), fl('QU', 'BOOL', 'out'), fl('QD', 'BOOL', 'out'), fl('CV', 'INT', 'out'), fl('_mu', 'BOOL', 'hidden'), fl('_md', 'BOOL', 'hidden')] },
];

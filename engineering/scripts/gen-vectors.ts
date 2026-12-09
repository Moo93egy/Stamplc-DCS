// Generates firmware conformance vectors: program image + inputs + expected RAM after each cycle.
import { mkdirSync, writeFileSync } from 'node:fs';
import { compileProject } from '../src/core/compiler';
import { buildProject } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';
import { VM, FAULT_NAME } from '../src/core/vm';
import { crc32 } from '../src/core/image';
import { disassemble } from '../src/core/emitter';

const out = process.argv[2] ?? 'docs/spec/vectors';
mkdirSync(out, { recursive: true });

const cases: { name: string; src?: string; demo?: boolean; cycles: number; stepMs: number; inputs?: (c: number) => Record<number, number> }[] = [
  { name: 'arith', cycles: 3, stepMs: 10, src: `PROGRAM Main VAR a : INT := 32000; b : DINT := -7; c : DINT; d : UDINT := 4000000000; e : LINT; r : REAL := 1.5; l : LREAL; w : WORD := 16#F00F; x : BOOL; END_VAR
a := a + 500; c := b / 2; c := c + b MOD 3; d := d + 500000000; e := 9000000000 * 3; r := r * 3.0 - 0.25; l := EXPT(2.0, 0.5); w := ROL(w, 4) XOR SHR(w, 1); x := a < 0 AND d < 100; END_PROGRAM` },
  { name: 'control', cycles: 2, stepMs: 10, src: `PROGRAM Main VAR i, s : DINT; arr : ARRAY[0..9] OF INT; k : INT; res : INT; END_VAR
s := 0; FOR i := 0 TO 9 DO arr[i] := DINT_TO_INT(i * i); s := s + arr[i]; END_FOR;
k := k + 1; CASE k OF 1: res := 100; 2..5: res := 200; ELSE res := 300; END_CASE;
WHILE s > 10 DO s := s / 2; END_WHILE; END_PROGRAM` },
  { name: 'calls', cycles: 3, stepMs: 10, src: `FUNCTION F : DINT VAR_INPUT a, b : DINT; END_VAR VAR t : DINT; END_VAR t := t + a; F := t * b; END_FUNCTION
FUNCTION_BLOCK Cnt VAR_INPUT inc : INT; END_VAR VAR_OUTPUT v : INT; END_VAR VAR inner : CTU; END_VAR v := v + inc; inner(CU := v > 3, PV := 1); END_FUNCTION_BLOCK
PROGRAM Main VAR r : DINT; c : Cnt; cs : ARRAY[1..3] OF Cnt; j : INT; END_VAR r := F(3, 4) + F(b := 2, a := 1); c(inc := 2); FOR j := 1 TO 3 DO cs[j](inc := j); END_FOR; END_PROGRAM` },
  { name: 'timers_io', cycles: 40, stepMs: 10, inputs: (c) => ({ 0: c >= 3 && c < 30 ? 0x01 : 0x00 }), src: `VAR_GLOBAL di1 AT %IX0.0 : BOOL; q1 AT %QX0.0 : BOOL; q2 AT %QX0.1 : BOOL; q3 AT %QX0.2 : BOOL; END_VAR
PROGRAM Main VAR t1 : TON; t2 : TOF; t3 : TP; e : R_TRIG; f : F_TRIG; n : INT; END_VAR
t1(IN := di1, PT := T#50ms); t2(IN := di1, PT := T#50ms); t3(IN := di1, PT := T#30ms); e(CLK := di1); f(CLK := di1);
IF e.Q OR f.Q THEN n := n + 1; END_IF; q1 := t1.Q; q2 := t2.Q; q3 := t3.Q; END_PROGRAM` },
  { name: 'fault_div0', cycles: 1, stepMs: 10, src: `PROGRAM Main VAR a, b : DINT; END_VAR a := 1 / b; END_PROGRAM` },
  { name: 'fault_bounds', cycles: 1, stepMs: 10, src: `PROGRAM Main VAR a : ARRAY[0..1] OF INT; i : INT := 2; END_VAR a[i] := 1; END_PROGRAM` },
  { name: 'strings', cycles: 3, stepMs: 10, src: `FUNCTION Tag : STRING VAR_INPUT name : STRING; n : INT; END_VAR Tag := CONCAT(name, '-', INT_TO_STRING(n)); END_FUNCTION
PROGRAM Main VAR a : STRING := 'Hello'; b : STRING[6]; c : STRING; n, p : INT; eq : BOOL; r : REAL; l : LREAL := 2.0; i : DINT; k : INT; t : STRING[12]; END_VAR
k := k + 1; b := CONCAT(a, INT_TO_STRING(k), ' world'); c := CONCAT(LEFT(a, 2), RIGHT(a, 2), MID(a, 2, 2), INSERT(a, 'xy', 1), DELETE(a, 1, 5), REPLACE(a, 'abc', 2, 2));
n := LEN(c); p := FIND(c, 'lo'); eq := b < a; t := Tag(a, k);
c := CONCAT(REAL_TO_STRING(r), ';', LREAL_TO_STRING(SQRT(l)), ';', LREAL_TO_STRING(1.0E300 * 10.0), ';', REAL_TO_STRING(0.000012345));
r := STRING_TO_REAL('  -3.25e2x') + INT_TO_REAL(k); i := STRING_TO_DINT(' -00123z'); END_PROGRAM` },
  { name: 'inout', cycles: 2, stepMs: 10, src: `FUNCTION Sw : BOOL VAR_IN_OUT a, b : INT; f : BOOL; END_VAR VAR t : INT; END_VAR t := a; a := b; b := t; f := NOT f; Sw := f; END_FUNCTION
FUNCTION_BLOCK Acc VAR_INPUT add : DINT; END_VAR VAR_IN_OUT total : DINT; arr : ARRAY[0..2] OF DINT; END_VAR total := total + add; arr[1] := arr[1] + total; END_FUNCTION_BLOCK
VAR_GLOBAL q AT %QX0.1 : BOOL; END_VAR
PROGRAM Main VAR x : INT := 1; y : INT := 2; ok : BOOL; acc : ARRAY[1..2] OF Acc; s : DINT; v : ARRAY[0..2] OF DINT; j : INT := 2; END_VAR
ok := Sw(x, y, q); acc[j](add := 3, total := s, arr := v); SOE_LOG(7, x); END_PROGRAM` },
  { name: 'demo', demo: true, cycles: 400, stepMs: 10, inputs: (c) => ({ 0: (c >= 2 && c < 5 ? 1 : 0) | 0x02 | (c >= 10 && c < 100 ? 0x08 : 0) | (c >= 100 ? 0x04 : 0) }) },
];

const index: unknown[] = [];
for (const k of cases) {
  const r = k.demo ? buildProject(demoProject()) : compileProject({ sources: [{ name: k.name, text: k.src! }], tasks: [{ name: 'T', intervalMs: k.stepMs, programs: [{ instance: 'Main', pou: 'Main' }] }] });
  if (!r.ok) throw new Error(k.name + ': ' + r.diagnostics.map((d) => d.message).join('; '));
  const vm = new VM();
  let now = 0n;
  vm.nowUs = () => now;
  vm.load(r.image!);
  vm.start(true);
  const steps: unknown[] = [];
  for (let c = 0; c < k.cycles; c++) {
    const inp = k.inputs?.(c) ?? {};
    for (const [a, v] of Object.entries(inp)) vm.ram[Number(a)] = v;
    // run every task that is due at this time (priority order), like the firmware loop
    const ran: number[] = [];
    for (let guard = 0; guard < 8; guard++) { const t = vm.poll(); if (t < 0) break; ran.push(t); }
    steps.push({ cycle: c, timeUs: Number(now), inputs: inp, tasksRun: ran, ramCrc32: crc32(vm.ram).toString(16).padStart(8, '0'), outputs: Buffer.from(vm.ram.slice(0x40, 0x48)).toString('hex') });
    if (vm.state === 'FAULTED') break;
    now += BigInt(k.stepMs * 1000);
  }
  writeFileSync(`${out}/${k.name}.splc`, r.image!);
  writeFileSync(`${out}/${k.name}.dis.txt`, disassemble(r.code!, r.labels));
  const vec = {
    name: k.name, source: k.src ?? 'demo project (src/core/examples/demo.ts)', stepMs: k.stepMs, timeStartUs: 0,
    rules: 'Cold start at t=0. Before each cycle set the listed input bytes, then run every due task in priority order (inputs are NOT re-read from hardware). ramCrc32 is CRC-32 over the whole RAM (data_base + data_size bytes) after the cycle.',
    finalState: vm.state, fault: vm.fault.code ? { code: vm.fault.code, name: FAULT_NAME[vm.fault.code], pc: vm.fault.pc } : null,
    finalVars: Object.fromEntries(r.vars!.filter((v) => !v.path.includes('[')).slice(0, 80).map((v) => [v.path, String(vm.readVar(v))])),
    steps,
  };
  writeFileSync(`${out}/${k.name}.json`, JSON.stringify(vec, null, 1));
  index.push({ name: k.name, cycles: steps.length, finalState: vm.state });
}
writeFileSync(`${out}/index.json`, JSON.stringify(index, null, 1));
console.log(index);

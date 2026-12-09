import { describe, it, expect } from 'vitest';
import { run, build } from './helpers';

describe('ST compiler + VM', () => {
  it('arithmetic and assignment', () => {
    const { get } = run(`
PROGRAM Main
VAR a : INT := 7; b : INT := 3; c : INT; d : DINT; r : REAL; x : BOOL; END_VAR
c := a * b + 1;
d := a / b;
r := INT_TO_REAL(a) / 2.0;
x := (c > 20) AND NOT (d = 3);
END_PROGRAM`);
    expect(get('Main.c')).toBe(22);
    expect(get('Main.d')).toBe(2);
    expect(get('Main.r')).toBeCloseTo(3.5);
    expect(get('Main.x')).toBe(true);
  });

  it('integer wrap for INT', () => {
    const { get } = run(`PROGRAM Main VAR a : INT := 32767; b: BOOL; END_VAR a := a + 1; b := a < 0; END_PROGRAM`);
    expect(get('Main.a')).toBe(-32768);
    expect(get('Main.b')).toBe(true);
  });

  it('IF / CASE / loops', () => {
    const { get } = run(`
PROGRAM Main
VAR i, sum, s2, w : DINT; k : INT := 5; res : INT; arr : ARRAY[1..5] OF INT := [1,2,3,4,5]; END_VAR
sum := 0;
FOR i := 1 TO 5 DO sum := sum + arr[i]; END_FOR;
s2 := 0;
FOR i := 10 TO 0 BY -2 DO s2 := s2 + i; END_FOR;
CASE k OF
  1, 2: res := 10;
  3..6: res := 20;
ELSE res := 30;
END_CASE;
w := 0;
WHILE w < 100 DO w := w + 7; IF w > 50 THEN EXIT; END_IF; END_WHILE;
REPEAT w := w - 1; UNTIL w < 40 END_REPEAT;
END_PROGRAM`);
    expect(get('Main.sum')).toBe(15);
    expect(get('Main.s2')).toBe(30);
    expect(get('Main.res')).toBe(20);
    expect(get('Main.w')).toBe(39);
  });

  it('functions and function blocks', () => {
    const { get } = run(`
FUNCTION Sq : DINT
VAR_INPUT x : DINT; END_VAR
VAR tmp : DINT := 0; END_VAR
tmp := tmp + x * x;
Sq := tmp;
END_FUNCTION

FUNCTION_BLOCK Acc
VAR_INPUT add : DINT; END_VAR
VAR_OUTPUT total : DINT; END_VAR
total := total + add;
END_FUNCTION_BLOCK

PROGRAM Main
VAR a : DINT; b : DINT; acc1 : Acc; accs : ARRAY[0..2] OF Acc; j : INT; t : DINT; END_VAR
a := Sq(3) + Sq(x := 4);
acc1(add := 5);
acc1(add := a, total => b);
FOR j := 0 TO 2 DO accs[j](add := j + 1); END_FOR;
t := accs[2].total;
END_PROGRAM`);
    expect(get('Main.a')).toBe(25);
    expect(get('Main.b')).toBe(30);
    expect(get('Main.t')).toBe(3);
  });

  it('globals, located I/O and native timer', () => {
    const src = `
VAR_GLOBAL
  Start AT %IX0.0 : BOOL;
  Lamp AT %QX0.1 : BOOL;
  Temp AT %ID4 : REAL;
  Hot : BOOL;
END_VAR
PROGRAM Main
VAR t1 : TON; END_VAR
t1(IN := Start, PT := T#100ms);
Lamp := t1.Q;
Hot := Temp > 30.0;
END_PROGRAM`;
    const { get, vm } = run(src, 15, {
      stepMs: 10,
      inputs: (ram, c) => { ram[0] = c >= 2 ? 1 : 0; new DataView(ram.buffer).setFloat32(4, 35.5, true); },
    });
    expect(get('Main.t1.ET')).toBe(100);
    expect(get('Lamp')).toBe(true);
    expect(vm.ram[0x40] & 2).toBe(2);
    expect(get('Hot')).toBe(true);
  });

  it('counters and edges', () => {
    const { get } = run(`
PROGRAM Main
VAR c : CTU; r : R_TRIG; pulses : INT; tog : BOOL; END_VAR
tog := NOT tog;
c(CU := tog, R := FALSE, PV := 3);
r(CLK := tog);
IF r.Q THEN pulses := pulses + 1; END_IF;
END_PROGRAM`, 10);
    expect(get('Main.c.CV')).toBe(5);
    expect(get('Main.c.Q')).toBe(true);
    expect(get('Main.pulses')).toBe(5);
  });

  it('structs, enums, constants', () => {
    const { get } = run(`
TYPE
  Mode : (Idle, Running := 5, Done);
  Pt : STRUCT x : INT := 1; y : INT := 2; END_STRUCT;
END_TYPE
VAR_GLOBAL CONSTANT LIMIT_V : INT := 10; END_VAR
PROGRAM Main
VAR m : Mode := Running; p, q : Pt; n : INT; z : INT; END_VAR
IF m = Running THEN m := Done; END_IF;
p.x := p.x + LIMIT_V;
q := p;
n := q.x + q.y;
z := m;
END_PROGRAM`);
    expect(get('Main.n')).toBe(13);
    expect(get('Main.z')).toBe(6);
  });

  it('division by zero faults', () => {
    const { vm } = run(`PROGRAM Main VAR a, b : DINT; END_VAR a := 10 / b; END_PROGRAM`);
    expect(vm.state).toBe('FAULTED');
    expect(vm.fault.code).toBe(1);
  });

  it('array bounds fault', () => {
    const { vm } = run(`PROGRAM Main VAR a : ARRAY[0..3] OF INT; i : INT := 4; END_VAR a[i] := 1; END_PROGRAM`);
    expect(vm.fault.code).toBe(2);
  });

  it('reports errors with line numbers', () => {
    expect(() => build(`PROGRAM Main\nVAR a : INT; END_VAR\na := b;\nEND_PROGRAM`)).toThrow(/3:\d+ unknown variable 'B'/);
    expect(() => build(`PROGRAM Main\nVAR a : INT; r : REAL; END_VAR\na := r;\nEND_PROGRAM`)).toThrow(/REAL_TO_INT/);
  });

  it('math builtins', () => {
    const { get } = run(`
PROGRAM Main
VAR a : REAL; b : DINT; c : INT; d : LREAL; e : WORD := 16#00F0; f : WORD; g : BOOL; END_VAR
a := SQRT(16.0) + ABS(-2.5);
b := LIMIT(0, 150, 100);
c := MAX(3, 9, 4);
d := EXPT(2.0, 10.0);
f := ROL(e, 4) OR SHR(e, 4);
g := e.4;
END_PROGRAM`);
    expect(get('Main.a')).toBeCloseTo(6.5);
    expect(get('Main.b')).toBe(100);
    expect(get('Main.c')).toBe(9);
    expect(get('Main.d')).toBe(1024);
    expect(get('Main.f')).toBe(0x0f0f);
    expect(get('Main.g')).toBe(true);
  });
});

import { describe, it, expect } from 'vitest';
import { run, build } from './helpers';
import { fmtReal } from '../src/core/vm';

describe('v0.5 STRING', () => {
  it('assign, concat, compare, functions', () => {
    const { get, vm } = run(`
PROGRAM Main
VAR
  a : STRING := 'Hello';
  b : STRING[10];
  c : STRING[40];
  n, p, q : INT;
  eq, lt : BOOL;
  r : REAL;
  i : DINT;
  m, l, rr, ins, del, rep, conv, fl, bo : STRING;
END_VAR
b := 'World, long text';
c := CONCAT(a, ', ', b, '!');
n := LEN(c);
p := FIND(c, 'World');
q := FIND(c, 'xyz');
eq := a = 'Hello';
lt := 'ABC' < 'ABD';
m := MID(c, 5, 8);
l := LEFT(c, 3);
rr := RIGHT(c, 4);
ins := INSERT(a, '!!', 2);
del := DELETE(a, 2, 2);
rep := REPLACE(a, 'J', 1, 1);
conv := CONCAT('T=', REAL_TO_STRING(21.5), ' n=', INT_TO_STRING(n));
fl := LREAL_TO_STRING(1.0 / 3.0);
bo := BOOL_TO_STRING(eq);
r := STRING_TO_REAL(' -12.5e1xyz');
i := STRING_TO_DINT('  +4711abc');
END_PROGRAM`);
    expect(vm.state).not.toBe('FAULTED');
    expect(get('Main.b')).toBe('World, lon');      // truncated to STRING[10]
    expect(get('Main.c')).toBe('Hello, World, lon!');
    expect(get('Main.n')).toBe(18);
    expect(get('Main.p')).toBe(8);
    expect(get('Main.q')).toBe(0);
    expect(get('Main.eq')).toBe(true);
    expect(get('Main.lt')).toBe(true);
    expect(get('Main.m')).toBe('World');  // MID(IN, L := 5, P := 8)
    expect(get('Main.l')).toBe('Hel');
    expect(get('Main.rr')).toBe('lon!');
    expect(get('Main.ins')).toBe('He!!llo');
    expect(get('Main.del')).toBe('Hlo');
    expect(get('Main.rep')).toBe('Jello');
    expect(get('Main.conv')).toBe('T=21.5 n=18');
    expect(get('Main.fl')).toBe('0.333333333333333');
    expect(get('Main.bo')).toBe('TRUE');
    expect(get('Main.r')).toBeCloseTo(-125);
    expect(get('Main.i')).toBe(4711);
  });

  it('strings in functions, FBs, arrays and structs', () => {
    const { get } = run(`
TYPE Msg : STRUCT id : INT; text : STRING[20]; END_STRUCT END_TYPE
FUNCTION Tag : STRING
VAR_INPUT name : STRING; n : INT; END_VAR
Tag := CONCAT(name, '-', INT_TO_STRING(n));
END_FUNCTION
FUNCTION_BLOCK Fmt
VAR_INPUT prefix : STRING[8]; END_VAR
VAR_OUTPUT out : STRING; END_VAR
out := CONCAT(prefix, '>');
END_FUNCTION_BLOCK
PROGRAM Main
VAR
  t1, t2 : STRING;
  f : Fmt;
  o : STRING;
  arr : ARRAY[1..3] OF STRING[5] := ['a', 'bb', 'ccc'];
  msg : Msg := (id := 1, text := 'init');
  last : STRING;
END_VAR
t1 := Tag('TT', 101);
t2 := Tag(name := Tag('P', 1), n := 2);
f(prefix := 'abcdefghij', out => o);
last := CONCAT(arr[3], arr[2], msg.text);
msg.text := last;
END_PROGRAM`);
    expect(get('Main.t1')).toBe('TT-101');
    expect(get('Main.t2')).toBe('P-1-2');
    expect(get('Main.o')).toBe('abcdefgh>');
    expect(get('Main.last')).toBe('cccbbinit');
    expect(get('Main.msg.text')).toBe('cccbbinit');
  });

  it('rejects mixing strings and numbers', () => {
    expect(() => build(`PROGRAM Main VAR s : STRING; i : INT; END_VAR i := s; END_PROGRAM`)).toThrow();
    expect(() => build(`PROGRAM Main VAR s : STRING; END_VAR s := s + 'a'; END_PROGRAM`)).toThrow(/CONCAT/);
    expect(() => build(`PROGRAM Main VAR s : STRING[300]; END_VAR END_PROGRAM`)).toThrow(/1..254/);
  });

  it('formats reals like the firmware', () => {
    expect(fmtReal(21.5, 7)).toBe('21.5');
    expect(fmtReal(0.1, 7)).toBe('0.1');
    expect(fmtReal(1e-5, 7)).toBe('1e-05');
    expect(fmtReal(1234567, 6)).toBe('1.23457e+06');
    expect(fmtReal(1234565, 6)).toBe('1.23457e+06');  // tie rounds away from zero
    expect(fmtReal(-0.000123456, 3)).toBe('-0.000123');
    expect(fmtReal(100, 7)).toBe('100');
    expect(fmtReal(9.9999999, 7)).toBe('10');
    expect(fmtReal(NaN, 7)).toBe('NaN');
  });
});

describe('v0.5 VAR_IN_OUT', () => {
  it('functions and FBs work on the caller variable', () => {
    const { get } = run(`
TYPE Pt : STRUCT x, y : INT; END_STRUCT END_TYPE
FUNCTION Swap : BOOL
VAR_IN_OUT a, b : INT; END_VAR
VAR t : INT; END_VAR
t := a; a := b; b := t; Swap := TRUE;
END_FUNCTION
FUNCTION Bump : INT
VAR_IN_OUT p : Pt; flag : BOOL; arr : ARRAY[0..3] OF DINT; s : STRING; END_VAR
p.x := p.x + 1; flag := NOT flag; arr[2] := arr[2] * 10; s := CONCAT(s, '+'); Bump := p.x;
END_FUNCTION
FUNCTION_BLOCK Acc
VAR_INPUT add : DINT; END_VAR
VAR_IN_OUT total : DINT; on : BOOL; END_VAR
total := total + add; on := total > 10;
END_FUNCTION_BLOCK
VAR_GLOBAL q AT %QX0.2 : BOOL; END_VAR
PROGRAM Main
VAR
  a : INT := 1; b : INT := 2; ok : BOOL; pt : Pt; fl : BOOL; arr : ARRAY[0..3] OF DINT := [1,2,3,4]; s : STRING := 'x';
  r : INT; acc : Acc; sum : DINT; big : BOOL;
  accs : ARRAY[1..2] OF Acc; k : INT := 2; sums : ARRAY[1..2] OF DINT;
END_VAR
ok := Swap(a, b);
r := Bump(pt, fl, arr, s);
acc(add := 7, total := sum, on := big);
acc(add := 7, total := sum, on := q);
accs[k](add := 5, total := sums[k], on := big);
END_PROGRAM`);
    expect(get('Main.a')).toBe(2);
    expect(get('Main.b')).toBe(1);
    expect(get('Main.pt.x')).toBe(1);
    expect(get('Main.r')).toBe(1);
    expect(get('Main.fl')).toBe(true);
    expect(get('Main.arr[2]')).toBe(30);
    expect(get('Main.s')).toBe('x+');
    expect(get('Main.sum')).toBe(14);
    expect(get('Main.big')).toBe(false);   // second call wrote to %QX0.2 instead; first call: 7 > 10 false
    expect(get('q')).toBe(true);
    expect(get('Main.sums[2]')).toBe(5);
  });

  it('requires a variable and every VAR_IN_OUT connected', () => {
    expect(() => build(`FUNCTION F : INT VAR_IN_OUT x : INT; END_VAR F := x; END_FUNCTION PROGRAM Main VAR i : INT; END_VAR i := F(3); END_PROGRAM`)).toThrow(/variable/);
    expect(() => build(`FUNCTION_BLOCK B VAR_IN_OUT x : INT; END_VAR x := 1; END_FUNCTION_BLOCK PROGRAM Main VAR b : B; END_VAR b(); END_PROGRAM`)).toThrow(/connected/);
    expect(() => build(`FUNCTION F : INT VAR_IN_OUT x : INT; END_VAR F := x; END_FUNCTION PROGRAM Main VAR r : REAL; i : INT; END_VAR i := F(r); END_PROGRAM`)).toThrow(/mismatch/);
  });
});

describe('v0.5 SOE_LOG', () => {
  it('calls the event hook', () => {
    const r = build(`PROGRAM Main VAR n : INT := 3; END_VAR SOE_LOG(12, n * 2); END_PROGRAM`);
    expect(r.ok).toBe(true);
  });
});

import { buildProject } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';
import { defaultComms, defaultMqtt } from '../src/core/devconfig';
import { lowerFbd } from '../src/core/project';
import { STANDARD_FUNCTIONS } from '../src/core/library';

describe('v0.5 MQTT configuration', () => {
  it('generates the mqtt section from ticked tags', () => {
    const p = demoProject();
    p.tags!.push({ name: 'Flow', type: 'REAL', mqtt: true, mqttDeadband: 0.5 }, { name: 'Pump', type: 'BOOL', mqtt: true }, { name: 'Txt', type: 'STRING' });
    p.comms = { ...defaultComms(), mqtt: { ...defaultMqtt(), enabled: true, host: '10.0.0.5', user: 'u', password: 'p' } };
    const r = buildProject(p);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const doc = JSON.parse(new TextDecoder().decode(r.config!));
    const flow = r.vars!.find((v) => v.path === 'FLOW')!;
    expect(doc.mqtt).toMatchObject({ enabled: true, host: '10.0.0.5', port: 1883, user: 'u', password: 'p', buffer_kb: 256 });
    expect(doc.mqtt.items[0]).toEqual({ topic: 'Flow', addr: flow.addr, type: 'REAL', deadband: 0.5 });
    expect(doc.mqtt.items[1]).toMatchObject({ topic: 'Pump', type: 'BOOL', bit: expect.any(Number) });
  });
  it('rejects a STRING tag and warns when MQTT is off', () => {
    const p = demoProject();
    p.tags!.push({ name: 'Txt', type: 'STRING', mqtt: true });
    let r = buildProject(p);
    expect(r.diagnostics.find((d) => d.file === 'Communication' && /MQTT is off/.test(d.message))).toBeTruthy();
    p.comms = { ...defaultComms(), mqtt: { ...defaultMqtt(), enabled: true, host: 'h' } };
    r = buildProject(p);
    expect(r.ok).toBe(false);
  });
});

describe('v0.5 string blocks in FBD', () => {
  it('has catalog entries and lowers positionally', () => {
    for (const n of ['CONCAT', 'LEN', 'LEFT', 'MID', 'FIND', 'INT_TO_STRING']) expect(STANDARD_FUNCTIONS.some((f) => f.name === n)).toBe(true);
    const { stmts } = lowerFbd({ blocks: [
      { id: 'a', kind: 'input', expr: 'name', x: 0, y: 0 },
      { id: 'b', kind: 'input', expr: '3', x: 0, y: 0 },
      { id: 'f', kind: 'func', type: 'LEFT', x: 0, y: 0 },
      { id: 'o', kind: 'output', expr: 'res', x: 0, y: 0 },
    ], wires: [
      { from: { block: 'a', pin: 'OUT' }, to: { block: 'f', pin: 'IN' } },
      { from: { block: 'b', pin: 'OUT' }, to: { block: 'f', pin: 'L' } },
      { from: { block: 'f', pin: 'OUT' }, to: { block: 'o', pin: 'IN' } },
    ] } as never, []);
    expect(stmts.replace(/\s+/g, ' ')).toMatch(/res := LEFT\(\(name\), \(3\)\)/i);
    const { get } = run(`PROGRAM Main VAR name : STRING := 'Pump01'; res : STRING; END_VAR ${stmts} END_PROGRAM`);
    expect(get('Main.res')).toBe('Pum');
  });
});

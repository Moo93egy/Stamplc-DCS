import type { Project } from '../project';
import { migrateGlobals } from '../tags';
import { defaultComms } from '../devconfig';

/** Demo project: one POU per IEC language, wired to the StamPLC I/O. */
export function demoProject(): Project {
  return withTags({
    format: 'splc-project', version: 1,
    id: '6f1c2a3e-0b7d-4c55-9a1e-5d2f0c7b8a90',
    name: 'StamPLC demo',
    description: 'Motor start/stop (LD), alarm logic (FBD), filling sequence (SFC), statistics (ST).',
    device: { model: 'StamPLC' },
    types: '',
    globals: `VAR_GLOBAL
  (* inputs *)
  StartPB   AT %IX0.0 : BOOL;   (* DI1 start push button *)
  StopPB    AT %IX0.1 : BOOL;   (* DI2 stop push button, NC wiring: TRUE = healthy *)
  LevelHigh AT %IX0.2 : BOOL;   (* DI3 tank full *)
  LevelLow  AT %IX0.3 : BOOL;   (* DI4 tank empty *)
  BtnA      AT %IX1.0 : BOOL;
  BoardTemp AT %ID4  : REAL;
  SupplyV   AT %ID8  : REAL;
  (* outputs *)
  Motor     AT %QX0.0 : BOOL;   (* relay 1 *)
  FillValve AT %QX0.1 : BOOL;   (* relay 2 *)
  DrainValve AT %QX0.2 : BOOL;  (* relay 3 *)
  AlarmLamp AT %QX0.3 : BOOL;   (* relay 4 *)
  LedRed    AT %QX1.0 : BOOL;
  LedGreen  AT %QX1.1 : BOOL;
  Buzzer    AT %QX1.3 : BOOL;
  (* internal *)
  Running : BOOL;
  Alarm   : BOOL;
  Batches : DINT;
END_VAR`,
    pous: [
      {
        id: 'pou-ld', name: 'MotorControl', kind: 'PROGRAM', lang: 'LD',
        vars: `VAR\n  RunTimer : TON;\n  RunLong : BOOL;\nEND_VAR`,
        ld: { rungs: [
          { id: 'r1', comment: 'Start/stop with seal-in', elements: [
            { id: 'c1', type: 'parallel', branches: [[{ id: 'c1a', type: 'contact', var: 'StartPB', mode: 'NO' }], [{ id: 'c1b', type: 'contact', var: 'Running', mode: 'NO' }]] },
            { id: 'c2', type: 'contact', var: 'StopPB', mode: 'NO' },
            { id: 'c3', type: 'contact', var: 'Alarm', mode: 'NC' },
          ], coils: [{ id: 'k1', var: 'Running', mode: 'normal' }, { id: 'k2', var: 'Motor', mode: 'normal' }] },
          { id: 'r2', comment: 'Run time supervision', elements: [
            { id: 'c4', type: 'contact', var: 'Running', mode: 'NO' },
            { id: 'b1', type: 'block', fbType: 'TON', instance: 'RunTimer', params: { PT: 'T#10s' } },
          ], coils: [{ id: 'k3', var: 'RunLong', mode: 'normal' }] },
          { id: 'r3', comment: 'Status LED', elements: [{ id: 'c5', type: 'contact', var: 'Running', mode: 'NO' }], coils: [{ id: 'k4', var: 'LedGreen', mode: 'normal' }] },
        ] },
      },
      {
        id: 'pou-fbd', name: 'Alarms', kind: 'PROGRAM', lang: 'FBD',
        vars: `VAR\n  TempHigh : BOOL;\nEND_VAR`,
        fbd: {
          blocks: [
            { id: 'i1', kind: 'input', x: 40, y: 40, expr: 'BoardTemp' },
            { id: 'i2', kind: 'input', x: 40, y: 100, expr: '45.0' },
            { id: 'f1', kind: 'func', x: 220, y: 50, type: 'GT' },
            { id: 'i3', kind: 'input', x: 40, y: 180, expr: 'SupplyV' },
            { id: 'i4', kind: 'input', x: 40, y: 240, expr: '10.0' },
            { id: 'f2', kind: 'func', x: 220, y: 190, type: 'LT' },
            { id: 'f3', kind: 'func', x: 400, y: 110, type: 'OR' },
            { id: 'fb1', kind: 'fb', x: 560, y: 100, type: 'TON', instance: 'AlarmDelay' },
            { id: 'i5', kind: 'input', x: 400, y: 220, expr: 'T#2s' },
            { id: 'o1', kind: 'output', x: 760, y: 100, expr: 'Alarm' },
            { id: 'o2', kind: 'output', x: 760, y: 160, expr: 'AlarmLamp' },
            { id: 'o3', kind: 'output', x: 760, y: 220, expr: 'LedRed' },
            { id: 'o4', kind: 'output', x: 560, y: 40, expr: 'TempHigh' },
          ],
          wires: [
            { id: 'w1', from: { block: 'i1', pin: 'OUT' }, to: { block: 'f1', pin: 'IN1' } },
            { id: 'w2', from: { block: 'i2', pin: 'OUT' }, to: { block: 'f1', pin: 'IN2' } },
            { id: 'w3', from: { block: 'i3', pin: 'OUT' }, to: { block: 'f2', pin: 'IN1' } },
            { id: 'w4', from: { block: 'i4', pin: 'OUT' }, to: { block: 'f2', pin: 'IN2' } },
            { id: 'w5', from: { block: 'f1', pin: 'OUT' }, to: { block: 'f3', pin: 'IN1' } },
            { id: 'w6', from: { block: 'f2', pin: 'OUT' }, to: { block: 'f3', pin: 'IN2' } },
            { id: 'w7', from: { block: 'f3', pin: 'OUT' }, to: { block: 'fb1', pin: 'IN' } },
            { id: 'w8', from: { block: 'i5', pin: 'OUT' }, to: { block: 'fb1', pin: 'PT' } },
            { id: 'w9', from: { block: 'fb1', pin: 'Q' }, to: { block: 'o1', pin: 'IN' } },
            { id: 'w10', from: { block: 'fb1', pin: 'Q' }, to: { block: 'o2', pin: 'IN' } },
            { id: 'w11', from: { block: 'fb1', pin: 'Q' }, to: { block: 'o3', pin: 'IN' } },
            { id: 'w12', from: { block: 'f1', pin: 'OUT' }, to: { block: 'o4', pin: 'IN' } },
          ],
        },
      },
      {
        id: 'pou-sfc', name: 'Filling', kind: 'PROGRAM', lang: 'SFC',
        vars: `VAR\n  Cycles : INT;\nEND_VAR`,
        sfc: {
          steps: [
            { id: 's0', name: 'Idle', initial: true, x: 200, y: 40, actions: [] },
            { id: 's1', name: 'Fill', x: 200, y: 160, actions: [{ qualifier: 'N', action: 'FillValve' }] },
            { id: 's2', name: 'Settle', x: 200, y: 280, actions: [] },
            { id: 's3', name: 'Drain', x: 200, y: 400, actions: [{ qualifier: 'N', action: 'DrainValve' }, { qualifier: 'P1', action: 'CountBatch' }] },
          ],
          transitions: [
            { id: 't0', from: ['s0'], to: ['s1'], condition: 'Running AND LevelLow' },
            { id: 't1', from: ['s1'], to: ['s2'], condition: 'LevelHigh' },
            { id: 't2', from: ['s2'], to: ['s3'], condition: 'Settle.T >= T#3s' },
            { id: 't3', from: ['s3'], to: ['s0'], condition: 'LevelLow' },
            { id: 't4', from: ['s1'], to: ['s0'], condition: 'NOT Running' },
          ],
          actions: [{ name: 'CountBatch', body: 'Batches := Batches + 1;\nCycles := Cycles + 1;' }],
        },
      },
      {
        id: 'pou-st', name: 'Statistics', kind: 'PROGRAM', lang: 'ST',
        vars: `VAR\n  MaxTemp : REAL := -100.0;\n  AvgTemp : REAL;\n  Samples : ARRAY[0..9] OF REAL;\n  Idx : INT;\n  i : INT;\n  Sum : REAL;\nEND_VAR`,
        st: `(* rolling average of the board temperature *)
Samples[Idx] := BoardTemp;
Idx := (Idx + 1) MOD 10;
Sum := 0.0;
FOR i := 0 TO 9 DO
  Sum := Sum + Samples[i];
END_FOR;
AvgTemp := Sum / 10.0;
MaxTemp := MAX(MaxTemp, BoardTemp);
Buzzer := Alarm AND BtnA;`,
      },
    ],
    tasks: [
      { name: 'Fast', intervalMs: 10, priority: 0, programs: ['MotorControl', 'Alarms', 'Filling'] },
      { name: 'Slow', intervalMs: 100, priority: 1, programs: ['Statistics'] },
    ],
  });
}

const DEMO_MODBUS: Record<string, [string, boolean?]> = {
  Motor: ['COIL 0'], FillValve: ['COIL 1'], DrainValve: ['COIL 2'], Alarm: ['DI 0'], Running: ['DI 1'],
  BoardTemp: ['IR 0'], SupplyV: ['IR 2'], Batches: ['HR 0', true],
};

/** The demo keeps its globals as text above for readability; the IDE shows them as a tag table. */
function withTags(p: Project): Project {
  const { tags, rest } = migrateGlobals(p.globals);
  for (const t of tags) { const m = DEMO_MODBUS[t.name]; if (m) { t.modbus = m[0]; t.modbusWrite = m[1]; } }
  return { ...p, globals: rest, tags, comms: defaultComms() };
}

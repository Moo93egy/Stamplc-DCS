// Example: heater unit built from process objects (temperature loop, pump, valve, interlock, totalizer,
// station watchdog). The process is simulated in the program, so it runs on a bare StamPLC.
// The same project is the operator tool's "Heater unit" demo.
import type { Project } from '../project';
import { defaultComms } from '../devconfig';
import { assignObjectRegisters } from '../objects';

export function heaterObjectsProject(): Project {
  const objects = assignObjectRegisters([
    { name: 'TT101', type: 'DCS_AI', area: 'Heater', unit: '°C', comment: 'Heater outlet temperature' },
    { name: 'TIC101', type: 'DCS_PID', area: 'Heater', unit: '°C', comment: 'Outlet temperature control' },
    { name: 'LT101', type: 'DCS_AI', area: 'Heater', unit: '%', comment: 'Buffer tank level' },
    { name: 'P101', type: 'DCS_MOTOR', area: 'Heater', comment: 'Circulation pump' },
    { name: 'XV101', type: 'DCS_VALVE', area: 'Heater', comment: 'Tank inlet valve' },
    { name: 'IS101', type: 'DCS_ILOCK', area: 'Heater', comment: 'Heater protection' },
    { name: 'FQ101', type: 'DCS_TOTAL', area: 'Heater', unit: 'm³', comment: 'Circulated volume' },
    { name: 'WD1', type: 'DCS_COMMWD', area: 'System', comment: 'Operator station watchdog' },
  ]);
  return {
    format: 'splc-project', version: 1,
    id: '5b1d7a0e-2f8c-4c3a-8e44-0a9b6c1d2e3f',
    name: 'Heater unit (process objects demo)',
    description: 'Heater unit made of process objects: temperature loop, pump, inlet valve, interlock, totalizer and station watchdog. The process is simulated in the PLC.',
    device: { model: 'StamPLC' },
    types: '',
    globals: '',
    tags: [
      { name: 'StopPB', type: 'BOOL', io: '%IX0.0', comment: 'DI1 local emergency stop (NO), trips IS101' },
      { name: 'PumpRelay', type: 'BOOL', io: '%QX0.0', comment: 'relay 1: P101' },
      { name: 'ValveRelay', type: 'BOOL', io: '%QX0.1', comment: 'relay 2: XV101' },
      { name: 'HeaterRelay', type: 'BOOL', io: '%QX0.2', comment: 'relay 3: heater on (output > 5 %)' },
      { name: 'TripLamp', type: 'BOOL', io: '%QX0.3', comment: 'relay 4: interlock tripped or no operator station' },
    ],
    objects,
    pous: [{
      id: 'pou-heater', name: 'Heater', kind: 'PROGRAM', lang: 'ST',
      vars: 'VAR\n  init : BOOL;\n  temp : REAL := 20.0;\n  level : REAL := 50.0;\n  heat : REAL;\n  flow : REAL;\n  fillReq : BOOL;\nEND_VAR',
      st: `(* engineering defaults on the first cycle; the operator tool tunes them later *)
IF NOT init THEN
  init := TRUE;
  TT101.RAW_HI := 150.0; TT101.EU_HI := 150.0; TT101.FILT_S := 1.0;
  TT101.LIM_HH := 95.0; TT101.LIM_H := 80.0; TT101.EN_HH := TRUE; TT101.EN_H := TRUE; TT101.HYST := 1.0;
  LT101.LIM_H := 92.0; LT101.LIM_L := 20.0; LT101.LIM_LL := 8.0;
  LT101.EN_H := TRUE; LT101.EN_L := TRUE; LT101.EN_LL := TRUE;
  TIC101.SP := 60.0; TIC101.SP_HI := 120.0; TIC101.KP := 2.0; TIC101.TI := 20.0;
  TIC101.DEV_LIM := 15.0; TIC101.EN_DEV := TRUE;
  FQ101.LOW_CUT := 0.5;
  WD1.TMO := T#10s;
END_IF;

(* measurements *)
TT101(RAW := temp);
LT101(RAW := level);

(* protection: C1 temperature high high, C2 tank level low low, C3 local stop *)
IS101(C1 := TT101.HH, C2 := LT101.LL, C3 := StopPB);

(* inlet valve keeps the tank between 40 and 80 % *)
IF LT101.PV > 80.0 THEN fillReq := FALSE; ELSIF LT101.PV < 40.0 THEN fillReq := TRUE; END_IF;
XV101(AUTO_OPEN := fillReq, ILK := IS101.TRIP, ZSO := XV101.OUT, ZSC := NOT XV101.OUT);

(* pump circulates while the tank is not low *)
P101(AUTO_RUN := LT101.PV > 25.0, ILK := IS101.TRIP);

(* temperature loop, output tracks 0 while the pump is off *)
TIC101(PV := TT101.PV, PV_BAD := TT101.BAD, TRACK := NOT P101.RUN, TRACK_VAL := 0.0);

FQ101(FLOW := flow);
WD1();

(* simulated process, 100 ms *)
IF P101.RUN THEN flow := 12.0; heat := TIC101.OUT; ELSE flow := 0.0; heat := 0.0; END_IF;
temp := temp + heat * 0.01 - (temp - 20.0) * 0.004;
IF XV101.OPENED THEN level := level + 0.15; END_IF;
IF P101.RUN THEN level := level - 0.10; END_IF;
level := LIMIT(0.0, level, 100.0);

PumpRelay := P101.OUT;
ValveRelay := XV101.OUT;
HeaterRelay := heat > 5.0;
TripLamp := IS101.TRIP OR WD1.FAIL;`,
    }],
    tasks: [{ name: 'Main', intervalMs: 100, priority: 0, programs: ['Heater'] }],
    comms: defaultComms(),
  } as Project;
}

// Demo 2: a heater unit built only from process objects (DCS_AI, DCS_PID, DCS_MOTOR, DCS_VALVE,
// DCS_ILOCK, DCS_TOTAL, DCS_COMMWD). The process is simulated in the PLC, so it runs on a bare board.
import type { Project } from '../plc/project';
import { defaultComms } from '../plc/devconfig';
import { assignObjectRegisters } from '../plc/objects';
import { objectAlarms, tagsFromProject } from './importer';
import type { Element, HmiProject } from './model';

export function demoObjectsPlcProject(): Project {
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

let n = 0;
const el = (type: string, x: number, y: number, w: number, h: number, p: Record<string, unknown> = {}, extra: Partial<Element> = {}): Element => ({ id: `od${++n}`, type, x, y, w, h, p, ...extra });

export function demoObjectsHmi(): HmiProject {
  n = 0;
  const plc = demoObjectsPlcProject();
  const imp = tagsFromProject(plc);
  for (const t of imp.tags) {
    if (/^(TT101|TIC101)\.(PV|SP)$/.test(t.name)) Object.assign(t, { min: 0, max: 150 });
    if (t.name === 'LT101.PV') Object.assign(t, { min: 0, max: 100 });
  }
  const unit = {
    id: 'd-heater', name: 'Heater unit', w: 1280, h: 720, bg: '#d4d7db',
    elements: [
      el('text', 30, 20, 500, 34, { text: 'HEATER UNIT 101', size: 22, bold: true, color: '#1f2a36' }),
      el('text', 30, 52, 640, 22, { text: 'Built from process objects: click any object for its faceplate', size: 13, color: '#4b5561' }),
      el('pipe', 0, 0, 0, 0, { flowTag: 'XV101.OPENED', color: '#5d6d7e', width: 10 }, { points: [[40, 250], [330, 250], [330, 290]] }),
      el('pipe', 0, 0, 0, 0, { flowTag: 'P101.RUN', color: '#5d6d7e', width: 10 }, { points: [[400, 560], [400, 620], [560, 620]] }),
      el('pipe', 0, 0, 0, 0, { flowTag: 'P101.RUN', color: '#5d6d7e', width: 10 }, { points: [[630, 620], [760, 620], [760, 380], [880, 380]] }),
      el('pipe', 0, 0, 0, 0, { flowTag: 'P101.RUN', color: '#b23b3b', width: 10 }, { points: [[1000, 380], [1240, 380]] }),
      el('obj_valve', 170, 220, 60, 50, { obj: 'XV101' }),
      el('tank', 280, 290, 200, 270, { label: 'T-101', levelTag: 'LT101.PV', min: 0, max: 100, unit: '%', color: '#4f8fd6', showValue: true }),
      el('obj_ai', 500, 300, 150, 52, { obj: 'LT101' }),
      el('obj_motor', 560, 585, 70, 70, { obj: 'P101', shape: 'pump' }),
      el('hex', 900, 345, 80, 70, { label: 'E-101 Heater', tag: 'TIC101.SAT_LO', onColor: '#9aa3ad' }),
      el('obj_ai', 1060, 300, 150, 52, { obj: 'TT101' }),
      el('obj_pid', 860, 150, 170, 78, { obj: 'TIC101' }),
      el('obj_ilock', 860, 480, 170, 44, { obj: 'IS101' }),
      el('obj_total', 560, 470, 170, 46, { obj: 'FQ101' }),
      el('text', 40, 222, 120, 20, { text: 'from supply', size: 12, color: '#4b5561' }),
      el('text', 1150, 398, 120, 20, { text: 'to consumers', size: 12, color: '#4b5561' }),
      el('trend', 30, 600, 480, 110, { tag1: 'TT101.PV', tag2: 'TIC101.SP', tag3: 'TIC101.OUT', tag4: '', span: 300, min: 0, max: 120, title: 'Temperature loop' }),
      el('lamp', 1060, 650, 190, 30, { tag: 'WD1.OK', label: 'Station watchdog OK', onColor: '#2e9e44' }),
    ],
  };
  const alarms = objectAlarms(imp.objects);
  // the low-level alarm is suppressed by design while the pump is stopped on purpose (an example of state-based suppression)
  for (const a of alarms) if (a.id === 'obj:LT101.L') a.suppressBy = 'IS101.TRIP';
  for (const a of alarms) if (a.id === 'obj:TIC101.DEV') a.delayMs = 10000;
  return {
    format: 'splc-hmi', version: 1, name: 'Heater unit HMI',
    plc: { host: '192.168.4.1', port: 502, unitId: 1, pollMs: 300, timeoutMs: 1000, heartbeatTag: 'WD1.HB', heartbeatS: 2 },
    source: { projectName: plc.name, importedAt: new Date().toISOString(), from: 'file' },
    plcProject: plc,
    tags: imp.tags,
    objects: imp.objects,
    displays: [unit],
    alarms,
    trendGroups: [{ id: 'g1', name: 'Temperature loop', pens: ['TT101.PV', 'TIC101.SP', 'TIC101.OUT'], span: 900 }, { id: 'g2', name: 'Tank', pens: ['LT101.PV', 'FQ101.FLOW'], span: 900 }],
    startDisplay: 'd-heater',
  };
}

// Demo: a tank filling unit. demoPlcProject() is an engineering project (open it in StamPLC Engineering
// and download it to the board); demoHmi() is the operator project with displays and alarms bound to it.
import type { Project } from '../plc/project';
import { defaultComms } from '../plc/devconfig';
import type { Tag } from '../plc/tags';
import { tagsFromProject } from './importer';
import type { Element, HmiProject } from './model';

const T = (name: string, type: string, o: Partial<Tag> = {}): Tag => ({ name, type, ...o });

export function demoPlcProject(): Project {
  return {
    format: 'splc-project', version: 1,
    id: '0c7e4c1a-5b2d-4e7f-9a61-3d8b2f1e4c70',
    name: 'Tank unit (HMI demo)',
    description: 'Tank filling unit for the StamPLC Operator demo. The tank level is simulated in the PLC so it runs on a bare board; relays 1-3 show pump, fill and drain valve.',
    device: { model: 'StamPLC' },
    types: '',
    globals: '',
    tags: [
      T('StartPB', 'BOOL', { io: '%IX0.0', comment: 'DI1 local start push button' }),
      T('StopPB', 'BOOL', { io: '%IX0.1', comment: 'DI2 local stop push button (NO)' }),
      T('BoardTemp', 'REAL', { io: '%ID4', modbus: 'IR 0', comment: 'board temperature' }),
      T('SupplyV', 'REAL', { io: '%ID8', modbus: 'IR 2', comment: 'supply voltage' }),
      T('Pump', 'BOOL', { io: '%QX0.0', modbus: 'COIL 0', comment: 'relay 1, transfer pump' }),
      T('FillValve', 'BOOL', { io: '%QX0.1', modbus: 'COIL 1', comment: 'relay 2, inlet valve' }),
      T('DrainValve', 'BOOL', { io: '%QX0.2', modbus: 'COIL 2', comment: 'relay 3, outlet valve' }),
      T('AlarmLamp', 'BOOL', { io: '%QX0.3', comment: 'relay 4' }),
      T('LedRed', 'BOOL', { io: '%QX1.0' }),
      T('LedGreen', 'BOOL', { io: '%QX1.1' }),
      T('CmdStart', 'BOOL', { modbus: 'COIL 10', modbusWrite: true, comment: 'HMI start command, reset by the PLC' }),
      T('CmdStop', 'BOOL', { modbus: 'COIL 11', modbusWrite: true, comment: 'HMI stop command, reset by the PLC' }),
      T('CmdReset', 'BOOL', { modbus: 'COIL 12', modbusWrite: true, comment: 'HMI alarm reset, reset by the PLC' }),
      T('AutoMode', 'BOOL', { modbus: 'COIL 13', modbusWrite: true, init: 'TRUE', retain: true, comment: 'automatic filling cycles' }),
      T('ManFill', 'BOOL', { modbus: 'COIL 14', modbusWrite: true, comment: 'manual: open fill valve' }),
      T('ManDrain', 'BOOL', { modbus: 'COIL 15', modbusWrite: true, comment: 'manual: open drain valve' }),
      T('Running', 'BOOL', { modbus: 'DI 0', comment: 'unit running' }),
      T('Alarm', 'BOOL', { modbus: 'DI 1', comment: 'common alarm (latched)' }),
      T('LevelHigh', 'BOOL', { modbus: 'DI 2', comment: 'level above fill set point' }),
      T('LevelLow', 'BOOL', { modbus: 'DI 3', comment: 'level below drain set point' }),
      T('Overfill', 'BOOL', { modbus: 'DI 4', comment: 'level above 98 %' }),
      T('TempHigh', 'BOOL', { modbus: 'DI 5', comment: 'board temperature above limit' }),
      T('Level', 'REAL', { modbus: 'IR 4', comment: 'tank level % (simulated)' }),
      T('Flow', 'REAL', { modbus: 'IR 6', comment: 'net flow %/s' }),
      T('Step', 'INT', { modbus: 'IR 8', comment: '0 idle, 1 fill, 2 settle, 3 drain' }),
      T('Batches', 'DINT', { modbus: 'HR 0', modbusWrite: true, retain: true, comment: 'completed batches' }),
      T('FillSP', 'REAL', { modbus: 'HR 2', modbusWrite: true, init: '85.0', retain: true, comment: 'fill set point %' }),
      T('DrainSP', 'REAL', { modbus: 'HR 4', modbusWrite: true, init: '10.0', retain: true, comment: 'drain set point %' }),
      T('TempLimit', 'REAL', { modbus: 'HR 6', modbusWrite: true, init: '45.0', retain: true, comment: 'temperature alarm limit °C' }),
      T('SettleTime', 'TIME', { modbus: 'HR 8', modbusWrite: true, init: 'T#3s', retain: true, comment: 'settle time ms' }),
    ],
    pous: [
      {
        id: 'pou-unit', name: 'Unit', kind: 'PROGRAM', lang: 'ST',
        vars: 'VAR\n  SettleTmr : TON;\n  TempTmr : TON;\nEND_VAR',
        st: `(* start/stop from the panel buttons or the HMI *)
IF CmdStop OR StopPB OR Alarm THEN
  Running := FALSE;
ELSIF CmdStart OR StartPB THEN
  Running := TRUE;
END_IF;
CmdStart := FALSE;
CmdStop := FALSE;

(* alarms: latched until reset *)
TempTmr(IN := BoardTemp > TempLimit, PT := T#2s);
TempHigh := TempTmr.Q;
IF Overfill OR TempHigh OR SupplyV < 10.0 THEN
  Alarm := TRUE;
END_IF;
IF CmdReset AND NOT (Overfill OR TempHigh) THEN
  Alarm := FALSE;
END_IF;
CmdReset := FALSE;

(* filling sequence: 0 idle, 1 fill, 2 settle, 3 drain *)
CASE Step OF
  0: IF Running AND AutoMode THEN Step := 1; END_IF;
  1: IF NOT Running THEN Step := 0;
     ELSIF LevelHigh THEN Step := 2; END_IF;
  2: IF NOT Running THEN Step := 0;
     ELSIF SettleTmr.Q THEN Step := 3; END_IF;
  3: IF LevelLow THEN Step := 0; Batches := Batches + 1; END_IF;
END_CASE;
IF NOT AutoMode AND Step <> 3 THEN Step := 0; END_IF;
SettleTmr(IN := Step = 2, PT := SettleTime);

FillValve := (Step = 1) OR (NOT AutoMode AND Running AND ManFill AND NOT Overfill);
DrainValve := (Step = 3) OR (NOT AutoMode AND Running AND ManDrain);
Pump := DrainValve;

AlarmLamp := Alarm;
LedRed := Alarm;
LedGreen := Running;`,
      },
      {
        id: 'pou-tank', name: 'TankModel', kind: 'PROGRAM', lang: 'ST',
        vars: 'VAR\n  Last : REAL;\nEND_VAR',
        st: `(* simulated tank, 100 ms task: fill 6 %/s, drain 9 %/s *)
Last := Level;
IF FillValve THEN Level := Level + 0.6; END_IF;
IF DrainValve THEN Level := Level - 0.9; END_IF;
Level := LIMIT(0.0, Level, 100.0);
Flow := (Level - Last) * 10.0;
LevelHigh := Level >= FillSP;
LevelLow := Level <= DrainSP;
Overfill := Level > 98.0;`,
      },
    ],
    tasks: [
      { name: 'Fast', intervalMs: 20, priority: 0, programs: ['Unit'] },
      { name: 'Slow', intervalMs: 100, priority: 1, programs: ['TankModel'] },
    ],
    comms: defaultComms(),
  } as Project;
}

let n = 0;
const el = (type: string, x: number, y: number, w: number, h: number, p: Record<string, unknown> = {}, extra: Partial<Element> = {}): Element => ({ id: `demo${++n}`, type, x, y, w, h, p, ...extra });

export function demoHmi(): HmiProject {
  n = 0;
  const plc = demoPlcProject();
  const imp = tagsFromProject(plc);
  const units: Record<string, [string, number, number?, number?]> = {
    Level: ['%', 1, 0, 100], Flow: ['%/s', 1, -10, 10], FillSP: ['%', 1, 0, 100], DrainSP: ['%', 1, 0, 100],
    BoardTemp: ['°C', 1, 0, 80], SupplyV: ['V', 1, 0, 30], TempLimit: ['°C', 1, 20, 80], SettleTime: ['ms', 0, 0, 60000],
  };
  for (const t of imp.tags) { const u = units[t.name]; if (u) Object.assign(t, { unit: u[0], decimals: u[1], min: u[2], max: u[3] }); }

  const overview = {
    id: 'd-overview', name: 'Tank unit', w: 1280, h: 720, bg: '#d4d7db',
    elements: [
      el('text', 30, 20, 400, 34, { text: 'TANK UNIT 100', size: 22, bold: true, color: '#1f2a36' }),
      el('text', 30, 52, 500, 22, { text: 'Filling and transfer, StamPLC', size: 13, color: '#4b5561' }),
      // pipes
      el('pipe', 0, 0, 0, 0, { flowTag: 'FillValve', color: '#5d6d7e', width: 10 }, { points: [[60, 220], [250, 220], [250, 220], [420, 220], [420, 260]] }),
      el('pipe', 0, 0, 0, 0, { flowTag: 'DrainValve', color: '#5d6d7e', width: 10 }, { points: [[580, 585], [580, 640], [700, 640], [880, 640], [880, 560], [1180, 560]] }),
      el('valve', 220, 190, 60, 60, { label: 'XV-101 Inlet', openTag: 'FillValve', cmdTag: 'ManFill' }),
      el('tank', 400, 250, 240, 340, { label: 'T-100', levelTag: 'Level', min: 0, max: 100, unit: '%', hiTag: 'LevelHigh', loTag: 'LevelLow', color: '#4f8fd6', showValue: true }),
      el('valve', 640, 610, 60, 60, { label: 'XV-102 Outlet', openTag: 'DrainValve', cmdTag: 'ManDrain' }),
      el('agitator', 490, 170, 60, 200, { label: 'A-100', runTag: 'Running' }),
      el('instrument', 300, 330, 64, 64, { func: 'LT', loop: '100', tag: 'Level', unit: '%', decimals: 1, hi: 95 }),
      el('instrument', 300, 440, 64, 64, { func: 'TI', loop: '100', tag: 'BoardTemp', unit: '°C', decimals: 1 }),
      el('pump', 840, 600, 80, 80, { label: 'P-101', runTag: 'Pump', faultTag: 'Alarm', startTag: 'CmdStart', stopTag: 'CmdStop' }),
      el('text', 40, 180, 160, 20, { text: 'from supply', size: 12, color: '#4b5561' }),
      el('text', 1080, 530, 160, 20, { text: 'to process', size: 12, color: '#4b5561' }),
      el('value', 660, 300, 150, 44, { tag: 'Level', label: 'LI-100 Level', decimals: 1, unit: '%' }),
      el('value', 660, 360, 150, 44, { tag: 'Flow', label: 'FI-100 Net flow', decimals: 1, unit: '%/s' }),
      el('bar', 830, 290, 34, 230, { tag: 'Level', min: 0, max: 100, color: '#4f8fd6', vertical: true, spTag: 'FillSP' }),
      el('lamp', 660, 430, 150, 30, { tag: 'LevelHigh', label: 'LSH High level', onColor: '#f9c80e' }),
      el('lamp', 660, 470, 150, 30, { tag: 'LevelLow', label: 'LSL Low level', onColor: '#f9c80e' }),
      el('lamp', 660, 510, 150, 30, { tag: 'Overfill', label: 'LSHH Overfill', onColor: '#d32f2f', blink: true }),
      // control panel
      el('panel', 920, 90, 330, 380, { title: 'UNIT CONTROL' }),
      el('lamp', 940, 130, 140, 30, { tag: 'Running', label: 'Running', onColor: '#2e9e44' }),
      el('lamp', 1090, 130, 140, 30, { tag: 'Alarm', label: 'Alarm', onColor: '#d32f2f', blink: true }),
      el('button', 940, 175, 140, 44, { label: 'START', tag: 'CmdStart', action: 'set', color: '#2e9e44', confirm: true }),
      el('button', 1090, 175, 140, 44, { label: 'STOP', tag: 'CmdStop', action: 'set', color: '#c62828' }),
      el('button', 940, 230, 290, 36, { label: 'Reset alarm', tag: 'CmdReset', action: 'set', color: '#5d6d7e' }),
      el('switch', 940, 280, 290, 36, { tag: 'AutoMode', label: 'Mode', onText: 'AUTO', offText: 'MANUAL' }),
      el('setpoint', 940, 330, 140, 50, { tag: 'FillSP', label: 'Fill SP', unit: '%', decimals: 1 }),
      el('setpoint', 1090, 330, 140, 50, { tag: 'DrainSP', label: 'Drain SP', unit: '%', decimals: 1 }),
      el('value', 940, 400, 140, 44, { tag: 'Batches', label: 'Batches', decimals: 0 }),
      el('multistate', 1090, 405, 140, 34, { tag: 'Step', label: 'Step', states: '0=Idle:#c6cace;1=Filling:#4f8fd6;2=Settling:#f9c80e;3=Draining:#2e9e44' }),
      el('trend', 30, 600, 340, 110, { tag1: 'Level', tag2: 'FillSP', tag3: '', tag4: '', span: 120, min: 0, max: 100, title: 'Level' }),
      el('navbutton', 30, 90, 160, 36, { label: 'Utilities ▸', target: 'd-utilities' }),
      el('navbutton', 200, 90, 160, 36, { label: 'Trends ▸', target: 'd-trends' }),
    ],
  };
  const utilities = {
    id: 'd-utilities', name: 'Utilities', w: 1280, h: 720, bg: '#d4d7db',
    elements: [
      el('text', 30, 20, 400, 34, { text: 'CONTROLLER AND UTILITIES', size: 22, bold: true, color: '#1f2a36' }),
      el('navbutton', 30, 70, 160, 36, { label: '◂ Tank unit', target: 'd-overview' }),
      el('panel', 30, 130, 380, 300, { title: 'STAMPLC BOARD' }),
      el('gauge', 60, 170, 150, 150, { tag: 'BoardTemp', min: 0, max: 80, unit: '°C', label: 'Board temp', hi: 45 }),
      el('gauge', 230, 170, 150, 150, { tag: 'SupplyV', min: 0, max: 30, unit: 'V', label: 'Supply', lo: 10 }),
      el('setpoint', 60, 350, 150, 50, { tag: 'TempLimit', label: 'Temp limit', unit: '°C', decimals: 1 }),
      el('lamp', 230, 360, 150, 30, { tag: 'TempHigh', label: 'Temp high', onColor: '#d32f2f' }),
      el('panel', 440, 130, 380, 300, { title: 'SEQUENCE' }),
      el('setpoint', 470, 170, 150, 50, { tag: 'SettleTime', label: 'Settle time', unit: 'ms', decimals: 0 }),
      el('setpoint', 640, 170, 150, 50, { tag: 'Batches', label: 'Batch counter', decimals: 0 }),
      el('switch', 470, 240, 320, 36, { tag: 'ManFill', label: 'Manual fill', onText: 'OPEN', offText: 'CLOSED' }),
      el('switch', 470, 290, 320, 36, { tag: 'ManDrain', label: 'Manual drain', onText: 'OPEN', offText: 'CLOSED' }),
      el('text', 470, 340, 330, 60, { text: 'Manual valves act only in MANUAL mode while the unit is running.', size: 12, color: '#4b5561' }),
      el('alarmlist', 30, 460, 1220, 230, { rows: 7 }),
    ],
  };
  const trends = {
    id: 'd-trends', name: 'Trends', w: 1280, h: 720, bg: '#d4d7db',
    elements: [
      el('text', 30, 20, 400, 34, { text: 'TRENDS', size: 22, bold: true, color: '#1f2a36' }),
      el('navbutton', 30, 70, 160, 36, { label: '◂ Tank unit', target: 'd-overview' }),
      el('trend', 30, 120, 1220, 280, { tag1: 'Level', tag2: 'FillSP', tag3: 'DrainSP', tag4: '', span: 300, min: 0, max: 100, title: 'Tank level' }),
      el('trend', 30, 420, 600, 270, { tag1: 'Flow', tag2: '', tag3: '', tag4: '', span: 300, title: 'Net flow' }),
      el('trend', 650, 420, 600, 270, { tag1: 'BoardTemp', tag2: 'SupplyV', tag3: '', tag4: '', span: 600, title: 'Board' }),
    ],
  };
  return {
    format: 'splc-hmi', version: 1, name: 'Tank unit HMI',
    plc: { host: '192.168.4.1', port: 502, unitId: 1, pollMs: 300, timeoutMs: 1000 },
    source: { projectName: plc.name, importedAt: new Date().toISOString(), from: 'file' },
    plcProject: plc,
    tags: imp.tags,
    displays: [overview, utilities, trends],
    alarms: [
      { id: 'a1', tag: 'Overfill', cond: 'true', priority: 1, text: 'T-100 overfill (level above 98 %)', area: 'Tank unit' },
      { id: 'a2', tag: 'TempHigh', cond: 'true', priority: 2, text: 'StamPLC board temperature high', area: 'Utilities' },
      { id: 'a3', tag: 'SupplyV', cond: 'lt', limit: 18, priority: 2, text: 'Supply voltage low (below 18 V)', area: 'Utilities', delayMs: 2000 },
      { id: 'a4', tag: 'Alarm', cond: 'true', priority: 3, text: 'Unit tripped, reset required', area: 'Tank unit' },
      { id: 'a5', tag: 'Level', cond: 'gt', limit: 90, priority: 4, text: 'T-100 level above 90 %', area: 'Tank unit' },
    ],
    startDisplay: 'd-overview',
  };
}

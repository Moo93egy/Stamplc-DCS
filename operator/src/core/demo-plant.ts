// Demo 3 (v0.4): a plant with two controllers and a display hierarchy.
//   PLC1 = heater unit made of process objects (demo-objects), PLC2 = tank unit (demo).
//   Plant overview › Heater unit / Tank unit › Utilities, Trends; a group display with the heater
//   faceplates and a pop-up with the temperature loop.
import { demoHmi } from './demo';
import { demoObjectsHmi } from './demo-objects';
import { importController } from './importer';
import type { Display, Element, HmiProject } from './model';

let n = 0;
const el = (type: string, x: number, y: number, w: number, h: number, p: Record<string, unknown> = {}): Element => ({ id: `pl${++n}`, type, x, y, w, h, p });
const isTagKey = (k: string) => /tag\d?$/i.test(k);

/** Gives a display of a further controller its tag prefix (all *tag / *Tag / tagN properties). */
export function prefixDisplay(d: Display, plcId: string, idMap: Record<string, string>): Display {
  return {
    ...d,
    id: idMap[d.id] ?? d.id,
    elements: d.elements.map((e) => ({
      ...e,
      id: `${plcId}-${e.id}`,
      p: Object.fromEntries(Object.entries(e.p).map(([k, v]) => [k, k === 'target' ? idMap[String(v)] ?? v : isTagKey(k) && typeof v === 'string' && v ? `${plcId}:${v}` : v])),
    })),
  };
}

export function demoPlantHmi(): HmiProject {
  n = 0;
  const heater = demoObjectsHmi();
  const tank = demoHmi();
  // second controller
  let p: HmiProject = { ...heater, name: 'Plant (two controllers)', station: undefined, controllers: [{ ...tank.plc, id: 'PLC2', name: 'Tank unit', host: '192.168.4.2', area: 'Tank farm' }] };
  p = importController(p, tank.plcProject!, 'PLC2').project;
  for (const t of p.tags) {
    if (t.plc !== 'PLC2') continue;
    const o = tank.tags.find((x) => `PLC2:${x.name}` === t.name);
    if (o) Object.assign(t, { unit: o.unit, decimals: o.decimals, min: o.min, max: o.max });
  }
  const idMap: Record<string, string> = { 'd-overview': 'd-tank', 'd-utilities': 'd-tank-util', 'd-trends': 'd-tank-trends' };
  const tankDisplays = tank.displays.map((d) => prefixDisplay(d, 'PLC2', idMap));
  tankDisplays[0].parent = 'd-plant';
  tankDisplays[1].parent = 'd-tank';
  tankDisplays[2].parent = 'd-tank';
  const tankAlarms = tank.alarms.map((a) => ({ ...a, id: `PLC2-${a.id}`, tag: `PLC2:${a.tag}` }));

  const heaterDisp = { ...heater.displays[0], parent: 'd-plant' };
  heaterDisp.elements = [...heaterDisp.elements, el('navbutton', 1040, 20, 210, 36, { label: 'Heater faceplates ▸', target: 'd-heater-group' }), el('navbutton', 1040, 62, 210, 36, { label: 'TIC101 loop (pop-up)', target: 'd-tic-popup' })];

  const plant: Display = {
    id: 'd-plant', name: 'Plant overview', title: 'Plant overview', w: 1280, h: 720, bg: '#d4d7db',
    elements: [
      el('text', 30, 20, 600, 34, { text: 'PLANT OVERVIEW', size: 22, bold: true, color: '#1f2a36' }),
      el('text', 30, 52, 700, 22, { text: 'Two StamPLC controllers on one operator station', size: 13, color: '#4b5561' }),
      el('panel', 40, 100, 560, 400, { title: 'HEATER UNIT  ·  PLC1' }),
      el('value', 70, 150, 220, 48, { tag: 'TT101.PV', label: 'TT101 Outlet temp', decimals: 1, unit: '°C' }),
      el('value', 320, 150, 220, 48, { tag: 'TIC101.SP', label: 'TIC101 Set point', decimals: 1, unit: '°C' }),
      el('value', 70, 215, 220, 48, { tag: 'LT101.PV', label: 'LT101 Tank level', decimals: 1, unit: '%' }),
      el('value', 320, 215, 220, 48, { tag: 'FQ101.TOTAL', label: 'FQ101 Volume', decimals: 1, unit: 'm³' }),
      el('lamp', 70, 285, 220, 30, { tag: 'P101.RUN', label: 'P101 running', onColor: '#2e9e44' }),
      el('lamp', 320, 285, 220, 30, { tag: 'IS101.TRIP', label: 'IS101 tripped', onColor: '#d32f2f', blink: true }),
      el('trend', 70, 330, 470, 110, { tag1: 'TT101.PV', tag2: 'TIC101.SP', tag3: '', tag4: '', span: 300, min: 0, max: 150, title: 'Temperature' }),
      el('navbutton', 70, 452, 220, 36, { label: 'Heater unit ▸', target: 'd-heater' }),
      el('navbutton', 320, 452, 220, 36, { label: 'Faceplates ▸', target: 'd-heater-group' }),
      el('panel', 660, 100, 560, 400, { title: 'TANK UNIT  ·  PLC2' }),
      el('tank', 700, 150, 150, 240, { label: 'T-100', levelTag: 'PLC2:Level', min: 0, max: 100, unit: '%', hiTag: 'PLC2:LevelHigh', loTag: 'PLC2:LevelLow', color: '#4f8fd6', showValue: true }),
      el('value', 900, 150, 280, 48, { tag: 'PLC2:Level', label: 'LI-100 Level', decimals: 1, unit: '%' }),
      el('value', 900, 215, 280, 48, { tag: 'PLC2:Batches', label: 'Batches', decimals: 0 }),
      el('lamp', 900, 285, 280, 30, { tag: 'PLC2:Running', label: 'Unit running', onColor: '#2e9e44' }),
      el('lamp', 900, 325, 280, 30, { tag: 'PLC2:Alarm', label: 'Unit alarm', onColor: '#d32f2f', blink: true }),
      el('navbutton', 700, 452, 220, 36, { label: 'Tank unit ▸', target: 'd-tank' }),
      el('navbutton', 950, 452, 220, 36, { label: 'Utilities ▸', target: 'd-tank-util' }),
      el('alarmlist', 40, 525, 1180, 175, { rows: 5 }),
    ],
  };
  const group: Display = { id: 'd-heater-group', name: 'Heater faceplates', kind: 'group', parent: 'd-heater', w: 1280, h: 720, bg: '#d4d7db', elements: [], objects: ['TT101', 'TIC101', 'P101', 'XV101', 'IS101', 'FQ101', 'LT101', 'WD1'] };
  const popup: Display = {
    id: 'd-tic-popup', name: 'TIC101 loop', title: 'TIC101 temperature loop', kind: 'popup', w: 520, h: 300, bg: '#e8eaed',
    elements: [
      el('obj_pid', 20, 20, 150, 110, { obj: 'TIC101' }),
      el('value', 200, 20, 140, 44, { tag: 'TT101.PV', label: 'PV', decimals: 1, unit: '°C' }),
      el('setpoint', 200, 76, 140, 50, { tag: 'TIC101.SP', label: 'SP', unit: '°C', decimals: 1 }),
      el('value', 360, 20, 140, 44, { tag: 'TIC101.OUT', label: 'Output', decimals: 1, unit: '%' }),
      el('trend', 20, 150, 480, 130, { tag1: 'TT101.PV', tag2: 'TIC101.SP', tag3: 'TIC101.OUT', tag4: '', span: 300, min: 0, max: 150, title: 'Loop' }),
    ],
  };
  return {
    ...p,
    displays: [plant, heaterDisp, group, popup, ...tankDisplays],
    alarms: [...p.alarms, ...tankAlarms],
    startDisplay: 'd-plant',
    trendGroups: [...(heater.trendGroups ?? []), { id: 'g3', name: 'Tank unit (PLC2)', pens: ['PLC2:Level', 'PLC2:FillSP', 'PLC2:Flow'], span: 900 }],
    shifts: [{ name: 'Morning', start: '06:00' }, { name: 'Afternoon', start: '14:00' }, { name: 'Night', start: '22:00' }],
  };
}

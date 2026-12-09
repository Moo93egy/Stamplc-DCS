import { describe, it, expect } from 'vitest';
import { demoPlantHmi } from '../src/core/demo-plant';
import { SimPlc } from '../src/core/simplc';
import { Engine, type Connection, type AlarmAction } from '../src/core/engine';
import { allPlcs, displayPath, shiftAt, MAIN_PLC, type PlcNode } from '../src/core/model';
import { importController, nextPlcId, removeController } from '../src/core/importer';
import { NavHistory, childDisplays, displaysForAlarm, makesLoop } from '../src/core/nav';
import { Journal, memoryStore } from '../src/core/historian';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tagsOf = (e: { p: Record<string, unknown> }) => Object.entries(e.p).filter(([k, v]) => /tag\d?$/i.test(k) && typeof v === 'string' && v).map(([, v]) => String(v));

async function plantOnline(opts: { failPlc2?: boolean } = {}) {
  const hmi = demoPlantHmi();
  const sims = new Map(allPlcs(hmi).map((n) => [n.id, new SimPlc(n.plcProject!)]));
  const eng = new Engine();
  eng.setProject({ ...hmi, plc: { ...hmi.plc, pollMs: 50 }, controllers: hmi.controllers!.map((c) => ({ ...c, pollMs: 50 })) });
  await eng.start((n: PlcNode) => async () => {
    if (opts.failPlc2 && n.id === 'PLC2') throw new Error('connect ECONNREFUSED');
    return { ...sims.get(n.id)!.transport(), name: `sim ${n.id}`, onClose: () => undefined } as Connection;
  });
  await sleep(400);
  return { hmi, eng, sims };
}

describe('multi-controller projects', () => {
  it('imports a second controller with prefixed tags and objects', () => {
    const p = demoPlantHmi();
    expect(allPlcs(p).map((n) => n.id)).toEqual(['PLC1', 'PLC2']);
    expect(p.tags.find((t) => t.name === 'PLC2:Level')).toMatchObject({ plc: 'PLC2', unit: '%' });
    expect(p.tags.find((t) => t.name === 'TIC101.SP')?.plc).toBeUndefined();
    expect(p.alarms.some((a) => a.tag === 'PLC2:Overfill')).toBe(true);
    expect(nextPlcId(p)).toBe('PLC3');
    // re-importing PLC1 keeps PLC2
    const r = importController(p, p.plcProject!, MAIN_PLC);
    expect(r.project.tags.filter((t) => t.plc === 'PLC2').length).toBe(p.tags.filter((t) => t.plc === 'PLC2').length);
    expect(r.added).toEqual([]);
    const q = removeController(p, 'PLC2');
    expect(q.tags.some((t) => t.plc === 'PLC2') || q.alarms.some((a) => a.tag.startsWith('PLC2:'))).toBe(false);
    // every display binding resolves
    const names = new Set(p.tags.map((t) => t.name.toUpperCase()));
    for (const d of p.displays) for (const e of d.elements) for (const t of tagsOf(e)) expect(names.has(t.toUpperCase()), `${d.name}: ${t}`).toBe(true);
  });

  it('polls both controllers and writes to the right one', async () => {
    const { eng, sims } = await plantOnline();
    expect(eng.link('PLC1')?.state).toBe('online');
    expect(eng.link('PLC2')?.state).toBe('online');
    expect(eng.state).toBe('online');
    expect(eng.num('TIC101.SP')).toBeCloseTo(60);
    expect(eng.get('PLC2:Level').q).toBe('good');
    await eng.write('PLC2:FillSP', 42);
    await sleep(200);
    expect(eng.num('PLC2:FillSP')).toBeCloseTo(42);
    expect(eng.num('TIC101.SP')).toBeCloseTo(60);
    await eng.stop();
    for (const s of sims.values()) s.dispose();
  });

  it('a lost controller marks only its own tags bad and raises its own comm alarm', async () => {
    const { eng, sims } = await plantOnline({ failPlc2: true });
    expect(eng.link('PLC1')?.state).toBe('online');
    expect(eng.link('PLC2')?.state).toBe('error');
    expect(eng.state).toBe('error');
    expect(eng.get('TT101.PV').q).toBe('good');
    expect(eng.get('PLC2:Level').q).not.toBe('good');
    expect([...eng.alarms.keys()]).toContain('sys-comm:PLC2');
    expect(eng.alarms.get('sys-comm:PLC2')?.def.text).toBe('Tank unit communication failure');
    expect(eng.alarms.has('sys-comm')).toBe(false);
    await expect(eng.write('PLC2:FillSP', 1)).rejects.toThrow(/Tank unit is not connected/);
    await eng.stop();
    for (const s of sims.values()) s.dispose();
  });
});

describe('display hierarchy and navigation', () => {
  it('builds paths, children and loop checks', () => {
    const p = demoPlantHmi();
    expect(displayPath(p, 'd-tank-util').map((d) => d.id)).toEqual(['d-plant', 'd-tank', 'd-tank-util']);
    expect(childDisplays(p, undefined).map((d) => d.id)).toEqual(['d-plant']);
    expect(childDisplays(p, 'd-plant').map((d) => d.id)).toEqual(['d-heater', 'd-tank']);
    expect(makesLoop(p, 'd-plant', 'd-tank')).toBe(true);
    expect(makesLoop(p, 'd-tank-util', 'd-heater')).toBe(false);
  });
  it('back / forward history', () => {
    const h = new NavHistory('a');
    h.go('b'); h.go('c');
    expect(h.goBack()).toBe('b');
    expect(h.goBack()).toBe('a');
    expect(h.goBack()).toBeUndefined();
    expect(h.goFwd()).toBe('b');
    h.go('x');
    expect(h.goFwd()).toBeUndefined();
  });
  it('finds the most specific display for an alarm', () => {
    const p = demoPlantHmi();
    const a = p.alarms.find((x) => x.tag === 'PLC2:Overfill')!;
    expect(displaysForAlarm(p, a, tagsOf)[0].id).toBe('d-tank');
    const o = p.alarms.find((x) => x.obj === 'P101')!;
    expect(displaysForAlarm(p, o, tagsOf)[0].id).toBe('d-heater-group');   // deepest display that shows P101
  });
});

describe('redundant stations and shift log', () => {
  it('applies partner alarm actions without echo and without permission', async () => {
    const { eng, sims } = await plantOnline();
    eng.can = () => false;
    const sent: AlarmAction[] = [];
    eng.onAlarmAction = (a) => sent.push(a);
    const id = eng.project.alarms[0].id;
    eng.applyRemote({ op: 'shelve', id, minutes: 10, reason: 'sensor work', user: 'anna@OS1', t: Date.now() });
    expect(eng.isShelved(id)).toBe(true);
    expect(eng.shelveInfo.get(id)?.user).toBe('anna@OS1');
    eng.applyRemote({ op: 'unshelve', id, user: 'anna@OS1', t: Date.now() });
    expect(eng.isShelved(id)).toBe(false);
    expect(sent).toEqual([]);
    // local action (allowed) is broadcast
    eng.can = () => true;
    eng.shelve(id, 5);
    expect(sent.map((a) => a.op)).toEqual(['shelve']);
    await eng.stop();
    for (const s of sims.values()) s.dispose();
  });
  it('shift boundaries and notes', async () => {
    const p = demoPlantHmi();
    const at = (h: number, m = 0) => new Date(2026, 11, 7, h, m).getTime();
    expect(shiftAt(p, at(7)).name).toBe('Morning');
    expect(shiftAt(p, at(14, 30)).name).toBe('Afternoon');
    expect(shiftAt(p, at(23)).name).toBe('Night');
    const night = shiftAt(p, at(3));
    expect(night.name).toBe('Night');
    expect(new Date(night.start).getDate()).toBe(6);
    const j = new Journal(memoryStore());
    await j.note({ t: Date.now() - 1000, user: 'anna', shift: 'Morning', text: 'first' });
    await j.note({ t: Date.now(), user: 'ben', shift: 'Morning', text: 'second', kind: 'handover' });
    expect((await j.notes()).map((n) => n.text)).toEqual(['second', 'first']);
  });
});

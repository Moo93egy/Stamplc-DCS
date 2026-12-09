import { describe, it, expect } from 'vitest';
import { demoObjectsHmi, demoObjectsPlcProject } from '../src/core/demo-objects';
import { SimPlc, parseMapc } from '../src/core/simplc';
import { Engine, type Connection } from '../src/core/engine';
import { tagsFromProject, objectAlarms, mergeObjectAlarms } from '../src/core/importer';
import { buildProject } from '../src/plc/project';
import { Historian, Journal, memoryStore, stats, dayKey } from '../src/core/historian';
import { alarmKpi } from '../src/core/kpi';
import { can } from '../src/plc/users';
import type { HmiEvent } from '../src/core/engine';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function online(pollMs = 50) {
  const hmi = demoObjectsHmi();
  const sim = new SimPlc(hmi.plcProject!);
  const eng = new Engine();
  eng.setProject({ ...hmi, plc: { ...hmi.plc, pollMs, heartbeatS: 1 } });
  await eng.start(async () => ({ ...sim.transport(), name: 'sim', onClose: () => undefined } as Connection));
  await sleep(300);
  return { hmi, sim, eng };
}

describe('process objects in the operator tool', () => {
  it('object demo builds and imports members as tags', () => {
    const r = buildProject(demoObjectsPlcProject());
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const imp = tagsFromProject(demoObjectsPlcProject());
    expect(imp.objects.map((o) => o.name)).toEqual(['TT101', 'TIC101', 'LT101', 'P101', 'XV101', 'IS101', 'FQ101', 'WD1']);
    expect(imp.tags.find((t) => t.name === 'P101.CMD_START')).toMatchObject({ table: 'hr', reg: 1150 + 13, writable: true, cmd: true, obj: 'P101' });
    expect(imp.tags.find((t) => t.name === 'TIC101.KP')).toMatchObject({ level: 'eng', writable: true });
    expect(imp.tags.find((t) => t.name === 'TT101.PV')).toMatchObject({ writable: false, unit: '°C' });
    expect(imp.usesDefaultMap).toBe(false);
  });
  it('generates object alarms and keeps engineer changes on re-import', () => {
    const objs = tagsFromProject(demoObjectsPlcProject()).objects;
    const gen = objectAlarms(objs);
    expect(gen.find((a) => a.id === 'obj:TT101.HH')).toMatchObject({ tag: 'TT101.HH', priority: 1, area: 'Heater', auto: true });
    const edited = gen.map((a) => (a.id === 'obj:P101.FAIL' ? { ...a, priority: 1 as const } : a));
    const merged = mergeObjectAlarms(edited, objectAlarms(objs.filter((o) => o.name !== 'XV101')));
    expect(merged.find((a) => a.id === 'obj:P101.FAIL')?.priority).toBe(1);
    expect(merged.some((a) => a.id === 'obj:XV101.FAIL')).toBe(false);
  });
  it('compact map parses like the firmware', () => {
    expect(parseMapc('3:1000:1:256:-1:INT:0,0:5:1:64:3:BOOL:1,3:1010:2:300:-1:REAL:3')).toEqual([
      { table: 'hr', start: 1000, count: 1, addr: 256, type: 'INT', access: 'r' },
      { table: 'coil', start: 5, count: 1, addr: 64, bit: 3, type: 'BOOL', access: 'rw' },
      { table: 'hr', start: 1010, count: 2, addr: 300, type: 'REAL', access: 'rw', swap: true },
    ]);
  });
  it('operates objects over Modbus through the simulator: commands, parameters, heartbeat, interlock', async () => {
    const { sim, eng } = await online();
    expect(eng.state).toBe('online');
    expect(eng.num('TIC101.SP')).toBeCloseTo(60);
    expect(eng.bool('P101.MAN')).toBe(false);
    // command: STOP in AUTO switches to MAN and stops
    await eng.write('P101.CMD_STOP', true);
    await sleep(400);
    expect(eng.bool('P101.MAN')).toBe(true);
    expect(eng.bool('P101.OUT')).toBe(false);
    expect(eng.bool('P101.CMD_STOP')).toBe(false);          // the FB resets its commands
    await eng.write('P101.CMD_AUTO', true);
    await sleep(300);
    expect(eng.bool('P101.MAN')).toBe(false);
    // parameter write
    await eng.write('TIC101.KP', 3.5);
    await sleep(200);
    expect(eng.num('TIC101.KP')).toBeCloseTo(3.5);
    // heartbeat reaches the PLC watchdog
    await sleep(1500);
    expect(eng.bool('WD1.OK')).toBe(true);
    // interlock trip from the local stop input
    sim.io.di[0] = true;
    await sleep(400);
    expect(eng.bool('IS101.TRIP')).toBe(true);
    expect(eng.num('IS101.FIRST_OUT')).toBe(3);
    expect(eng.alarms.get('obj:IS101.TRIP')?.active).toBe(true);
    expect(eng.bool('P101.OUT')).toBe(false);
    sim.io.di[0] = false;
    await eng.write('IS101.CMD_RESET', true);
    await sleep(400);
    expect(eng.bool('IS101.TRIP')).toBe(false);
    await eng.stop(); sim.dispose();
  }, 15000);
  it('checks permissions on writes', async () => {
    const { sim, eng } = await online();
    eng.can = (p) => can('operator', p);
    await expect(eng.write('TIC101.KP', 1)).rejects.toThrow(/may not change parameters/);
    await eng.write('TIC101.SP', 55);
    eng.can = (p) => can('viewer', p);
    await expect(eng.write('P101.CMD_START', true)).rejects.toThrow(/may not operate/);
    await eng.stop(); sim.dispose();
  }, 10000);
});

describe('ISA-18.2 alarm life cycle', () => {
  const mk = () => {
    const hmi = demoObjectsHmi();
    hmi.alarms = [
      { id: 'h', tag: 'TT101.PV', cond: 'gt', limit: 80, priority: 2, text: 'temp high', offDelayMs: 1000 },
      { id: 's', tag: 'LT101.PV', cond: 'lt', limit: 20, priority: 3, text: 'level low', suppressBy: 'IS101.TRIP' },
    ];
    const e = new Engine();
    e.setProject(hmi);
    const set = (k: string, v: number | boolean) => e.values.set(k, { v, q: 'good', t: Date.now() });
    return { e, set };
  };
  it('walks the states: unack, acked, return-to-normal with off-delay', () => {
    const { e, set } = mk();
    const d = e.project.alarms[0];
    set('TT101.PV', 85); e.evalAlarms(1000);
    expect(e.isaState(d)).toBe('UNACK');
    e.ack('h');
    expect(e.isaState(d)).toBe('ACKED');
    set('TT101.PV', 70); e.evalAlarms(2000);
    expect(e.isaState(d)).toBe('ACKED');            // off-delay running
    e.evalAlarms(3100);
    expect(e.isaState(d)).toBe('NORM');
  });
  it('suppresses by design while the condition tag is true', () => {
    const { e, set } = mk();
    const d = e.project.alarms[1];
    set('IS101.TRIP', true); set('LT101.PV', 5); e.evalAlarms();
    expect(e.isaState(d)).toBe('DSUPR');
    expect(e.alarms.has('s')).toBe(false);
    set('IS101.TRIP', false); e.evalAlarms();
    expect(e.isaState(d)).toBe('UNACK');
  });
  it('out of service and shelving persist through a snapshot', () => {
    const { e, set } = mk();
    e.user = 'lead';
    e.setOutOfService('h', true, 'sensor replaced');
    set('TT101.PV', 99); e.evalAlarms();
    expect(e.alarms.has('h')).toBe(false);
    e.shelve('s', 30, 'known');
    const snap = JSON.parse(JSON.stringify(e.alarmStateSnapshot()));
    const e2 = mk().e;
    e2.loadAlarmState(snap);
    expect(e2.isaState(e2.project.alarms[0])).toBe('OOSRV');
    expect(e2.isaState(e2.project.alarms[1])).toBe('SHLVD');
    expect(e2.shelveInfo.get('s')).toMatchObject({ user: 'lead', reason: 'known' });
  });
  it('detects alarm floods', () => {
    const { e } = mk();
    for (let i = 0; i < 12; i++) e.log('ALARM', `a${i}`);
    expect(e.alarmRate().flood).toBe(true);
  });
});

describe('historian and journals', () => {
  it('records on change with deadband and heartbeat, and queries across days', async () => {
    const store = memoryStore();
    const tag = { name: 'X', type: 'REAL', table: 'hr' as const, reg: 0, source: 'manual' as const, histDb: 0.5 };
    const h = new Historian(store, () => tag, { enabled: true, days: 30, heartbeatS: 60 });
    const t0 = new Date(2026, 11, 6, 23, 59, 0).getTime();
    h.sample('X', 10, t0);
    h.sample('X', 10.2, t0 + 1000);      // inside deadband
    h.sample('X', 11, t0 + 2000);
    h.sample('X', 11, t0 + 70000);       // heartbeat, next day
    await h.flush();
    expect(store.files.get(`hist/${dayKey(t0)}.csv`)!.trim().split('\n')).toHaveLength(2);
    expect(store.files.get(`hist/${dayKey(t0 + 70000)}.csv`)!.trim().split('\n')).toHaveLength(1);
    const q = await h.query(['X'], t0 + 1500, t0 + 80000, t0 + 90000);
    expect(q.get('X')!.v).toEqual([10, 11, 11]);   // value before the window, then the samples
    const st = stats(q.get('X')!, t0 + 1500, t0 + 80000);
    expect(st.min).toBe(10); expect(st.max).toBe(11);
  });
  it('prunes old days', async () => {
    const store = memoryStore();
    await store.write('hist/2020-01-01.csv', '1,X,1\n');
    await store.write(`hist/${dayKey(Date.now())}.csv`, '1,X,1\n');
    const h = new Historian(store, () => undefined, { enabled: true, days: 30, heartbeatS: 60 });
    await h.prune();
    expect([...store.files.keys()]).toEqual([`hist/${dayKey(Date.now())}.csv`]);
  });
  it('journals events and audit entries', async () => {
    const store = memoryStore();
    const j = new Journal(store);
    j.event({ t: Date.now(), kind: 'ALARM', text: 'x', prio: 1 });
    j.audit({ time: new Date().toISOString(), user: 'ann', station: 'pc1', action: 'write', target: 'A', oldValue: '1', newValue: '2' });
    expect((await j.events(1)).map((e) => e.text)).toEqual(['x']);
    expect((await j.auditEntries(1))[0]).toMatchObject({ user: 'ann', oldValue: '1', newValue: '2' });
  });
});

describe('alarm KPIs', () => {
  it('computes rates, floods, top and chattering', () => {
    const t0 = 1_000_000_000_000;
    const ev: HmiEvent[] = [];
    for (let i = 0; i < 12; i++) ev.push({ t: t0 + i * 1000, kind: 'ALARM', text: i < 6 ? 'chatter' : `a${i}`, prio: i < 6 ? 3 : 1 });
    ev.push({ t: t0 + 3600000, kind: 'ALARM', text: 'late', prio: 4 });
    const k = alarmKpi(ev, t0, t0 + 6 * 3600000);
    expect(k.total).toBe(13);
    expect(k.maxPer10).toBe(12);
    expect(k.floods).toHaveLength(1);
    expect(k.top[0]).toMatchObject({ text: 'chatter', count: 6 });
    expect(k.chattering.map((c) => c.text)).toEqual(['chatter']);
    expect(k.priority.slice(1)).toEqual([6, 0, 6, 1]);
  });
});

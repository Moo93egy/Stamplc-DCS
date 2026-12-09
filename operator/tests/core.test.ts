import { describe, it, expect } from 'vitest';
import { decodeRegs, encodeRegs, planBlocks, ModbusClient } from '../src/core/modbus';
import { demoHmi, demoPlcProject } from '../src/core/demo';
import { SimPlc } from '../src/core/simplc';
import { Engine, type Connection } from '../src/core/engine';
import { tagsFromProject, defaultMapRef } from '../src/core/importer';
import { buildProject } from '../src/plc/project';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('codec', () => {
  it('round-trips types like the firmware', () => {
    expect(encodeRegs('REAL', 1.5)).toEqual([0x3fc0, 0x0000]);
    expect(encodeRegs('REAL', 1.5, true)).toEqual([0x0000, 0x3fc0]);
    expect(decodeRegs('REAL', [0x3fc0, 0])).toBe(1.5);
    expect(decodeRegs('DINT', encodeRegs('DINT', -123456))).toBe(-123456);
    expect(decodeRegs('INT', [0xffff])).toBe(-1);
    expect(decodeRegs('SINT', [0xfff0])).toBe(-16);
    expect(decodeRegs('LREAL', encodeRegs('LREAL', Math.PI))).toBe(Math.PI);
  });
  it('plans blocks without gaps', () => {
    const b = planBlocks([
      { key: 'a', table: 'hr', reg: 0, width: 2 }, { key: 'b', table: 'hr', reg: 2, width: 2 }, { key: 'c', table: 'hr', reg: 6, width: 1 },
      { key: 'd', table: 'coil', reg: 0, width: 1 }, { key: 'e', table: 'coil', reg: 1, width: 1 },
    ]);
    expect(b.map((x) => `${x.table}${x.start}+${x.count}`)).toEqual(['coil0+2', 'hr0+4', 'hr6+1']);
  });
  it('default map refs', () => {
    expect(defaultMapRef('%QX0.2', 'BOOL')).toMatchObject({ table: 'coil', reg: 2 });
    expect(defaultMapRef('%IX1.0', 'BOOL')).toMatchObject({ table: 'di', reg: 8 });
    expect(defaultMapRef('%ID4', 'REAL')).toMatchObject({ table: 'ir', reg: 2, swap: true });
  });
});

describe('demo + simulator', () => {
  it('demo PLC project builds', () => {
    const r = buildProject(demoPlcProject());
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.ok).toBe(true);
  });
  it('imports tags', () => {
    const r = tagsFromProject(demoPlcProject());
    expect(r.usesDefaultMap).toBe(false);
    expect(r.tags.find((t) => t.name === 'FillSP')).toMatchObject({ table: 'hr', reg: 2, writable: true });
    expect(r.tags.find((t) => t.name === 'StartPB')?.table).toBeUndefined();
  });
  it('engine polls, writes and raises alarms through the simulator', async () => {
    const hmi = demoHmi();
    const sim = new SimPlc(hmi.plcProject!);
    const eng = new Engine();
    eng.setProject({ ...hmi, plc: { ...hmi.plc, pollMs: 50 } });
    await eng.start(async () => {
      const t = sim.transport();
      return { ...t, name: 'sim', onClose: () => undefined } as Connection;
    });
    await sleep(300);
    expect(eng.state).toBe('online');
    expect(eng.num('FillSP')).toBeCloseTo(85);
    expect(eng.num('BoardTemp')).toBeCloseTo(25);
    expect(eng.bool('AutoMode')).toBe(true);
    await eng.write('FillSP', 40);
    await eng.write('CmdStart', true);
    await sleep(300);
    expect(eng.bool('Running')).toBe(true);
    expect(eng.bool('FillValve')).toBe(true);
    expect(eng.num('FillSP')).toBeCloseTo(40);
    await expect(eng.write('Level', 5)).rejects.toThrow(/read-only/);
    await expect(eng.write('StartPB', true)).rejects.toThrow(/no Modbus register/);
    sim.io.temp = 60;
    await sleep(2600);
    expect(eng.bool('TempHigh')).toBe(true);
    expect(eng.alarmList().some((a) => a.def.id === 'a2' && a.active)).toBe(true);
    expect(eng.bool('Running')).toBe(false);
    eng.ack();
    expect(eng.unackedCount()).toBe(0);
    expect(eng.history.get('LEVEL')!.v.length).toBeGreaterThan(5);
    await eng.stop();
    sim.dispose();
  }, 10000);
  it('timeout marks link error', async () => {
    const eng = new Engine();
    const hmi = demoHmi();
    eng.setProject({ ...hmi, plc: { ...hmi.plc, pollMs: 50, timeoutMs: 100 } });
    await eng.start(async () => ({ write() {}, onData() {}, close() {}, onClose() {}, name: 'dead' }));
    await sleep(400);
    expect(eng.state).toBe('error');
    expect(eng.alarmList()[0].def.id).toBe('sys-comm');
    await eng.stop();
  });
});

describe('alarm handling (v0.2)', () => {
  const mk = () => {
    const p = demoHmi();
    p.alarms = [
      { id: 'a-h', tag: 'Level', cond: 'gt', limit: 80, deadband: 5, priority: 2, text: 'level high', kind: 'H' },
      { id: 'a-off', tag: 'Level', cond: 'gt', limit: 10, priority: 3, text: 'disabled one', enabled: false },
    ] as typeof p.alarms;
    const e = new Engine();
    e.setProject(p);
    const set = (v: number) => e.values.set('LEVEL', { v, q: 'good', t: Date.now() });
    return { e, set };
  };
  it('keeps a limit alarm active inside the deadband', () => {
    const { e, set } = mk();
    set(81); e.evalAlarms();
    expect(e.alarms.get('a-h')?.active).toBe(true);
    set(77); e.evalAlarms();
    expect(e.alarms.get('a-h')?.active).toBe(true);
    set(74.9); e.evalAlarms();
    expect(e.alarms.get('a-h')?.active).toBe(false);
  });
  it('ignores disabled alarms', () => {
    const { e, set } = mk();
    set(50); e.evalAlarms();
    expect(e.alarms.has('a-off')).toBe(false);
  });
  it('hides shelved alarms from the list and the unacked count', () => {
    const { e, set } = mk();
    set(90); e.evalAlarms();
    expect(e.unackedCount()).toBe(1);
    e.shelve('a-h', 15);
    expect(e.alarmList().length).toBe(0);
    expect(e.unackedCount()).toBe(0);
    expect(e.alarmsOf(['Level']).length).toBe(1);
    e.unshelve('a-h');
    expect(e.alarmList().length).toBe(1);
  });
});

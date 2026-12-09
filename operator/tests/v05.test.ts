import { describe, it, expect } from 'vitest';
import { demoPlantHmi } from '../src/core/demo-plant';
import { SimPlc } from '../src/core/simplc';
import { Engine, type Connection } from '../src/core/engine';
import { Journal, memoryStore } from '../src/core/historian';
import { SoeFollower, SoeRing, SOE_SRC, soeText } from '../src/core/soe';
import { ModbusException } from '../src/core/modbus';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('sequence of events', () => {
  it('follows the ring, across wrap-around and restart', async () => {
    const ring = new SoeRing(16);
    const read = async (_t: 'ir', start: number, count: number) => Array.from({ length: count }, (_, i) => ring.reg(start + i) ?? 0);
    const f = new SoeFollower();
    expect(await f.poll(read)).toEqual([]);
    for (let i = 0; i < 5; i++) ring.log(SOE_SRC.USER + i, i);
    let ev = await f.poll(read);
    expect(ev.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    for (let i = 0; i < 40; i++) ring.log(SOE_SRC.DI, i & 1);
    ev = await f.poll(read);
    expect(ev.length).toBe(16);
    expect(f.lost).toBe(24);
    expect(ev[ev.length - 1].seq).toBe(45);
    const fresh = new SoeRing(16); fresh.log(SOE_SRC.POWERUP, 0);
    ev = await f.poll(async (_t, s, c) => Array.from({ length: c }, (_, i) => fresh.reg(s + i) ?? 0));
    expect(ev.map((e) => e.source)).toEqual([SOE_SRC.POWERUP]);
    const old = new SoeFollower();
    expect(await old.poll(async () => { throw new ModbusException(4, 2); })).toEqual([]);
    expect(old.supported).toBe(false);
  });

  it('texts use tag names and program texts', () => {
    const tags = [{ name: 'Door', io: '%IX0.2', type: 'BOOL' }] as never;
    expect(soeText(SOE_SRC.DI + 2, 1, tags)).toBe('DI3 Door ON');
    expect(soeText(SOE_SRC.USER + 7, 42, [], { 7: 'Batch {v} started' })).toBe('Batch 42 started');
    expect(soeText(SOE_SRC.STATE, 2)).toBe('PLC state RUN');
  });

  it('reads DI edges and SOE_LOG from the simulator and journals them', async () => {
    const hmi = demoPlantHmi();
    const plc = { ...hmi.plcProject! };
    plc.pous = [...plc.pous, { id: 'soe', name: 'SoeTest', kind: 'PROGRAM', lang: 'ST', vars: 'VAR n : INT; END_VAR', st: 'IF n = 3 THEN SOE_LOG(7, 42); END_IF;\nIF n < 10 THEN n := n + 1; END_IF;' } as never];
    plc.tasks = plc.tasks.map((t, i) => (i === 0 ? { ...t, programs: [...t.programs, 'SoeTest'] } : t));
    const sim = new SimPlc(plc);
    const eng = new Engine();
    const store = memoryStore();
    const journal = new Journal(store);
    eng.onSoe = (r) => void journal.soe(r);
    eng.setProject({ ...hmi, controllers: [], plc: { ...hmi.plc, pollMs: 50 }, soeTexts: { 7: 'Batch {v} started' } });
    await eng.start(async () => ({ ...sim.transport(), name: 'sim', onClose: () => undefined } as Connection));
    await sleep(300);
    sim.io.di[0] = true;
    await sleep(1300);
    const texts = eng.soe.map((r) => r.text);
    expect(texts).toContain('PLC power-up');
    expect(texts).toContain('PLC state RUN');
    expect(texts).toContain('Batch 42 started');
    expect(texts.some((t) => /^DI1 .*ON$/.test(t))).toBe(true);
    expect(eng.soe.every((r) => r.t > 0 && r.plc)).toBe(true);
    const saved = await journal.soeRecords(1);
    expect(saved.length).toBe(eng.soe.length);
    eng.stop(); sim.dispose();
  });
});

import { describe, it, expect } from 'vitest';
import { buildProject, Project } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';
import { VM } from '../src/core/vm';
import { OBJECT_TYPES, assignObjectRegisters, objectType, memberOffsets, blockWidth } from '../src/core/objects';

function objProject(body: string, objects: Project['objects']): Project {
  const p = demoProject();
  return {
    ...p, tags: [], globals: '', objects: assignObjectRegisters(objects ?? []),
    pous: [{ id: 'm', name: 'Main', kind: 'PROGRAM', lang: 'ST', vars: 'VAR\n  pv : REAL;\nEND_VAR', st: body }],
    tasks: [{ name: 'T', intervalMs: 10, priority: 1, programs: ['Main'] }],
  };
}
function sim(p: Project) {
  const r = buildProject(p);
  if (!r.ok) throw new Error(r.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.file}:${d.line} ${d.message}`).join('\n'));
  const vm = new VM(); let now = 1000000n; vm.nowUs = () => now; vm.load(r.image!); vm.start(true);
  const v = (path: string) => { const x = r.vars!.find((y) => y.path === path.toUpperCase()); if (!x) throw new Error('no ' + path); return x; };
  return {
    r, vm,
    get: (path: string) => vm.readVar(v(path)),
    set: (path: string, val: number | boolean) => vm.writeVar(v(path), val),
    cycle: (n = 1, ms = 10) => { for (let i = 0; i < n; i++) { vm.runTask(0); now += BigInt(ms * 1000); } },
  };
}

describe('process objects', () => {
  it('every library block compiles', () => {
    const objs = OBJECT_TYPES.map((t, i) => ({ name: `O${i}`, type: t.name }));
    const s = sim(objProject(objs.map((o) => `${o.name}();`).join('\n'), objs));
    s.cycle(3);
    expect(s.r.configDoc).toBeTruthy();
  });
  it('motor: auto run, manual start/stop, interlock, feedback failure', () => {
    const s = sim(objProject('M1(AUTO_RUN := pv > 1.0);', [{ name: 'M1', type: 'DCS_MOTOR' }]));
    s.set('Main.pv', 2); s.cycle(); expect(s.get('M1.OUT')).toBe(true); expect(s.get('M1.STARTS')).toBe(1);
    s.set('M1.CMD_STOP', true); s.cycle(); expect(s.get('M1.OUT')).toBe(false); expect(s.get('M1.MAN')).toBe(true); expect(s.get('M1.CMD_STOP')).toBe(false);
    s.set('M1.CMD_START', true); s.cycle(); expect(s.get('M1.OUT')).toBe(true);
    s.set('M1.ILK', true); s.cycle(); expect(s.get('M1.OUT')).toBe(false); expect(s.get('M1.STATE')).toBe(3);
    s.set('M1.ILK', false); s.cycle(); expect(s.get('M1.OUT')).toBe(false);
    s.set('M1.USE_FB', true); s.set('M1.CMD_START', true); s.cycle(1); expect(s.get('M1.OUT')).toBe(true);
    s.cycle(600); expect(s.get('M1.FAIL')).toBe(true); expect(s.get('M1.OUT')).toBe(false); expect(s.get('M1.STATE')).toBe(2);
    s.set('M1.CMD_RESET', true); s.cycle(); expect(s.get('M1.FAIL')).toBe(false);
  });
  it('analog input: scaling, limits with hysteresis, bad quality', () => {
    const s = sim(objProject('T1(RAW := pv, RAW_LO := 4.0, RAW_HI := 20.0, EU_LO := 0.0, EU_HI := 200.0);', [{ name: 'T1', type: 'DCS_AI' }]));
    s.set('T1.EN_H', true); s.set('T1.LIM_H', 150); s.set('T1.HYST', 5);
    s.set('Main.pv', 12); s.cycle(); expect(s.get('T1.PV')).toBeCloseTo(100); expect(s.get('T1.PCT')).toBeCloseTo(50);
    s.set('Main.pv', 16.4); s.cycle(); expect(s.get('T1.H')).toBe(true);
    s.set('Main.pv', 16.0); s.cycle(); expect(s.get('T1.H')).toBe(true);   // 150 - inside hysteresis
    s.set('Main.pv', 15.5); s.cycle(); expect(s.get('T1.H')).toBe(false);  // 143.75
    s.set('Main.pv', 0); s.cycle(); expect(s.get('T1.BAD')).toBe(true); expect(s.get('T1.PV')).toBeCloseTo(143.75);
  });
  it('PID: integrates to the set point on a first-order process, bumpless manual', () => {
    const s = sim(objProject('C1(PV := pv); pv := pv + (C1.OUT - pv) * 0.05;', [{ name: 'C1', type: 'DCS_PID' }]));
    s.set('C1.SP', 40); s.set('C1.KP', 0.5); s.set('C1.TI', 2);
    s.cycle(3000, 10);
    expect(s.get('C1.PV')).toBeCloseTo(40, 0);
    const out = s.get('C1.OUT') as number;
    s.set('C1.MAN', true); s.cycle(); expect(s.get('C1.OUT')).toBeCloseTo(out, 1);
    s.set('C1.OUT_MAN', 80); s.cycle(); expect(s.get('C1.OUT')).toBeCloseTo(80);
    s.set('C1.MAN', false); s.cycle(); expect(Math.abs((s.get('C1.OUT') as number) - 80)).toBeLessThan(2);
  });
  it('interlock: first out, bypass, latch and reset', () => {
    const s = sim(objProject('I1(C1 := pv > 5.0, C2 := pv > 3.0);', [{ name: 'I1', type: 'DCS_ILOCK' }]));
    s.set('Main.pv', 4); s.cycle(); expect(s.get('I1.TRIP')).toBe(true); expect(s.get('I1.FIRST_OUT')).toBe(2);
    s.set('Main.pv', 0); s.cycle(); expect(s.get('I1.TRIP')).toBe(true);
    s.set('I1.CMD_RESET', true); s.cycle(); expect(s.get('I1.TRIP')).toBe(false);
    s.set('I1.BYP', 2); s.set('Main.pv', 4); s.cycle(); expect(s.get('I1.TRIP')).toBe(false); expect(s.get('I1.BYP_ACT')).toBe(true);
  });
  it('totalizer integrates units per hour', () => {
    const s = sim(objProject('Q1(FLOW := 3600.0);', [{ name: 'Q1', type: 'DCS_TOTAL' }]));
    s.cycle(101, 10); expect(s.get('Q1.TOTAL')).toBeCloseTo(1, 1);
  });
  it('maps every member into the object register block, compact map beyond 128 entries', () => {
    const objs = Array.from({ length: 10 }, (_, i) => ({ name: `P${i}`, type: 'DCS_MOTOR' }));
    const p = objProject(objs.map((o) => `${o.name}();`).join('\n'), objs);
    const r = buildProject(p);
    expect(r.ok).toBe(true);
    const doc = r.configDoc as Record<string, unknown>;
    expect(typeof doc.mapc).toBe('string');
    const t = objectType('DCS_MOTOR')!;
    const entries = (doc.mapc as string).split(',');
    expect(entries.length).toBe(10 * t.members.length);
    const off = memberOffsets(t).find((x) => x.member.name === 'CMD_START')!.offset;
    const e = entries.map((x) => x.split(':')).find((x) => x[1] === String(1000 + off))!;
    expect(e[0]).toBe('3'); expect(e[6]).toBe('1');
    expect(blockWidth(t)).toBeLessThanOrEqual(50);
    for (const ty of OBJECT_TYPES) expect(blockWidth(ty)).toBeLessThanOrEqual(50);
  });
  it('reports overlaps between object blocks and tags', () => {
    const p = objProject('', [{ name: 'M1', type: 'DCS_MOTOR', hr: 0 }]);
    p.tags = [{ name: 'X', type: 'INT', modbus: 'HR 3' }];
    const r = buildProject(p);
    expect(r.ok).toBe(false);
    expect(r.diagnostics.map((d) => d.message).join()).toMatch(/HR 3 overlaps X/);
  });
});

describe('DCS_COMMWD', () => {
  it('goes OK on heartbeat and FAIL when it stops', () => {
    const s = sim(objProject('W1(TMO := T#1s);', [{ name: 'W1', type: 'DCS_COMMWD' }]));
    s.cycle(5); expect(s.get('W1.OK')).toBe(false); expect(s.get('W1.FAIL')).toBe(false);
    s.set('W1.HB', 1); s.cycle(); expect(s.get('W1.OK')).toBe(true);
    s.cycle(50); s.set('W1.HB', 2); s.cycle(50); expect(s.get('W1.OK')).toBe(true);
    s.cycle(60); expect(s.get('W1.OK')).toBe(false); expect(s.get('W1.FAIL')).toBe(true);
    s.set('W1.HB', 3); s.cycle(); expect(s.get('W1.OK')).toBe(true);
  });
});

describe('heater example', () => {
  it('builds with objects and a Modbus map', async () => {
    const { heaterObjectsProject } = await import('../src/core/examples/heater');
    const r = buildProject(heaterObjectsProject());
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

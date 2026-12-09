import { describe, it, expect } from 'vitest';
import { buildProject, type Project } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';
import { applyTypicals, examplePumpTypical, expandInstance, outOfDateInstances, placeholdersOf, typicalFromExisting } from '../src/core/typicals';

const withPumps = (): Project => {
  const p = demoProject();
  p.tags = [...(p.tags ?? []), { name: 'TankLevel', type: 'REAL', init: '50.0' }];
  p.typicals = [examplePumpTypical()];
  p.typicalInstances = [
    { id: 'i1', typical: 'typ-pump', name: 'P101', values: { RUN_OUT: '%MX10.0', FB_IN: '%IX0.6', LEVEL: 'TankLevel' } },
    { id: 'i2', typical: 'typ-pump', name: 'P102', values: { RUN_OUT: '%MX10.1', FB_IN: '%IX0.7', LEVEL: 'TankLevel', MIN_LEVEL: '8.0', AREA: 'Pumps' } },
  ];
  return p;
};

describe('typicals', () => {
  it('lists placeholders and expands an instance', () => {
    const t = examplePumpTypical();
    expect(placeholdersOf(t).sort()).toEqual(['AREA', 'FB_IN', 'LEVEL', 'MIN_LEVEL', 'RUN_OUT']);
    const e = expandInstance(t, { id: 'x', typical: t.id, name: 'P7', values: { RUN_OUT: '%QX0.2' } });
    expect(e.errors).toEqual([]);
    expect(e.tags[0]).toMatchObject({ name: 'P7_Run', io: '%QX0.2', typical: 'x' });
    expect(e.objects[0]).toMatchObject({ name: 'P7', type: 'DCS_MOTOR', area: 'Area1' });
    expect(e.pou!.name).toBe('P7_CTRL');
    expect(e.pou!.st).toContain('P7_DryRun := Level < 5.0;');
  });

  it('applies instances, builds, and updates them when the typical changes', () => {
    let p = withPumps();
    const r = applyTypicals(p);
    expect(r.report.errors).toEqual([]);
    expect(r.report.added).toBe(2 * (4 + 1 + 1));
    p = r.project;
    expect(p.tasks[0].programs).toContain('P101_CTRL');
    const b = buildProject(p);
    expect(b.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.file}:${d.line} ${d.message}`)).toEqual([]);
    expect(outOfDateInstances(p)).toEqual([]);
    // hand edits that the typical does not set survive (Modbus register)
    p = { ...p, tags: p.tags!.map((t) => (t.name === 'P101_Fb' ? { ...t, modbus: 'DI 40' } : t)) };
    // change the typical: one more tag, new trip level text
    const t = { ...p.typicals![0], tags: [...p.typicals![0].tags, { name: '{TAG}_Hours', type: 'REAL', retain: true }] };
    p = { ...p, typicals: [t] };
    expect(outOfDateInstances(p).sort()).toEqual(['P101', 'P102']);
    const r2 = applyTypicals(p);
    expect(r2.report).toMatchObject({ added: 2, removed: 0, errors: [] });
    expect(r2.project.tags!.find((x) => x.name === 'P101_Fb')!.modbus).toBe('DI 40');
    expect(r2.project.tags!.some((x) => x.name === 'P102_Hours')).toBe(true);
    // deleting an instance removes its items and its program from the task
    const p3 = applyTypicals({ ...r2.project, typicalInstances: r2.project.typicalInstances!.slice(0, 1) });
    expect(p3.report.removed).toBe(7);
    expect(p3.project.pous.some((x) => x.name === 'P102_CTRL')).toBe(false);
    expect(p3.project.tasks.flatMap((x) => x.programs)).not.toContain('P102_CTRL');
    expect(buildProject(p3.project).ok).toBe(true);
  });

  it('refuses names that clash with hand-made items and missing values', () => {
    const p = withPumps();
    p.tags!.push({ name: 'P101_Run', type: 'BOOL' });
    p.typicalInstances!.push({ id: 'i3', typical: 'typ-pump', name: 'P103', values: {} });
    p.typicals![0].params = p.typicals![0].params.filter((x) => x.name !== 'AREA');
    const r = applyTypicals(p);
    expect(r.report.errors.some((e) => /P101_Run already exists/.test(e))).toBe(true);
    expect(r.report.errors.some((e) => /P103: no value for \{AREA\}/.test(e))).toBe(true);
    expect(r.project.pous.some((x) => x.name === 'P102_CTRL')).toBe(true);
  });

  it('makes a typical from existing items', () => {
    const p = applyTypicals(withPumps()).project;
    const t = typicalFromExisting(p, 'Pump copy', 'P101', 'tc');
    expect(t.tags.map((x) => x.name)).toContain('{TAG}_Run');
    expect(t.objects[0].name).toBe('{TAG}');
    expect(t.program!.st).toContain('{TAG}(FB_RUN := {TAG}_Fb');
    expect(t.tags.every((x) => !('typical' in x))).toBe(true);
  });
});

import { pumpStationProject } from '../src/core/examples/pumps';
import { VM } from '../src/core/vm';
describe('pump station example', () => {
  it('builds clean and runs the sequence', () => {
    const p = pumpStationProject();
    const b = buildProject(p);
    expect(b.diagnostics.map((d) => `${d.file}:${d.line} ${d.message}`)).toEqual([]);
    const doc = JSON.parse(new TextDecoder().decode(b.config!));
    expect(doc.mqtt.items.map((i: { topic: string }) => i.topic)).toEqual(['Level', 'Running', 'P101_DryRun', 'P102_DryRun', 'P103_DryRun']);
    const vm = new VM();
    const ev: number[][] = [];
    vm.onEvent = (id, v) => ev.push([id, v]);
    let now = 0n;
    vm.nowUs = () => now;
    vm.load(b.image!);
    vm.start(true);
    const v = (path: string) => b.vars!.find((x) => x.path === path)!;
    for (let k = 0; k < 600; k++) { vm.ram[0] = vm.ram[0x40] & 7; vm.runTask(0); now += 100000n; }   // feedback = relays
    expect(vm.state).toBe('RUNNING');
    expect(ev.some(([id, n]) => id === 1 && n >= 1)).toBe(true);
    expect(String(vm.readVar(v('STATUSTEXT')))).toMatch(/running|Idle/);
    expect(vm.readVar(v('P101.RUN'))).toBe(true);
  });
});

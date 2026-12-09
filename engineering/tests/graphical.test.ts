import { describe, it, expect } from 'vitest';
import { buildProject, generateSources } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';
import { VM } from '../src/core/vm';

function sim() {
  const p = demoProject();
  const r = buildProject(p);
  if (!r.ok) throw new Error(r.diagnostics.map((d) => `${d.file}:${d.line} ${d.message}`).join('\n') + '\n' + r.sources.map((s) => s.text).join('\n'));
  const vm = new VM();
  let now = 0n;
  vm.nowUs = () => now;
  vm.load(r.image!);
  vm.start(true);
  const v = (path: string) => r.vars!.find((x) => x.path === path.toUpperCase())!;
  const get = (path: string) => vm.readVar(v(path));
  const set = (path: string, val: boolean | number) => vm.writeVar(v(path), val);
  const advance = (ms: number) => { const end = now + BigInt(ms * 1000); while (now < end) { vm.poll(); now += 1000n; } };
  return { vm, r, get, set, advance };
}

describe('graphical languages (demo project)', () => {
  it('generates and compiles all four languages', () => {
    const { sources } = generateSources(demoProject());
    expect(sources.map((s) => s.name)).toContain('Filling');
    const { r } = sim();
    expect(r.stats!.codeSize).toBeGreaterThan(100);
  });

  it('LD start/stop with seal-in and TON block', () => {
    const { get, set, advance } = sim();
    set('StopPB', true); set('SupplyV', 24);
    advance(20);
    expect(get('Motor')).toBe(false);
    set('StartPB', true); advance(20); set('StartPB', false); advance(20);
    expect(get('Motor')).toBe(true);
    expect(get('LedGreen')).toBe(true);
    advance(10_100);
    expect(get('MotorControl.RunLong')).toBe(true);
    set('StopPB', false); advance(20);
    expect(get('Motor')).toBe(false);
  });

  it('FBD alarm with delay stops the motor', () => {
    const { get, set, advance } = sim();
    set('SupplyV', 24); set('BoardTemp', 30); set('StopPB', true);
    set('StartPB', true); advance(20); set('StartPB', false);
    set('BoardTemp', 50); advance(500);
    expect(get('Alarms.TempHigh')).toBe(true);
    expect(get('Alarm')).toBe(false);
    advance(2000);
    expect(get('Alarm')).toBe(true);
    expect(get('AlarmLamp')).toBe(true);
    expect(get('Motor')).toBe(false);
  });

  it('SFC sequence runs a full batch', () => {
    const { get, set, advance } = sim();
    set('SupplyV', 24); set('BoardTemp', 25); set('StopPB', true);
    set('StartPB', true); advance(20); set('StartPB', false);
    set('LevelLow', true); advance(20);
    expect(get('Filling.Fill.X')).toBe(true);
    expect(get('FillValve')).toBe(true);
    set('LevelLow', false); set('LevelHigh', true); advance(20);
    expect(get('Filling.Settle.X')).toBe(true);
    expect(get('FillValve')).toBe(false);
    advance(3100);
    expect(get('Filling.Drain.X')).toBe(true);
    expect(get('DrainValve')).toBe(true);
    expect(get('Batches')).toBe(1);
    advance(500);
    expect(get('Batches')).toBe(1); // P1 runs once
    set('LevelHigh', false); set('LevelLow', true); advance(20);
    expect(get('Filling.Drain.X')).toBe(false);
    expect(get('DrainValve')).toBe(false);
    expect(get('Filling.Fill.X')).toBe(true); // Idle -> Fill again on the next cycle since LevelLow is set
  });

  it('ST statistics task runs at its own interval', () => {
    const { get, set, advance, vm } = sim();
    set('BoardTemp', 40);
    advance(1000);
    expect(get('Statistics.AvgTemp')).toBeCloseTo(40, 1);
    expect(vm.tasks[1].cycles).toBeGreaterThanOrEqual(9);
    expect(vm.tasks[0].cycles).toBeGreaterThanOrEqual(90);
  });
});

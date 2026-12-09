import { compileProject, CompileInput } from '../src/core/compiler';
import { VM } from '../src/core/vm';

export function build(src: string, tasks?: CompileInput['tasks']) {
  const r = compileProject({ sources: [{ name: 'test.st', text: src }], tasks: tasks ?? [{ name: 'Main', intervalMs: 10, programs: [{ instance: 'Main', pou: 'Main' }] }] });
  if (!r.ok) throw new Error(r.diagnostics.map((d) => `${d.file}:${d.line}:${d.col} ${d.message}`).join('\n'));
  return r;
}

export function run(src: string, cycles = 1, opts: { stepMs?: number; inputs?: (ram: Uint8Array, cycle: number) => void } = {}) {
  const r = build(src);
  const vm = new VM();
  let now = 0n;
  vm.nowUs = () => now;
  vm.load(r.image!);
  vm.start(true);
  for (let i = 0; i < cycles; i++) {
    opts.inputs?.(vm.ram, i);
    vm.applyForces();
    vm.runTask(0);
    if (vm.state === 'FAULTED') break;
    now += BigInt((opts.stepMs ?? 10) * 1000);
  }
  const get = (path: string) => {
    const v = r.vars!.find((x) => x.path === path.toUpperCase());
    if (!v) throw new Error('no var ' + path + ' in ' + r.vars!.map((x) => x.path).join(','));
    return vm.readVar(v);
  };
  return { vm, r, get };
}

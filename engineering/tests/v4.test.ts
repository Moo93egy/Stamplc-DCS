import { describe, it, expect } from 'vitest';
import { buildProject, Project } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';
import { heaterObjectsProject } from '../src/core/examples/heater';
import { VM } from '../src/core/vm';
import { assignObjectRegisters } from '../src/core/objects';
import { loopCheckRows, RIO_TYPES, type RemoteModule } from '../src/core/remoteio';
import { peerOffer, type PeerLink } from '../src/core/peers';

function base(body: string, extra: Partial<Project>): Project {
  const p = demoProject();
  return {
    ...p, globals: '',
    tags: [
      { name: 'Level', type: 'REAL' }, { name: 'Raw2', type: 'INT' }, { name: 'Sw1', type: 'BOOL' }, { name: 'Sw2', type: 'BOOL' },
      { name: 'Valve', type: 'BOOL' }, { name: 'Speed', type: 'REAL' }, { name: 'PeerFlow', type: 'REAL' }, { name: 'MySp', type: 'REAL' },
    ],
    pous: [{ id: 'm', name: 'Main', kind: 'PROGRAM', lang: 'ST', vars: '', st: body }, { id: 'i', name: 'Idle', kind: 'PROGRAM', lang: 'ST', vars: 'VAR x : INT; END_VAR', st: 'x := x + 1;' }],
    tasks: [{ name: 'Slow', intervalMs: 100, priority: 2, programs: ['Idle'] }, { name: 'T', intervalMs: 10, priority: 1, programs: ['Main'] }],
    ...extra,
  };
}
function sim(p: Project) {
  const r = buildProject(p);
  if (!r.ok) throw new Error(r.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.file}:${d.line} ${d.message}`).join('\n'));
  const vm = new VM(); let now = 1000000n; vm.nowUs = () => now; vm.load(r.image!); vm.start(true);
  const v = (path: string) => { const x = r.vars!.find((y) => y.path === path.toUpperCase()); if (!x) throw new Error('no ' + path); return x; };
  const fast = 1;   // task T (10 ms) is the second task
  return {
    r, vm,
    get: (path: string) => vm.readVar(v(path)),
    set: (path: string, val: number | boolean) => vm.writeVar(v(path), val),
    cycle: (n = 1) => { for (let i = 0; i < n; i++) { vm.runTask(fast); now += 10000n; } },
  };
}

const MODS: RemoteModule[] = [
  { name: 'RIO1', type: 'AI4-420', via: 'rs485', unit: 2, periodMs: 200, channels: [{ tag: 'Level', euLo: 0, euHi: 200 }, { tag: 'Raw2' }, { obj: 'TT201' }] },
  { name: 'RIO2', type: 'DI8', via: 'tcp', host: '192.168.1.60', unit: 1, periodMs: 100, channels: [{ tag: 'Sw1' }, { tag: 'Sw2' }] },
  { name: 'RIO3', type: 'AO4-010', via: 'rs485', unit: 3, start: 100, periodMs: 200, channels: [{ tag: 'Speed', euLo: 0, euHi: 50 }] },
  { name: 'RIO4', type: 'DO4', via: 'rs485', unit: 4, periodMs: 200, channels: [{ tag: 'Valve' }] },
];

describe('remote I/O', () => {
  it('generates poll entries with status, and the programs run in the fastest task', () => {
    const p = base('TT201();', { remoteIo: MODS, objects: assignObjectRegisters([{ name: 'TT201', type: 'DCS_AI' }]), comms: { ...demoProject().comms!, rs485: { ...demoProject().comms!.rs485, mode: 'modbus_rtu_master' } } });
    const s = sim(p);
    const poll = s.r.configDoc!.poll as { fc: number; start: number; count: number; status_addr?: number; via: string; host?: string }[];
    expect(poll.map((x) => [x.fc, x.start, x.count, x.via])).toEqual([[4, 0, 4, 'rs485'], [2, 0, 8, 'tcp'], [16, 100, 4, 'rs485'], [15, 0, 4, 'rs485']]);
    expect(poll.every((x) => typeof x.status_addr === 'number')).toBe(true);
    // good module: 4-20 mA scaled to 0..200, object RAW and quality
    s.set('RIO1_IO[0]', 12000); s.set('RIO1_IO[1]', 777); s.set('RIO1_IO[2]', 20000); s.set('RIO1_ST', 0);
    s.set('RIO2_IO[0]', true); s.set('RIO2_ST', 0);
    s.set('Speed', 25); s.set('Valve', true);
    s.cycle(3);
    expect(s.get('Level')).toBeCloseTo(100, 3);
    expect(s.get('Raw2')).toBe(777);
    expect(s.get('RIO1_OK')).toBe(true);
    expect(s.get('TT201.BAD')).toBe(false);
    expect(s.get('TT201.PV')).toBeCloseTo(100, 1);       // 20000 µA = 100 % with the module's raw range
    expect(s.get('Sw1')).toBe(true);
    expect(s.get('RIO3_IO[0]')).toBe(5000);              // 25 of 0..50 -> 5000 mV
    expect(s.get('RIO4_IO[0]')).toBe(true);
    // timeout: status low byte 16#FF -> quality bad, analog holds, digital goes FALSE, object BAD
    s.set('RIO1_ST', 0x01ff); s.set('RIO1_IO[0]', 4000); s.set('RIO2_ST', 0x03ff);
    s.cycle(3);
    expect(s.get('RIO1_OK')).toBe(false);
    expect(s.get('Level')).toBeCloseTo(100, 3);
    expect(s.get('TT201.BAD')).toBe(true);
    expect(s.get('Sw1')).toBe(false);
  });
  it('reports wrong bindings', () => {
    const r = buildProject(base('', { remoteIo: [{ name: 'X1', type: 'DI8', via: 'rs485', unit: 1, periodMs: 100, channels: [{ tag: 'Level' }, { tag: 'Nope' }] }, { name: 'X1', type: 'AI4-420', via: 'tcp', unit: 1, periodMs: 100, channels: [{ obj: 'Level' }] }] }));
    const msgs = r.diagnostics.filter((d) => d.file === 'Remote I/O').map((d) => d.message).join('\n');
    expect(msgs).toMatch(/Level must be BOOL/);
    expect(msgs).toMatch(/Nope does not exist/);
    expect(msgs).toMatch(/two modules have this name/);
    expect(msgs).toMatch(/IPv4/);
    expect(msgs).toMatch(/not a DCS_AI object/);
  });
  it('loop-check list has every channel', () => {
    const rows = loopCheckRows(MODS, [{ io: '%IX0.0', tag: 'StopPB' }], { 'RIO2:1': { by: 'moo', at: '2026-12-07T10:00:00Z', result: 'ok' } });
    expect(rows.find((r) => r.key === 'RIO2:1')?.check?.result).toBe('ok');
    expect(rows.length).toBe(1 + 4 + 8 + 4 + 4);
    expect(rows.find((r) => r.module === 'RIO1' && r.channel === '3')?.signal).toBe('TT201.RAW');
    expect(RIO_TYPES.length).toBeGreaterThan(8);
  });
});

describe('peer-to-peer variables', () => {
  it('offers the peer project values and builds TCP poll entries with link quality', () => {
    const peer = heaterObjectsProject();
    const offer = peerOffer(peer);
    const sp = offer.find((o) => o.name === 'TIC101.SP')!;
    expect(sp).toMatchObject({ table: 'hr', writable: true, type: 'REAL' });
    const pv = offer.find((o) => o.name === 'TT101.PV')!;
    const links: PeerLink[] = [{ name: 'HEATER', host: '192.168.1.51', periodMs: 250, items: [
      { dir: 'read', local: 'PeerFlow', table: 'hr', reg: pv.reg, remote: 'TT101.PV' },
      { dir: 'write', local: 'MySp', table: 'hr', reg: sp.reg, remote: 'TIC101.SP' },
    ] }];
    const s = sim(base('', { peers: links }));
    const poll = s.r.configDoc!.poll as { fc: number; start: number; host: string; port: number; status_addr: number }[];
    expect(poll.map((x) => [x.fc, x.start, x.host, x.port])).toEqual([[3, pv.reg, '192.168.1.51', 502], [16, sp.reg, '192.168.1.51', 502]]);
    expect(poll[0].status_addr).not.toBe(poll[1].status_addr);
    s.set('HEATER_ST[0]', 0); s.set('HEATER_ST[1]', 0); s.cycle();
    expect(s.get('HEATER_OK')).toBe(true);
    s.set('HEATER_ST[1]', 0x0102); s.cycle();
    expect(s.get('HEATER_OK')).toBe(false);
  });
  it('rejects writes to input registers and type mismatches', () => {
    const r = buildProject(base('', { peers: [{ name: 'P', host: 'x', periodMs: 100, items: [{ dir: 'write', local: 'Level', table: 'ir', reg: 0 }, { dir: 'read', local: 'Sw1', table: 'hr', reg: 0 }] }] }));
    const msgs = r.diagnostics.filter((d) => d.file === 'Peers').map((d) => d.message).join('\n');
    expect(msgs).toMatch(/IPv4/);
    expect(msgs).toMatch(/input registers cannot be written/);
    expect(msgs).toMatch(/registers need a non-BOOL tag/);
  });
});

import { plantExampleProject } from '../src/core/examples/plant';
import { projectDocument } from '../src/core/docgen';
describe('plant example and documentation', () => {
  it('builds with remote I/O and peers, and the document has every section', () => {
    const p = plantExampleProject();
    const r = buildProject(p);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect((r.configDoc!.poll as unknown[]).length).toBe(3 + 2);
    const html = projectDocument(p, { revision: 'B', author: 'tester', buildHash: 'deadbeef' });
    for (const s of ['Hardware and I/O list', 'Remote I/O', 'Peer links', 'Communication', 'Variable list', 'Process objects', 'Task list', 'Program listings', 'Cross reference', 'Loop-check status']) expect(html).toContain(s);
    expect(html).toContain('TE-102 return line');
    expect(html).toContain('2 of ');
    expect(html).toContain('deadbeef');
    expect(projectDocument(p, { sections: { pous: false } })).not.toContain('Program listings');
  });
});

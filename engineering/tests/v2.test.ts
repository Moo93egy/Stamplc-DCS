import { describe, it, expect } from 'vitest';
import { buildProject, Project } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';
import { autoAssignModbus, checkTags, migrateGlobals, parseModbus, tagsToSource } from '../src/core/tags';
import { crossReference, renameGlobal, renameInSt, summarize } from '../src/core/xref';
import { defaultComms } from '../src/core/devconfig';
import { PlcClient, SimDevice, decodeDiag, encodeDiag, ProtocolError, STATUS } from '../src/core/protocol';

describe('tag list', () => {
  it('lifts simple VAR_GLOBAL lines into tags and keeps the rest', () => {
    const { tags, rest } = migrateGlobals(`VAR_GLOBAL\n  A AT %IX0.0 : BOOL; (* start *)\n  P : Point := (x := 1);\n  M, K : INT;\n  N : INT := 5;\nEND_VAR\nVAR_GLOBAL RETAIN\n  Count : DINT;\nEND_VAR`);
    expect(tags.map((t) => t.name)).toEqual(['A', 'P', 'N', 'Count']);
    expect(tags[0]).toMatchObject({ io: '%IX0.0', comment: 'start', type: 'BOOL' });
    expect(tags[1].init).toBe('(x := 1)');
    expect(tags[2].init).toBe('5');
    expect(tags[3].retain).toBe(true);
    expect(rest).toContain('M, K : INT');
    expect(rest).not.toContain('Count');
  });
  it('generates sections with line numbers', () => {
    const s = tagsToSource([{ name: 'A', type: 'BOOL' }, { name: 'R', type: 'INT', retain: true }, { name: 'B', type: 'REAL', init: '1.5', comment: 'x' }]);
    expect(s.text.split('\n')[s.lineOfTag[1] - 1]).toContain('R : INT;');
    expect(s.text).toContain('VAR_GLOBAL RETAIN');
    expect(s.text.split('\n')[s.lineOfTag[2] - 1]).toBe('  B : REAL := 1.5; (* x *)');
  });
  it('parses Modbus notations and flags overlaps', () => {
    expect(parseModbus('HR 10')).toEqual({ table: 'hr', reg: 10 });
    expect(parseModbus('40001')).toEqual({ table: 'hr', reg: 0 });
    expect(parseModbus('coil:3')).toEqual({ table: 'coil', reg: 3 });
    expect(parseModbus('XX 1')).toBeNull();
    const p = checkTags([{ name: 'A', type: 'REAL', modbus: 'HR 0' }, { name: 'B', type: 'INT', modbus: 'HR 1' }, { name: 'a', type: 'BOOL' }, { name: 'C', type: 'BOOL', io: '%ID4' }]);
    expect(p.map((x) => x.message).join('\n')).toMatch(/HR 1 overlaps A/);
    expect(p.map((x) => x.message).join('\n')).toMatch(/declared twice/);
    expect(p.map((x) => x.message).join('\n')).toMatch(/is REAL, the tag is BOOL/);
  });
  it('auto-assigns free registers by direction and type', () => {
    const t = autoAssignModbus([{ name: 'I', type: 'BOOL', io: '%IX0.0' }, { name: 'Q', type: 'BOOL', io: '%QX0.0' }, { name: 'T', type: 'REAL', io: '%ID4' }, { name: 'S', type: 'DINT', modbus: 'HR 0' }, { name: 'V', type: 'INT' }]);
    expect(t.map((x) => x.modbus)).toEqual(['DI 0', 'COIL 0', 'IR 0', 'HR 0', 'HR 2']);
    expect(t[1].modbusWrite).toBe(true);
    expect(t[0].modbusWrite).toBeUndefined();
  });
});

describe('build with tags and device configuration', () => {
  it('builds the demo and maps Modbus registers to RAM addresses', () => {
    const p = demoProject();
    expect(p.tags!.length).toBeGreaterThan(10);
    expect(p.globals).toBe('');
    const r = buildProject(p);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const doc = JSON.parse(new TextDecoder().decode(r.config!));
    expect(doc.version).toBe(1);
    expect(doc.build_hash).toBe(new DataView(r.image!.buffer).getUint32(32, true));
    const motor = doc.map.find((m: { table: string; start: number }) => m.table === 'coil' && m.start === 0);
    expect(motor).toMatchObject({ addr: 0x40, bit: 0, type: 'BOOL', access: 'r' });
    const batches = doc.map.find((m: { table: string }) => m.table === 'hr');
    const v = r.vars!.find((x) => x.path === 'BATCHES')!;
    expect(batches).toMatchObject({ start: 0, count: 2, addr: v.addr, type: 'DINT', access: 'rw' });
    expect(doc.rs485).toBeUndefined(); // keep device setting
    expect(doc.modbus_tcp).toEqual({ server: true, port: 502, unit_id: 1 });
  });
  it('reports tag errors against rows and comms errors', () => {
    const p = demoProject();
    p.tags!.push({ name: 'Motor', type: 'BOOL' });
    let r = buildProject(p);
    expect(r.ok).toBe(false);
    const d = r.diagnostics.find((x) => x.file === 'Tags')!;
    expect(r.tagOfLine![d.line - 1]).toBe(p.tags!.length - 1);
    const q = demoProject();
    q.tags!.push({ name: 'Remote', type: 'REAL' });
    q.comms = { ...defaultComms(), poll: [{ via: 'rs485', unit: 2, fc: 3, start: 0, tag: 'Remote', periodMs: 500 }] };
    r = buildProject(q);
    expect(r.ok).toBe(false);
    expect(r.diagnostics.find((x) => x.file === 'Communication')!.message).toMatch(/RTU master/);
    q.comms.rs485.mode = 'modbus_rtu_master';
    q.comms.can = { enabled: true, bitrate: 500000, rx: [{ id: 0x181, ext: false, tag: 'Batches' }], tx: [{ id: 0x201, ext: false, tag: 'Remote', periodMs: 100 }] };
    r = buildProject(q);
    expect(r.ok).toBe(true);
    const doc = JSON.parse(new TextDecoder().decode(r.config!));
    expect(doc.poll[0]).toMatchObject({ via: 'rs485', fc: 3, count: 2, type: 'REAL', period_ms: 500 });
    expect(doc.can.rx[0]).toMatchObject({ id: 0x181, len: 4 });
    expect(doc.rs485.mode).toBe('modbus_rtu_master');
  });
});

describe('cross reference', () => {
  it('finds reads, writes and calls in all four languages', () => {
    const p = demoProject();
    const x = crossReference(p, p.tags!.map((t) => t.name));
    const motor = summarize(x.get('MOTOR'));
    expect(motor.writerPous).toEqual(['MotorControl']);
    expect(summarize(x.get('BOARDTEMP')).reads).toBeGreaterThanOrEqual(2);
    expect(x.get('STATISTICS.I')!.uses.some((u) => u.access === 'write' && u.line)).toBe(true);
    expect(summarize(x.get('LEVELLOW')).pous).toContain('Filling');
  });
  it('does not count call parameter names or member names', () => {
    const p: Project = { ...demoProject(), pous: [{ id: 'x', name: 'P', kind: 'PROGRAM', lang: 'ST', vars: 'VAR\n T : TON;\nEND_VAR', st: 'T(IN := Motor, PT := T#1s, Q => Alarm);\nIF T.Q THEN Running := TRUE; END_IF;' }] };
    const x = crossReference(p, p.tags!.map((t) => t.name));
    expect(x.get('MOTOR')!.uses.map((u) => u.access)).toEqual(['read']);
    expect(x.get('ALARM')!.uses.map((u) => u.access)).toEqual(['write']);
    expect(x.get('P.T')!.uses.map((u) => u.access)).toEqual(['call', 'read']);
    expect(x.get('RUNNING')!.uses.map((u) => u.access)).toEqual(['write']);
  });
  it('renames a global everywhere and the project still builds', () => {
    expect(renameInSt('a := Motor.x + Motor; (* Motor *) T(Motor := Motor);', 'Motor', 'Pump')).toBe('a := Motor.x + Pump; (* Motor *) T(Motor := Pump);'.replace('Motor.x', 'Pump.x'));
    const p = renameGlobal(demoProject(), 'Running', 'MotorOn');
    const x = crossReference(p, p.tags!.map((t) => t.name));
    expect(x.has('RUNNING')).toBe(false);
    expect(summarize(x.get('MOTORON')).pous.sort()).toEqual(['Filling', 'MotorControl']);
    expect(buildProject(p).ok).toBe(true);
  });
});

describe('protocol v1.1', () => {
  it('DIAG encodes and decodes', () => {
    const d = { freeHeap: 1, minFreeHeap: 2, cpuLoad: 3, chipTemp: -4.5, resetReason: 6, uptimeMs: 7, hwOk: 0x3f, wifiRssi: -60,
      rtu: { rx: 8, tx: 9, err: 10 }, tcp: { clients: 2, req: 11, err: 12 }, can: { state: 3, rx: 13, tx: 14, err: 15 }, poll: [{ ok: 16, err: 17, lastExc: 255 }] };
    expect(decodeDiag(encodeDiag(d))).toEqual(d);
  });
  it('device configuration downloads as kind 2; invalid JSON is rejected', async () => {
    const dev = new SimDevice();
    const c = new PlcClient(dev.transport());
    const r = buildProject(demoProject());
    await c.download(0, r.image!, 2);
    await c.download(2, r.config!, 0);
    expect(dev.config!.build_hash).toBe(r.configDoc!.build_hash);
    expect(new TextDecoder().decode((await c.upload(2))!)).toBe(new TextDecoder().decode(r.config!));
    await expect(c.download(2, new TextEncoder().encode('{bad'), 0)).rejects.toMatchObject({ status: STATUS.BAD_IMAGE } as Partial<ProtocolError>);
    expect(await c.logRead()).toMatch(/config rejected/);
    const d = await c.diag();
    expect(d.hwOk & 1).toBe(1);
    expect(d.poll.length).toBe(0);
  });
});

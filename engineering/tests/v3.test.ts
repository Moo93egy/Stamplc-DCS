import { describe, it, expect } from 'vitest';
import { PlcClient, SimDevice, STATUS, ProtocolError, CAP } from '../src/core/protocol';
import { sha256, hmacSha256, toHex } from '../src/core/sha256';

describe('protocol v1.2', () => {
  it('sha256 and hmac known answers', () => {
    expect(toHex(sha256('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(toHex(hmacSha256(new TextEncoder().encode('key'), new TextEncoder().encode('The quick brown fox jumps over the lazy dog'))))
      .toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  });
  it('password, history and firmware update against the simulated device', async () => {
    const dev = new SimDevice();
    const c = new PlcClient(dev.transport());
    const info = await c.hello();
    expect(info.caps & CAP.AUTH).toBeTruthy();
    expect(await c.authenticate(async () => 'x')).toBe('open');
    await c.setPassword('secret');
    dev.reconnect();
    await expect(c.stop()).rejects.toMatchObject({ status: STATUS.NOT_AUTHORIZED });
    await expect(c.authenticate(async () => 'wrong')).rejects.toBeInstanceOf(ProtocolError);
    expect(await c.authenticate(async () => 'secret')).toBe('ok');
    await c.stop();
    await c.addHistory({ version: 1, time: '2026-12-07T12:00:00Z', user: 'moo', comment: 'first', build_hash: 1, project: 'p', mode: 'cold' });
    await c.addHistory({ version: 2, time: '2026-12-07T12:05:00Z', user: 'moo', build_hash: 2, project: 'p', mode: 'online' });
    const h = await c.history();
    expect(h.map((x) => x.version)).toEqual([1, 2]);
    const fw = new Uint8Array(5000).map((_, i) => i & 0xff);
    expect(await c.updateFirmware(fw, true)).toBe(3);
    expect(dev.firmware?.length).toBe(5000);
    await c.setPassword(null);
    dev.reconnect();
    await c.stop();
  });
});

import { compareProjects, diffLines } from '../src/core/compare';
import { demoProject } from '../src/core/examples/demo';
describe('online/offline compare', () => {
  it('finds changed POUs, tags and objects', () => {
    const plc = demoProject();
    const pc = JSON.parse(JSON.stringify(plc));
    const st = pc.pous.find((p: { lang: string }) => p.lang === 'ST');
    st.st += '\n(* changed *)';
    pc.tags[0].modbus = 'HR 99';
    pc.tags.push({ name: 'NewTag', type: 'INT' });
    pc.objects = [{ name: 'M1', type: 'DCS_MOTOR', hr: 1000 }];
    const d = compareProjects(pc, plc);
    expect(d.find((x) => x.name === st.name)?.change).toBe('changed');
    expect(d.find((x) => x.name === 'NewTag')?.change).toBe('added');
    expect(d.find((x) => x.name === pc.tags[0].name)?.detail).toMatch(/modbus/);
    expect(d.find((x) => x.name === 'M1')?.change).toBe('added');
    expect(compareProjects(plc, plc)).toEqual([]);
  });
  it('diffs lines', () => {
    const d = diffLines('a\nb\nc', 'a\nx\nc');
    expect(d.map((x) => x.op).join('')).toBe('=-+=');
  });
});

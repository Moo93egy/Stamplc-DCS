import { describe, it, expect } from 'vitest';
import { encodeFrame, FrameDecoder, crc16, PlcClient, SimDevice } from '../src/core/protocol';
import { buildProject } from '../src/core/project';
import { demoProject } from '../src/core/examples/demo';

describe('protocol', () => {
  it('crc16 CCITT-FALSE check value', () => {
    expect(crc16(new TextEncoder().encode('123456789'))).toBe(0x29b1);
  });
  it('frames round-trip and resync after garbage', () => {
    const f = encodeFrame({ seq: 7, cmd: 0x30, payload: Uint8Array.from([1, 2, 3]) });
    const bad = f.slice(); bad[7] ^= 0xff;
    const d = new FrameDecoder();
    const out = d.push(Uint8Array.from([0x00, 0xa5, 0x11, ...bad, 0x42, ...f.slice(0, 5)]));
    expect(out.length).toBe(0);
    const out2 = d.push(f.slice(5));
    expect(out2).toEqual([{ seq: 7, cmd: 0x30, payload: Uint8Array.from([1, 2, 3]) }]);
  });
  it('client downloads, runs, monitors and forces on the simulated device', async () => {
    const dev = new SimDevice();
    const c = new PlcClient(dev.transport());
    const info = await c.hello();
    expect(info.protoVer).toBe(1);
    expect((await c.status()).state).toBe('NO_PROGRAM');
    const r = buildProject(demoProject());
    expect(r.ok).toBe(true);
    const res = await c.download(0, r.image!, 2);
    expect(res).toBe(2);
    const st = await c.status();
    expect(st.state).toBe('RUNNING');
    expect(st.tasks.length).toBe(2);
    // online change with identical layout keeps data
    expect(await c.download(0, r.image!, 1)).toBe(1);
    // force DI1 (address 0, bit 0) and read it back after a cycle
    await c.setForces([{ addr: 0, mask: 1, value: 1 }]);
    dev.vm.poll();
    const mem = await c.readMulti([{ addr: 0, len: 1 }]);
    expect(mem[0] & 1).toBe(1);
    expect(await c.listForces()).toEqual([{ addr: 0, mask: 1, value: 1 }]);
    await c.clearForces();
    // archive upload round-trip
    const archive = new TextEncoder().encode(JSON.stringify(demoProject()));
    await c.download(1, archive, 0);
    const back = await c.upload(1);
    expect(new TextDecoder().decode(back!)).toBe(JSON.stringify(demoProject()));
    await c.stop();
    expect((await c.status()).state).toBe('STOPPED');
  });
});

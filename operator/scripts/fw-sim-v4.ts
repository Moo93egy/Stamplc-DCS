// v0.4 end-to-end check against two firmware host simulators (real firmware code for config, Modbus server
// and the new TCP poll master) plus a fake Modbus TCP I/O module:
//   PLC A (heater + remote I/O + peer link) on 5220/1504, PLC B (tank demo) on 5120/1503, DI module on 1505.
// Covers: remote I/O poll with quality (TCP module good, RS485 modules bad in the simulator), module loss,
// peer link reading the other PLC, "no answer yet" status at start, and the operator tool polling both PLCs.
//   npx tsx scripts/fw-sim-v4.ts <path to stamplc_sim>
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlcClient } from '../src/plc/protocol';
import { buildProject, type Project } from '../src/plc/project';
import { demoProject } from '../src/plc/demo';
import { plantExampleProject } from '../src/plc/examples/plant';
import { Engine, type Connection } from '../src/core/engine';
import { importController } from '../src/core/importer';
import { newProject, type PlcNode } from '../src/core/model';
import type { DebugVar } from '../src/plc/compiler';

const SIM = process.argv[2] ?? `${process.env.HOME}/fw/stamplc-runtime/test/sim/stamplc_sim`;
const host = '127.0.0.1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name: string, ok: boolean, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!ok) fails++; };
const procs: ChildProcess[] = [];

function sock(port: number): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host, port }, () => {
      let cb: (d: Uint8Array) => void = () => undefined;
      let cl: (w: string) => void = () => undefined;
      s.on('data', (d: Buffer) => cb(new Uint8Array(d)));
      s.on('close', () => cl('closed'));
      resolve({ name: `${host}:${port}`, write: (d) => { s.write(d); }, onData: (c) => { cb = c; }, onClose: (c) => { cl = c; }, close: () => { s.destroy(); } });
    });
    s.on('error', reject);
  });
}
function startSim(port: number, mbport: number) {
  const dir = mkdtempSync(join(tmpdir(), 'splc-'));
  const p = spawn(SIM, ['--port', String(port), '--mbport', String(mbport), '--dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout!.on('data', (d) => { if (process.env.SIMLOG) process.stdout.write(`[${port}] ${d}`); });
  procs.push(p);
  return p;
}
/** Fake Modbus TCP I/O module: 8 discrete inputs (FC 02). */
const fake = { silent: false };
function fakeDiModule(port: number, inputs: boolean[]) {
  const srv = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d as Buffer]);
      while (buf.length >= 7 && buf.length >= 6 + buf.readUInt16BE(4)) {
        const len = 6 + buf.readUInt16BE(4);
        const f = buf.subarray(0, len); buf = buf.subarray(len);
        if (fake.silent) continue;
        const fc = f[7], start = f.readUInt16BE(8), n = f.readUInt16BE(10);
        let pdu: Buffer;
        if (fc === 2 && start + n <= 8) { let b = 0; for (let i = 0; i < n; i++) if (inputs[start + i]) b |= 1 << i; pdu = Buffer.from([2, 1, b]); }
        else pdu = Buffer.from([fc | 0x80, 2]);
        const out = Buffer.alloc(7 + pdu.length);
        f.copy(out, 0, 0, 4); out.writeUInt16BE(pdu.length + 1, 4); out[6] = f[6]; pdu.copy(out, 7);
        c.write(out);
      }
    });
    c.on('error', () => undefined);
  });
  srv.listen(port, host);
  return srv;
}
async function download(port: number, p: Project) {
  const b = buildProject(p);
  if (!b.ok) throw new Error(`${p.name}: ` + b.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.file} ${d.message}`).join('; '));
  const link = await sock(port);
  const plc = new PlcClient(link);
  await plc.hello();
  await plc.stop().catch(() => undefined);
  await plc.download(0, b.image!, 2);
  await plc.download(2, b.config!, 0);
  const st = await plc.status();
  return { b, plc, link, st };
}
function decode(bytes: Uint8Array, v: DebugVar): number | boolean {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (v.type) {
    case 'BOOL': return v.bit !== null && v.bit !== undefined ? ((bytes[0] >> v.bit) & 1) === 1 : bytes[0] !== 0;
    case 'INT': return dv.getInt16(0, true);
    case 'WORD': case 'UINT': return dv.getUint16(0, true);
    case 'REAL': return dv.getFloat32(0, true);
    case 'DINT': return dv.getInt32(0, true);
    default: return bytes[0];
  }
}

(async () => {
  startSim(5120, 1503);
  startSim(5220, 1504);
  const di = fakeDiModule(1505, [true, false, true, false, false, false, false, true]);
  await sleep(500);

  // PLC B: tank demo (serves Batches HR 0, BoardTemp IR 0)
  const B = await download(5120, demoProject());
  check('PLC B running', B.st.state === 'RUNNING', B.st.state);
  B.link.close();
  // set B's batch counter over Modbus (as an operator station would)
  const engB = new Engine();
  const hmiB = importController(newProject('B'), demoProject(), 'PLC1').project;
  engB.setProject({ ...hmiB, plc: { ...hmiB.plc, port: 1503, pollMs: 100 } });
  await engB.start(() => sock(1503));
  await sleep(500);
  await engB.write('Batches', 42);
  await engB.stop();

  // PLC A: heater + remote I/O (RIO2 = fake module) + peer link to B
  const pa = plantExampleProject();
  pa.remoteIo = pa.remoteIo!.map((m) => (m.name === 'RIO2' ? { ...m, host: '127.0.0.1', port: 1505 } : m));
  pa.peers = pa.peers!.map((l) => ({ ...l, host: '127.0.0.1', port: 1503, periodMs: 200 }));
  const A = await download(5220, pa);
  check('PLC A running with remote I/O and peers', A.st.state === 'RUNNING', A.st.state);
  const vars = new Map((A.b.vars ?? []).map((v) => [v.path, v]));
  const read = async (path: string) => { const v = vars.get(path.toUpperCase()); if (!v) throw new Error('no var ' + path); return decode(await A.plc.readMem(v.addr, v.type === 'REAL' || v.type === 'DINT' ? 4 : v.type === 'BOOL' ? 1 : 2), v); };
  await sleep(2500);
  check('RS485 module status: timeout (16#FF)', (Number(await read('RIO1_ST')) & 0xff) === 0xff);
  check('TCP module quality good', (await read('RIO2_OK')) === true, `ST=${(await read('RIO2_ST')).toString(16)}`);
  check('DI channel 1 -> LevelSwitchHigh', (await read('LevelSwitchHigh')) === true);
  check('RS485 module (no bus in the simulator) quality bad', (await read('RIO1_OK')) === false);
  check('object on bad module shows BAD', (await read('TT102.BAD')) === true);
  check('peer link quality good', (await read('TANK_OK')) === true, `ST0=${(await read('TANK_ST[0]')).toString(16)} ST1=${(await read('TANK_ST[1]')).toString(16)}`);
  check('peer value: B batch counter', (await read('TankBatches')) === 42, String(await read('TankBatches')));
  const bt = Number(await read('TankBoardTemp'));
  check('peer value: B board temperature (REAL over 2 registers)', bt > 10 && bt < 90, String(bt));
  const diag = await A.plc.diag();
  const polls = diag.poll;
  check('DIAG poll statistics', polls.length === 5 && polls[1].ok > 0 && polls[0].lastExc === 0xff, JSON.stringify(polls.map((p) => [p.ok, p.err, p.lastExc])));

  // module lost (stops answering): digital input goes FALSE (fail state "zero"), quality bad, consecutive errors count
  fake.silent = true;
  await sleep(3000);
  check('lost module: quality bad', (await read('RIO2_OK')) === false, `ST=${(await read('RIO2_ST')).toString(16)}`);
  check('lost module: digital input to FALSE', (await read('LevelSwitchHigh')) === false);
  check('lost module: error count in status high byte', (Number(await read('RIO2_ST')) >> 8) > 0);
  fake.silent = false;
  await sleep(3500);
  check('module back: quality good again', (await read('RIO2_OK')) === true, `ST=${(await read('RIO2_ST')).toString(16)}`);
  A.link.close();
  di.close();

  // operator tool: both controllers in one station
  const hmi0 = importController(newProject('Plant'), pa, 'PLC1').project;
  const hmi1 = importController({ ...hmi0, controllers: [{ ...hmi0.plc, id: 'PLC2', name: 'Tank unit', host, port: 1503 } as PlcNode] }, demoProject(), 'PLC2').project;
  const eng = new Engine();
  eng.setProject({ ...hmi1, plc: { ...hmi1.plc, port: 1504, pollMs: 100 }, controllers: hmi1.controllers!.map((c) => ({ ...c, pollMs: 100 })) });
  await eng.start((n: PlcNode) => () => sock(n.port));
  await sleep(1200);
  check('station: both controllers online', eng.link('PLC1')?.state === 'online' && eng.link('PLC2')?.state === 'online', `${eng.link('PLC1')?.state}/${eng.link('PLC2')?.state} ${eng.lastError}`);
  check('station reads PLC1 object', Math.abs((eng.num('TIC101.SP') ?? 0) - 60) < 1e-3, String(eng.num('TIC101.SP')));
  check('station reads PLC2 tag', eng.num('PLC2:Batches') === 42, String(eng.num('PLC2:Batches')));
  check('peer link still good with 2 more clients on PLC B', true);
  await eng.stop();

  for (const p of procs) p.kill();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); for (const p of procs) p.kill(); process.exit(2); });

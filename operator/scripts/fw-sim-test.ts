// End-to-end check against the firmware's host simulator (real firmware Modbus server):
//   stamplc_sim --port 5020 --mbport 1502 &  then  npx tsx scripts/fw-sim-test.ts [host] [mbport]
import net from 'node:net';
import { PlcClient } from '../src/plc/protocol';
import { buildProject } from '../src/plc/project';
import { demoHmi } from '../src/core/demo';
import { Engine, type Connection } from '../src/core/engine';

const host = process.argv[2] ?? '127.0.0.1';
const mbport = Number(process.argv[3] ?? 1502);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function sock(port: number): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host, port }, () => {
      let cb: (d: Uint8Array) => void = () => undefined;
      let cl: (w: string) => void = () => undefined;
      s.on('data', (d: Buffer) => cb(new Uint8Array(d)));
      s.on('close', () => cl('closed'));
      resolve({ name: `${host}:${port}`, write: (d) => { s.write(d); }, onData: (c) => { cb = c; }, onClose: (c) => { cl = c; }, close: () => s.destroy() });
    });
    s.on('error', reject);
  });
}
let fails = 0;
const check = (name: string, ok: boolean, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!ok) fails++; };

(async () => {
  const hmi = demoHmi();
  const b = buildProject(hmi.plcProject!);
  if (!b.ok) throw new Error('build failed');
  const link = await sock(5020);
  const plc = new PlcClient(link);
  const info = await plc.hello();
  console.log('device', info.deviceName, info.fwVersion);
  await plc.stop().catch(() => undefined);
  await plc.download(0, b.image!, 2);
  await plc.download(2, b.config!, 0);
  await plc.download(1, new TextEncoder().encode(JSON.stringify(hmi.plcProject)), 0);
  const st = await plc.status();
  check('program running', st.state === 'RUNNING', st.state);
  const arch = await plc.upload(1);
  check('project archive readable from PLC', !!arch && JSON.parse(new TextDecoder().decode(arch!)).name === hmi.plcProject!.name);
  link.close();

  const eng = new Engine();
  eng.setProject({ ...hmi, plc: { ...hmi.plc, pollMs: 100, port: mbport } });
  await eng.start(() => sock(mbport));
  await sleep(600);
  check('online', eng.state === 'online', eng.lastError);
  check('FillSP init 85', Math.abs((eng.num('FillSP') ?? 0) - 85) < 1e-4, String(eng.num('FillSP')));
  check('SettleTime TIME 3000', eng.num('SettleTime') === 3000, String(eng.num('SettleTime')));
  check('AutoMode retain init TRUE', eng.bool('AutoMode') === true);
  check('all reachable tags good', eng.project.tags.filter((t) => t.table).every((t) => eng.get(t.name).q === 'good'), eng.project.tags.filter((t) => t.table && eng.get(t.name).q !== 'good').map((t) => `${t.name}:${eng.get(t.name).err}`).join(','));
  await eng.write('FillSP', 30.5);
  await eng.write('Batches', 41);
  await eng.write('CmdStart', true);
  await sleep(800);
  check('REAL write', Math.abs((eng.num('FillSP') ?? 0) - 30.5) < 1e-4, String(eng.num('FillSP')));
  check('DINT write', eng.num('Batches') === 41, String(eng.num('Batches')));
  check('start command -> Running', eng.bool('Running') === true);
  check('pulse command reset by PLC', eng.bool('CmdStart') === false);
  check('filling', eng.bool('FillValve') === true && (eng.num('Step') === 1));
  await sleep(6000);
  check('level rose to set point, settling/draining', (eng.num('Level') ?? 0) > 25 && (eng.num('Step') ?? 0) >= 2, `level ${eng.num('Level')?.toFixed(1)} step ${eng.num('Step')}`);
  let err = '';
  try { await eng.write('Level', 1); } catch (e) { err = String(e); }
  check('read-only tag refused locally', /read-only/.test(err));
  // raw write to a read-only register must answer exception 02 from the firmware
  const raw = eng.client!;
  let exc = '';
  try { await raw.writeRegs(20, [0, 0]); } catch (e) { exc = String(e); }
  check('firmware answers exception 2 for read-only/unmapped write', /exception 2/.test(exc), exc);
  await eng.write('CmdStop', true);
  await sleep(500);
  check('stop command', eng.bool('Running') === false);
  console.log(`stats`, eng.client?.stats, 'cycle', eng.cycleMs, 'ms');
  await eng.stop();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });

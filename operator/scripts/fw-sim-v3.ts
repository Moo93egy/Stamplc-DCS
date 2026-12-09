// v0.3 end-to-end check against the firmware host simulator (real firmware protocol + Modbus server):
//   stamplc_sim --port 5020 --mbport 1502 --dir /tmp/simst &   then   npx tsx scripts/fw-sim-v3.ts
// Covers: caps, download password (challenge/response), download history, compact Modbus map (> 128 entries),
// process objects operated over Modbus TCP, station heartbeat into DCS_COMMWD.
import net from 'node:net';
import { PlcClient, CAP, STATUS } from '../src/plc/protocol';
import { buildProject } from '../src/plc/project';
import { assignObjectRegisters } from '../src/plc/objects';
import { demoObjectsHmi } from '../src/core/demo-objects';
import { tagsFromProject } from '../src/core/importer';
import { Engine, type Connection } from '../src/core/engine';

const host = '127.0.0.1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
let fails = 0;
const check = (name: string, ok: boolean, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!ok) fails++; };

(async () => {
  const hmi = demoObjectsHmi();
  // three more measurements push the Modbus map over 128 entries, so the IDE emits the compact "mapc" form
  const plcProject = { ...hmi.plcProject!, objects: assignObjectRegisters([...(hmi.plcProject!.objects ?? []), ...['TT102', 'TT103', 'TT104'].map((n) => ({ name: n, type: 'DCS_AI' }))]) };
  plcProject.pous = plcProject.pous.map((p) => ({ ...p, st: p.st + '\nTT102(RAW := 12.5); TT103(RAW := 50.0); TT104(RAW := 99.0);' }));
  const b = buildProject(plcProject);
  if (!b.ok) throw new Error('build failed: ' + b.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message).join('; '));
  const doc = JSON.parse(new TextDecoder().decode(b.config!));
  check('config uses compact map', typeof doc.mapc === 'string' && !doc.map, `${doc.mapc?.split(',').length} entries`);

  let link = await sock(5020);
  let plc = new PlcClient(link);
  const info = await plc.hello();
  console.log('device', info.deviceName, info.fwVersion, 'caps', info.caps);
  check('caps AUTH+HISTORY+MAPC', ((info.caps ?? 0) & (CAP.AUTH | CAP.HISTORY | CAP.MAPC)) === (CAP.AUTH | CAP.HISTORY | CAP.MAPC));
  check('no password: open', (await plc.authenticate(async () => null)) === 'open');
  await plc.setPassword('s3cret');
  link.close();

  link = await sock(5020); plc = new PlcClient(link); await plc.hello();
  let refused = false;
  try { await plc.stop(); } catch (e) { refused = /authori/i.test(String(e)) || (e as { status?: number }).status === STATUS.NOT_AUTHORIZED; console.log('  stop without login:', String(e)); }
  check('STOP refused without password', refused);
  check('wrong password refused', (await plc.authenticate(async () => 'nope').catch(() => 'refused')) === 'refused');
  link.close();
  link = await sock(5020); plc = new PlcClient(link); await plc.hello();
  check('right password accepted', (await plc.authenticate(async () => 's3cret')) === 'ok');
  await plc.stop().catch(() => undefined);
  await plc.download(0, b.image!, 2);
  await plc.download(2, b.config!, 0);
  await plc.download(1, new TextEncoder().encode(JSON.stringify(plcProject)), 0);
  await plc.addHistory({ time: new Date().toISOString(), user: 'e2e', station: 'ci', comment: 'v0.3 e2e', buildHash: 'x', layoutHash: 'y' } as never);
  const hist = await plc.history();
  check('download history recorded', hist.some((h) => (h as { comment?: string }).comment === 'v0.3 e2e'), `${hist.length} records`);
  const st = await plc.status();
  check('program running', st.state === 'RUNNING', st.state);
  await plc.setPassword(null);   // leave the simulator open again
  link.close();

  const imp = tagsFromProject(plcProject);
  const eng = new Engine();
  eng.setProject({ ...hmi, tags: imp.tags, objects: imp.objects, plc: { ...hmi.plc, port: 1502, pollMs: 100, heartbeatS: 1 } });
  await eng.start(() => sock(1502));
  await sleep(1500);
  check('online', eng.state === 'online', eng.lastError);
  const bad = eng.project.tags.filter((t) => t.table && eng.get(t.name).q !== 'good');
  check('all object members readable', !bad.length, bad.slice(0, 5).map((t) => `${t.name}:${eng.get(t.name).err}`).join(', '));
  check('TT104 (beyond 128 map entries) reads 99', Math.abs((eng.num('TT104.PV') ?? 0) - 99) < 0.01, String(eng.num('TT104.PV')));
  check('TIC101.SP init 60', Math.abs((eng.num('TIC101.SP') ?? 0) - 60) < 1e-4);
  await eng.write('P101.CMD_STOP', true);
  await sleep(600);
  check('motor STOP command -> MAN, OUT off, command reset by FB', eng.bool('P101.MAN') === true && eng.bool('P101.OUT') === false && eng.bool('P101.CMD_STOP') === false);
  await eng.write('P101.CMD_AUTO', true);
  await eng.write('TIC101.KP', 2.75);
  await eng.write('IS101.BYP', 4);
  await sleep(600);
  check('motor back to AUTO', eng.bool('P101.MAN') === false);
  check('REAL parameter write', Math.abs((eng.num('TIC101.KP') ?? 0) - 2.75) < 1e-5);
  check('WORD bypass mask write', eng.num('IS101.BYP') === 4);
  check('heartbeat -> WD1.OK', eng.bool('WD1.OK') === true, eng.hbError);
  await eng.stop();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });

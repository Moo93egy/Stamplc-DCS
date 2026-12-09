// Sequence of events against the firmware host simulator (0.5): run test/sim/stamplc_sim --mbport 1502 first.
import net from 'node:net';
import { PlcClient } from '../src/plc/protocol';
import { buildProject } from '../src/plc/project';
import { demoHmi } from '../src/core/demo';
import { Engine, type Connection } from '../src/core/engine';

const host = '127.0.0.1', mbport = Number(process.argv[2] ?? 1502);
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
  const p = { ...hmi.plcProject! };
  p.pous = [...p.pous, { id: 'soe', name: 'SoeTest', kind: 'PROGRAM', lang: 'ST', vars: "VAR n : INT; s : STRING := 'ab'; END_VAR",
    st: "IF n = 3 THEN SOE_LOG(7, LEN(CONCAT(s, 'cde'))); END_IF;\nIF n < 10 THEN n := n + 1; END_IF;" } as never];
  p.tasks = p.tasks.map((t, i) => (i === 0 ? { ...t, programs: [...t.programs, 'SoeTest'] } : t));
  const b = buildProject(p);
  if (!b.ok) throw new Error('build failed: ' + JSON.stringify(b.diagnostics.slice(0, 3)));
  const link = await sock(5020);
  const plc = new PlcClient(link);
  const info = await plc.hello();
  console.log('device', info.deviceName, info.fwVersion, 'caps', info.caps.toString(16), 'maxCode', info.maxCode, 'maxData', info.maxData);
  check('caps SOE + STRING', (info.caps & 0x300) === 0x300);
  await plc.stop().catch(() => undefined);
  await plc.download(0, b.image!, 2);
  await plc.download(2, b.config!, 0);
  link.close();

  const eng = new Engine();
  eng.setProject({ ...hmi, plc: { ...hmi.plc, pollMs: 100, port: mbport }, soeTexts: { 7: 'String length {v}' } });
  await eng.start(() => sock(mbport));
  await sleep(1800);
  const texts = eng.soe.map((r) => r.text);
  console.log(eng.soe.slice(-8).map((r) => `${r.seq} ${new Date(r.t).toISOString()} ${r.text}`).join('\n'));
  check('SOE supported', eng.main?.soe.supported === true);
  check('download event', texts.some((t) => t.startsWith('Download:')));
  check('state RUN event', texts.includes('PLC state RUN'));
  check('program event with STRING length 5', texts.includes('String length 5'));
  check('PLC time stamps', eng.soe.every((r) => r.t > 1.7e12));
  await eng.stop();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });

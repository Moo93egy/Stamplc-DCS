// Two partner stations on localhost exchange alarm actions; a station with the wrong key is ignored.
const { StationSync } = require('../electron/sync.cjs');
(async () => {
  const gotA = [], gotB = [], gotC = [];
  const a = new StationSync({ port: 45301, partners: ['127.0.0.1:45302', '127.0.0.1:45303'], key: 'k1', station: 'OS1', project: 'Heater' }, (m) => gotA.push(m));
  const b = new StationSync({ port: 45302, partners: ['127.0.0.1:45301'], key: 'k1', station: 'OS2', project: 'Heater' }, (m) => gotB.push(m));
  const c = new StationSync({ port: 45303, partners: ['127.0.0.1:45301'], key: 'WRONG', station: 'X', project: 'Heater' }, (m) => gotC.push(m));
  await a.start(); await b.start(); await c.start();
  await new Promise((r) => setTimeout(r, 300));
  a.send({ type: 'action', action: { op: 'ack', id: 'obj:TIC101.ALM_HH', user: 'anna', t: Date.now() } });
  b.send({ type: 'note', note: { t: Date.now(), user: 'ben', shift: 'Morning', text: 'Pump P101 noisy' } });
  c.send({ type: 'action', action: { op: 'ack', user: 'evil', t: Date.now() } });
  await new Promise((r) => setTimeout(r, 400));
  let fail = 0;
  const ck = (c, m) => { if (!c) { fail++; console.log('FAIL', m); } };
  ck(gotB.some((m) => m.type === 'action' && m.action.id === 'obj:TIC101.ALM_HH' && m.station === 'OS1'), 'B got ack from A');
  ck(gotA.some((m) => m.type === 'note' && m.note.text === 'Pump P101 noisy'), 'A got note from B');
  ck(!gotA.some((m) => m.station === 'X'), 'A ignored wrong key');
  ck(gotC.length === 0, 'C (wrong key) got nothing');
  ck(gotA.some((m) => m.type === 'state-request') && gotB.some((m) => m.type === 'state-request'), 'state requested on hello');
  ck(a.status().some((p) => p.station === 'OS2' && p.ok), 'A sees OS2');
  a.stop(); b.stop(); c.stop();
  console.log(`sync: ${fail ? 'FAILED' : 'all checks passed'}`);
  process.exit(fail ? 1 : 0);
})();

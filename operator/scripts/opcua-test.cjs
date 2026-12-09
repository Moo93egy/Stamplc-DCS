// Checks the station's OPC UA server with a node-opcua client: browse, read with quality, write through the runtime.
const opcua = require('node-opcua');
const { StationOpcUa } = require('../electron/opcua.cjs');
(async () => {
  const writes = [];
  const srv = new StationOpcUa({ port: 48401, allowWrite: true, anonymous: true }, async (name, v) => { if (name === 'RO_FAIL') throw new Error('x'); writes.push([name, v]); });
  const model = {
    controllers: [{ id: 'PLC1', name: 'Heater', host: '127.0.0.1', port: 502 }, { id: 'PLC2', name: 'Pumps', host: '10.0.0.2', port: 502 }],
    objects: [{ name: 'TIC101', type: 'DCS_PID', plc: 'PLC1' }, { name: 'PLC2:P201', type: 'DCS_MOTOR', plc: 'PLC2' }],
    tags: [
      { name: 'TIC101.PV', type: 'REAL', obj: 'TIC101', member: 'PV', plc: 'PLC1', unit: '°C' },
      { name: 'TIC101.SP', type: 'REAL', obj: 'TIC101', member: 'SP', plc: 'PLC1', writable: true },
      { name: 'HEATER_ON', type: 'BOOL', plc: 'PLC1' },
      { name: 'PLC2:P201.CMD_START', type: 'BOOL', obj: 'PLC2:P201', member: 'CMD_START', plc: 'PLC2', writable: true },
      { name: 'PLC2:FLOW', type: 'INT', plc: 'PLC2' },
    ],
  };
  const ep = await srv.start(model);
  srv.update({ 'TIC101.PV': [71.5, 'good', Date.now()], 'TIC101.SP': [75, 'good', Date.now()], HEATER_ON: [true, 'good', Date.now()], 'PLC2:FLOW': [12, 'bad', Date.now()] });
  const client = opcua.OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 1 } });
  await client.connect(ep.replace(/opc\.tcp:\/\/[^:/]+/, 'opc.tcp://127.0.0.1'));
  const s = await client.createSession();
  let ok = 0, fail = 0;
  const check = (c, m) => { if (c) ok++; else { fail++; console.log('FAIL', m); } };
  const br = await s.browse('ns=1;s=TIC101.PV');
  const pv = await s.read({ nodeId: 'ns=1;s=TIC101.PV', attributeId: opcua.AttributeIds.Value });
  check(Math.abs(pv.value.value - 71.5) < 1e-3 && pv.statusCode.isGood(), `PV ${pv.value.value} ${pv.statusCode}`);
  const flow = await s.read({ nodeId: 'ns=1;s=PLC2:FLOW', attributeId: opcua.AttributeIds.Value });
  check(flow.statusCode.name === 'BadCommunicationError', `bad quality ${flow.statusCode}`);
  const hb = await s.read({ nodeId: 'ns=1;s=HEATER_ON', attributeId: opcua.AttributeIds.Value });
  check(hb.value.value === true, 'bool');
  const w1 = await s.write({ nodeId: 'ns=1;s=TIC101.SP', attributeId: opcua.AttributeIds.Value, value: { value: { dataType: opcua.DataType.Float, value: 80 } } });
  check(w1.isGood() && writes.some(([n, v]) => n === 'TIC101.SP' && v === 80), `write SP ${w1}`);
  const w2 = await s.write({ nodeId: 'ns=1;s=TIC101.PV', attributeId: opcua.AttributeIds.Value, value: { value: { dataType: opcua.DataType.Float, value: 1 } } });
  check(!w2.isGood(), `read-only PV refused ${w2}`);
  const w3 = await s.write({ nodeId: 'ns=1;s=PLC2:P201.CMD_START', attributeId: opcua.AttributeIds.Value, value: { value: { dataType: opcua.DataType.Boolean, value: true } } });
  check(w3.isGood() && writes.some(([n]) => n === 'PLC2:P201.CMD_START'), `write cmd ${w3}`);
  // browse path StamPLC/PLC2/P201/CMD_START
  const objs = await s.browse('ns=0;i=85');
  const st = objs.references.find((r) => r.browseName.name === 'StamPLC');
  check(!!st, 'StamPLC folder');
  const plcs = await s.browse(st.nodeId);
  const names = plcs.references.map((r) => r.browseName.name);
  check(names.includes('PLC1') && names.includes('PLC2'), `controllers ${names}`);
  const p2 = await s.browse(plcs.references.find((r) => r.browseName.name === 'PLC2').nodeId);
  check(p2.references.some((r) => r.browseName.name === 'P201') && p2.references.some((r) => r.browseName.name === 'FLOW'), `PLC2 children ${p2.references.map((r) => r.browseName.name)}`);
  // subscription sees a change
  const sub = await s.createSubscription2({ requestedPublishingInterval: 200, publishingEnabled: true });
  const mi = await sub.monitor({ nodeId: 'ns=1;s=TIC101.PV', attributeId: opcua.AttributeIds.Value }, { samplingInterval: 250, queueSize: 5 }, opcua.TimestampsToReturn.Both);
  const seen = [];
  mi.on('changed', (dv) => seen.push(dv.value.value));
  await new Promise((r) => setTimeout(r, 600));
  srv.update({ 'TIC101.PV': [72.25, 'good', Date.now()] });
  await new Promise((r) => setTimeout(r, 1200));
  check(seen.some((v) => Math.abs(v - 72.25) < 1e-3), `subscription ${seen}`);
  await sub.terminate();
  await s.close(); await client.disconnect(); await srv.stop();
  console.log(`opcua: ${ok} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

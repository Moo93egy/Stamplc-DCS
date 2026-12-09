// OPC UA server of the operator station (node-opcua). Runs in the Electron main process, not on the PLC
// (the ESP32 has too little RAM for a server). Publishes every HMI tag under Objects/StamPLC:
//   StamPLC/<controller>/<tag>               plain tags
//   StamPLC/<controller>/<object>/<member>   process object members (DCS_MOTOR ...)
// Values come from the station's runtime (one Modbus TCP link per PLC); writes go back through the
// runtime, so they need the same "write" tick in the engineering project and land in the audit trail.
'use strict';
const opcua = require('node-opcua');

const TYPE = {
  BOOL: opcua.DataType.Boolean, SINT: opcua.DataType.SByte, USINT: opcua.DataType.Byte, BYTE: opcua.DataType.Byte,
  INT: opcua.DataType.Int16, UINT: opcua.DataType.UInt16, WORD: opcua.DataType.UInt16,
  DINT: opcua.DataType.Int32, UDINT: opcua.DataType.UInt32, DWORD: opcua.DataType.UInt32, TIME: opcua.DataType.Int32,
  LINT: opcua.DataType.Int64, ULINT: opcua.DataType.UInt64, LWORD: opcua.DataType.UInt64,
  REAL: opcua.DataType.Float, LREAL: opcua.DataType.Double,
};
const dataType = (t) => TYPE[String(t).toUpperCase()] ?? opcua.DataType.Double;

class StationOpcUa {
  /**
   * @param {{ port: number, allowWrite: boolean, anonymous: boolean, users?: {name:string,check:(pw:string)=>boolean}[] }} opts
   * @param {(name: string, value: unknown) => Promise<void>} writer  writes through the runtime
   */
  constructor(opts, writer) {
    this.opts = opts;
    this.writer = writer;
    this.vars = new Map();     // TAG NAME (upper) -> { node, type, value, q, t }
    this.server = null;
  }

  async start(model) {
    await this.stop();
    const o = this.opts;
    const userManager = o.users && o.users.length ? { isValidUser: (u, p) => o.users.some((x) => x.name.toLowerCase() === String(u).toLowerCase() && x.check(p)) } : undefined;
    this.server = new opcua.OPCUAServer({
      port: o.port || 4840,
      resourcePath: '/StamPLC',
      buildInfo: { productName: 'StamPLC Operator OPC UA gateway', buildNumber: '0.5.0', buildDate: new Date() },
      serverInfo: { applicationName: { text: 'StamPLC Operator', locale: 'en' } },
      allowAnonymous: o.anonymous !== false,
      userManager,
      securityModes: [opcua.MessageSecurityMode.None],
      securityPolicies: [opcua.SecurityPolicy.None],
      maxConnectionsPerEndpoint: 10,
    });
    await this.server.initialize();
    this.build(model);
    await this.server.start();
    return this.endpoint();
  }

  endpoint() { return this.server ? this.server.getEndpointUrl() : ''; }
  sessions() { try { return this.server ? this.server.currentSessionCount : 0; } catch { return 0; } }

  build(model) {
    const ns = this.server.engine.addressSpace.getOwnNamespace();
    const root = ns.addFolder(this.server.engine.addressSpace.rootFolder.objects, { browseName: 'StamPLC' });
    const plcFolder = new Map();
    for (const c of model.controllers) {
      plcFolder.set(c.id, ns.addFolder(root, { browseName: c.id, displayName: `${c.name} (${c.id})`, description: `${c.host}:${c.port}` }));
    }
    const objFolder = new Map();
    for (const ob of model.objects) {
      const parent = plcFolder.get(ob.plc) || root;
      const local = ob.name.includes(':') ? ob.name.slice(ob.name.indexOf(':') + 1) : ob.name;
      objFolder.set(ob.name.toUpperCase(), ns.addObject({ organizedBy: parent, browseName: local, description: `${ob.type}${ob.comment ? ': ' + ob.comment : ''}` }));
    }
    for (const t of model.tags) {
      const key = t.name.toUpperCase();
      const type = dataType(t.type);
      const writable = !!(t.writable && o_allow(this.opts));
      let parent = plcFolder.get(t.plc) || root;
      let browse = t.name.includes(':') ? t.name.slice(t.name.indexOf(':') + 1) : t.name;
      if (t.obj && objFolder.has(t.obj.toUpperCase())) { parent = objFolder.get(t.obj.toUpperCase()); browse = t.member || browse; }
      const entry = { type, value: undefined, q: 'none', t: 0, name: t.name };
      const node = ns.addVariable({
        componentOf: parent,
        browseName: browse,
        nodeId: `s=${t.name}`,
        dataType: type,
        description: [t.comment, t.unit ? `[${t.unit}]` : ''].filter(Boolean).join(' '),
        accessLevel: writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
        userAccessLevel: writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
        minimumSamplingInterval: 250,
        value: {
          timestamped_get: () => new opcua.DataValue({
            value: entry.value === undefined ? undefined : { dataType: type, value: coerce(type, entry.value) },
            statusCode: entry.q === 'good' ? opcua.StatusCodes.Good : entry.q === 'bad' ? opcua.StatusCodes.BadCommunicationError : opcua.StatusCodes.UncertainInitialValue,
            sourceTimestamp: entry.t ? new Date(entry.t) : null,
            serverTimestamp: new Date(),
          }),
          set: writable ? (variant, cb) => {
            this.writer(t.name, variant.value)
              .then(() => cb(null, opcua.StatusCodes.Good))
              .catch(() => cb(null, opcua.StatusCodes.BadNotWritable));
          } : undefined,
        },
      });
      entry.node = node;
      this.vars.set(key, entry);
    }
  }

  /** Live values from the runtime: { NAME: [value, quality, time] } (only the changed ones). */
  update(values) {
    for (const [k, v] of Object.entries(values)) {
      const e = this.vars.get(k.toUpperCase());
      if (!e) continue;
      e.value = v[0]; e.q = v[1]; e.t = v[2];
      // let subscriptions see the change at once
      try { e.node.touchValue && e.node.touchValue(); } catch { /* ignore */ }
    }
  }

  async stop() {
    const s = this.server;
    this.server = null;
    this.vars.clear();
    if (s) await s.shutdown(200).catch(() => undefined);
  }
}

function o_allow(opts) { return !!opts.allowWrite; }
function coerce(type, v) {
  if (type === opcua.DataType.Boolean) return typeof v === 'boolean' ? v : Number(v) !== 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (type === opcua.DataType.Int64 || type === opcua.DataType.UInt64) { const n = Math.trunc(Number(v)); return [Math.floor(n / 4294967296) >>> 0, n >>> 0]; }
  return Number(v);
}

module.exports = { StationOpcUa };

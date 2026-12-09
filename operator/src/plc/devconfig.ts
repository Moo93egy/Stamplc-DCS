// Industrial communication settings and the device configuration document (download kind 2, protocol.md section 4.9).
import type { DebugVar } from './compiler';
import { modbusWidth, parseModbus, Tag } from './tags';

export type Rs485Mode = 'device' | 'off' | 'modbus_rtu_slave' | 'modbus_rtu_master';
export interface PollEntry { via: 'rs485' | 'tcp'; host?: string; port?: number; unit: number; fc: number; start: number; tag: string; periodMs: number; statusTag?: string; swap?: boolean; comment?: string }
export interface CanRx { id: number; ext: boolean; tag: string; statusTag?: string; timeoutMs?: number; comment?: string }
export interface CanTx { id: number; ext: boolean; tag: string; periodMs: number; comment?: string }

export interface CommsSettings {
  net: { dhcp: boolean; ip: string; mask: string; gw: string; hostname: string };
  rs485: { mode: Rs485Mode; baud: number; parity: 'N' | 'E' | 'O'; stop: 1 | 2; unitId: number; timeoutMs: number };
  modbusTcp: { server: boolean; port: number; unitId: number };
  poll: PollEntry[];
  can: { enabled: boolean; bitrate: number; rx: CanRx[]; tx: CanTx[] };
  swapWords?: boolean; // server map: low word first for 32/64-bit values
  // v1.2 (firmware 0.3)
  ntp?: string;                                   // SNTP server; the device sets its clock from it
  failsafe?: Record<string, 'off' | 'on' | 'hold'>; // output address (%QX0.0 ...) -> state on STOP/FAULT
  allowWrite?: string[];                          // Modbus TCP clients that may write (empty = anyone)
  // v1.3 (firmware 0.5)
  mqtt?: MqttSettings;
}

export interface MqttSettings {
  enabled: boolean; host: string; port: number; clientId: string; user: string; password: string;
  baseTopic: string; keepaliveS: number; scanMs: number; publishMs: number; soe: boolean; retain: boolean; bufferKb: number;
}
export const defaultMqtt = (): MqttSettings => ({
  enabled: false, host: '', port: 1883, clientId: '', user: '', password: '', baseTopic: '',
  keepaliveS: 30, scanMs: 500, publishMs: 60000, soe: true, retain: true, bufferKb: 256,
});

export const defaultComms = (): CommsSettings => ({
  net: { dhcp: true, ip: '192.168.1.50', mask: '255.255.255.0', gw: '192.168.1.1', hostname: '' },
  rs485: { mode: 'device', baud: 115200, parity: 'N', stop: 1, unitId: 1, timeoutMs: 200 },
  modbusTcp: { server: true, port: 502, unitId: 1 },
  poll: [],
  can: { enabled: false, bitrate: 250000, rx: [], tx: [] },
});

export const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];
export const CAN_BITRATES = [125000, 250000, 500000, 1000000];
export const FC_LABEL: Record<number, string> = {
  1: '01 Read coils', 2: '02 Read discrete inputs', 3: '03 Read holding registers', 4: '04 Read input registers',
  5: '05 Write single coil', 6: '06 Write single register', 15: '15 Write multiple coils', 16: '16 Write multiple registers',
};
export const LIMITS = { json: 32 * 1024, mqttItems: 128, map: 512, mapClassic: 128, poll: 64, canRx: 32, canTx: 32, tcpHosts: 4 };

const ELEM_BYTES: Record<string, number> = { BOOL: 1, SINT: 1, USINT: 1, BYTE: 1, INT: 2, UINT: 2, WORD: 2, DINT: 4, UDINT: 4, DWORD: 4, REAL: 4, TIME: 4, LINT: 8, ULINT: 8, LWORD: 8, LREAL: 8 };
/** Element type and count of an elementary or ARRAY OF elementary type text, or null. */
export function splitType(type: string): { elem: string; count: number } | null {
  const t = type.trim().toUpperCase();
  const a = /^ARRAY\s*\[\s*(-?\d+)\s*\.\.\s*(-?\d+)\s*\]\s*OF\s+(\w+)$/.exec(t);
  const elem = a ? a[3] : t;
  if (!ELEM_BYTES[elem]) return null;
  return { elem, count: a ? parseInt(a[2]) - parseInt(a[1]) + 1 : 1 };
}
const isIpv4 = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s) && s.split('.').every((x) => +x <= 255);

export interface ConfigProblem { message: string; severity: 'error' | 'warning'; where: string }

/** Build the JSON device configuration for a successful build. */
export function buildDeviceConfig(c: CommsSettings, tags: Tag[], vars: DebugVar[], buildHash: number): { json: string; doc: Record<string, unknown>; problems: ConfigProblem[] } {
  const problems: ConfigProblem[] = [];
  const err = (where: string, message: string) => problems.push({ where, message, severity: 'error' });
  const byPath = new Map(vars.map((v) => [v.path, v]));
  const tagType = new Map(tags.map((t) => [t.name.toUpperCase(), t.type]));
  /** RAM location of a global variable (scalar or the first element of an array). */
  const locate = (name: string, where: string): { addr: number; bit?: number; type: string } | null => {
    const n = name.trim().toUpperCase();
    if (!n) { err(where, 'no variable assigned'); return null; }
    const direct = byPath.get(n);
    const first = direct ?? vars.filter((v) => v.path.startsWith(n + '[')).sort((a, b) => a.addr - b.addr)[0];
    if (!first) { err(where, `${name} is not a global variable of this build`); return null; }
    const type = tagType.get(n) ?? (direct ? direct.type : `ARRAY[0..${vars.filter((v) => v.path.startsWith(n + '[')).length - 1}] OF ${first.type}`);
    return { addr: first.addr, bit: first.bit ?? undefined, type };
  };

  const doc: Record<string, unknown> = { version: 1, build_hash: buildHash };
  if (!c.net.dhcp) {
    for (const k of ['ip', 'mask', 'gw'] as const) if (!isIpv4(c.net[k])) err('Network', `${k} "${c.net[k]}" is not an IPv4 address`);
    doc.net = { dhcp: false, ip: c.net.ip, mask: c.net.mask, gw: c.net.gw, ...(c.net.hostname ? { hostname: c.net.hostname } : {}) };
  } else doc.net = { dhcp: true, ...(c.net.hostname ? { hostname: c.net.hostname } : {}) };
  if (c.ntp?.trim()) (doc.net as Record<string, unknown>).ntp = c.ntp.trim();
  const fs = Object.entries(c.failsafe ?? {}).filter(([, m]) => m !== 'off');
  if (fs.length) {
    doc.failsafe = { q: fs.map(([addr, mode]) => {
      const m = /^%QX([01])\.([0-7])$/i.exec(addr.trim());
      if (!m) { err('Fail-safe outputs', `${addr} is not an output bit of the StamPLC`); return null; }
      return { byte: +m[1], bit: +m[2], mode };
    }).filter(Boolean) };
  }

  if (c.rs485.mode !== 'device') {
    if (c.rs485.unitId < 1 || c.rs485.unitId > 247) err('RS485', 'unit id must be 1 to 247');
    doc.rs485 = { mode: c.rs485.mode, baud: c.rs485.baud, parity: c.rs485.parity, stop: c.rs485.stop, unit_id: c.rs485.unitId, timeout_ms: c.rs485.timeoutMs };
  }
  const allow = (c.allowWrite ?? []).map((x) => x.trim()).filter(Boolean);
  for (const a of allow) if (!isIpv4(a)) err('Modbus TCP', `write allow list: "${a}" is not an IPv4 address`);
  if (allow.length > 4) err('Modbus TCP', 'write allow list: at most 4 addresses');
  doc.modbus_tcp = { server: c.modbusTcp.server, port: c.modbusTcp.port, unit_id: c.modbusTcp.unitId, ...(allow.length ? { allow_write: allow } : {}) };

  // ---- server map from the tag list
  const map: Record<string, unknown>[] = [];
  for (const t of tags) {
    const r = parseModbus(t.modbus);
    if (!r) continue;
    const where = `Tag ${t.name}`;
    const loc = locate(t.name, where);
    const st = splitType(t.type);
    const w = modbusWidth(t.type, r.table);
    if (!loc) continue;
    if (!st || !w) { err(where, `type ${t.type} cannot be exchanged over Modbus`); continue; }
    map.push({
      table: r.table, start: r.reg, count: w, addr: loc.addr, ...(loc.bit !== undefined ? { bit: loc.bit } : {}), type: st.elem,
      access: t.modbusWrite && (r.table === 'hr' || r.table === 'coil') ? 'rw' : 'r', ...(c.swapWords && ELEM_BYTES[st.elem] > 2 ? { swap: true } : {}),
    });
  }
  if (map.length > LIMITS.map) err('Modbus map', `${map.length} mapped values, the device takes at most ${LIMITS.map}`);
  if (map.length > LIMITS.mapClassic) {
    // compact form (protocol.md 4.9.1a, firmware 0.3+): "table:start:count:addr:bit:type:flags" joined by ","
    const tcode: Record<string, number> = { coil: 0, di: 1, ir: 2, hr: 3 };
    doc.mapc = map.map((e) => [tcode[e.table as string], e.start, e.count, e.addr, e.bit ?? -1, e.type,
      (e.access === 'rw' ? 1 : 0) | (e.swap ? 2 : 0)].join(':')).join(',');
    doc.min_fw = '0.3.0';
  } else if (map.length) doc.map = map;

  // ---- master poll list
  const hosts = new Set<string>();
  const poll = c.poll.map((p, i) => {
    const where = `Poll ${i + 1}`;
    if (p.via === 'rs485' && c.rs485.mode !== 'modbus_rtu_master') err(where, 'set RS485 to Modbus RTU master to poll over RS485');
    if (p.via === 'tcp') { if (!isIpv4(p.host ?? '')) err(where, `host "${p.host ?? ''}" must be an IPv4 address`); else hosts.add(p.host!); }
    if (!FC_LABEL[p.fc]) err(where, `function code ${p.fc} is not supported`);
    const loc = locate(p.tag, where);
    if (!loc) return null;
    const st = splitType(loc.type);
    const bits = p.fc === 1 || p.fc === 2 || p.fc === 5 || p.fc === 15;
    const w = st ? modbusWidth(loc.type, bits ? 'coil' : 'hr') : null;
    if (!st || !w) { err(where, `${p.tag} (${loc.type}) does not fit function ${p.fc}${bits ? ', which needs BOOL' : ''}`); return null; }
    if ((p.fc === 5 || p.fc === 6) && w !== 1) err(where, `function ${p.fc} writes one ${bits ? 'coil' : 'register'}; ${p.tag} needs ${w}`);
    const status = p.statusTag?.trim() ? locate(p.statusTag, `${where} status`) : null;
    return {
      via: p.via, ...(p.via === 'tcp' ? { host: p.host, port: p.port || 502 } : {}), unit: p.unit, fc: p.fc, start: p.start, count: w,
      addr: loc.addr, ...(loc.bit !== undefined ? { bit: loc.bit } : {}), type: st.elem, period_ms: Math.max(10, p.periodMs),
      ...(status ? { status_addr: status.addr } : {}), ...(p.swap ? { swap: true } : {}),
    };
  }).filter(Boolean);
  if (poll.length > LIMITS.poll) err('Poll list', `${poll.length} entries, the device takes at most ${LIMITS.poll}`);
  if (hosts.size > LIMITS.tcpHosts) err('Poll list', `${hosts.size} remote hosts, the device takes at most ${LIMITS.tcpHosts}`);
  if (poll.length) doc.poll = poll;

  // ---- CAN
  if (c.can.enabled) {
    const canBytes = (tag: string, where: string) => {
      const loc = locate(tag, where);
      if (!loc) return null;
      const st = splitType(loc.type);
      const len = st ? ELEM_BYTES[st.elem] * st.count : 0;
      if (!st || len < 1 || len > 8 || loc.bit !== undefined) { err(where, `${tag} (${loc.type}) must be 1 to 8 bytes and not a bit address`); return null; }
      return { addr: loc.addr, len };
    };
    const idOk = (id: number, ext: boolean, where: string) => { if (!(id >= 0 && id <= (ext ? 0x1fffffff : 0x7ff))) err(where, `CAN id 0x${id.toString(16)} is out of range`); };
    const rx = c.can.rx.map((e, i) => {
      const where = `CAN receive ${i + 1}`; idOk(e.id, e.ext, where);
      const b = canBytes(e.tag, where); if (!b) return null;
      const status = e.statusTag?.trim() ? locate(e.statusTag, `${where} status`) : null;
      return { id: e.id, ext: e.ext, ...b, ...(status ? { status_addr: status.addr, timeout_ms: e.timeoutMs ?? 1000 } : {}) };
    }).filter(Boolean);
    const tx = c.can.tx.map((e, i) => {
      const where = `CAN transmit ${i + 1}`; idOk(e.id, e.ext, where);
      const b = canBytes(e.tag, where); if (!b) return null;
      return { id: e.id, ext: e.ext, ...b, period_ms: Math.max(1, e.periodMs) };
    }).filter(Boolean);
    if (rx.length > LIMITS.canRx || tx.length > LIMITS.canTx) err('CAN', `at most ${LIMITS.canRx} receive and ${LIMITS.canTx} transmit entries`);
    doc.can = { enabled: true, bitrate: c.can.bitrate, rx, tx };
  } else doc.can = { enabled: false };

  // ---- MQTT (v1.3)
  const mq = c.mqtt;
  const pub = tags.filter((t) => t.mqtt);
  if (mq?.enabled) {
    if (!mq.host.trim()) err('MQTT', 'broker host is empty');
    if (!(mq.port >= 1 && mq.port <= 65535)) err('MQTT', 'port must be 1 to 65535');
    if (!(mq.bufferKb >= 0 && mq.bufferKb <= 1024)) err('MQTT', 'store-and-forward buffer must be 0 to 1024 KiB');
    if (mq.baseTopic.length > 63) err('MQTT', 'base topic is longer than 63 characters');
    const items = pub.map((t) => {
      const where = `MQTT ${t.name}`;
      const loc = locate(t.name, where);
      if (!loc) return null;
      const st = splitType(t.type);
      if (!st || st.count !== 1 || !(st.elem in ELEM_BYTES)) { err(where, `only single BOOL or numeric tags can be published, ${t.name} is ${t.type}`); return null; }
      if (t.name.length > 47) { err(where, 'name longer than 47 characters'); return null; }
      return { topic: t.name, addr: loc.addr, type: st.elem, ...(st.elem === 'BOOL' ? { bit: loc.bit ?? 0 } : {})  /* byte BOOLs hold 0/1: bit 0 */, ...(t.mqttDeadband ? { deadband: t.mqttDeadband } : {}) };
    }).filter(Boolean);
    if (items.length > LIMITS.mqttItems) err('MQTT', `${items.length} published tags, the device takes at most ${LIMITS.mqttItems}`);
    doc.mqtt = {
      enabled: true, host: mq.host.trim(), port: mq.port,
      ...(mq.clientId.trim() ? { client_id: mq.clientId.trim() } : {}),
      ...(mq.user ? { user: mq.user, password: mq.password } : {}),
      ...(mq.baseTopic.trim() ? { base_topic: mq.baseTopic.trim() } : {}),
      keepalive_s: mq.keepaliveS, scan_ms: mq.scanMs, publish_ms: mq.publishMs, soe: mq.soe, retain: mq.retain, buffer_kb: mq.bufferKb,
      items,
    };
  } else if (pub.length) problems.push({ where: 'MQTT', message: `${pub.length} tag(s) are marked for MQTT but MQTT is off on the Communication page`, severity: 'warning' });

  const json = JSON.stringify(doc);
  if (json.length > LIMITS.json) err('Configuration', `the configuration is ${json.length} bytes, the device takes at most ${LIMITS.json}`);
  return { json, doc, problems };
}

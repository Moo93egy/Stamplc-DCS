// Runtime engine: polls the PLC over Modbus TCP, keeps live values with quality, executes operator
// writes, records trend history, evaluates alarms and keeps the event log.
import { allPlcs, MAIN_PLC, plcOf, type AlarmDef, type HmiProject, type HmiTag, type PlcNode } from './model';
import type { AuditEntry, Permission } from '../plc/users';
import { SoeFollower, soeText, type SoeRecord } from './soe';
import { decodeRegs, encodeRegs, ModbusClient, ModbusException, planBlocks, widthOf, type Block, type PollItem, type Transport, type Value } from './modbus';

export type Quality = 'good' | 'bad' | 'none';
export interface Live { v?: Value; q: Quality; t: number; err?: string }
export type LinkState = 'offline' | 'connecting' | 'online' | 'error';

export interface Connection extends Transport { close(): void; onClose(cb: (why: string) => void): void; name: string }
export type Connector = () => Promise<Connection>;
/** Gives the connector for a controller (multi-PLC projects); a plain Connector is used for the main PLC only. */
export type ConnectorFor = (node: PlcNode) => Connector | undefined;

export interface AlarmState {
  def: AlarmDef;
  active: boolean;
  acked: boolean;
  since: number;        // time it became active
  cleared?: number;     // time it returned to normal
  value?: Value;
}
export type EventKind = 'ALARM' | 'NORMAL' | 'ACK' | 'OPERATOR' | 'SYSTEM';
export interface HmiEvent { t: number; kind: EventKind; text: string; prio?: number; tag?: string; value?: string; user?: string }

/** ISA-18.2 alarm states as shown to the operator. */
export type IsaState = 'NORM' | 'UNACK' | 'ACKED' | 'RTNUN' | 'SHLVD' | 'DSUPR' | 'OOSRV';
export const ISA_LABEL: Record<IsaState, string> = {
  NORM: 'Normal', UNACK: 'Active, unacknowledged', ACKED: 'Active, acknowledged', RTNUN: 'Returned, unacknowledged',
  SHLVD: 'Shelved', DSUPR: 'Suppressed by design', OOSRV: 'Out of service',
};
export interface ShelveInfo { until: number; user: string; reason?: string }
export interface OosInfo { since: number; user: string; reason?: string }
/** Alarm state the station keeps across restarts (shelving and out of service). */
export interface PersistedAlarmState { shelved: Record<string, ShelveInfo>; oos: Record<string, OosInfo> }

export type AlarmAction = { op: 'ack' | 'shelve' | 'unshelve' | 'oos' | 'ios'; id?: string; minutes?: number; reason?: string; user: string; t: number };

export const FLOOD_LIMIT = 10;          // alarms per 10 minutes (ISA-18.2 / EEMUA 191)

export const SYS_COMM: AlarmDef = { id: 'sys-comm', tag: '', cond: 'true', priority: 1, text: 'PLC communication failure', area: 'System' };
export const sysCommDef = (node: PlcNode): AlarmDef => node.id === MAIN_PLC ? SYS_COMM : { ...SYS_COMM, id: `sys-comm:${node.id}`, text: `${node.name} communication failure` };
const isSysComm = (id: string) => id === SYS_COMM.id || id.startsWith('sys-comm:');

const HISTORY_CAP = 20000;

export function fmtValue(t: HmiTag | undefined, v: Value | undefined, decimals?: number): string {
  if (v === undefined) return '###';
  if (typeof v === 'boolean') return v ? '1' : '0';
  const type = t?.type ?? 'REAL';
  const d = decimals ?? t?.decimals ?? (type === 'REAL' || type === 'LREAL' ? 1 : 0);
  return type === 'REAL' || type === 'LREAL' || d > 0 ? v.toFixed(d) : String(Math.round(v));
}

/** Connection to one controller: connects, polls its tags, writes, sends the heartbeat. */
export class Link {
  state: LinkState = 'offline';
  lastError = '';
  linkName = '';
  cycleMs = 0;
  hbError = '';
  client?: ModbusClient;
  conn?: Connection;
  connector?: Connector;
  timer?: ReturnType<typeof setTimeout>;
  wake?: () => void;
  writes: { tag: HmiTag; value: Value; resolve: () => void; reject: (e: Error) => void }[] = [];
  splitBlocks = new Set<string>();
  hbCount = 0;
  hbLast = 0;
  lastOk = 0;
  soe = new SoeFollower();
  soeNext = 0;
  constructor(public node: PlcNode) {}
}

export class Engine {
  project!: HmiProject;
  values = new Map<string, Live>();
  history = new Map<string, { t: number[]; v: number[] }>();
  alarms = new Map<string, AlarmState>();
  events: HmiEvent[] = [];
  links = new Map<string, Link>();
  private running = false;
  private pendingSince = new Map<string, number>();
  /** Shelved alarms (operator suppression): id -> until (ms). */
  shelved = new Map<string, number>();
  shelveInfo = new Map<string, ShelveInfo>();
  /** Alarms taken out of service (maintenance): not evaluated. */
  oos = new Map<string, OosInfo>();
  private offSince = new Map<string, number>();
  /** Hooks set by the application: persistence, historian, audit trail, station sync. */
  onEvent?: (e: HmiEvent) => void;
  /** New sequence-of-events records read from a controller (historian writes them to soe/YYYY-MM-DD.jsonl). */
  onSoe?: (r: SoeRecord[]) => void;
  /** Sequence of events of all controllers, oldest first (capped). */
  soe: SoeRecord[] = [];
  static SOE_KEEP = 5000;
  onSample?: (key: string, v: number, t: number) => void;
  onAudit?: (e: Omit<AuditEntry, 'time' | 'user' | 'station'>) => void;
  onAlarmState?: (s: PersistedAlarmState) => void;
  /** Operator action on alarms, for redundant stations (ack, shelve, unshelve, oos). */
  onAlarmAction?: (a: AlarmAction) => void;
  private listeners = new Set<() => void>();
  private version = 0;
  user = 'operator';
  /** Permission check of the logged-in user (set by the application; everything allowed without user accounts). */
  can: (p: Permission) => boolean = () => true;
  /** Permission a write to this tag needs. */
  writePermission(t: HmiTag): Permission { return t.level === 'eng' ? 'tune' : 'operate'; }

  subscribe = (cb: () => void) => { this.listeners.add(cb); return () => { this.listeners.delete(cb); }; };
  getVersion = () => this.version;
  private emit() { this.version++; for (const l of this.listeners) l(); }
  emitNow() { this.emit(); }
  /** Role of the last log-in (lets the application check a permission right after the log-in dialog). */
  lastLoginRole?: import('../plc/users').Role;

  // Main controller view (single-PLC API kept for pages that show one link)
  get main(): Link | undefined { return this.links.get(MAIN_PLC) ?? this.links.values().next().value; }
  /** Overall link state: error if any controller is in error, online when all are online. */
  get state(): LinkState {
    const ls = [...this.links.values()];
    if (!ls.length) return 'offline';
    if (ls.some((l) => l.state === 'error')) return 'error';
    if (ls.every((l) => l.state === 'online')) return 'online';
    if (ls.every((l) => l.state === 'offline')) return 'offline';
    return 'connecting';
  }
  get lastError() { const l = [...this.links.values()].find((x) => x.state === 'error'); return l ? (this.links.size > 1 ? `${l.node.name}: ${l.lastError}` : l.lastError) : ''; }
  get linkName() { return [...this.links.values()].map((l) => l.linkName).filter(Boolean).join(', '); }
  get cycleMs() { return Math.max(0, ...[...this.links.values()].map((l) => l.cycleMs)); }
  get client() { return this.main?.client; }
  get hbError() { return [...this.links.values()].map((l) => l.hbError && (this.links.size > 1 ? `${l.node.name}: ${l.hbError}` : l.hbError)).filter(Boolean).join('; '); }
  link(plc?: string) { return this.links.get(plc || MAIN_PLC); }

  setProject(p: HmiProject) {
    this.project = p;
    for (const k of [...this.alarms.keys()]) if (!isSysComm(k) && !p.alarms.some((a) => a.id === k)) this.alarms.delete(k);
    for (const a of p.alarms) { const s = this.alarms.get(a.id); if (s) s.def = a; }
    for (const n of allPlcs(p)) { const l = this.links.get(n.id); if (l) { l.node = n; l.splitBlocks.clear(); } }
  }

  tag(name: string) { const n = name.toUpperCase(); return this.project?.tags.find((t) => t.name.toUpperCase() === n); }
  get(name: string | undefined): Live { return (name && this.values.get(name.toUpperCase())) || { q: 'none', t: 0 }; }
  num(name: string | undefined): number | undefined { const v = this.get(name).v; return v === undefined ? undefined : typeof v === 'boolean' ? (v ? 1 : 0) : v; }
  bool(name: string | undefined): boolean | undefined { const v = this.get(name).v; return v === undefined ? undefined : typeof v === 'boolean' ? v : v !== 0; }

  log(kind: EventKind, text: string, extra: Partial<HmiEvent> = {}) {
    const e: HmiEvent = { t: Date.now(), kind, text, user: kind === 'OPERATOR' || kind === 'ACK' ? this.user : undefined, ...extra };
    this.events.unshift(e);
    if (this.events.length > 5000) this.events.length = 5000;
    this.onEvent?.(e);
  }
  private audit(action: string, target?: string, oldValue?: string, newValue?: string, detail?: string) {
    this.onAudit?.({ action, target, oldValue, newValue, detail });
  }

  // ------------------------------------------------------------ connection
  /** Starts the runtime. A plain connector serves the main PLC only; a ConnectorFor gives one per controller. */
  async start(connector: Connector | ConnectorFor) {
    await this.stop();
    this.running = true;
    this.links.clear();
    const forNode: ConnectorFor = connector.length >= 1 ? (connector as ConnectorFor) : (n) => (n.id === MAIN_PLC ? (connector as Connector) : undefined);
    for (const n of allPlcs(this.project)) {
      const c = forNode(n);
      if (!c) continue;
      const l = new Link(n);
      l.connector = c;
      this.links.set(n.id, l);
    }
    this.log('SYSTEM', 'Runtime started');
    for (const l of this.links.values()) void this.connectLoop(l);
  }

  async stop() {
    const was = this.running;
    this.running = false;
    for (const l of this.links.values()) {
      clearTimeout(l.timer);
      l.conn?.close();
      l.conn = undefined;
      l.client = undefined;
      for (const w of l.writes) w.reject(new Error('runtime stopped'));
      l.writes = [];
      l.state = 'offline';
    }
    if (was) this.log('SYSTEM', 'Runtime stopped');
    for (const [k, v] of this.values) this.values.set(k, { ...v, q: 'none' });
    for (const k of [...this.alarms.keys()]) if (isSysComm(k)) this.alarms.delete(k);
    this.emit();
  }

  private async connectLoop(l: Link) {
    if (!this.running || !l.connector) return;
    l.state = 'connecting';
    this.emit();
    try {
      const c = await l.connector();
      if (!this.running) { c.close(); return; }
      l.conn = c;
      l.linkName = c.name;
      l.client = new ModbusClient(c, l.node.unitId);
      l.client.timeoutMs = l.node.timeoutMs;
      let closed = false;
      c.onClose((why) => {
        if (closed || l.conn !== c) return;
        closed = true;
        this.fail(l, `connection closed (${why})`);
      });
      l.state = 'online';
      l.lastError = '';
      l.soe.supported = undefined;  // firmware may have been updated meanwhile
      this.log('SYSTEM', `Connected to ${this.links.size > 1 ? `${l.node.name} (${c.name})` : c.name}`);
      this.emit();
      void this.pollLoop(l, c);
    } catch (e) {
      this.fail(l, e instanceof Error ? e.message : String(e));
    }
  }

  private fail(l: Link, msg: string) {
    if (!this.running) return;
    if (l.state !== 'error') this.log('SYSTEM', `Communication error${this.links.size > 1 ? ` with ${l.node.name}` : ''}: ${msg}`);
    l.state = 'error';
    l.lastError = msg;
    l.conn?.close();
    l.conn = undefined;
    l.client = undefined;
    for (const t of this.tagsOf(l)) { const k = t.name.toUpperCase(); const v = this.values.get(k); this.values.set(k, { v: v?.v, t: v?.t ?? 0, q: 'bad', err: msg }); }
    this.raiseSys(l, true);
    this.emit();
    clearTimeout(l.timer);
    l.timer = setTimeout(() => void this.connectLoop(l), 3000);
  }

  private raiseSys(l: Link, active: boolean) {
    const def = sysCommDef(l.node);
    const s = this.alarms.get(def.id);
    const now = Date.now();
    if (active && (!s || !s.active)) {
      this.alarms.set(def.id, { def, active: true, acked: s?.acked && s.active ? true : false, since: now });
      this.log('ALARM', def.text, { prio: 1 });
    } else if (!active && s?.active) {
      s.active = false; s.cleared = now;
      this.log('NORMAL', def.text, { prio: 1 });
      if (s.acked) this.alarms.delete(def.id);
    }
  }

  // ------------------------------------------------------------ polling
  private tagsOf(l: Link) { return this.project.tags.filter((t) => plcOf(t) === l.node.id); }
  private pollItems(l: Link): PollItem[] {
    return this.tagsOf(l).filter((t) => t.table && t.reg !== undefined).map((t) => ({ key: t.name.toUpperCase(), table: t.table!, reg: t.reg!, width: widthOf(t.type, t.table!) }));
  }

  private async pollLoop(l: Link, c: Connection) {
    while (this.running && l.conn === c && l.client) {
      const t0 = Date.now();
      try {
        await this.heartbeat(l);
        await this.flushWrites(l);
        await this.pollOnce(l);
        if (l.soe.supported !== false && Date.now() >= l.soeNext) { l.soeNext = Date.now() + 1000; await this.pollSoe(l); }
        l.lastOk = Date.now();
        this.raiseSys(l, false);
      } catch (e) {
        if (l.conn === c) this.fail(l, e instanceof Error ? e.message : String(e));
        return;
      }
      l.cycleMs = Date.now() - t0;
      this.evalAlarms();
      this.emit();
      const wait = Math.max(20, l.node.pollMs - l.cycleMs);
      await new Promise<void>((r) => { l.timer = setTimeout(r, wait); l.wake = r; });
      l.wake = undefined;
    }
  }

  /** Fetch new sequence-of-events records of a controller (firmware 0.5+; older firmware: nothing). */
  async pollSoe(l: Link) {
    const client = l.client!;
    const lost0 = l.soe.lost;
    const evs = await l.soe.poll((table, start, count) => client.read(table, start, count) as Promise<number[]>);
    if (!evs.length && l.soe.lost === lost0) return;
    const rx = Date.now();
    const tags = this.tagsOf(l).map((t) => (this.links.size > 1 && l.node.id !== MAIN_PLC ? { ...t, name: t.name.replace(/^[^:]+:/, '') } : t));
    const texts = this.project.soeTexts ?? {};
    const recs: SoeRecord[] = evs.map((e) => ({ plc: l.node.id, seq: e.seq, t: e.t, rx, source: e.source, value: e.value, text: soeText(e.source, e.value, tags, texts) }));
    if (l.soe.lost > lost0) recs.unshift({ plc: l.node.id, seq: 0, t: 0, rx, source: 0, value: l.soe.lost - lost0, text: `${l.soe.lost - lost0} event(s) lost: the PLC recorded them faster than the station could read` });
    this.soe.push(...recs);
    if (this.soe.length > Engine.SOE_KEEP) this.soe.splice(0, this.soe.length - Engine.SOE_KEEP);
    this.onSoe?.(recs);
  }

  /** Read every reachable tag of a controller once. Timeouts throw (connection is treated as lost); exceptions mark tags bad. */
  async pollOnce(l: Link | undefined = this.main) {
    if (!l) return;
    const client = l.client!;
    const now = Date.now();
    const own = this.tagsOf(l);
    const tags = new Map(own.map((t) => [t.name.toUpperCase(), t]));
    for (const t of own) if (!t.table) this.values.set(t.name.toUpperCase(), { q: 'bad', t: now, err: 'no Modbus register in the PLC project' });
    const readBlock = async (b: Block) => {
      const data = await client.read(b.table, b.start, b.count);
      for (const it of b.items) {
        const t = tags.get(it.key)!;
        const off = it.reg - b.start;
        const v = b.table === 'coil' || b.table === 'di' ? data[off] === 1 : decodeRegs(t.type, data.slice(off, off + it.width), t.swap);
        this.store(it.key, v, now);
      }
    };
    for (const b of planBlocks(this.pollItems(l))) {
      const key = `${b.table}:${b.start}:${b.count}`;
      if (!l.splitBlocks.has(key)) {
        try { await readBlock(b); continue; }
        catch (e) { if (!(e instanceof ModbusException)) throw e; if (b.items.length === 1) { this.markBad(b.items[0].key, e.message, now); continue; } l.splitBlocks.add(key); }
      }
      for (const it of b.items) {
        try { await readBlock({ table: b.table, start: it.reg, count: it.width, items: [it] }); }
        catch (e) { if (!(e instanceof ModbusException)) throw e; this.markBad(it.key, e.message, now); }
      }
    }
  }

  /** Writes a changing counter to the heartbeat tag (DCS_COMMWD.HB) so the PLC can supervise this station. */
  private async heartbeat(l: Link) {
    const p = l.node;
    if (!p.heartbeatTag) return;
    const now = Date.now();
    if (now - l.hbLast < Math.max(1, p.heartbeatS ?? 2) * 1000) return;
    l.hbLast = now;
    const t = this.tag(p.heartbeatTag);
    if (!t || !t.table || t.reg === undefined || !t.writable || plcOf(t) !== l.node.id) { l.hbError = `heartbeat tag ${p.heartbeatTag} is not a writable Modbus tag of ${l.node.name}`; return; }
    l.hbCount = (l.hbCount + 1) & 0x7fff;
    try {
      if (t.table === 'coil') await l.client!.writeCoil(t.reg, (l.hbCount & 1) === 1);
      else await l.client!.writeRegs(t.reg, encodeRegs(t.type, l.hbCount, t.swap));
      l.hbError = '';
    } catch (e) {
      if (!(e instanceof ModbusException)) throw e;
      l.hbError = e.message;
    }
  }

  private markBad(key: string, err: string, t: number) { const o = this.values.get(key); this.values.set(key, { v: o?.v, q: 'bad', t, err }); }

  private store(key: string, v: Value, t: number) {
    this.values.set(key, { v, q: 'good', t });
    let h = this.history.get(key);
    if (!h) { h = { t: [], v: [] }; this.history.set(key, h); }
    const n = typeof v === 'boolean' ? (v ? 1 : 0) : v;
    h.t.push(t); h.v.push(n);
    this.onSample?.(key, n, t);
    if (h.t.length > HISTORY_CAP) { h.t.splice(0, h.t.length - HISTORY_CAP); h.v.splice(0, h.v.length - HISTORY_CAP); }
  }

  // ------------------------------------------------------------ writes
  /** Operator write. Resolves once the PLC accepted it. */
  write(name: string, value: Value, note?: string, opts: { external?: string } = {}): Promise<void> {
    const t = this.tag(name);
    if (!t) return Promise.reject(new Error(`unknown tag ${name}`));
    if (!t.table || t.reg === undefined) return Promise.reject(new Error(`${t.name} has no Modbus register; give it one in the engineering tool's variable list`));
    if (!t.writable) return Promise.reject(new Error(`${t.name} is read-only for Modbus clients; tick "write" for it in the engineering tool's variable list`));
    const l = this.link(t.plc);
    if (!l || l.state !== 'online') return Promise.reject(new Error(`${l && this.links.size > 1 ? l.node.name : 'the PLC'} is not connected`));
    if (!opts.external) {
      const need = this.writePermission(t);
      if (!this.can(need)) return Promise.reject(new Error(`${this.user} may not ${need === 'tune' ? 'change parameters' : 'operate'}; log in with a user who may`));
    }
    const old = this.get(t.name);
    const oldTxt = old.q === 'good' ? fmtValue(t, old.v, typeof old.v === 'number' && !Number.isInteger(old.v) ? 3 : undefined) : undefined;
    return new Promise((resolve, reject) => {
      l.writes.push({ tag: t, value, resolve: () => {
        const nv = fmtValue(t, value, typeof value === 'number' && !Number.isInteger(value) ? 3 : undefined);
        this.log('OPERATOR', note ?? `${t.name} := ${nv}`, { tag: t.name, value: String(value), ...(opts.external ? { user: opts.external } : {}) });
        this.audit(t.cmd ? 'command' : t.level === 'eng' ? 'parameter' : 'write', t.name, t.cmd ? undefined : oldTxt, nv, opts.external ? `${note ?? ''} via ${opts.external}`.trim() : note);
        resolve();
      }, reject });
      clearTimeout(l.timer);
      l.wake?.();
    });
  }

  private async flushWrites(l: Link) {
    const client = l.client!;
    while (l.writes.length) {
      const w = l.writes.shift()!;
      const t = w.tag;
      try {
        if (t.table === 'coil') await client.writeCoil(t.reg!, typeof w.value === 'boolean' ? w.value : w.value !== 0);
        else await client.writeRegs(t.reg!, encodeRegs(t.type, w.value, t.swap));
        this.store(t.name.toUpperCase(), t.type === 'BOOL' ? (typeof w.value === 'boolean' ? w.value : w.value !== 0) : Number(w.value), Date.now());
        w.resolve();
      } catch (e) {
        w.reject(e instanceof Error ? e : new Error(String(e)));
        if (!(e instanceof ModbusException)) throw e;
      }
    }
  }

  // ------------------------------------------------------------ alarms
  evalAlarms(now = Date.now()) {
    for (const [id, until] of [...this.shelved]) if (until <= now) {
      this.shelved.delete(id); this.shelveInfo.delete(id);
      const d = this.project.alarms.find((a) => a.id === id);
      this.log('SYSTEM', `Shelving ended: ${d?.text ?? id}`, { tag: d?.tag });
      this.persistAlarmState();
    }
    for (const def of this.project.alarms) {
      if (def.enabled === false || this.oos.has(def.id)) { this.alarms.delete(def.id); this.pendingSince.delete(def.id); this.offSince.delete(def.id); continue; }
      const live = this.get(def.tag);
      if (live.q !== 'good' || live.v === undefined) continue;
      const v = live.v;
      const n = typeof v === 'boolean' ? (v ? 1 : 0) : v;
      const s = this.alarms.get(def.id);
      const lim = def.limit ?? 0, db = s?.active ? Math.max(0, def.deadband ?? 0) : 0;
      const cond = def.cond === 'true' ? n !== 0 : def.cond === 'false' ? n === 0 : def.cond === 'gt' ? n > lim - db : n < lim + db;
      const suppressed = this.isSuppressed(def);
      if (cond) {
        this.offSince.delete(def.id);
        if (s?.active) { s.value = v; continue; }
        if (suppressed) { this.pendingSince.delete(def.id); continue; }   // suppressed by design: not raised
        const since = this.pendingSince.get(def.id) ?? now;
        this.pendingSince.set(def.id, since);
        if (now - since < (def.delayMs ?? 0)) continue;
        this.alarms.set(def.id, { def, active: true, acked: false, since: now, value: v });
        this.log('ALARM', def.text, { prio: def.priority, tag: def.tag, value: String(v) });
      } else {
        this.pendingSince.delete(def.id);
        if (s?.active) {
          const off = this.offSince.get(def.id) ?? now;
          this.offSince.set(def.id, off);
          if (now - off < (def.offDelayMs ?? 0)) continue;
          this.offSince.delete(def.id);
          s.active = false; s.cleared = now; s.value = v;
          this.log('NORMAL', def.text, { prio: def.priority, tag: def.tag, value: String(v) });
          if (s.acked) this.alarms.delete(def.id);
        }
      }
    }
  }

  /** Suppressed by design: the alarm's suppression tag is TRUE (e.g. the unit is shut down). */
  isSuppressed(def: AlarmDef) { return !!def.suppressBy && this.bool(def.suppressBy) === true; }

  /** ISA-18.2 state of an alarm definition. */
  isaState(def: AlarmDef): IsaState {
    if (this.oos.has(def.id)) return 'OOSRV';
    if (this.isShelved(def.id)) return 'SHLVD';
    if (this.isSuppressed(def)) return 'DSUPR';
    const s = this.alarms.get(def.id);
    if (!s) return 'NORM';
    return s.active ? (s.acked ? 'ACKED' : 'UNACK') : 'RTNUN';
  }

  /** Alarms raised in the last 10 minutes, and whether that is a flood (> 10). */
  alarmRate(now = Date.now()) {
    let n = 0;
    for (const e of this.events) { if (now - e.t > 600000) break; if (e.kind === 'ALARM') n++; }
    return { per10min: n, flood: n > FLOOD_LIMIT };
  }

  // ------------------------------------------------------------ persisted shelving / out of service
  alarmStateSnapshot(): PersistedAlarmState {
    const shelved: Record<string, ShelveInfo> = {};
    for (const [id, until] of this.shelved) shelved[id] = { until, user: this.shelveInfo.get(id)?.user ?? '', reason: this.shelveInfo.get(id)?.reason };
    return { shelved, oos: Object.fromEntries(this.oos) };
  }
  loadAlarmState(st: PersistedAlarmState | null | undefined) {
    if (!st) return;
    const now = Date.now();
    for (const [id, info] of Object.entries(st.shelved ?? {})) if (info.until > now) { this.shelved.set(id, info.until); this.shelveInfo.set(id, info); }
    for (const [id, info] of Object.entries(st.oos ?? {})) this.oos.set(id, info);
    this.emit();
  }
  private persistAlarmState() { this.onAlarmState?.(this.alarmStateSnapshot()); }

  setOutOfService(id: string, on: boolean, reason?: string, remote?: AlarmAction) {
    const d = this.project.alarms.find((a) => a.id === id);
    if (!d || (!remote && !this.can('shelve'))) return;
    const user = remote?.user ?? this.user;
    if (!remote) this.onAlarmAction?.({ op: on ? 'oos' : 'ios', id, reason, user, t: Date.now() });
    if (on) {
      if (this.oos.has(id)) return;
      this.oos.set(id, { since: Date.now(), user, reason });
      this.alarms.delete(id);
      this.log('OPERATOR', `Out of service${reason ? ` (${reason})` : ''}: ${d.text}`, { tag: d.tag, prio: d.priority, user });
      if (!remote) this.audit('alarm out of service', id, undefined, undefined, reason);
    } else {
      if (!this.oos.delete(id)) return;
      this.log('OPERATOR', `Returned to service: ${d.text}`, { tag: d.tag, prio: d.priority, user });
      if (!remote) this.audit('alarm in service', id);
    }
    this.persistAlarmState();
    this.emit();
  }

  ack(id?: string, remote?: AlarmAction) {
    if (!remote && !this.can('operate')) return;
    if (!remote) this.onAlarmAction?.({ op: 'ack', id, user: this.user, t: Date.now() });
    for (const [k, s] of [...this.alarms]) {
      if (id && k !== id) continue;
      if (s.acked) continue;
      if (remote && s.since > remote.t) continue;     // raised after the partner's acknowledge
      s.acked = true;
      this.log('ACK', s.def.text, { prio: s.def.priority, tag: s.def.tag, ...(remote ? { user: remote.user } : {}) });
      if (!remote) this.audit('acknowledge', s.def.id, undefined, undefined, s.def.text);
      if (!s.active) this.alarms.delete(k);
    }
    this.emit();
  }

  isShelved(id: string) { return (this.shelved.get(id) ?? 0) > Date.now(); }
  shelve(id: string, minutes: number, reason?: string, remote?: AlarmAction) {
    const d = this.project.alarms.find((a) => a.id === id);
    if (!d || (!remote && !this.can('shelve'))) return;
    const t0 = remote?.t ?? Date.now();
    if (!remote) this.onAlarmAction?.({ op: 'shelve', id, minutes, reason, user: this.user, t: t0 });
    const until = t0 + minutes * 60000;
    const user = remote?.user ?? this.user;
    this.shelved.set(id, until);
    this.shelveInfo.set(id, { until, user, reason });
    const s = this.alarms.get(id);
    if (s && !s.acked) { s.acked = true; if (!s.active) this.alarms.delete(id); }
    this.log('OPERATOR', `Shelved for ${minutes} min${reason ? ` (${reason})` : ''}: ${d.text}`, { tag: d.tag, prio: d.priority, user });
    if (!remote) this.audit('shelve', id, undefined, `${minutes} min`, reason);
    this.persistAlarmState();
    this.emit();
  }
  unshelve(id: string, remote?: AlarmAction) {
    if ((!remote && !this.can('shelve')) || !this.shelved.delete(id)) return;
    if (!remote) this.onAlarmAction?.({ op: 'unshelve', id, user: this.user, t: Date.now() });
    this.shelveInfo.delete(id);
    const d = this.project.alarms.find((a) => a.id === id);
    this.log('OPERATOR', `Unshelved: ${d?.text ?? id}`, { tag: d?.tag, ...(remote ? { user: remote.user } : {}) });
    if (!remote) this.audit('unshelve', id);
    this.persistAlarmState();
    this.emit();
  }
  /** Alarm states (incl. shelved) of the given tags. */
  alarmsOf(tags: string[]): AlarmState[] {
    const set = new Set(tags.map((t) => t.toUpperCase()));
    return [...this.alarms.values()].filter((a) => a.def.tag && set.has(a.def.tag.toUpperCase()));
  }

  /** Alarms to show: active or not yet acknowledged, most urgent and newest first (shelved ones left out). */
  alarmList(): AlarmState[] {
    return [...this.alarms.values()].filter((a) => !this.isShelved(a.def.id) && !this.isSuppressed(a.def)).sort((a, b) => Number(a.acked) - Number(b.acked) || a.def.priority - b.def.priority || b.since - a.since);
  }
  unackedCount() { return [...this.alarms.values()].filter((a) => !a.acked && !this.isShelved(a.def.id) && !this.isSuppressed(a.def)).length; }

  /** Applies an alarm action made on a partner station (redundant operator stations). */
  applyRemote(a: AlarmAction) {
    if (a.op === 'ack') this.ack(a.id, a);
    else if (a.op === 'shelve' && a.id) this.shelve(a.id, a.minutes ?? 0, a.reason, a);
    else if (a.op === 'unshelve' && a.id) this.unshelve(a.id, a);
    else if ((a.op === 'oos' || a.op === 'ios') && a.id) this.setOutOfService(a.id, a.op === 'oos', a.reason, a);
    this.emit();
  }

  /** Alarms acknowledged on a partner station (state exchange after a restart). */
  applyRemoteAcks(acked: { id: string; since: number }[], user = 'partner') {
    let n = 0;
    for (const a of acked) {
      const s = this.alarms.get(a.id);
      if (!s || s.acked || Math.abs(s.since - a.since) > 10000) continue;
      s.acked = true; n++;
      this.log('ACK', s.def.text, { prio: s.def.priority, tag: s.def.tag, user });
      if (!s.active) this.alarms.delete(a.id);
    }
    if (n) this.emit();
    return n;
  }
  /** Acknowledged alarms (for the partner stations). */
  ackedList() { return [...this.alarms.values()].filter((a) => a.acked).map((a) => ({ id: a.def.id, since: a.since })); }
}

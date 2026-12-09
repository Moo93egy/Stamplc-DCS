// Station services that run next to the runtime: OPC UA server and partner-station sync.
import type { Engine } from '../core/engine';
import { allPlcs, OPCUA_DEFAULT, plcOf, type HmiProject, type ShiftNote } from '../core/model';
import type { Journal } from '../core/historian';
import { host, type SyncMsg } from './host';

export interface ServiceStatus { opcua?: string; opcuaErr?: string; sync?: string; syncErr?: string }

/** Starts the OPC UA server and feeds it the live values. Returns a stop function. */
export async function startOpcUa(eng: Engine, p: HmiProject, setStatus: (s: Partial<ServiceStatus>) => void): Promise<() => void> {
  const o = { ...OPCUA_DEFAULT, ...(p.opcua ?? {}) };
  if (!o.enabled || !host?.opcuaStart) return () => undefined;
  const model = {
    controllers: allPlcs(p).map((n) => ({ id: n.id, name: n.name, host: n.host, port: n.port })),
    objects: (p.objects ?? []).map((x) => ({ name: x.name, type: x.type, comment: x.comment, plc: plcOf(x) })),
    tags: p.tags.filter((t) => t.table).map((t) => ({ name: t.name, type: t.type, writable: !!t.writable, obj: t.obj, member: t.member, plc: plcOf(t), unit: t.unit, comment: t.comment })),
  };
  try {
    const ep = await host.opcuaStart({ port: o.port, allowWrite: o.allowWrite, anonymous: o.anonymous }, model);
    setStatus({ opcua: ep, opcuaErr: undefined });
    eng.log('SYSTEM', `OPC UA server started: ${ep}`);
  } catch (e) {
    setStatus({ opcua: undefined, opcuaErr: e instanceof Error ? e.message : String(e) });
    return () => undefined;
  }
  host.onOpcuaWrite?.(async (name, value) => {
    const t = eng.tag(name);
    if (!t) throw new Error('unknown tag');
    const v = t.type === 'BOOL' ? !!value : Number(value);
    await eng.write(name, v, `OPC UA: ${name} := ${String(v)}`, { external: 'OPC UA' });
  });
  const last = new Map<string, number>();
  const push = () => {
    const out: Record<string, [unknown, string, number]> = {};
    for (const [k, l] of eng.values) { if (last.get(k) === l.t && l.q === 'good') continue; last.set(k, l.t); out[k] = [l.v, l.q, l.t]; }
    if (Object.keys(out).length) host!.opcuaUpdate?.(out);
  };
  push();
  const unsub = eng.subscribe(push);
  return () => { unsub(); host!.onOpcuaWrite?.(async () => { throw new Error('runtime stopped'); }); void host!.opcuaStop?.(); setStatus({ opcua: undefined }); };
}

/** Starts the partner-station sync. Returns a stop function and a function to share a shift note. */
export async function startSync(eng: Engine, p: HmiProject, station: string, journal: Journal, setStatus: (s: Partial<ServiceStatus>) => void): Promise<{ stop(): void; shareNote(n: ShiftNote): void }> {
  const r = p.redundancy;
  const none = { stop: () => undefined, shareNote: () => undefined };
  if (!r?.enabled || !host?.syncStart || !r.partners.length) return none;
  try {
    await host.syncStart({ port: r.port || 5030, partners: r.partners, key: r.key, station, project: p.name });
  } catch (e) { setStatus({ syncErr: e instanceof Error ? e.message : String(e) }); return none; }
  setStatus({ sync: `UDP ${r.port || 5030} → ${r.partners.join(', ')}`, syncErr: undefined });
  eng.onAlarmAction = (a) => host!.syncSend?.({ type: 'action', action: a });
  host.onSync?.((m: SyncMsg) => {
    if (m.type === 'action') eng.applyRemote({ ...m.action, user: `${m.action.user}@${m.station}` });
    else if (m.type === 'state-request') host!.syncSend?.({ type: 'state', state: eng.alarmStateSnapshot(), acked: eng.ackedList() });
    else if (m.type === 'state') { eng.loadAlarmState(m.state); eng.applyRemoteAcks(m.acked, `partner ${m.station}`); }
    else if (m.type === 'note') void journal.note({ ...m.note, station: m.note.station ?? m.station });
  });
  eng.log('SYSTEM', `Partner station sync on UDP ${r.port || 5030}`);
  return {
    stop: () => { eng.onAlarmAction = undefined; host!.onSync?.(() => undefined); void host!.syncStop?.(); setStatus({ sync: undefined }); },
    shareNote: (n) => host!.syncSend?.({ type: 'note', note: n }),
  };
}

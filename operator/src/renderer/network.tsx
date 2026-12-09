// Multi-controller and navigation views of the operator tool:
// controllers list (edit), network overview (run), navigation bar with hierarchy / back / forward /
// favourites, group displays (faceplates side by side), pop-up display windows, shift log.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Display, Element, HmiProject, PlcNode, ShiftNote } from '../core/model';
import { allPlcs, DEFAULT_SHIFTS, displayPath, MAIN_PLC, OPCUA_DEFAULT, plcOf, PRIORITY_COLOR, shiftAt } from '../core/model';
import { sysCommDef, type Engine, type Link } from '../core/engine';
import { childDisplays } from '../core/nav';
import type { Journal } from '../core/historian';
import { ObjectFaceplate } from './objfp';
import { RunCanvas, type RunProps } from './runtime';
import { NumInput } from './editor';
import type { RenderCtx } from './symbols';

type Upd = (fn: (p: HmiProject) => HmiProject) => void;

// ---------------------------------------------------------------- controllers (edit mode)
export interface ControllerActions {
  addController(): void;                       // asks for a .splcproj and adds it as a further PLC
  reimportController(id: string): void;
  removeController(id: string): void;
}

export function ControllersSection({ project, update, actions }: { project: HmiProject; update: Upd; actions: ControllerActions }) {
  const set = (id: string, patch: Partial<PlcNode>) => update((p) => ({ ...p, controllers: (p.controllers ?? []).map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
  const list = project.controllers ?? [];
  const count = (id: string) => project.tags.filter((t) => plcOf(t) === id).length;
  return (
    <>
      <h2>Further controllers</h2>
      <p className="hint">A station can operate several StamPLCs. Each further PLC brings its own engineering project; its tags and objects get the controller id as prefix (for example <code>PLC2:P101.PV</code>) so names never clash.</p>
      <table className="grid">
        <thead><tr><th>Id</th><th>Name</th><th>Address</th><th>Port</th><th>Unit</th><th>Poll ms</th><th>Area</th><th>Project</th><th>Tags</th><th></th></tr></thead>
        <tbody>
          <tr className="dim"><td className="mono">{MAIN_PLC}</td><td>{project.source?.projectName ?? '(main)'}</td><td className="mono">{project.plc.host}</td><td>{project.plc.port}</td><td>{project.plc.unitId}</td><td>{project.plc.pollMs}</td><td></td><td>{project.source?.projectName ?? ''}</td><td>{count(MAIN_PLC)}</td><td>main PLC, set above</td></tr>
          {list.map((c) => (
            <tr key={c.id}>
              <td className="mono">{c.id}</td>
              <td><input value={c.name} onChange={(e) => set(c.id, { name: e.target.value })} /></td>
              <td><input className="mono" value={c.host} onChange={(e) => set(c.id, { host: e.target.value.trim() })} /></td>
              <td><NumInput value={c.port} onChange={(v) => set(c.id, { port: v })} /></td>
              <td><NumInput value={c.unitId} onChange={(v) => set(c.id, { unitId: v })} /></td>
              <td><NumInput value={c.pollMs} onChange={(v) => set(c.id, { pollMs: Math.max(50, v) })} /></td>
              <td><input value={c.area ?? ''} onChange={(e) => set(c.id, { area: e.target.value || undefined })} /></td>
              <td>{c.source?.projectName ?? c.plcProject?.name ?? <span className="red">none</span>}</td>
              <td>{count(c.id)}</td>
              <td className="row-actions"><button onClick={() => actions.reimportController(c.id)}>Re-import</button><button onClick={() => actions.removeController(c.id)}>Remove</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="form"><button onClick={actions.addController}>Add controller from .splcproj…</button></div>
    </>
  );
}

// ---------------------------------------------------------------- network overview (run mode)
const STATE_COLOR: Record<string, string> = { online: '#2e9e44', connecting: '#f9c80e', error: '#d32f2f', offline: '#8a929b' };
const STATE_TEXT: Record<string, string> = { online: 'Online', connecting: 'Connecting', error: 'Comm error', offline: 'Not connected' };

function nodeAlarms(eng: Engine, id: string) {
  const tags = new Set(eng.project.tags.filter((t) => plcOf(t) === id).map((t) => t.name.toUpperCase()));
  const sys = sysCommDef(allPlcs(eng.project).find((n) => n.id === id)!).id;
  let active = 0, unacked = 0, prio = 9;
  for (const a of eng.alarms.values()) {
    if (a.def.id !== sys && !tags.has(a.def.tag.toUpperCase())) continue;
    if (eng.isShelved(a.def.id) || eng.isSuppressed(a.def)) continue;
    if (a.active) active++;
    if (!a.acked) unacked++;
    prio = Math.min(prio, a.def.priority);
  }
  return { active, unacked, prio };
}

export function NetworkPage({ eng, station, onDiag, onAlarms }: { eng: Engine; station: string; onDiag(id: string): void; onAlarms(tags: string[]): void }) {
  const nodes = allPlcs(eng.project);
  const W = Math.max(760, nodes.length * 210 + 40);
  const colX = (i: number) => 20 + i * ((W - 40) / nodes.length) + (W - 40) / nodes.length / 2;
  return (
    <div className="page network">
      <div className="page-head"><h2>Network overview</h2><span className="dim">{nodes.length} controller{nodes.length > 1 ? 's' : ''}, station {station}</span></div>
      <svg width={W} height={250} className="net-svg">
        <rect x={W / 2 - 90} y={10} width={180} height={50} rx={4} fill="#2b3440" />
        <text x={W / 2} y={32} textAnchor="middle" fill="#fff" fontSize={13} fontWeight={700}>Operator station</text>
        <text x={W / 2} y={50} textAnchor="middle" fill="#c9d1da" fontSize={11}>{station}</text>
        <line x1={30} y1={100} x2={W - 30} y2={100} stroke="#56606b" strokeWidth={3} />
        <line x1={W / 2} y1={60} x2={W / 2} y2={100} stroke="#56606b" strokeWidth={3} />
        <text x={34} y={94} fontSize={10} fill="#56606b">Modbus TCP</text>
        {nodes.map((n, i) => {
          const l = eng.link(n.id);
          const st = l?.state ?? 'offline';
          const al = nodeAlarms(eng, n.id);
          const x = colX(i);
          return (
            <g key={n.id} className="run-click" onClick={() => onDiag(n.id)}>
              <line x1={x} y1={100} x2={x} y2={140} stroke={STATE_COLOR[st]} strokeWidth={3} strokeDasharray={st === 'online' ? undefined : '6 4'} />
              <rect x={x - 85} y={140} width={170} height={96} rx={4} fill="#eceff2" stroke={STATE_COLOR[st]} strokeWidth={2} />
              <circle cx={x - 70} cy={156} r={6} fill={STATE_COLOR[st]} />
              <text x={x - 58} y={160} fontSize={12} fontWeight={700}>{n.name}</text>
              <text x={x - 75} y={178} fontSize={11} className="mono">{n.id} · {n.host}:{n.port}</text>
              <text x={x - 75} y={196} fontSize={11}>{STATE_TEXT[st]}{st === 'online' && l ? ` · ${l.cycleMs} ms` : ''}</text>
              <text x={x - 75} y={214} fontSize={11} fill={al.unacked ? PRIORITY_COLOR[al.prio] : '#333'}>{al.active} active, {al.unacked} unacknowledged</text>
              {l?.hbError ? <text x={x - 75} y={230} fontSize={10} fill="#d32f2f">heartbeat: {l.hbError.slice(0, 26)}</text> : null}
            </g>
          );
        })}
      </svg>
      <table className="grid">
        <thead><tr><th>Controller</th><th>Address</th><th>State</th><th>Link</th><th>Poll cycle</th><th>Requests</th><th>Errors</th><th>Timeouts</th><th>Last answer</th><th>Tags good / bad</th><th>Last good poll</th><th></th></tr></thead>
        <tbody>
          {nodes.map((n) => {
            const l: Link | undefined = eng.link(n.id);
            const st = l?.state ?? 'offline';
            const own = eng.project.tags.filter((t) => plcOf(t) === n.id);
            let good = 0, bad = 0;
            for (const t of own) { const q = eng.get(t.name).q; if (q === 'good') good++; else if (q === 'bad') bad++; }
            const s = l?.client?.stats;
            return (
              <tr key={n.id}>
                <td><b>{n.name}</b> <span className="dim mono">{n.id}</span></td>
                <td className="mono">{n.host}:{n.port} unit {n.unitId}</td>
                <td style={{ color: STATE_COLOR[st] }}><b>{STATE_TEXT[st]}</b>{l?.lastError && st === 'error' ? `: ${l.lastError}` : ''}</td>
                <td className="mono">{l?.linkName ?? ''}</td>
                <td className="mono">{l && st === 'online' ? `${l.cycleMs} ms (set ${n.pollMs})` : ''}</td>
                <td className="mono">{s?.req ?? ''}</td><td className="mono">{s?.err ?? ''}</td><td className="mono">{s?.timeouts ?? ''}</td>
                <td className="mono">{s ? `${s.lastRttMs} ms` : ''}</td>
                <td className="mono">{good} / <span className={bad ? 'red' : ''}>{bad}</span> of {own.length}</td>
                <td className="mono">{l?.lastOk ? new Date(l.lastOk).toLocaleTimeString() : ''}</td>
                <td className="row-actions"><button onClick={() => onAlarms(own.map((t) => t.name))}>Alarms</button>{n.id === MAIN_PLC && <button onClick={() => onDiag(n.id)}>Diagnostics</button>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="hint">Each controller has its own Modbus TCP link and its own communication alarm. A lost controller marks only its own tags bad; the others keep running.</p>
    </div>
  );
}

// ---------------------------------------------------------------- navigation bar
export function NavBar({ project, current, canBack, canFwd, onBack, onFwd, go, favourites, toggleFav }: {
  project: HmiProject; current: string; canBack: boolean; canFwd: boolean; onBack(): void; onFwd(): void; go(id: string): void; favourites: string[]; toggleFav(id: string): void;
}) {
  const path = displayPath(project, current);
  const kids = childDisplays(project, current);
  const siblings = childDisplays(project, path.length > 1 ? path[path.length - 2].id : undefined);
  const [open, setOpen] = useState<string | null>(null);
  const isFav = favourites.includes(current);
  return (
    <div className="navbar" onMouseLeave={() => setOpen(null)}>
      <button disabled={!canBack} title="Back (Alt+Left)" onClick={onBack}>◀</button>
      <button disabled={!canFwd} title="Forward (Alt+Right)" onClick={onFwd}>▶</button>
      <button disabled={path.length < 2} title="Up one level" onClick={() => go(path[path.length - 2].id)}>▲</button>
      <span className="crumbs">
        {path.map((d, i) => (
          <span key={d.id} className="crumb-wrap">
            {i > 0 && <span className="sep">›</span>}
            <span className={`crumb ${i === path.length - 1 ? 'cur' : ''}`} onClick={() => go(d.id)}>{d.title || d.name}</span>
            {i === path.length - 1 && siblings.length > 1 && <span className="crumb-dd" onClick={() => setOpen(open === 'sib' ? null : 'sib')}>▾</span>}
          </span>
        ))}
        {open === 'sib' && <div className="mini-menu nav-menu">{siblings.map((d) => <div key={d.id} onClick={() => { go(d.id); setOpen(null); }}>{d.name}</div>)}</div>}
      </span>
      {kids.length > 0 && <span className="nav-kids">{kids.slice(0, 8).map((d) => <button key={d.id} onClick={() => go(d.id)}>{d.name} ›</button>)}{kids.length > 8 && <button onClick={() => setOpen(open === 'kids' ? null : 'kids')}>+{kids.length - 8} ▾</button>}</span>}
      {open === 'kids' && <div className="mini-menu nav-menu right">{kids.slice(8).map((d) => <div key={d.id} onClick={() => { go(d.id); setOpen(null); }}>{d.name}</div>)}</div>}
      <span className="nav-spacer" />
      <span className="favs">
        {favourites.map((id) => project.displays.find((d) => d.id === id)).filter(Boolean).map((d) => <button key={d!.id} className={d!.id === current ? 'on' : ''} onClick={() => go(d!.id)}>★ {d!.name}</button>)}
      </span>
      <button title={isFav ? 'Remove from favourites' : 'Add to favourites'} onClick={() => toggleFav(current)}>{isFav ? '★' : '☆'}</button>
    </div>
  );
}

// ---------------------------------------------------------------- group display
export function GroupDisplay({ display, ctx, eng, confirm, onTrend }: { display: Display; ctx: RenderCtx; eng: Engine; confirm(t: string): Promise<boolean>; onTrend(tags: string[]): void }) {
  const objs = (display.objects ?? []).slice(0, 8);
  if (!objs.length) return <div className="page"><p className="hint">This group display has no objects. Pick up to 8 process objects in edit mode (display properties).</p></div>;
  return (
    <div className="group-display">
      {objs.map((o) => {
        const e: Element = { id: `grp-${o}`, type: 'obj', x: 0, y: 0, w: 0, h: 0, p: { obj: o } };
        return <div key={o} className="group-cell"><ObjectFaceplate e={e} ctx={ctx} eng={eng} onClose={() => undefined} confirm={confirm} onTrend={onTrend} /></div>;
      })}
    </div>
  );
}

// ---------------------------------------------------------------- pop-up display windows
export interface Popup { id: string; display: string; x: number; y: number }

export function PopupWindow({ popup, display, run, onClose, onMove, onFront }: { popup: Popup; display: Display; run: Omit<RunProps, 'display' | 'zoom'>; onClose(): void; onMove(x: number, y: number): void; onFront(): void }) {
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  useEffect(() => {
    const mv = (e: MouseEvent) => { if (drag.current) onMove(e.clientX - drag.current.dx, e.clientY - drag.current.dy); };
    const up = () => { drag.current = null; };
    window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    return () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
  }, [onMove]);
  return (
    <div className="popup-win" style={{ left: popup.x, top: popup.y }} onMouseDown={onFront}>
      <div className="fp-head" onMouseDown={(e) => { drag.current = { dx: e.clientX - popup.x, dy: e.clientY - popup.y }; }}>
        <span>{display.title || display.name}</span><button onMouseDown={(e) => e.stopPropagation()} onClick={onClose}>✕</button>
      </div>
      <div style={{ width: display.w, height: display.h }}><RunCanvas {...run} display={display} zoom={1} /></div>
    </div>
  );
}

// ---------------------------------------------------------------- shift log
export function ShiftLogPage({ project, journal, eng, station, user, canWrite, onNote }: { project: HmiProject; journal: Journal; eng: Engine; station: string; user: string; canWrite: boolean; onNote?(n: ShiftNote): void }) {
  const [notes, setNotes] = useState<ShiftNote[]>([]);
  const [text, setText] = useState('');
  const [tag, setTag] = useState('');
  const [kind, setKind] = useState<'note' | 'handover'>('note');
  const [filter, setFilter] = useState('');
  const [rev, setRev] = useState(0);
  useEffect(() => { void journal.notes(2).then(setNotes); }, [journal, rev]);
  const now = Date.now();
  const cur = shiftAt(project, now);
  const thisShift = notes.filter((n) => n.t >= cur.start);
  const shiftEvents = useMemo(() => eng.events.filter((e) => e.t >= cur.start), [eng.events.length, cur.start]); // eslint-disable-line react-hooks/exhaustive-deps
  const summary = {
    alarms: shiftEvents.filter((e) => e.kind === 'ALARM').length,
    ops: shiftEvents.filter((e) => e.kind === 'OPERATOR').length,
    acks: shiftEvents.filter((e) => e.kind === 'ACK').length,
    standing: eng.alarmList().filter((a) => a.active).length,
    shelved: eng.shelved.size, oos: eng.oos.size,
  };
  const add = async () => {
    if (!text.trim()) return;
    const n: ShiftNote = { t: Date.now(), user, station, shift: cur.name, text: text.trim(), tag: tag || undefined, kind };
    if (kind === 'handover') n.text += `\n[at handover: ${summary.standing} standing alarms, ${summary.shelved} shelved, ${summary.oos} out of service; this shift ${summary.alarms} alarms, ${summary.ops} operator actions]`;
    await journal.note(n);
    onNote?.(n);
    eng.log('OPERATOR', `${kind === 'handover' ? 'Shift handover' : 'Note'}: ${text.trim().slice(0, 80)}`, { tag: tag || undefined });
    setText(''); setTag(''); setKind('note'); setRev((r) => r + 1);
  };
  const shown = notes.filter((n) => !filter || `${n.text} ${n.user} ${n.tag ?? ''} ${n.shift}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <div className="page shiftlog">
      <div className="page-head"><h2>Shift log</h2><span className="pill">Current shift: <b>{cur.name}</b> since {new Date(cur.start).toLocaleString()}</span></div>
      <div className="shift-summary">
        <div><b>{summary.alarms}</b><span>alarms this shift</span></div>
        <div><b>{summary.ops}</b><span>operator actions</span></div>
        <div><b>{summary.acks}</b><span>acknowledges</span></div>
        <div><b>{summary.standing}</b><span>standing alarms</span></div>
        <div><b>{summary.shelved}</b><span>shelved</span></div>
        <div><b>{summary.oos}</b><span>out of service</span></div>
        <div><b>{thisShift.length}</b><span>notes this shift</span></div>
      </div>
      {canWrite ? (
        <div className="note-form">
          <textarea placeholder="Note for the log (what happened, what was done, what the next shift should watch)…" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="form">
            <label>Tag / object <input list="note-tags" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="optional" /></label>
            <datalist id="note-tags">{(project.objects ?? []).map((o) => <option key={o.name} value={o.name} />)}{project.tags.slice(0, 400).map((t) => <option key={t.name} value={t.name} />)}</datalist>
            <label><input type="checkbox" checked={kind === 'handover'} onChange={(e) => setKind(e.target.checked ? 'handover' : 'note')} /> Shift handover (adds the plant state)</label>
            <button className="primary" disabled={!text.trim()} onClick={() => void add()}>Add to log</button>
          </div>
        </div>
      ) : <p className="hint">Log in as an operator to write in the shift log.</p>}
      <div className="form"><input placeholder="search" value={filter} onChange={(e) => setFilter(e.target.value)} /></div>
      <div className="notes">
        {shown.map((n, i) => (
          <div key={i} className={`note ${n.kind === 'handover' ? 'handover' : ''} ${n.t >= cur.start ? 'cur' : ''}`}>
            <div className="note-head"><span className="mono">{new Date(n.t).toLocaleString()}</span><span>{n.shift}</span><b>{n.user}</b>{n.station && <span className="dim">{n.station}</span>}{n.tag && <span className="pill mono">{n.tag}</span>}{n.kind === 'handover' && <span className="pill">handover</span>}</div>
            <div className="note-text">{n.text}</div>
          </div>
        ))}
        {!shown.length && <p className="empty">No notes in the last two months.</p>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- station services (edit mode)
export function ServicesSection({ project, update, lock, status }: { project: HmiProject; update: Upd; lock: boolean; status: { opcua?: string; opcuaErr?: string; sync?: string; syncErr?: string; partners?: { station: string; host: string; ok: boolean }[] } }) {
  const o = { ...OPCUA_DEFAULT, ...(project.opcua ?? {}) };
  const setO = (patch: Partial<typeof o>) => update((p) => ({ ...p, opcua: { ...o, ...patch } }));
  const r = project.redundancy ?? { enabled: false, port: 5030, partners: [] };
  const setR = (patch: Partial<typeof r>) => update((p) => ({ ...p, redundancy: { ...r, ...patch } }));
  const shifts = project.shifts?.length ? project.shifts : DEFAULT_SHIFTS;
  const setShifts = (s: { name: string; start: string }[]) => update((p) => ({ ...p, shifts: s }));
  const hbFor = (id: string) => project.tags.filter((t) => plcOf(t) === id && t.writable && ['INT', 'UINT', 'WORD', 'DINT', 'BOOL'].includes(t.type));
  return (
    <>
      {(project.controllers?.length ?? 0) > 0 && <fieldset disabled={lock}>
        <legend>Heartbeat of the further controllers</legend>
        {(project.controllers ?? []).map((c) => (
          <div className="row" key={c.id}>
            <label>{c.name} ({c.id}) heartbeat tag <select value={c.heartbeatTag ?? ''} onChange={(e) => update((p) => ({ ...p, controllers: (p.controllers ?? []).map((x) => (x.id === c.id ? { ...x, heartbeatTag: e.target.value || undefined } : x)) }))}><option value="">(none)</option>{hbFor(c.id).map((t) => <option key={t.name}>{t.name}</option>)}</select></label>
            <label>every <input className="num" value={c.heartbeatS ?? 2} onChange={(e) => { const v = Math.max(1, Math.min(60, Number(e.target.value) || 2)); update((p) => ({ ...p, controllers: (p.controllers ?? []).map((x) => (x.id === c.id ? { ...x, heartbeatS: v } : x)) })); }} /> s</label>
          </div>
        ))}
      </fieldset>}

      <fieldset disabled={lock}>
        <legend>OPC UA server</legend>
        <div className="row">
          <label><input type="checkbox" checked={o.enabled} onChange={(e) => setO({ enabled: e.target.checked })} /> Publish all tags over OPC UA while the runtime runs</label>
          <label>Port <input className="num" value={o.port} onChange={(e) => setO({ port: Math.max(1, Math.min(65535, Number(e.target.value) || 4840)) })} /></label>
          <label><input type="checkbox" checked={o.allowWrite} onChange={(e) => setO({ allowWrite: e.target.checked })} /> Allow writes</label>
          <label><input type="checkbox" checked={o.anonymous} onChange={(e) => setO({ anonymous: e.target.checked })} /> Anonymous access</label>
        </div>
        <p className="hint">Other SCADA, MES or historian systems connect to <span className="mono">opc.tcp://&lt;this PC&gt;:{o.port}/StamPLC</span>. Address space: StamPLC › controller › tag, and StamPLC › controller › object › member. Values carry the PLC link quality. Writes go through this station (Modbus "write" tick in the engineering project) and land in the audit trail as "via OPC UA". Security mode None: use it on the control network only.{status.opcua && <> Running: <b className="mono">{status.opcua}</b></>}{status.opcuaErr && <span className="red"> Error: {status.opcuaErr}</span>}</p>
      </fieldset>

      <fieldset disabled={lock}>
        <legend>Redundant operator stations</legend>
        <div className="row">
          <label><input type="checkbox" checked={r.enabled} onChange={(e) => setR({ enabled: e.target.checked })} /> Share acknowledge, shelving, out of service and shift log with partner stations</label>
          <label>UDP port <input className="num" value={r.port} onChange={(e) => setR({ port: Math.max(1, Math.min(65535, Number(e.target.value) || 5030)) })} /></label>
        </div>
        <div className="row">
          <label>Partner stations <input style={{ width: 320 }} value={r.partners.join(', ')} placeholder="192.168.1.21, 192.168.1.22" onChange={(e) => setR({ partners: e.target.value.split(/[,\s]+/).filter(Boolean) })} /></label>
          <label>Shared key <input type="password" value={r.key ?? ''} placeholder="same on every station" onChange={(e) => setR({ key: e.target.value || undefined })} /></label>
        </div>
        <p className="hint">Every station polls the PLCs on its own (Modbus TCP serves 4 clients), so if one PC fails the others keep the full picture. Each station must have a different station name and the same project name. Messages are signed with the shared key.{status.sync && <> Running: {status.sync}.</>}{status.partners && status.partners.length > 0 && <> Partners: {status.partners.map((x) => `${x.station} (${x.host}) ${x.ok ? 'OK' : 'silent'}`).join(', ')}</>}{status.syncErr && <span className="red"> Error: {status.syncErr}</span>}</p>
      </fieldset>

      <fieldset disabled={lock}>
        <legend>Shifts</legend>
        <div className="row">
          {shifts.map((s, i) => (
            <span key={i} className="shift-def">
              <input value={s.name} onChange={(e) => setShifts(shifts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <input type="time" value={s.start} onChange={(e) => setShifts(shifts.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} />
              <button onClick={() => setShifts(shifts.filter((_, j) => j !== i))} disabled={shifts.length < 2}>✕</button>
            </span>
          ))}
          <button onClick={() => setShifts([...shifts, { name: `Shift ${shifts.length + 1}`, start: '00:00' }])}>Add shift</button>
        </div>
        <p className="hint">Used by the shift log (notes and handover per shift).</p>
      </fieldset>
    </>
  );
}

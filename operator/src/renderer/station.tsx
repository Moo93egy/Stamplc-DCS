// Operator station services: log-in, user accounts and roles, station settings (security, historian,
// heartbeat), audit trail viewer and alarm KPI report.
import { useEffect, useMemo, useState } from 'react';
import type { HmiProject } from '../core/model';
import { HISTORIAN_DEFAULT, PRIORITY_COLOR, PRIORITY_LABEL } from '../core/model';
import type { Engine, HmiEvent } from '../core/engine';
import { ROLE_LABEL, ROLES, auditCsv, makeUser, verifyUser, type AuditEntry, type Role, type UserAccount } from '../plc/users';
import { alarmKpi } from '../core/kpi';
import type { Journal, Historian } from '../core/historian';

export interface Session { user: string; role: Role; fullName?: string }

export function LoginDialog({ users, onLogin, onCancel }: { users: UserAccount[]; onLogin(u: UserAccount): void; onCancel(): void }) {
  const [name, setName] = useState(''), [pw, setPw] = useState(''), [err, setErr] = useState('');
  const go = () => { const u = verifyUser(users, name, pw); if (u) onLogin(u); else { setErr('Unknown user or wrong password'); setPw(''); } };
  return (
    <div className="modal-bg"><div className="modal">
      <h3>Log in</h3>
      <input autoFocus placeholder="user name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
      <input type="password" placeholder="password" value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
      {err && <p className="red">{err}</p>}
      <div className="modal-btns"><button onClick={onCancel}>Cancel</button><button className="primary" onClick={go}>Log in</button></div>
    </div></div>
  );
}

const ROLE_RIGHTS: Record<Role, string> = {
  viewer: 'watch displays, alarms and trends',
  operator: '+ commands, set points, acknowledge',
  shiftlead: '+ shelve, out of service, parameters, bypass',
  engineer: '+ edit displays, tags, alarms',
  admin: '+ users and station settings',
};

/** Station settings page (edit mode): users, security, historian, heartbeat. */
export function StationPage({ project, update, historian, dataLocation, openData, isAdmin, extra }: {
  project: HmiProject; update(fn: (p: HmiProject) => HmiProject): void; historian?: Historian; dataLocation: string; openData?(): void; isAdmin: boolean; extra?: React.ReactNode;
}) {
  const users = project.users ?? [];
  const [name, setName] = useState(''), [role, setRole] = useState<Role>('operator'), [pw, setPw] = useState(''), [full, setFull] = useState(''), [err, setErr] = useState('');
  const [days, setDays] = useState<string[]>([]);
  useEffect(() => { void historian?.days().then(setDays); }, [historian]);
  const setUsers = (u: UserAccount[]) => update((p) => ({ ...p, users: u.length ? u : undefined }));
  const add = () => {
    if (!/^[\w.@-]{2,32}$/.test(name)) { setErr('User names are 2 to 32 letters, digits, . _ @ or -.'); return; }
    if (users.some((u) => u.name.toLowerCase() === name.toLowerCase())) { setErr('That user exists already.'); return; }
    if (pw.length < 4) { setErr('Use a password of at least 4 characters.'); return; }
    setUsers([...users, makeUser(name, users.length === 0 ? 'admin' : role, pw, full || undefined)]);
    setName(''); setPw(''); setFull(''); setErr('');
  };
  const admins = users.filter((u) => u.role === 'admin' && !u.disabled).length;
  const h = { ...HISTORIAN_DEFAULT, ...(project.historian ?? {}) };
  const sec = project.security ?? {};
  const hbCandidates = project.tags.filter((t) => t.writable && t.table && (t.type === 'INT' || t.type === 'UINT' || t.type === 'WORD' || t.type === 'DINT'));
  const lock = !isAdmin && users.length > 0;
  return (
    <div className="page station">
      <h2>Operator station</h2>
      {lock && <p className="hint">Only an administrator can change these settings.</p>}
      <fieldset disabled={lock}>
        <legend>User accounts and roles</legend>
        <p className="hint">Without accounts the station runs open (everyone may operate and edit). The first account is an administrator. Passwords are stored as salted hashes in the HMI project.</p>
        <table className="grid"><thead><tr><th>User</th><th>Name</th><th>Role</th><th>Active</th><th></th></tr></thead><tbody>
          {users.map((u, i) => (
            <tr key={u.name}>
              <td>{u.name}</td><td>{u.fullName}</td>
              <td><select value={u.role} onChange={(e) => setUsers(users.map((x, j) => (j === i ? { ...x, role: e.target.value as Role } : x)))}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></td>
              <td><input type="checkbox" checked={!u.disabled} onChange={(e) => setUsers(users.map((x, j) => (j === i ? { ...x, disabled: !e.target.checked || undefined } : x)))} /></td>
              <td><button onClick={() => setUsers(users.filter((_, j) => j !== i))}>Delete</button></td>
            </tr>
          ))}
          {!users.length && <tr><td colSpan={5} className="empty">No accounts: open station.</td></tr>}
        </tbody></table>
        <div className="row">
          <input placeholder="user name" value={name} onChange={(e) => setName(e.target.value)} />
          <input placeholder="full name" value={full} onChange={(e) => setFull(e.target.value)} />
          <select value={role} disabled={!users.length} onChange={(e) => setRole(e.target.value as Role)}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
          <input type="password" placeholder="password" value={pw} onChange={(e) => setPw(e.target.value)} />
          <button onClick={add}>Add user</button>
        </div>
        {err && <p className="red">{err}</p>}
        {users.length > 0 && admins === 0 && <p className="red">Keep at least one active administrator, or nobody can change users.</p>}
        <table className="grid roles"><tbody>{ROLES.map((r) => <tr key={r}><td>{ROLE_LABEL[r]}</td><td>{ROLE_RIGHTS[r]}</td></tr>)}</tbody></table>
        <div className="row">
          <label>Logged in at start <select value={sec.defaultUser ?? ''} onChange={(e) => update((p) => ({ ...p, security: { ...sec, defaultUser: e.target.value || undefined } }))}><option value="">(nobody: view only)</option>{users.filter((u) => !u.disabled && (u.role === 'viewer' || u.role === 'operator')).map((u) => <option key={u.name}>{u.name}</option>)}</select></label>
          <label>Automatic log-off after <input className="num" value={sec.autoLogoffMin ?? ''} placeholder="never" onChange={(e) => { const v = Number(e.target.value); update((p) => ({ ...p, security: { ...sec, autoLogoffMin: e.target.value && v > 0 ? v : undefined } })); }} /> min idle</label>
        </div>
      </fieldset>

      <fieldset disabled={lock}>
        <legend>Historian</legend>
        <div className="row">
          <label><input type="checkbox" checked={h.enabled} onChange={(e) => update((p) => ({ ...p, historian: { ...h, enabled: e.target.checked } }))} /> Record all reachable tags</label>
          <label>Keep <input className="num" value={h.days} onChange={(e) => { const v = Math.max(1, Math.min(3650, Number(e.target.value) || 30)); update((p) => ({ ...p, historian: { ...h, days: v } })); }} /> days</label>
          <label>Record at least every <input className="num" value={h.heartbeatS} onChange={(e) => { const v = Math.max(1, Math.min(3600, Number(e.target.value) || 60)); update((p) => ({ ...p, historian: { ...h, heartbeatS: v } })); }} /> s</label>
        </div>
        <p className="hint">Values are recorded when they move by more than the tag's deadband (Tags page, default 0.2 % of the tag's range), and at least at the interval above. Files: one CSV per day in the station data folder <span className="mono">{dataLocation}</span>{openData && <> <button onClick={openData}>Open folder</button></>}. {days.length ? `${days.length} days recorded, from ${days[0]}.` : 'Nothing recorded yet.'}</p>
      </fieldset>

      <fieldset disabled={lock}>
        <legend>Communication supervision</legend>
        <div className="row">
          <label>Heartbeat tag <select value={project.plc.heartbeatTag ?? ''} onChange={(e) => update((p) => ({ ...p, plc: { ...p.plc, heartbeatTag: e.target.value || undefined } }))}><option value="">(none)</option>{hbCandidates.map((t) => <option key={t.name}>{t.name}</option>)}</select></label>
          <label>every <input className="num" value={project.plc.heartbeatS ?? 2} onChange={(e) => { const v = Math.max(1, Math.min(60, Number(e.target.value) || 2)); update((p) => ({ ...p, plc: { ...p.plc, heartbeatS: v } })); }} /> s</label>
        </div>
        <p className="hint">The station writes a counter to this tag. In the PLC, a DCS_COMMWD object (process object "Station watchdog") turns OK off when the counter stops, so the program can go to a safe state when no operator station watches the plant.</p>
        <div className="row"><label>Station name in events and audit trail <input value={project.station ?? ''} placeholder="computer name" onChange={(e) => update((p) => ({ ...p, station: e.target.value || undefined }))} /></label></div>
      </fieldset>
      {extra}
    </div>
  );
}

export function AuditPage({ journal, onExport }: { journal: Journal; onExport(csv: string): void }) {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [filter, setFilter] = useState('');
  const [months, setMonths] = useState(1);
  const load = () => void journal.auditEntries(months).then(setRows);
  useEffect(load, [journal, months]);
  const shown = rows.filter((r) => !filter || JSON.stringify(r).toLowerCase().includes(filter.toLowerCase())).slice(0, 2000);
  return (
    <div className="page">
      <div className="page-head">
        <h2>Audit trail</h2>
        <select value={months} onChange={(e) => setMonths(Number(e.target.value))}><option value={1}>This month</option><option value={3}>3 months</option><option value={12}>12 months</option></select>
        <input placeholder="filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button onClick={load}>Refresh</button>
        <button onClick={() => onExport(auditCsv(rows))}>Export CSV</button>
      </div>
      <table className="grid events">
        <thead><tr><th>Time</th><th>User</th><th>Station</th><th>Action</th><th>Target</th><th>Old</th><th>New</th><th>Detail</th></tr></thead>
        <tbody>
          {shown.map((r, i) => <tr key={i}><td className="mono">{new Date(r.time).toLocaleString()}</td><td>{r.user}</td><td>{r.station}</td><td>{r.action}</td><td className="mono">{r.target}</td><td className="mono">{r.oldValue}</td><td className="mono">{r.newValue}</td><td>{r.detail}</td></tr>)}
          {!shown.length && <tr><td colSpan={8} className="empty">No entries.</td></tr>}
        </tbody>
      </table>
      <p className="hint">The audit trail is append-only: one file per month in the station data folder.</p>
    </div>
  );
}

export function KpiPage({ journal, eng, onExport }: { journal: Journal; eng: Engine; onExport(csv: string): void }) {
  const [hours, setHours] = useState(24);
  const [events, setEvents] = useState<HmiEvent[] | null>(null);
  useEffect(() => { setEvents(null); void journal.events(Math.ceil(hours / 24) + 1).then(setEvents); }, [journal, hours]);
  const now = Date.now();
  const k = useMemo(() => (events ? alarmKpi(events, now - hours * 3600000, now) : null), [events, hours]); // eslint-disable-line react-hooks/exhaustive-deps
  const standing = [...eng.alarms.values()].filter((a) => a.active && now - a.since > 24 * 3600000);
  const shelved = eng.project.alarms.filter((a) => eng.isShelved(a.id)).length;
  const prioTotal = k ? k.priority.reduce((s, x) => s + x, 0) || 1 : 1;
  const grade = !k ? '' : k.avgPer10 <= 1 ? 'very likely acceptable' : k.avgPer10 <= 2 ? 'manageable' : 'over-loaded';
  const csv = () => {
    if (!k) return '';
    const L = ['Alarm KPI report', `From;${new Date(k.from).toISOString()}`, `To;${new Date(k.to).toISOString()}`, `Alarms;${k.total}`, `Average per 10 min;${k.avgPer10.toFixed(2)}`, `Max per 10 min;${k.maxPer10}`, `Flood periods %;${k.floodPct.toFixed(2)}`, `Acknowledges;${k.acks}`, `Operator actions;${k.operatorActions}`, '', 'Top alarms;Tag;Count;%', ...k.top.map((t) => `"${t.text}";${t.tag ?? ''};${t.count};${t.pct.toFixed(1)}`), '', 'Chattering;Tag;Count', ...k.chattering.map((t) => `"${t.text}";${t.tag ?? ''};${t.count}`)];
    return L.join('\r\n');
  };
  return (
    <div className="page kpi">
      <div className="page-head">
        <h2>Alarm performance</h2>
        {[8, 24, 168, 720].map((h) => <button key={h} className={hours === h ? 'on' : ''} onClick={() => setHours(h)}>{h < 48 ? `${h} h` : `${h / 24} days`}</button>)}
        <button disabled={!k} onClick={() => onExport(csv())}>Export CSV</button>
      </div>
      {!k ? <p className="hint">Reading the event journal…</p> : <>
        <div className="kpi-tiles">
          <div className="tile"><b>{k.total}</b><span>alarms</span></div>
          <div className="tile"><b>{k.avgPer10.toFixed(2)}</b><span>per 10 min average ({grade}; target ≤ 1)</span></div>
          <div className="tile"><b>{k.maxPer10}</b><span>max per 10 min</span></div>
          <div className={`tile ${k.floodPct > 1 ? 'warn' : ''}`}><b>{k.floodPct.toFixed(1)} %</b><span>of time in flood (&gt; 10 / 10 min; target &lt; 1 %)</span></div>
          <div className={`tile ${standing.length ? 'warn' : ''}`}><b>{standing.length}</b><span>standing &gt; 24 h</span></div>
          <div className="tile"><b>{shelved}</b><span>shelved now</span></div>
          <div className="tile"><b>{eng.oos.size}</b><span>out of service</span></div>
          <div className={`tile ${k.chattering.length ? 'warn' : ''}`}><b>{k.chattering.length}</b><span>chattering</span></div>
        </div>
        <div className="kpi-cols">
          <div>
            <h3>Top 10 most frequent</h3>
            <table className="grid"><thead><tr><th>Alarm</th><th>Count</th><th>%</th></tr></thead><tbody>
              {k.top.map((t) => <tr key={t.text + t.tag}><td>{t.text}</td><td className="r">{t.count}</td><td className="r">{t.pct.toFixed(1)}</td></tr>)}
              {!k.top.length && <tr><td colSpan={3} className="empty">No alarms in this period.</td></tr>}
            </tbody></table>
            {k.top.length > 0 && <p className="hint">The top 10 give {k.top.reduce((s, t) => s + t.pct, 0).toFixed(0)} % of all alarms. Fixing these first (limits, delays, deadbands, suppression) helps most.</p>}
          </div>
          <div>
            <h3>Priority distribution</h3>
            <table className="grid"><thead><tr><th>Priority</th><th>Count</th><th>%</th><th>Guide</th></tr></thead><tbody>
              {[1, 2, 3, 4].map((p) => <tr key={p}><td><span className="ab-prio" style={{ background: PRIORITY_COLOR[p] }}>{p}</span> {PRIORITY_LABEL[p]}</td><td className="r">{k.priority[p]}</td><td className="r">{((100 * k.priority[p]) / prioTotal).toFixed(0)}</td><td className="dim">{['', '~5 %', '~15 %', '~80 %', ''][p]}</td></tr>)}
            </tbody></table>
            <h3>Chattering alarms</h3>
            <table className="grid"><tbody>
              {k.chattering.map((t) => <tr key={t.text + t.tag}><td>{t.text}</td><td className="r">{t.count}</td></tr>)}
              {!k.chattering.length && <tr><td className="empty">None.</td></tr>}
            </tbody></table>
            <h3>Flood periods</h3>
            <table className="grid"><tbody>
              {k.floods.slice(-20).map((f) => <tr key={f.start}><td className="mono">{new Date(f.start).toLocaleString()}</td><td className="r">{f.count} alarms</td></tr>)}
              {!k.floods.length && <tr><td className="empty">None.</td></tr>}
            </tbody></table>
          </div>
        </div>
      </>}
    </div>
  );
}

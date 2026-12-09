// Users, login, roles and the audit trail of the engineering tool (local to this computer).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { auditCsv, AuditEntry, can, makeUser, Permission, Role, ROLE_LABEL, ROLES, UserAccount, verifyUser } from '../core/users';
import { exportText } from './host';

const USERS_KEY = 'splc.users', AUDIT_KEY = 'splc.audit', AUDIT_MAX = 5000;
const load = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : d; } catch { return d; } };
const station = () => (typeof navigator !== 'undefined' ? `Engineering ${navigator.platform || ''}`.trim() : 'Engineering');

export interface Security {
  users: UserAccount[];
  user: UserAccount | null;      // null and no users configured = open (unsecured) mode
  open: boolean;                 // no accounts configured: everyone has full rights
  role: Role;
  can: (p: Permission) => boolean;
  login: (name: string, pw: string) => boolean;
  logout: () => void;
  setUsers: (u: UserAccount[]) => void;
  audit: (e: Omit<AuditEntry, 'time' | 'user' | 'station'>) => void;
  entries: () => AuditEntry[];
  who: string;
}

export function useSecurity(): Security {
  const [users, setUsersState] = useState<UserAccount[]>(() => load(USERS_KEY, []));
  const [user, setUser] = useState<UserAccount | null>(null);
  const open = users.length === 0;
  const role: Role = open ? 'admin' : user?.role ?? 'viewer';
  const who = user?.name ?? (open ? 'engineer' : 'not logged in');
  const audit = useCallback((e: Omit<AuditEntry, 'time' | 'user' | 'station'>) => {
    const list = load<AuditEntry[]>(AUDIT_KEY, []);
    list.push({ time: new Date().toISOString(), user: who, station: station(), ...e });
    localStorage.setItem(AUDIT_KEY, JSON.stringify(list.slice(-AUDIT_MAX)));
  }, [who]);
  const login = (name: string, pw: string) => {
    const u = verifyUser(users, name, pw);
    const list = load<AuditEntry[]>(AUDIT_KEY, []);
    list.push({ time: new Date().toISOString(), user: name, station: station(), action: u ? 'login' : 'login failed' });
    localStorage.setItem(AUDIT_KEY, JSON.stringify(list.slice(-AUDIT_MAX)));
    if (u) setUser(u);
    return !!u;
  };
  const logout = () => { if (user) audit({ action: 'logout' }); setUser(null); };
  const setUsers = (u: UserAccount[]) => { localStorage.setItem(USERS_KEY, JSON.stringify(u)); setUsersState(u); audit({ action: 'users changed', detail: u.map((x) => `${x.name}:${x.role}${x.disabled ? ' (disabled)' : ''}`).join(', ') }); };
  return { users, user, open, role, can: (p) => can(role, p), login, logout, setUsers, audit, entries: () => load(AUDIT_KEY, []), who };
}

// ------------------------------------------------------------------ small modal toolkit
export function Modal({ title, children, onClose, wide }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div className="modal-back" onMouseDown={onClose}>
      <div className={`modal ${wide ? 'wide' : ''}`} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-title">{title}<button className="tiny close" onClick={onClose}>✕</button></div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

type Ask = { title: string; label: string; password?: boolean; initial?: string; ok?: string; resolve: (v: string | null) => void };
/** Promise-based text/password prompt (window.prompt does not work in Electron). */
export function useAsk() {
  const [ask, setAsk] = useState<Ask | null>(null);
  const fn = useCallback((title: string, label: string, opts: { password?: boolean; initial?: string; ok?: string } = {}) =>
    new Promise<string | null>((resolve) => setAsk({ title, label, ...opts, resolve })), []);
  const node = ask && <AskDialog a={ask} done={(v) => { ask.resolve(v); setAsk(null); }} />;
  return { ask: fn, node };
}
function AskDialog({ a, done }: { a: Ask; done: (v: string | null) => void }) {
  const [v, setV] = useState(a.initial ?? '');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <Modal title={a.title} onClose={() => done(null)}>
      <label className="block">{a.label}<input ref={ref} type={a.password ? 'password' : 'text'} value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') done(v); if (e.key === 'Escape') done(null); }} /></label>
      <div className="modal-buttons"><button onClick={() => done(null)}>Cancel</button><button className="primary" onClick={() => done(v)}>{a.ok ?? 'OK'}</button></div>
    </Modal>
  );
}

export function LoginDialog({ sec, onClose }: { sec: Security; onClose: () => void }) {
  const [name, setName] = useState(''), [pw, setPw] = useState(''), [err, setErr] = useState('');
  const go = () => { if (sec.login(name, pw)) onClose(); else setErr('Wrong user name or password.'); };
  return (
    <Modal title="Log in" onClose={onClose}>
      <label className="block">User<input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="block">Password<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} /></label>
      {err && <div className="msg error">{err}</div>}
      <div className="modal-buttons"><button onClick={onClose}>Cancel</button><button className="primary" onClick={go}>Log in</button></div>
    </Modal>
  );
}

export function UsersDialog({ sec, onClose }: { sec: Security; onClose: () => void }) {
  const [list, setList] = useState<UserAccount[]>(sec.users);
  const [name, setName] = useState(''), [role, setRole] = useState<Role>('engineer'), [pw, setPw] = useState(''), [err, setErr] = useState('');
  const add = () => {
    if (!/^[\w.@-]{2,32}$/.test(name)) { setErr('User names are 2 to 32 letters, digits, . _ @ or -.'); return; }
    if (list.some((u) => u.name.toLowerCase() === name.toLowerCase())) { setErr('That user exists already.'); return; }
    if (pw.length < 4) { setErr('Use a password of at least 4 characters.'); return; }
    const next = [...list, makeUser(name, list.length === 0 ? 'admin' : role, pw)];
    setList(next); setName(''); setPw(''); setErr('');
  };
  const admins = list.filter((u) => u.role === 'admin' && !u.disabled).length;
  return (
    <Modal title="User accounts" onClose={onClose} wide>
      <div className="hint">With no accounts the tool runs open: everyone may edit and download. The first account is always an administrator. Accounts are kept on this computer.</div>
      <table className="grid">
        <thead><tr><th>User</th><th>Role</th><th>Active</th><th /></tr></thead>
        <tbody>
          {list.map((u, i) => (
            <tr key={u.name}>
              <td>{u.name}</td>
              <td><select value={u.role} onChange={(e) => setList(list.map((x, j) => (j === i ? { ...x, role: e.target.value as Role } : x)))}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></td>
              <td className="c"><input type="checkbox" checked={!u.disabled} onChange={(e) => setList(list.map((x, j) => (j === i ? { ...x, disabled: !e.target.checked || undefined } : x)))} /></td>
              <td><button className="tiny" onClick={() => setList(list.filter((_, j) => j !== i))}>Delete</button></td>
            </tr>
          ))}
          {!list.length && <tr><td colSpan={4} className="muted c">No accounts (open mode).</td></tr>}
        </tbody>
      </table>
      <div className="row">
        <input placeholder="user name" value={name} onChange={(e) => setName(e.target.value)} />
        <select value={role} disabled={list.length === 0} onChange={(e) => setRole(e.target.value as Role)}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
        <input type="password" placeholder="password" value={pw} onChange={(e) => setPw(e.target.value)} />
        <button onClick={add}>Add</button>
      </div>
      {err && <div className="msg error">{err}</div>}
      {list.length > 0 && admins === 0 && <div className="msg error">Keep at least one active administrator.</div>}
      <div className="modal-buttons"><button onClick={onClose}>Cancel</button><button className="primary" disabled={list.length > 0 && admins === 0} onClick={() => { sec.setUsers(list); onClose(); }}>Save</button></div>
    </Modal>
  );
}

export function AuditView({ sec }: { sec: Security }) {
  const [filter, setFilter] = useState('');
  const [tick, setTick] = useState(0);
  const all = useMemo(() => sec.entries().slice().reverse(), [sec, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = all.filter((e) => !filter || Object.values(e).join(' ').toLowerCase().includes(filter.toLowerCase()));
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Audit trail <small>Who changed what on the controllers from this computer: downloads, online changes, writes, forces, starts and stops, firmware updates, logins.</small></div>
      <div className="toolbar small">
        <input placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 220 }} />
        <button onClick={() => setTick(tick + 1)}>Refresh</button>
        <button onClick={() => exportText(auditCsv(all.slice().reverse()), 'audit-trail.csv', 'csv')}>Export CSV…</button>
        <span className="muted">{rows.length} of {all.length} entries</span>
      </div>
      <table className="grid">
        <thead><tr><th>Time</th><th>User</th><th>Action</th><th>Target</th><th>Old</th><th>New</th><th>Detail</th></tr></thead>
        <tbody>
          {rows.slice(0, 1000).map((e, i) => (
            <tr key={i}><td className="mono">{new Date(e.time).toLocaleString()}</td><td>{e.user}</td><td>{e.action}</td><td>{e.target}</td><td>{e.oldValue}</td><td>{e.newValue}</td><td>{e.detail}</td></tr>
          ))}
          {!rows.length && <tr><td colSpan={7} className="muted c">No entries.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

// User accounts, roles and the audit trail, shared by StamPLC Engineering and StamPLC Operator
// (the operator tool keeps a copy in src/plc/users.ts).
import { hashPassword } from './sha256';

export type Role = 'viewer' | 'operator' | 'shiftlead' | 'engineer' | 'admin';
export const ROLES: Role[] = ['viewer', 'operator', 'shiftlead', 'engineer', 'admin'];
export const ROLE_LABEL: Record<Role, string> = { viewer: 'Viewer', operator: 'Operator', shiftlead: 'Shift lead', engineer: 'Engineer', admin: 'Administrator' };

export type Permission =
  | 'monitor'        // see values
  | 'operate'        // commands, set points, acknowledge
  | 'shelve'         // shelve / suppress alarms, out of service
  | 'tune'           // write engineering parameters (limits, PID tuning)
  | 'force'          // write and force variables online (IDE)
  | 'download'       // download, online change, start/stop, firmware update
  | 'edit'           // change the project
  | 'admin';         // users, device password, leave kiosk

const MIN_ROLE: Record<Permission, Role> = {
  monitor: 'viewer', operate: 'operator', shelve: 'shiftlead', tune: 'shiftlead', force: 'engineer', download: 'engineer', edit: 'engineer', admin: 'admin',
};
export const can = (role: Role | undefined, p: Permission) => ROLES.indexOf(role ?? 'viewer') >= ROLES.indexOf(MIN_ROLE[p]);

export interface UserAccount { name: string; role: Role; salt: string; hash: string; disabled?: boolean; fullName?: string }

const randomSalt = () => [...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, '0')).join('');
export function makeUser(name: string, role: Role, password: string, fullName?: string): UserAccount {
  const salt = randomSalt();
  return { name: name.trim(), role, salt, hash: hashPassword(password, salt), ...(fullName ? { fullName } : {}) };
}
export function verifyUser(users: UserAccount[], name: string, password: string): UserAccount | null {
  const u = users.find((x) => x.name.toLowerCase() === name.trim().toLowerCase() && !x.disabled);
  return u && hashPassword(password, u.salt) === u.hash ? u : null;
}

export interface AuditEntry {
  time: string;          // ISO 8601
  user: string;
  station: string;       // computer / tool
  action: string;        // e.g. "download", "write", "force", "ack", "shelve", "login"
  target?: string;       // tag / object / device
  oldValue?: string;
  newValue?: string;
  detail?: string;
}

export function auditCsv(entries: AuditEntry[]): string {
  const esc = (v?: string) => { const s = v ?? ''; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '﻿Time,User,Station,Action,Target,Old value,New value,Detail\r\n' +
    entries.map((e) => [e.time, e.user, e.station, e.action, e.target, e.oldValue, e.newValue, e.detail].map(esc).join(',')).join('\r\n') + '\r\n';
}

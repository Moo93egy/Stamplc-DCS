// Lateral communication between StamPLCs (peer-to-peer variables over Modbus TCP, protocol.md 4.9.5).
// A peer link names another controller (its IP address) and a list of items: read a value the peer
// serves on its Modbus map into a local tag, or write a local tag to a writable register of the peer.
// Items can be picked from the peer's engineering project (its tag list and process objects).
// Generated: <LINK>_ST : ARRAY[0..n-1] OF WORD (poll status per item) and <LINK>_OK : BOOL (all items good),
// plus program PEERS (first program of the fastest task) that computes <LINK>_OK.
import type { PollEntry } from './devconfig';
import { modbusWidth, parseModbus, type Tag } from './tags';
import { assignObjectRegisters, memberOffsets, objectType, type ProcessObject } from './objects';

export interface PeerItem {
  dir: 'read' | 'write';
  local: string;                       // local global tag
  table: 'coil' | 'di' | 'hr' | 'ir';  // table on the peer
  reg: number;                         // 0-based register / coil on the peer
  remote?: string;                     // name in the peer project (information)
  swap?: boolean;
}
export interface PeerLink { name: string; host: string; port?: number; unit?: number; periodMs: number; items: PeerItem[]; project?: string; comment?: string }

export interface PeerDiag { index: number; message: string; severity: 'error' | 'warning' }

const ID = /^[A-Za-z_][A-Za-z0-9_]{0,23}$/;

export function checkPeers(links: PeerLink[], tags: Tag[]): PeerDiag[] {
  const out: PeerDiag[] = [];
  const tagType = new Map(tags.map((t) => [t.name.toUpperCase(), t.type.trim().toUpperCase()]));
  const hosts = new Set<string>();
  links.forEach((l, i) => {
    const e = (message: string, severity: 'error' | 'warning' = 'error') => out.push({ index: i, message: `${l.name || `link ${i + 1}`}: ${message}`, severity });
    if (!ID.test(l.name)) e('the name must be an identifier');
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(l.host)) e('the peer needs an IPv4 address');
    hosts.add(l.host);
    if (!l.items.length) e('no items', 'warning');
    l.items.forEach((it, k) => {
      const where = `item ${k + 1} (${it.local})`;
      const ty = tagType.get(it.local.toUpperCase());
      if (!ty) { e(`${where}: local tag does not exist`); return; }
      if (it.dir === 'write' && (it.table === 'di' || it.table === 'ir')) e(`${where}: ${it.table === 'di' ? 'discrete inputs' : 'input registers'} cannot be written`);
      const bits = it.table === 'coil' || it.table === 'di';
      if (bits !== (ty === 'BOOL')) e(`${where}: ${bits ? 'coils and discrete inputs need a BOOL tag' : 'registers need a non-BOOL tag'}`);
      if (!modbusWidth(ty, it.table)) e(`${where}: type ${ty} cannot be exchanged over Modbus`);
    });
  });
  if (hosts.size > 4) out.push({ index: 0, message: `${hosts.size} peer addresses; together with Modbus TCP poll entries the device talks to at most 4 hosts`, severity: 'error' });
  return out;
}

export function peerStatusTags(links: PeerLink[]): Tag[] {
  return links.filter((l) => l.items.length).flatMap((l) => [
    { name: `${l.name}_ST`, type: `ARRAY[0..${l.items.length - 1}] OF WORD`, comment: `peer ${l.name} (${l.host}) status per item` },
    { name: `${l.name}_OK`, type: 'BOOL', comment: `peer ${l.name}: all items good` },
  ]);
}

const FC: Record<string, { read: number; write: number }> = { coil: { read: 1, write: 15 }, di: { read: 2, write: 0 }, hr: { read: 3, write: 16 }, ir: { read: 4, write: 0 } };

export function peerPoll(links: PeerLink[]): PollEntry[] {
  return links.flatMap((l) => l.items.map((it, k) => ({
    via: 'tcp' as const, host: l.host, port: l.port || 502, unit: l.unit || 1,
    fc: it.dir === 'read' ? FC[it.table].read : FC[it.table].write, start: it.reg, tag: it.local, periodMs: l.periodMs || 500,
    statusTag: `${l.name}_ST[${k}]`, swap: it.swap, comment: `peer ${l.name}: ${it.dir} ${it.remote ?? `${it.table} ${it.reg}`}`,
  })));
}

export function peersProgram(links: PeerLink[]): string | null {
  const ls = links.filter((l) => l.items.length);
  if (!ls.length) return null;
  const lines = ['PROGRAM PEERS', '(* generated from the peer links: link quality *)'];
  for (const l of ls) lines.push(`${l.name}_OK := ${l.items.map((_, k) => `((${l.name}_ST[${k}] AND 16#00FF) = 0)`).join(' AND ')};`);
  lines.push('END_PROGRAM', '');
  return lines.join('\n');
}

/** Values a peer project serves over Modbus: its tags with a Modbus register and its process object members. */
export function peerOffer(peer: { tags?: Tag[]; objects?: ProcessObject[]; comms?: { swapWords?: boolean } }): { name: string; type: string; table: PeerItem['table']; reg: number; writable: boolean; comment?: string; swap?: boolean }[] {
  const out: ReturnType<typeof peerOffer> = [];
  const swapWords = !!peer.comms?.swapWords;
  for (const t of peer.tags ?? []) {
    const r = parseModbus(t.modbus);
    if (!r) continue;
    const ty = t.type.trim().toUpperCase();
    out.push({ name: t.name, type: ty, table: r.table as PeerItem['table'], reg: r.reg, writable: !!t.modbusWrite && (r.table === 'hr' || r.table === 'coil'), comment: t.comment, swap: swapWords && ['DINT', 'UDINT', 'DWORD', 'REAL', 'TIME'].includes(ty) ? true : undefined });
  }
  for (const o of assignObjectRegisters(peer.objects ?? [])) {
    const ot = objectType(o.type);
    if (!ot || o.hr === undefined) continue;
    for (const { member, offset } of memberOffsets(ot)) {
      out.push({ name: `${o.name}.${member.name}`, type: member.type, table: 'hr', reg: o.hr + offset, writable: member.access !== 'r', comment: `${o.name}: ${member.text}`, swap: swapWords && ['DINT', 'REAL', 'TIME'].includes(member.type) ? true : undefined });
    }
  }
  return out;
}

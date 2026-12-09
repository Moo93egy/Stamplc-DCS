// CSV import/export of the variable list and the process objects (bulk engineering in a spreadsheet).
import type { Tag } from './tags';
import type { ProcessObject } from './objects';

/** RFC 4180 parse; accepts ',' or ';' (Excel in many locales) as separator. */
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^﻿/, '');
  const first = t.split(/\r?\n/, 1)[0] ?? '';
  const sep = (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

const esc = (v: unknown) => { const s = v === undefined || v === null ? '' : String(v); return /[",;\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const toCsv = (rows: unknown[][]) => '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
const yes = (s: string | undefined) => /^(1|y|yes|true|x|ja|oui)$/i.test((s ?? '').trim());

const TAG_COLS = ['Name', 'Type', 'IO', 'Init', 'Retain', 'Constant', 'Modbus', 'ModbusWrite', 'Comment', 'Mqtt'];
export function tagsToCsv(tags: Tag[]): string {
  return toCsv([TAG_COLS, ...tags.map((t) => [t.name, t.type, t.io, t.init, t.retain ? 1 : '', t.constant ? 1 : '', t.modbus, t.modbusWrite ? 1 : '', t.comment, t.mqtt ? 1 : ''])]);
}

function headerIndex(head: string[], cols: string[]): Record<string, number> {
  const h = head.map((x) => x.trim().toLowerCase().replace(/[^a-z]/g, ''));
  return Object.fromEntries(cols.map((c) => [c, h.indexOf(c.toLowerCase())]));
}

/** Parse tags from CSV; rows with an existing name update that tag (merge), others are appended. */
export function mergeTagsCsv(existing: Tag[], text: string): { tags: Tag[]; added: number; updated: number; errors: string[] } {
  const rows = parseCsv(text);
  const errors: string[] = [];
  if (!rows.length) return { tags: existing, added: 0, updated: 0, errors: ['the file is empty'] };
  const ix = headerIndex(rows[0], TAG_COLS);
  if (ix.Name < 0 || ix.Type < 0) return { tags: existing, added: 0, updated: 0, errors: ['the first row must name the columns, at least Name and Type'] };
  const out = [...existing];
  let added = 0, updated = 0;
  rows.slice(1).forEach((r, k) => {
    const get = (c: string) => (ix[c] >= 0 ? (r[ix[c]] ?? '').trim() : undefined);
    const name = get('Name') ?? '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { errors.push(`row ${k + 2}: "${name}" is not a valid name`); return; }
    const t: Tag = { name, type: get('Type') || 'BOOL' };
    const set = <K extends keyof Tag>(key: K, v: Tag[K] | undefined) => { if (v !== undefined && v !== '' && v !== false) t[key] = v; };
    set('io', get('IO')?.toUpperCase()); set('init', get('Init')); set('retain', yes(get('Retain')) || undefined);
    set('constant', yes(get('Constant')) || undefined); set('modbus', get('Modbus')); set('modbusWrite', yes(get('ModbusWrite')) || undefined); set('comment', get('Comment')); set('mqtt', yes(get('Mqtt')) || undefined);
    const i = out.findIndex((x) => x.name.toUpperCase() === name.toUpperCase());
    if (i >= 0) { out[i] = t; updated++; } else { out.push(t); added++; }
  });
  return { tags: out, added, updated, errors };
}

const OBJ_COLS = ['Name', 'Type', 'Area', 'Unit', 'Retain', 'HR', 'Comment'];
export function objectsToCsv(objs: ProcessObject[]): string {
  return toCsv([OBJ_COLS, ...objs.map((o) => [o.name, o.type, o.area, o.unit, o.retain ? 1 : '', o.hr, o.comment])]);
}
export function mergeObjectsCsv(existing: ProcessObject[], text: string): { objects: ProcessObject[]; added: number; updated: number; errors: string[] } {
  const rows = parseCsv(text);
  if (!rows.length) return { objects: existing, added: 0, updated: 0, errors: ['the file is empty'] };
  const ix = headerIndex(rows[0], OBJ_COLS);
  if (ix.Name < 0 || ix.Type < 0) return { objects: existing, added: 0, updated: 0, errors: ['the first row must name the columns, at least Name and Type'] };
  const out = [...existing]; const errors: string[] = [];
  let added = 0, updated = 0;
  rows.slice(1).forEach((r, k) => {
    const get = (c: string) => (ix[c] >= 0 ? (r[ix[c]] ?? '').trim() : '');
    const name = get('Name');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { errors.push(`row ${k + 2}: "${name}" is not a valid name`); return; }
    let type = get('Type').toUpperCase();
    if (type && !type.startsWith('DCS_')) type = `DCS_${type}`;
    const hr = get('HR') ? parseInt(get('HR').replace(/^HR\s*/i, '')) : undefined;
    const o: ProcessObject = { name, type, ...(get('Area') ? { area: get('Area') } : {}), ...(get('Unit') ? { unit: get('Unit') } : {}),
      ...(yes(get('Retain')) ? { retain: true } : {}), ...(hr !== undefined && !isNaN(hr) ? { hr } : {}), ...(get('Comment') ? { comment: get('Comment') } : {}) };
    const i = out.findIndex((x) => x.name.toUpperCase() === name.toUpperCase());
    if (i >= 0) { out[i] = o; updated++; } else { out.push(o); added++; }
  });
  return { objects: out, added, updated, errors };
}

// Persistent historian, event journal and audit trail of the operator station.
// Everything is plain text in the station's data folder, one file per day (historian, events) or
// month (audit), so files can be copied, opened in a spreadsheet and deleted by age:
//   hist/YYYY-MM-DD.csv       time_ms,TAG,value       (sample on change with deadband + heartbeat)
//   soe/YYYY-MM-DD.jsonl      sequence of events read from the controllers (PLC time stamps)
//   events/YYYY-MM-DD.jsonl   one HmiEvent per line
//   audit/YYYY-MM.jsonl       one AuditEntry per line (append only)
import type { SoeRecord } from './soe';
import type { HmiTag, HistorianSettings, ShiftNote } from './model';
import type { HmiEvent } from './engine';
import type { AuditEntry } from '../plc/users';

export interface DataStore {
  append(rel: string, text: string): Promise<void>;
  read(rel: string): Promise<string | null>;
  write(rel: string, text: string): Promise<void>;
  list(dir: string): Promise<string[]>;
  remove(rel: string): Promise<void>;
  location?: string;
}

/** In-memory store (browser development build and tests). */
export function memoryStore(): DataStore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    location: 'memory',
    append: async (rel, text) => { files.set(rel, (files.get(rel) ?? '') + text); },
    read: async (rel) => files.get(rel) ?? null,
    write: async (rel, text) => { files.set(rel, text); },
    list: async (dir) => [...files.keys()].filter((k) => k.startsWith(dir + '/')).map((k) => k.slice(dir.length + 1)),
    remove: async (rel) => { files.delete(rel); },
  };
}

const pad = (n: number) => String(n).padStart(2, '0');
export const dayKey = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const monthKey = (t: number) => dayKey(t).slice(0, 7);
const dayStart = (key: string) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };

export type Series = { t: number[]; v: number[] };

export class Historian {
  private last = new Map<string, { t: number; v: number }>();
  private buf: string[] = [];
  private bufDay = '';
  private timer?: ReturnType<typeof setInterval>;
  private cache = new Map<string, Map<string, Series>>();   // finished days, parsed
  written = 0;
  lastError = '';

  constructor(private store: DataStore, private tag: (key: string) => HmiTag | undefined, public settings: HistorianSettings) {}

  start() {
    this.stop();
    this.timer = setInterval(() => void this.flush(), 5000);
    void this.prune();
  }
  stop() { clearInterval(this.timer); this.timer = undefined; void this.flush(); }

  /** Called for every polled value; records it when it moved more than the deadband or the heartbeat is due. */
  sample(key: string, v: number, t: number) {
    if (!this.settings.enabled) return;
    const tag = this.tag(key);
    if (!tag || tag.hist === false || tag.cmd) return;
    const l = this.last.get(key);
    const db = tag.type === 'BOOL' ? 0 : tag.histDb ?? (tag.min !== undefined && tag.max !== undefined ? Math.abs(tag.max - tag.min) * 0.002 : 0);
    const changed = !l || (tag.type === 'BOOL' ? v !== l.v : Math.abs(v - l.v) > db || Number.isNaN(v) !== Number.isNaN(l.v));
    if (!changed && t - l!.t < this.settings.heartbeatS * 1000) return;
    this.last.set(key, { t, v });
    const day = dayKey(t);
    if (this.bufDay && day !== this.bufDay) void this.flush();
    this.bufDay = day;
    this.buf.push(`${t},${key},${Number.isInteger(v) ? v : Number(v.toPrecision(7))}`);
    if (this.buf.length > 2000) void this.flush();
  }

  async flush() {
    if (!this.buf.length) return;
    const lines = this.buf, day = this.bufDay;
    this.buf = [];
    try { await this.store.append(`hist/${day}.csv`, lines.join('\n') + '\n'); this.written += lines.length; this.lastError = ''; }
    catch (e) { this.lastError = e instanceof Error ? e.message : String(e); }
  }

  /** Delete day files older than the retention. */
  async prune(now = Date.now()) {
    const limit = dayKey(now - this.settings.days * 86400000);
    for (const dir of ['hist', 'events']) {
      for (const f of await this.store.list(dir).catch(() => [] as string[])) {
        const k = f.replace(/\.(csv|jsonl)$/, '');
        if (/^\d{4}-\d\d-\d\d$/.test(k) && k < limit) await this.store.remove(`${dir}/${f}`).catch(() => undefined);
      }
    }
  }

  private async day(key: string, today: string): Promise<Map<string, Series>> {
    const c = this.cache.get(key);
    if (c) return c;
    const text = (await this.store.read(`hist/${key}.csv`).catch(() => null)) ?? '';
    const out = new Map<string, Series>();
    for (const line of text.split('\n')) {
      if (!line) continue;
      const a = line.indexOf(','), b = line.indexOf(',', a + 1);
      if (a < 0 || b < 0) continue;
      const tag = line.slice(a + 1, b);
      let s = out.get(tag);
      if (!s) { s = { t: [], v: [] }; out.set(tag, s); }
      s.t.push(Number(line.slice(0, a))); s.v.push(Number(line.slice(b + 1)));
    }
    if (key !== today) { this.cache.set(key, out); if (this.cache.size > 14) this.cache.delete(this.cache.keys().next().value!); }
    return out;
  }

  /** Recorded values of the tags between t0 and t1, plus the last value before t0 (so steps start at the left edge). */
  async query(tags: string[], t0: number, t1: number, now = Date.now()): Promise<Map<string, Series>> {
    await this.flush();
    const keys = tags.map((t) => t.toUpperCase());
    const res = new Map<string, Series>(keys.map((k) => [k, { t: [], v: [] }]));
    const today = dayKey(now);
    const before = new Map<string, { t: number; v: number }>();
    // the day before t0 gives the starting value
    for (let d = dayStart(dayKey(t0)) - 86400000; d <= t1; d += 86400000) {
      const k = dayKey(d + 3600000 * 3);    // DST-safe
      const data = await this.day(k, today);
      for (const key of keys) {
        const s = data.get(key);
        if (!s) continue;
        const r = res.get(key)!;
        for (let i = 0; i < s.t.length; i++) {
          if (s.t[i] < t0) before.set(key, { t: s.t[i], v: s.v[i] });
          else if (s.t[i] <= t1) { r.t.push(s.t[i]); r.v.push(s.v[i]); }
        }
      }
    }
    for (const [key, b] of before) { const r = res.get(key)!; r.t.unshift(b.t); r.v.unshift(b.v); }
    return res;
  }

  /** Days that have historian files. */
  async days(): Promise<string[]> {
    return (await this.store.list('hist').catch(() => [] as string[])).map((f) => f.replace(/\.csv$/, '')).sort();
  }
}

/** Min / max / time-weighted average / samples of a series over [t0, t1]. */
export function stats(s: Series, t0: number, t1: number) {
  let min = Infinity, max = -Infinity, area = 0, dur = 0, n = 0;
  for (let i = 0; i < s.t.length; i++) {
    const a = Math.max(t0, s.t[i]), b = Math.min(t1, i + 1 < s.t.length ? s.t[i + 1] : t1);
    if (b <= a && !(s.t[i] >= t0 && s.t[i] <= t1)) continue;
    const v = s.v[i];
    if (!isFinite(v)) continue;
    min = Math.min(min, v); max = Math.max(max, v);
    if (b > a) { area += v * (b - a); dur += b - a; }
    if (s.t[i] >= t0) n++;
  }
  return { min: n || dur ? min : NaN, max: n || dur ? max : NaN, avg: dur ? area / dur : NaN, samples: n };
}

/** Append-only journals (events, audit) with batching. */
export class Journal {
  private ev: string[] = [];
  private evDay = '';
  private au: string[] = [];
  private auMonth = '';
  private timer?: ReturnType<typeof setInterval>;
  constructor(private store: DataStore) {}
  start() { this.stop(); this.timer = setInterval(() => void this.flush(), 2000); }
  stop() { clearInterval(this.timer); void this.flush(); }
  event(e: HmiEvent) {
    const d = dayKey(e.t);
    if (this.evDay && d !== this.evDay) void this.flush();
    this.evDay = d; this.ev.push(JSON.stringify(e));
  }
  audit(a: AuditEntry) {
    const m = monthKey(Date.parse(a.time));
    if (this.auMonth && m !== this.auMonth) void this.flush();
    this.auMonth = m; this.au.push(JSON.stringify(a));
  }
  async flush() {
    const ev = this.ev, au = this.au;
    this.ev = []; this.au = [];
    if (ev.length) await this.store.append(`events/${this.evDay}.jsonl`, ev.join('\n') + '\n').catch(() => undefined);
    if (au.length) await this.store.append(`audit/${this.auMonth}.jsonl`, au.join('\n') + '\n').catch(() => undefined);
  }
  /** Events of the last `days` days, newest first. */
  async events(days: number, now = Date.now()): Promise<HmiEvent[]> {
    await this.flush();
    const out: HmiEvent[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const t = await this.store.read(`events/${dayKey(now - i * 86400000)}.jsonl`).catch(() => null);
      for (const l of (t ?? '').split('\n')) if (l) { try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
    }
    return out.sort((a, b) => b.t - a.t);
  }
  /** Sequence of events read from the controllers: written at once, one file per day (station time). */
  async soe(recs: SoeRecord[]) {
    if (!recs.length) return;
    await this.store.append(`soe/${dayKey(recs[0].rx)}.jsonl`, recs.map((r) => JSON.stringify(r)).join('\n') + '\n').catch(() => undefined);
  }
  /** SOE records of the last `days` days, oldest first. */
  async soeRecords(days: number, now = Date.now()): Promise<SoeRecord[]> {
    const out: SoeRecord[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const t = await this.store.read(`soe/${dayKey(now - i * 86400000)}.jsonl`).catch(() => null);
      for (const l of (t ?? '').split('\n')) if (l) { try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
    }
    return out;
  }
  /** Operator notes / shift log: written at once (not batched), one file per month. */
  async note(n: ShiftNote) {
    await this.store.append(`notes/${monthKey(n.t)}.jsonl`, JSON.stringify(n) + '\n').catch(() => undefined);
  }
  /** Notes of the last `months` months, newest first. */
  async notes(months = 2, now = Date.now()): Promise<ShiftNote[]> {
    const out: ShiftNote[] = [];
    const d = new Date(now);
    for (let i = months - 1; i >= 0; i--) {
      const m = new Date(d.getFullYear(), d.getMonth() - i, 15).getTime();
      const t = await this.store.read(`notes/${monthKey(m)}.jsonl`).catch(() => null);
      for (const l of (t ?? '').split('\n')) if (l) { try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
    }
    return out.sort((a, b) => b.t - a.t);
  }
  async auditEntries(months = 3, now = Date.now()): Promise<AuditEntry[]> {
    await this.flush();
    const out: AuditEntry[] = [];
    const d = new Date(now);
    for (let i = months - 1; i >= 0; i--) {
      const m = new Date(d.getFullYear(), d.getMonth() - i, 15).getTime();
      const t = await this.store.read(`audit/${monthKey(m)}.jsonl`).catch(() => null);
      for (const l of (t ?? '').split('\n')) if (l) { try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
    }
    return out.reverse();
  }
}

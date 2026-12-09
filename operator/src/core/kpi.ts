// Alarm performance KPIs (ISA-18.2 / EEMUA 191) from the event journal.
import type { HmiEvent } from './engine';

export interface AlarmKpi {
  from: number; to: number;
  total: number;
  avgPer10: number;              // target: ~1 (manageable), > 2 needs work
  maxPer10: number;
  floodPct: number;              // % of 10-minute periods with more than 10 alarms (target < 1 %)
  floods: { start: number; count: number }[];
  top: { text: string; tag?: string; count: number; pct: number }[];   // top 10 most frequent
  chattering: { text: string; tag?: string; count: number }[];         // >= 3 activations within 60 s
  priority: number[];            // count per priority 1..4 (index 0 unused)
  acks: number;
  operatorActions: number;
}

export function alarmKpi(events: HmiEvent[], from: number, to: number, floodLimit = 10): AlarmKpi {
  const alarms = events.filter((e) => e.kind === 'ALARM' && e.t >= from && e.t <= to).sort((a, b) => a.t - b.t);
  const buckets = new Map<number, number>();
  for (const e of alarms) { const b = Math.floor(e.t / 600000); buckets.set(b, (buckets.get(b) ?? 0) + 1); }
  const periods = Math.max(1, Math.ceil((to - from) / 600000));
  const counts = [...buckets.values()];
  const floods = [...buckets].filter(([, n]) => n > floodLimit).map(([b, n]) => ({ start: b * 600000, count: n })).sort((a, b) => a.start - b.start);
  const freq = new Map<string, { text: string; tag?: string; count: number; times: number[] }>();
  for (const e of alarms) {
    const k = `${e.tag ?? ''}|${e.text}`;
    let f = freq.get(k);
    if (!f) { f = { text: e.text, tag: e.tag, count: 0, times: [] }; freq.set(k, f); }
    f.count++; f.times.push(e.t);
  }
  const top = [...freq.values()].sort((a, b) => b.count - a.count).slice(0, 10).map((f) => ({ text: f.text, tag: f.tag, count: f.count, pct: alarms.length ? (100 * f.count) / alarms.length : 0 }));
  const chattering = [...freq.values()].filter((f) => f.times.some((t, i) => i >= 2 && t - f.times[i - 2] <= 60000)).map((f) => ({ text: f.text, tag: f.tag, count: f.count })).sort((a, b) => b.count - a.count);
  const priority = [0, 0, 0, 0, 0];
  for (const e of alarms) if (e.prio && e.prio >= 1 && e.prio <= 4) priority[e.prio]++;
  return {
    from, to, total: alarms.length,
    avgPer10: alarms.length / periods,
    maxPer10: counts.length ? Math.max(...counts) : 0,
    floodPct: (100 * floods.length) / periods,
    floods, top, chattering, priority,
    acks: events.filter((e) => e.kind === 'ACK' && e.t >= from && e.t <= to).length,
    operatorActions: events.filter((e) => e.kind === 'OPERATOR' && e.t >= from && e.t <= to).length,
  };
}

// Runtime (operator) views: live display, faceplates, alarm banner/list, event log, trends, simulator panel.
import { useEffect, useMemo, useState } from 'react';
import type { AlarmDef, Display, Element, HmiProject } from '../core/model';
import { PRIORITY_COLOR, PRIORITY_LABEL, uid } from '../core/model';
import { stats, type Historian, type Journal, type Series } from '../core/historian';
import type { SoeRecord } from '../core/soe';
import { fmtValue, ISA_LABEL, type Engine } from '../core/engine';
import { ObjectFaceplate } from './objfp';
import type { SimPlc } from '../core/simplc';
import { SYMBOL, TrendChart, PEN_COLORS, valueText, bindings, type RenderCtx } from './symbols';
import { bbox } from './editor';
import { NumInput, TagPicker } from './editor';

/** Tag for analog faceplates: the writable output first. */
export function analogTag(e: Element) { return ['outTag', 'tag', 'levelTag', 'posTag'].map((k) => String(e.p[k] ?? '')).find(Boolean) ?? ''; }

/** Alarm mark on a symbol bound to a tag in alarm: priority color, flashing while unacknowledged; S = shelved. */
function AlarmMark({ e, eng, blink }: { e: Element; eng: Engine; blink: boolean }) {
  const tags = bindings(e).map((b) => b.tag);
  if (!tags.length) return null;
  const all = eng.alarmsOf(tags);
  const mine = eng.project.alarms.filter((a) => tags.some((t) => t.toUpperCase() === a.tag.toUpperCase()));
  const shelved = mine.some((a) => eng.isShelved(a.id) || eng.oos.has(a.id));
  const act = all.filter((a) => !eng.isShelved(a.def.id) && !eng.isSuppressed(a.def));
  if (!act.length && !shelved) return null;
  const bb = bbox(e);
  const x = bb.x + bb.w - e.x + 4, y = bb.y - e.y - 14;
  if (!act.length) return <g transform={`translate(${x},${y})`}><rect width={14} height={14} rx={2} fill="#6b7580" /><text x={7} y={11} textAnchor="middle" fontSize={10} fontWeight={700} fill="#fff">{mine.some((a) => eng.oos.has(a.id)) ? 'O' : 'S'}</text></g>;
  const prio = Math.min(...act.map((a) => a.def.priority));
  const unacked = act.some((a) => !a.acked);
  const show = !unacked || blink;
  return (
    <g transform={`translate(${x},${y})`} pointerEvents="none">
      {show && <path d="M7,0 L14,13 L0,13 Z" fill={PRIORITY_COLOR[prio]} stroke="#1b2026" strokeWidth={1} />}
      {show && <text x={7} y={11.5} textAnchor="middle" fontSize={9} fontWeight={800} fill="#000">{prio}</text>}
    </g>
  );
}

export interface RunProps {
  display: Display;
  ctx: RenderCtx;
  eng: Engine;
  zoom: number;
  navigate(id: string): void;
  openFaceplate(e: Element): void;
  openTrend(tags: string[], span: number): void;
  confirm(text: string): Promise<boolean>;
  notify(msg: string, err?: boolean): void;
  onMenu(ev: { clientX: number; clientY: number }, e: Element): void;
}

const sp = (e: Element, k: string) => String(e.p[k] ?? '');

export function RunCanvas(props: RunProps) {
  const { display, ctx, eng, zoom } = props;

  const write = async (tag: string, v: boolean | number, note?: string) => {
    try { await eng.write(tag, v, note); } catch (err) { props.notify(err instanceof Error ? err.message : String(err), true); }
  };

  const onClick = async (e: Element, ev: React.MouseEvent) => {
    const def = SYMBOL.get(e.type);
    if (!def) return;
    if (e.type === 'navbutton') { if (sp(e, 'target')) props.navigate(sp(e, 'target')); return; }
    if (e.type === 'button') {
      const tag = sp(e, 'tag');
      if (!tag || sp(e, 'action') === 'momentary') return;
      const label = sp(e, 'label') || tag;
      if (e.p.confirm && !(await props.confirm(`${label}: execute?`))) return;
      const a = sp(e, 'action');
      const cur = eng.bool(tag);
      const v = a === 'set' ? true : a === 'reset' ? false : a === 'toggle' ? !cur : Number(sp(e, 'value'));
      void write(tag, v, `${label} (${tag} := ${typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : v})`);
      return;
    }
    if (e.type === 'alarmlist') {
      const g = ev.target as unknown as SVGElement;
      const id = g.closest?.('[data-alarm]')?.getAttribute('data-alarm');
      if (id) eng.ack(id);
      return;
    }
    if (e.type === 'slider') {
      const tag = sp(e, 'tag');
      if (!tag) return;
      const g = ev.currentTarget as unknown as SVGGraphicsElement;
      const pt = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(g.getScreenCTM()!.inverse());
      const min = Number(e.p.min ?? 0), max = Number(e.p.max ?? 100);
      const f = Math.max(0, Math.min(1, (pt.x - 8) / (e.w - 16)));
      const v = +(min + f * (max - min)).toFixed(2);
      void write(tag, v, `${sp(e, 'label') || tag} → ${v}`);
      return;
    }
    if (e.type === 'trend') { props.openTrend([1, 2, 3, 4].map((i) => sp(e, `tag${i}`)).filter(Boolean), Number(e.p.span) || 120); return; }
    if (def.faceplate !== 'none') props.openFaceplate(e);
  };

  const momentary = (e: Element, on: boolean) => {
    if (e.type !== 'button' || sp(e, 'action') !== 'momentary' || !sp(e, 'tag')) return;
    void write(sp(e, 'tag'), on, `${sp(e, 'label') || sp(e, 'tag')} ${on ? 'pressed' : 'released'}`);
  };

  return (
    <div className="canvas-scroll run">
      <svg className="canvas" width={display.w * zoom} height={display.h * zoom} viewBox={`0 0 ${display.w} ${display.h}`}>
        <rect x={0} y={0} width={display.w} height={display.h} fill={display.bg} />
        {display.elements.map((e) => {
          const def = SYMBOL.get(e.type);
          if (!def) return null;
          const clickable = def.faceplate !== 'none' || ['button', 'navbutton', 'alarmlist', 'trend', 'slider'].includes(e.type);
          return (
            <g key={e.id} transform={`translate(${e.x},${e.y})`} className={clickable ? 'el run-click' : 'el'}
              onClick={(ev) => void onClick(e, ev)} onContextMenu={(ev) => { ev.preventDefault(); props.onMenu(ev, e); }} onMouseDown={() => momentary(e, true)} onMouseUp={() => momentary(e, false)} onMouseLeave={(ev) => { if (ev.buttons & 1) momentary(e, false); }}>
              {def.render(e, ctx)}
              {clickable && !def.poly && <rect x={0} y={0} width={e.w} height={e.h} fill="transparent" />}
              {def.poly && <polyline points={(e.points ?? []).map((p) => p.join(',')).join(' ')} fill="none" stroke="transparent" strokeWidth={14} />}
              <AlarmMark e={e} eng={eng} blink={ctx.blink} />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------- faceplate
export function FaceplateView(props: { e: Element; ctx: RenderCtx; eng: Engine; onClose(): void; confirm(t: string): Promise<boolean>; onTrend?(tags: string[]): void }) {
  return SYMBOL.get(props.e.type)?.faceplate === 'object' ? <ObjectFaceplate {...props} /> : <TagFaceplate {...props} />;
}

function TagFaceplate({ e, ctx, eng, onClose, confirm }: { e: Element; ctx: RenderCtx; eng: Engine; onClose(): void; confirm(t: string): Promise<boolean> }) {
  const def = SYMBOL.get(e.type)!;
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const title = sp(e, 'label') || sp(e, 'title') || sp(e, 'tag') || def.label;
  const write = async (tag: string, v: boolean | number, note: string) => {
    setErr(''); setBusy(true);
    try { await eng.write(tag, v, `${title}: ${note}`); } catch (x) { setErr(x instanceof Error ? x.message : String(x)); }
    setBusy(false);
  };
  const can = (tag: string) => { const t = tag ? eng.tag(tag) : undefined; return !!t?.writable && eng.state === 'online'; };
  const boolTxt = (tag: string, on = 'TRUE', off = 'FALSE') => { const l = eng.get(tag); return l.q !== 'good' ? '###' : eng.bool(tag) ? on : off; };

  const rows: [string, string, string?][] = [];
  const tagKeys = def.fields.filter((f) => f.kind === 'tag' && sp(e, f.key));
  for (const f of tagKeys) {
    const tag = sp(e, f.key);
    const t = eng.tag(tag);
    const l = eng.get(tag);
    rows.push([f.label, l.q === 'good' ? fmtValue(t, l.v) + (t?.unit ? ` ${t.unit}` : '') : l.err ? `bad: ${l.err}` : '###', tag]);
  }

  let body: React.ReactNode = null;
  const fp = def.faceplate;
  if (fp === 'motor') {
    const runTag = sp(e, 'runTag'), start = sp(e, 'startTag'), stop = sp(e, 'stopTag'), cmd = sp(e, 'cmdTag');
    const fault = sp(e, 'faultTag') && eng.bool(sp(e, 'faultTag'));
    const state = eng.get(runTag).q !== 'good' ? '###' : fault ? 'FAULT' : eng.bool(runTag) ? 'RUNNING' : 'STOPPED';
    const startTag = start || cmd, stopTag = stop || cmd;
    body = (
      <>
        <div className={`fp-state st-${state.toLowerCase().replace('#', 'bad')}`}>{state}</div>
        <div className="fp-actions">
          <button className="fp-btn start" disabled={busy || !can(startTag)} onClick={async () => { if (await confirm(`${title}: START?`)) void write(startTag, true, 'START'); }}>START</button>
          <button className="fp-btn stop" disabled={busy || !can(stopTag)} onClick={() => void write(stopTag, stop ? true : false, 'STOP')}>STOP</button>
        </div>
        {!startTag && <p className="hint">No command tag is configured, so this faceplate shows status only.</p>}
      </>
    );
  } else if (fp === 'valve') {
    const open = sp(e, 'openTag'), cmd = sp(e, 'cmdTag') || (eng.tag(open)?.writable ? open : '');
    const st = boolTxt(open, 'OPEN', 'CLOSED');
    body = (
      <>
        <div className={`fp-state st-${st === 'OPEN' ? 'running' : st === '###' ? 'bad' : 'stopped'}`}>{st}</div>
        <div className="fp-actions">
          <button className="fp-btn start" disabled={busy || !can(cmd)} onClick={() => void write(cmd, true, 'OPEN')}>OPEN</button>
          <button className="fp-btn stop" disabled={busy || !can(cmd)} onClick={() => void write(cmd, false, 'CLOSE')}>CLOSE</button>
        </div>
        {!cmd && <p className="hint">No command tag is configured, so this faceplate shows status only.</p>}
        {cmd && cmd !== open && <p className="hint">Command: {cmd} = {boolTxt(cmd)}</p>}
      </>
    );
  } else if (fp === 'binary') {
    const tag = sp(e, 'tag');
    const onT = sp(e, 'onText') || 'ON', offT = sp(e, 'offText') || 'OFF';
    body = (
      <>
        <div className="fp-state">{boolTxt(tag, onT, offT)}</div>
        {can(tag) && <div className="fp-actions">
          <button className="fp-btn" disabled={busy} onClick={async () => { if (await confirm(`${title}: set ${onT}?`)) void write(tag, true, onT); }}>{onT}</button>
          <button className="fp-btn" disabled={busy} onClick={async () => { if (await confirm(`${title}: set ${offT}?`)) void write(tag, false, offT); }}>{offT}</button>
        </div>}
      </>
    );
  } else if (fp === 'analog') {
    const tag = analogTag(e);
    body = <AnalogEntry tag={tag} e={e} ctx={ctx} eng={eng} busy={busy} write={write} />;
  }

  const mainTag = sp(e, 'posTag') || analogTag(e) || sp(e, 'runTag') || sp(e, 'openTag');
  return (
    <div className="faceplate" onMouseDown={(ev) => ev.stopPropagation()}>
      <div className="fp-head"><span>{title}</span><button onClick={onClose} title="Close (Esc)">✕</button></div>
      <div className="fp-body">
        {body}
        {err && <div className="fp-err">{err}</div>}
        <table className="fp-tags"><tbody>{rows.map(([k, v, t]) => <tr key={k}><td>{k}</td><td className="mono">{t}</td><td className="mono r">{v}</td></tr>)}</tbody></table>
        {mainTag && eng.tag(mainTag) && <svg width={320} height={110} className="fp-trend"><TrendChart w={320} h={110} tags={[mainTag]} span={120} c={ctx} /></svg>}
      </div>
    </div>
  );
}

function AnalogEntry({ tag, e, ctx, eng, busy, write }: { tag: string; e: Element; ctx: RenderCtx; eng: Engine; busy: boolean; write(t: string, v: number, note: string): Promise<void> }) {
  const t = eng.tag(tag);
  const vt = valueText(ctx, { ...e, p: { ...e.p, tag } });
  const [txt, setTxt] = useState('');
  const writable = !!t?.writable && eng.state === 'online';
  const unit = sp(e, 'unit') || t?.unit || '';
  const lo = t?.min, hi = t?.max;
  const apply = () => {
    const v = Number(txt);
    if (txt.trim() === '' || isNaN(v)) return;
    if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi)) { alertRange(); return; }
    void write(tag, v, `${tag} ${vt.text} → ${v}${unit ? ' ' + unit : ''}`).then(() => setTxt(''));
  };
  const [rangeErr, setRangeErr] = useState(false);
  const alertRange = () => { setRangeErr(true); setTimeout(() => setRangeErr(false), 2500); };
  const step = t?.type === 'REAL' || t?.type === 'LREAL' ? (hi !== undefined && lo !== undefined ? (hi - lo) / 100 : 1) : 1;
  return (
    <>
      <div className="fp-value"><span className={vt.bad ? 'bad' : ''}>{vt.text}</span> <small>{unit}</small></div>
      {writable && (
        <div className="fp-entry">
          <button disabled={busy} onClick={() => { const cur = eng.num(tag) ?? 0; void write(tag, +(cur - step).toFixed(6), `${tag} −${step}`); }}>−</button>
          <input autoFocus value={txt} placeholder="new value" onChange={(ev) => setTxt(ev.target.value)} onKeyDown={(ev) => ev.key === 'Enter' && apply()} />
          <button disabled={busy} onClick={() => { const cur = eng.num(tag) ?? 0; void write(tag, +(cur + step).toFixed(6), `${tag} +${step}`); }}>+</button>
          <button className="fp-btn apply" disabled={busy || !txt.trim()} onClick={apply}>Apply</button>
        </div>
      )}
      {(lo !== undefined || hi !== undefined) && <p className={`hint ${rangeErr ? 'err' : ''}`}>Range {lo ?? '−∞'} … {hi ?? '∞'} {unit}</p>}
      {!t?.writable && t && <p className="hint">Read-only value.</p>}
    </>
  );
}

// ---------------------------------------------------------------- alarm banner and lists
export function AlarmBanner({ eng, onOpen, blink }: { eng: Engine; onOpen(): void; blink: boolean }) {
  const list = eng.alarmList();
  const top = list[0];
  const unacked = eng.unackedCount();
  const rate = eng.alarmRate();
  return (
    <div className="alarm-banner" onClick={onOpen} title="Open the alarm list">
      {rate.flood && <div className="ab-flood" title={`${rate.per10min} alarms in the last 10 minutes`}>ALARM FLOOD</div>}
      <div className={`ab-count ${unacked ? (blink ? 'flash' : 'on') : ''}`}>{list.length}<small>{unacked ? `${unacked} new` : 'alarms'}</small></div>
      {top ? (
        <div className="ab-line" style={{ borderLeftColor: PRIORITY_COLOR[top.def.priority] }}>
          <span className="mono">{new Date(top.since).toLocaleTimeString()}</span>
          <span className="ab-prio" style={{ background: PRIORITY_COLOR[top.def.priority] }}>{top.def.priority}</span>
          <b>{top.def.text}</b>
          <span className="dim">{top.active ? (top.acked ? 'active' : 'new') : 'cleared, not acknowledged'}</span>
        </div>
      ) : <div className="ab-line ok">No active alarms</div>}
      <button className="ab-ack" disabled={!unacked} onClick={(ev) => { ev.stopPropagation(); eng.ack(); }}>Acknowledge all</button>
    </div>
  );
}

export function AlarmPage({ eng, filter, clearFilter, displayFor, onGoto }: { eng: Engine; filter?: string[]; clearFilter?(): void; displayFor?(def: AlarmDef): string | undefined; onGoto?(id: string): void }) {
  const [menu, setMenu] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const fset = filter ? new Set(filter.map((t) => t.toUpperCase())) : null;
  const list = eng.alarmList().filter((a) => !fset || fset.has(a.def.tag.toUpperCase()));
  const shelved = eng.project.alarms.filter((a) => eng.isShelved(a.id) && (!fset || fset.has(a.tag.toUpperCase())));
  const hidden = eng.project.alarms.filter((a) => (eng.oos.has(a.id) || eng.isSuppressed(a)) && (!fset || fset.has(a.tag.toUpperCase())));
  const ackIds = list.filter((a) => !a.acked).map((a) => a.def.id);
  return (
    <div className="page" onMouseDown={() => setMenu(null)}>
      <div className="page-head">
        <h2>Alarm list</h2>
        {filter && <span className="pill">objects: {filter.join(', ')} <button className="pill-x" onClick={clearFilter}>✕</button></span>}
        <button onClick={() => (fset ? ackIds.forEach((id) => eng.ack(id)) : eng.ack())} disabled={!ackIds.length}>Acknowledge {fset ? 'shown' : 'all'}</button>
      </div>
      <table className="grid alarms">
        <thead><tr><th></th><th>Since</th><th>Priority</th><th>Area</th><th>Message</th><th>Tag</th><th>Value</th><th>State</th><th></th></tr></thead>
        <tbody>
          {list.map((a) => (
            <tr key={a.def.id} className={a.acked ? 'acked' : 'new'}>
              <td style={{ background: PRIORITY_COLOR[a.def.priority], width: 6, padding: 0 }} />
              <td className="mono">{new Date(a.since).toLocaleString()}</td>
              <td>{a.def.priority} {PRIORITY_LABEL[a.def.priority]}</td>
              <td>{a.def.area}</td>
              <td><b>{a.def.text}</b></td>
              <td className="mono">{a.def.tag}</td>
              <td className="mono">{a.value === undefined ? '' : fmtValue(eng.tag(a.def.tag), a.value)}</td>
              <td className={a.active ? 'red' : ''}>{ISA_LABEL[eng.isaState(a.def)]}{!a.active && a.cleared ? ` ${new Date(a.cleared).toLocaleTimeString()}` : ''}</td>
              <td className="row-actions">
                {!a.acked && <button disabled={!eng.can('operate')} onClick={() => eng.ack(a.def.id)}>Ack</button>}
                {(() => { const d = displayFor?.(a.def); return d && onGoto ? <button title="Open the display that shows this alarm" onClick={() => onGoto(d)}>Display</button> : null; })()}
                {!a.def.id.startsWith('sys-comm') && <span className="shelve-wrap"><button disabled={!eng.can('shelve')} onMouseDown={(e) => e.stopPropagation()} onClick={() => setMenu(menu === a.def.id ? null : a.def.id)}>Shelve ▾</button>
                  {menu === a.def.id && <div className="mini-menu" onMouseDown={(e) => e.stopPropagation()}>{[15, 60, 480].map((m) => <div key={m} onClick={() => { eng.shelve(a.def.id, m, reason || undefined); setMenu(null); }}>{m < 60 ? `${m} min` : `${m / 60} h`}</div>)}<div onClick={() => { eng.setOutOfService(a.def.id, true, reason || 'maintenance'); setMenu(null); }}>Out of service</div><input placeholder="reason" value={reason} onChange={(x) => setReason(x.target.value)} /></div>}</span>}
              </td>
            </tr>
          ))}
          {!list.length && <tr><td colSpan={9} className="empty">No active or unacknowledged alarms.</td></tr>}
        </tbody>
      </table>
      {shelved.length > 0 && <>
        <h2 style={{ marginTop: 18 }}>Shelved alarms</h2>
        <table className="grid alarms"><thead><tr><th>Message</th><th>Tag</th><th>Priority</th><th>Shelved until</th><th>By</th><th>Reason</th><th>Now</th><th></th></tr></thead><tbody>
          {shelved.map((d) => { const st = eng.alarms.get(d.id); const inf = eng.shelveInfo.get(d.id); return (
            <tr key={d.id}><td>{d.text}</td><td className="mono">{d.tag}</td><td>{d.priority}</td><td className="mono">{new Date(eng.shelved.get(d.id)!).toLocaleString()}</td><td>{inf?.user}</td><td>{inf?.reason}</td><td className={st?.active ? 'red' : ''}>{st?.active ? 'condition active' : 'normal'}</td><td><button disabled={!eng.can('shelve')} onClick={() => eng.unshelve(d.id)}>Unshelve</button></td></tr>
          ); })}
        </tbody></table>
      </>}
      {hidden.length > 0 && <>
        <h2 style={{ marginTop: 18 }}>Suppressed and out of service</h2>
        <table className="grid alarms"><thead><tr><th>Message</th><th>Tag</th><th>Priority</th><th>State</th><th>Since / by</th><th></th></tr></thead><tbody>
          {hidden.map((d) => { const o = eng.oos.get(d.id); return (
            <tr key={d.id}><td>{d.text}</td><td className="mono">{d.tag}</td><td>{d.priority}</td><td>{ISA_LABEL[eng.isaState(d)]}{eng.isaState(d) === 'DSUPR' ? ` (${d.suppressBy})` : ''}</td><td>{o ? `${new Date(o.since).toLocaleString()} · ${o.user}${o.reason ? ` · ${o.reason}` : ''}` : ''}</td><td>{o && <button disabled={!eng.can('shelve')} onClick={() => eng.setOutOfService(d.id, false)}>Return to service</button>}</td></tr>
          ); })}
        </tbody></table>
      </>}
    </div>
  );
}

export function EventPage({ eng, onExport }: { eng: Engine; onExport(csv: string): void }) {
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');
  const ev = eng.events.filter((e) => (!kind || e.kind === kind) && (!filter || `${e.text} ${e.tag ?? ''}`.toLowerCase().includes(filter.toLowerCase()))).slice(0, 1000);
  const csv = () => ['Time;Kind;Priority;Text;Tag;Value;User', ...eng.events.map((e) => [new Date(e.t).toISOString(), e.kind, e.prio ?? '', `"${e.text.replace(/"/g, '""')}"`, e.tag ?? '', e.value ?? '', e.user ?? ''].join(';'))].join('\r\n');
  return (
    <div className="page">
      <div className="page-head">
        <h2>Event log</h2>
        <select value={kind} onChange={(x) => setKind(x.target.value)}><option value="">All kinds</option>{['ALARM', 'NORMAL', 'ACK', 'OPERATOR', 'SYSTEM'].map((k) => <option key={k}>{k}</option>)}</select>
        <input placeholder="filter" value={filter} onChange={(x) => setFilter(x.target.value)} />
        <button onClick={() => onExport(csv())}>Export CSV</button>
      </div>
      <table className="grid events">
        <thead><tr><th>Time</th><th>Kind</th><th>Pri</th><th>Text</th><th>Tag</th><th>Value</th><th>User</th></tr></thead>
        <tbody>
          {ev.map((e, i) => (
            <tr key={i} className={`k-${e.kind.toLowerCase()}`}>
              <td className="mono">{new Date(e.t).toLocaleString()}</td><td>{e.kind}</td><td>{e.prio ?? ''}</td><td>{e.text}</td><td className="mono">{e.tag}</td><td className="mono">{e.value}</td><td>{e.user}</td>
            </tr>
          ))}
          {!ev.length && <tr><td colSpan={7} className="empty">No events.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export function TrendPage({ project, ctx, pens, setPens, span, setSpan, historian, update, onExport }: {
  project: HmiProject; ctx: RenderCtx; pens: string[]; setPens(p: string[]): void; span: number; setSpan(s: number): void;
  historian?: Historian; update?(fn: (p: HmiProject) => HmiProject): void; onExport?(csv: string, name: string): void;
}) {
  const [paused, setPaused] = useState<number | null>(null);
  const [cursor, setCursor] = useState<number | undefined>();
  const [drag, setDrag] = useState<{ x0: number; x1: number } | null>(null);
  const [data, setData] = useState<Map<string, Series> | undefined>();
  const [groupName, setGroupName] = useState('');
  const [tick, setTick] = useState(0);
  const w = 1180, h = 440, padL = 46, pw = w - 56;
  const end = paused ?? ctx.now;
  const t0 = end - span * 1000;
  const numTags = useMemo(() => project.tags.filter((t) => t.table), [project.tags]);
  const shown = pens.filter(Boolean);
  const memStart = Math.min(...shown.map((t) => ctx.eng.history.get(t.toUpperCase())?.t[0] ?? Infinity));
  const useHist = !!historian && (span > 1800 || t0 < memStart);
  const qEnd = paused ?? Math.ceil(ctx.now / 10000) * 10000;
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 10000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!useHist || !historian) { setData(undefined); return; }
    let live = true;
    void historian.query(shown, qEnd - span * 1000, qEnd).then((d) => { if (live) setData(d); });
    return () => { live = false; };
  }, [useHist, historian, shown.join('|'), qEnd, span, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const series = (tag: string): Series => {
    const src = useHist ? data?.get(tag.toUpperCase()) : ctx.eng.history.get(tag.toUpperCase());
    return src ?? { t: [], v: [] };
  };
  const valueAt = (tag: string, t: number) => {
    const hist = series(tag);
    let i = hist.t.length - 1;
    while (i > 0 && hist.t[i] > t) i--;
    return i >= 0 && hist.t.length ? fmtValue(ctx.eng.tag(tag), hist.v[i]) : '';
  };
  const xToT = (x: number) => t0 + (Math.max(0, Math.min(pw, x)) / pw) * span * 1000;
  const groups = project.trendGroups ?? [];
  const exportCsv = () => {
    const rows = ['Time;' + shown.join(';')];
    const all = new Set<number>();
    for (const p of shown) for (const t of series(p).t) if (t >= t0 && t <= end) all.add(t);
    for (const t of [...all].sort((a, b) => a - b)) rows.push([new Date(t).toISOString(), ...shown.map((p) => valueAt(p, t))].join(';'));
    onExport?.(rows.join('\r\n'), `trend-${new Date(t0).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`);
  };
  const spans: [number, string][] = [[60, '1 min'], [300, '5 min'], [900, '15 min'], [3600, '1 h'], [8 * 3600, '8 h'], [86400, '24 h'], [7 * 86400, '7 days']];
  return (
    <div className="page">
      <div className="page-head">
        <h2>Trend</h2>
        {spans.map(([s2, l]) => <button key={s2} className={span === s2 ? 'on' : ''} onClick={() => setSpan(s2)}>{l}</button>)}
        <button className={paused !== null ? 'on' : ''} onClick={() => setPaused(paused === null ? Date.now() : null)}>{paused === null ? '❚❚ Pause' : '▶ Live'}</button>
        <button onClick={() => setPaused(end - span * 500)}>◂</button>
        <button disabled={paused === null} onClick={() => { const n = end + span * 500; setPaused(n >= Date.now() ? null : n); }}>▸</button>
        <span className="sep" />
        <select value="" onChange={(e) => { const g = groups.find((x) => x.id === e.target.value); if (g) { setPens(g.pens); setSpan(g.span); setGroupName(g.name); } }}>
          <option value="">Trend groups…</option>{groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
        {update && <><input placeholder="group name" value={groupName} onChange={(e) => setGroupName(e.target.value)} style={{ width: 120 }} />
          <button disabled={!groupName.trim() || !shown.length} onClick={() => update((p) => { const gs = (p.trendGroups ?? []).filter((g) => g.name !== groupName.trim()); return { ...p, trendGroups: [...gs, { id: uid('g'), name: groupName.trim(), pens: shown, span }] }; })}>Save group</button>
          {groups.some((g) => g.name === groupName.trim()) && <button onClick={() => update((p) => ({ ...p, trendGroups: (p.trendGroups ?? []).filter((g) => g.name !== groupName.trim()) }))}>Delete group</button>}</>}
        {onExport && <button disabled={!shown.length} onClick={exportCsv}>Export CSV</button>}
      </div>
      <div className="trend-pens">
        {[0, 1, 2, 3, 4, 5, 6, 7].slice(0, Math.max(4, Math.min(8, shown.length + 1))).map((i) => (
          <span key={i} className="pen" style={{ borderColor: PEN_COLORS[i] }}>
            <TagPicker value={pens[i] ?? ''} tags={numTags} onChange={(v) => { const p = [...pens]; p[i] = v; setPens(p.filter((x, k) => x || k < i)); }} />
            <b style={{ color: PEN_COLORS[i] }}>{pens[i] && cursor !== undefined ? valueAt(pens[i], cursor) : pens[i] ? fmtValue(ctx.eng.tag(pens[i]), ctx.eng.get(pens[i]).v) : ''}</b>
          </span>
        ))}
        {cursor !== undefined && <span className="mono dim">cursor {new Date(cursor).toLocaleString()}</span>}
      </div>
      <svg width={w} height={h} className="trend-big"
        onMouseDown={(ev) => { const r = (ev.currentTarget as SVGSVGElement).getBoundingClientRect(); const x = ev.clientX - r.left - padL; setDrag({ x0: x, x1: x }); }}
        onMouseMove={(ev) => {
          const r = (ev.currentTarget as SVGSVGElement).getBoundingClientRect();
          const x = ev.clientX - r.left - padL;
          setCursor(x >= 0 && x <= pw ? xToT(x) : undefined);
          if (drag) setDrag({ ...drag, x1: x });
        }}
        onMouseUp={() => {
          if (drag && Math.abs(drag.x1 - drag.x0) > 8) {
            const a = xToT(Math.min(drag.x0, drag.x1)), b = xToT(Math.max(drag.x0, drag.x1));
            setSpan(Math.max(10, Math.round((b - a) / 1000))); setPaused(b);
          }
          setDrag(null);
        }}
        onMouseLeave={() => { setCursor(undefined); setDrag(null); }}>
        <TrendChart w={w} h={h} tags={shown} span={span} c={ctx} end={end} cursor={cursor} data={useHist ? data ?? new Map() : undefined} />
        {drag && <rect x={padL + Math.min(drag.x0, drag.x1)} y={8} width={Math.abs(drag.x1 - drag.x0)} height={h - 30} fill="#1a73e822" stroke="#1a73e8" pointerEvents="none" />}
      </svg>
      {shown.length > 0 && <table className="grid trend-stats"><thead><tr><th>Pen</th><th>Min</th><th>Max</th><th>Average</th><th>Samples</th></tr></thead><tbody>
        {shown.map((p, i) => { const st = stats(series(p), t0, end); const t = ctx.eng.tag(p); const f = (v: number) => (isNaN(v) ? '' : fmtValue(t, v, t?.type === 'BOOL' ? 2 : undefined)); return (
          <tr key={p}><td style={{ color: PEN_COLORS[i] }}><b>{p}</b> {t?.unit}</td><td className="mono r">{f(st.min)}</td><td className="mono r">{f(st.max)}</td><td className="mono r">{f(st.avg)}</td><td className="r">{st.samples}</td></tr>
        ); })}
      </tbody></table>}
      <p className="hint">{useHist ? 'From the historian (recorded on change, deadband and heartbeat).' : 'Live values from memory.'} Drag across the chart to zoom; ◂ ▸ move by half the window. Statistics are time-weighted over the window, so they serve as a shift report.</p>
    </div>
  );
}

// ---------------------------------------------------------------- simulator panel
export function SimPanel({ sim, onClose }: { sim: SimPlc; onClose(): void }) {
  const [, force] = useState(0);
  useEffect(() => { const t = setInterval(() => force((x) => x + 1), 250); return () => clearInterval(t); }, []);
  const out = sim.outputs;
  return (
    <div className="sim-panel">
      <div className="fp-head"><span>PLC simulator</span><button onClick={onClose} title="Hide">✕</button></div>
      <div className="sim-body">
        <div className="sim-row">{sim.io.di.map((on, i) => <button key={i} className={`io ${on ? 'on' : ''}`} onClick={() => { sim.io.di[i] = !on; force((x) => x + 1); }}>DI{i + 1}</button>)}</div>
        <div className="sim-row">{['A', 'B', 'C'].map((k, i) => <button key={k} className={`io ${sim.io.btn[i] ? 'on' : ''}`} onMouseDown={() => { sim.io.btn[i] = true; }} onMouseUp={() => { sim.io.btn[i] = false; }}>{k}</button>)}</div>
        <label>Temp <input type="range" min={0} max={90} step={0.5} value={sim.io.temp} onChange={(e) => { sim.io.temp = Number(e.target.value); force((x) => x + 1); }} /> {sim.io.temp.toFixed(1)} °C</label>
        <label>Supply <input type="range" min={0} max={30} step={0.1} value={sim.io.vin} onChange={(e) => { sim.io.vin = Number(e.target.value); force((x) => x + 1); }} /> {sim.io.vin.toFixed(1)} V</label>
        <div className="sim-row">{out.relays.map((on, i) => <span key={i} className={`io out ${on ? 'on' : ''}`}>R{i + 1}</span>)}<span className="io out" style={{ background: out.led[0] ? '#e53935' : out.led[1] ? '#43a047' : out.led[2] ? '#1e88e5' : undefined }}>LED</span></div>
        <div className="dim">{sim.vm.state} · {sim.requests} Modbus requests</div>
      </div>
    </div>
  );
}

export function NumberDialog({ title, value, onOk, onCancel }: { title: string; value: number; onOk(v: number): void; onCancel(): void }) {
  const [v, setV] = useState(value);
  return (
    <div className="modal-bg" onMouseDown={onCancel}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h3>{title}</h3>
        <NumInput value={v} onChange={setV} />
        <div className="modal-btns"><button onClick={onCancel}>Cancel</button><button className="primary" onClick={() => onOk(v)}>OK</button></div>
      </div>
    </div>
  );
}

const soeKind = (src: number) => (src === 0 ? 'lost' : src < 0x10 ? 'input' : src < 0x100 ? 'output' : src < 0x1000 ? 'system' : 'program');
const soeTime = (t: number) => (t ? `${new Date(t).toLocaleString()}.${String(t % 1000).padStart(3, '0')}` : '(PLC clock not set)');

/** Sequence of events recorded in the controllers (firmware 0.5+), with the PLC's millisecond time stamps. */
export function SoePage({ eng, journal, project, update, onExport }: {
  eng: Engine; journal: Journal; project: HmiProject;
  update?(fn: (p: HmiProject) => HmiProject): void; onExport(csv: string): void;
}) {
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');
  const [plc, setPlc] = useState('');
  const [days, setDays] = useState(0);            // 0 = this session (live)
  const [hist, setHist] = useState<SoeRecord[] | null>(null);
  const [texts, setTexts] = useState(false);
  useEffect(() => { if (!days) { setHist(null); return; } void journal.soeRecords(days).then(setHist); }, [days, journal]);
  const all = hist ?? eng.soe;
  const multi = eng.links.size > 1;
  const name = (id: string) => eng.links.get(id)?.node.name ?? id;
  const rows = all.filter((r) => (!kind || soeKind(r.source) === kind) && (!plc || r.plc === plc) && (!filter || r.text.toLowerCase().includes(filter.toLowerCase()))).slice(-2000).reverse();
  const supported = [...eng.links.values()].map((l) => l.soe.supported);
  const csv = () => ['PLC time;PLC;Seq;Source;Value;Text;Read at', ...all.map((r) => [r.t ? new Date(r.t).toISOString() : '', name(r.plc), r.seq, '0x' + r.source.toString(16).padStart(4, '0'), r.value, `"${r.text.replace(/"/g, '""')}"`, new Date(r.rx).toISOString()].join(';'))].join('\r\n');
  const entries = Object.entries(project.soeTexts ?? {}).sort((a, b) => +a[0] - +b[0]);
  const setText = (id: string, v: string | undefined, oldId = id) => update?.((p) => {
    const m = { ...(p.soeTexts ?? {}) };
    delete m[oldId];
    if (v !== undefined) m[id] = v;
    return { ...p, soeTexts: m };
  });
  return (
    <div className="page soe">
      <div className="page-head">
        <h2>Sequence of events</h2>
        <select value={days} onChange={(x) => setDays(+x.target.value)}>
          <option value={0}>This session</option><option value={1}>Today</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option>
        </select>
        <select value={kind} onChange={(x) => setKind(x.target.value)}>
          <option value="">All sources</option><option value="input">Digital inputs</option><option value="output">Relays</option><option value="system">PLC state, faults, downloads</option><option value="program">Program events</option><option value="lost">Lost events</option>
        </select>
        {multi && <select value={plc} onChange={(x) => setPlc(x.target.value)}><option value="">All controllers</option>{[...eng.links.values()].map((l) => <option key={l.node.id} value={l.node.id}>{l.node.name}</option>)}</select>}
        <input placeholder="filter" value={filter} onChange={(x) => setFilter(x.target.value)} />
        <button onClick={() => onExport(csv())} disabled={!all.length}>Export CSV</button>
        {update && <button className={texts ? 'on' : ''} onClick={() => setTexts(!texts)}>Event texts…</button>}
      </div>
      {supported.some((s) => s === false) && <div className="hint">{multi ? 'Some controllers have' : 'The controller has'} firmware older than 0.5 and no sequence of events recording.</div>}
      {texts && update && (
        <div className="soe-texts">
          <div className="hint">Text for each SOE_LOG(id, value) call in the PLC program. Use {'{v}'} for the value, e.g. id 1 = "Batch {'{v}'} started".</div>
          <table className="grid compact">
            <thead><tr><th>Id</th><th>Text</th><th /></tr></thead>
            <tbody>
              {entries.map(([id, t]) => (
                <tr key={id}>
                  <td><NumInput value={+id} onChange={(n) => setText(String(n), t, id)} /></td>
                  <td><input className="cell wide" value={t} onChange={(e) => setText(id, e.target.value)} /></td>
                  <td><button onClick={() => setText(id, undefined)}>✕</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <button onClick={() => { let n = 1; while (project.soeTexts?.[String(n)] !== undefined) n++; setText(String(n), ''); }}>Add text</button>
        </div>
      )}
      <table className="grid events soe">
        <thead><tr><th>PLC time</th>{multi && <th>Controller</th>}<th>Seq</th><th>Event</th><th>Read at</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${r.plc}:${r.seq}:${i}`} className={`soe-${soeKind(r.source)}`}>
              <td className="mono">{soeTime(r.t)}</td>{multi && <td>{name(r.plc)}</td>}<td className="mono">{r.seq || ''}</td><td>{r.text}</td><td className="mono">{new Date(r.rx).toLocaleTimeString()}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={multi ? 5 : 4} className="empty">No events recorded{days ? ' in this period' : ' since the station started'}.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

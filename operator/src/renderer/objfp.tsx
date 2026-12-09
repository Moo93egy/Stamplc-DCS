// Faceplate of a process object (DCS_MOTOR, DCS_VALVE, DCS_AI, DCS_PID, DCS_ILOCK, DCS_TOTAL, DCS_COMMWD):
// operation, parameters (role-gated), alarms with ISA-18.2 actions, trend and object information.
import { useState } from 'react';
import type { Element } from '../core/model';
import { PRIORITY_COLOR } from '../core/model';
import { fmtValue, ISA_LABEL, type Engine } from '../core/engine';
import { objectType, type ObjMember } from '../plc/objects';
import { TrendChart, type RenderCtx } from './symbols';
import { STATE_TEXT } from './objsym';

type Tab = 'op' | 'par' | 'alm' | 'trend' | 'info';

export const OBJECT_TREND: Record<string, string[]> = {
  DCS_MOTOR: ['RUN', 'OUT'], DCS_VALVE: ['OPENED', 'OUT'], DCS_AI: ['PV'], DCS_PID: ['PV', 'SP', 'OUT'],
  DCS_ILOCK: ['TRIP'], DCS_TOTAL: ['TOTAL', 'FLOW'], DCS_COMMWD: ['OK'],
};

export function ObjectFaceplate({ e, ctx, eng, onClose, confirm, onTrend }: { e: Element; ctx: RenderCtx; eng: Engine; onClose(): void; confirm(t: string): Promise<boolean>; onTrend?(tags: string[]): void }) {
  const objName = String(e.p.obj ?? '');
  const obj = eng.project.objects?.find((o) => o.name.toUpperCase() === objName.toUpperCase());
  const type = obj ? objectType(obj.type) : undefined;
  const [tab, setTab] = useState<Tab>('op');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!obj || !type) {
    return (
      <div className="faceplate obj-fp" onMouseDown={(ev) => ev.stopPropagation()}>
        <div className="fp-head"><span>{objName || 'Object'}</span><button onClick={onClose}>✕</button></div>
        <div className="fp-body"><p className="hint">{objName ? `Object ${objName} is not in the imported project. Re-import the engineering project.` : 'This symbol is not bound to an object.'}</p></div>
      </div>
    );
  }
  const name = obj.name;
  const tag = (m: string) => `${name}.${m}`;
  const live = (m: string) => eng.get(tag(m));
  const num = (m: string) => eng.num(tag(m));
  const bool = (m: string) => eng.bool(tag(m));
  const txt = (m: string, d?: number) => { const l = live(m); return l.q !== 'good' ? '###' : fmtValue(eng.tag(tag(m)), l.v, d); };
  const online = eng.link(obj.plc)?.state === 'online';
  const canOp = eng.can('operate'), canTune = eng.can('tune');

  const write = async (m: string, v: boolean | number, note: string) => {
    setErr(''); setBusy(true);
    try { await eng.write(tag(m), v, `${name}: ${note}`); } catch (x) { setErr(x instanceof Error ? x.message : String(x)); }
    setBusy(false);
  };
  const cmd = (m: string, label: string, ask?: string, cls = '') => (
    <button className={`fp-btn ${cls}`} disabled={busy || !online || !canOp} onClick={async () => { if (ask && !(await confirm(`${name}: ${ask}`))) return; void write(m, true, label); }}>{label}</button>
  );
  const flag = (m: string, label: string, color = '#d32f2f') => {
    const v = bool(m);
    return <span className={`flag ${v ? 'on' : ''}`} style={v ? { background: color, color: '#fff' } : undefined}>{label}</span>;
  };
  const row = (label: string, m: string, unit?: string) => <tr><td>{label}</td><td className="mono r">{txt(m)}{unit ? ` ${unit}` : ''}</td></tr>;

  const st = num('STATE');
  const stateTxt = STATE_TEXT[type.name] ? (st === undefined ? '###' : STATE_TEXT[type.name][st] ?? String(st)) : '';
  const man = bool('MAN');

  let op: React.ReactNode = null;
  if (type.name === 'DCS_MOTOR' || type.name === 'DCS_VALVE') {
    const motor = type.name === 'DCS_MOTOR';
    op = (
      <>
        <div className="fp-statebar">
          <div className={`fp-state st-${['stopped', 'running', 'fault', 'ilk', 'moving'][st ?? 0] ?? 'stopped'}`}>{stateTxt}</div>
          <div className={`fp-mode ${man ? 'man' : 'auto'}`}>{man === undefined ? '###' : man ? 'MANUAL' : 'AUTO'}</div>
        </div>
        <div className="fp-actions">
          {motor ? <>{cmd('CMD_START', 'START', 'start?', 'start')}{cmd('CMD_STOP', 'STOP', undefined, 'stop')}</> : <>{cmd('CMD_OPEN', 'OPEN', 'open?', 'start')}{cmd('CMD_CLOSE', 'CLOSE', undefined, 'stop')}</>}
        </div>
        <div className="fp-actions small">{cmd('CMD_AUTO', 'Auto')}{cmd('CMD_MAN', 'Manual')}{cmd('CMD_RESET', 'Reset', undefined)}</div>
        <div className="flags">{flag('FAIL', motor ? 'Feedback fail' : 'Travel fail')}{flag('ILK_ACT', 'Interlock', '#c79100')}{motor && <span className={`flag ${bool('PERM_OK') === false ? 'on' : ''}`} style={bool('PERM_OK') === false ? { background: '#c79100', color: '#fff' } : undefined}>No permissive</span>}{!motor && flag('MOVING', 'Moving', '#1d63b8')}</div>
        <table className="fp-tags"><tbody>
          {motor ? <>{row('Running feedback', 'FB_RUN')}{row('Auto request', 'AUTO_RUN')}{row('Running hours', 'RUN_HRS', 'h')}{row('Starts', 'STARTS')}</>
            : <>{row('Open limit', 'OPENED')}{row('Closed limit', 'CLOSED')}{row('Auto request', 'AUTO_OPEN')}{row('Operations', 'CYCLES')}</>}
        </tbody></table>
      </>
    );
  } else if (type.name === 'DCS_AI') {
    const lo = num('EU_LO') ?? 0, hi = num('EU_HI') ?? 100;
    op = (
      <>
        <div className="fp-value"><span className={bool('BAD') ? 'bad' : ''}>{txt('PV')}</span> <small>{obj.unit}</small></div>
        <RangeBar lo={lo} hi={hi} marks={[['LL', num('LIM_LL'), bool('EN_LL')], ['L', num('LIM_L'), bool('EN_L')], ['H', num('LIM_H'), bool('EN_H')], ['HH', num('LIM_HH'), bool('EN_HH')]]} bars={[{ v: num('PV'), color: '#1d63b8' }]} />
        <div className="flags">{flag('HH', 'HH')}{flag('H', 'H', '#f57c00')}{flag('L', 'L', '#f57c00')}{flag('LL', 'LL')}{flag('BAD', 'Bad', '#b03ab0')}{flag('SIM', 'Simulated', '#7b4fd6')}</div>
        <table className="fp-tags"><tbody>{row('In % of range', 'PCT', '%')}{row('Raw value', 'RAW')}</tbody></table>
      </>
    );
  } else if (type.name === 'DCS_PID') {
    const lo = num('SP_LO') ?? 0, hi = num('SP_HI') ?? 100;
    op = (
      <>
        <div className="fp-statebar"><div className={`fp-mode ${man ? 'man' : 'auto'}`}>{man === undefined ? '###' : man ? 'MANUAL' : 'AUTO'}</div>{flag('DEV', 'Deviation', '#f57c00')}{flag('SAT_HI', 'Out max', '#6b7580')}{flag('SAT_LO', 'Out min', '#6b7580')}</div>
        <table className="fp-tags big"><tbody>{row('PV', 'PV', obj.unit)}{row('SP', 'SP', obj.unit)}{row('OUT', 'OUT', '%')}{row('Error', 'ERR')}</tbody></table>
        <RangeBar lo={lo} hi={hi} marks={[]} bars={[{ v: num('PV'), color: '#1d63b8' }, { v: num('SP'), color: '#2e9e44', thin: true }]} />
        <RangeBar lo={0} hi={100} marks={[]} bars={[{ v: num('OUT'), color: '#d35400' }]} label="OUT %" />
        <div className="fp-actions small">
          <button className="fp-btn" disabled={busy || !online || !canOp || man === false} onClick={() => void write('MAN', false, 'AUTO')}>Auto</button>
          <button className="fp-btn" disabled={busy || !online || !canOp || man === true} onClick={() => void write('MAN', true, 'MANUAL')}>Manual</button>
        </div>
        <NumEntry label="Set point" eng={eng} name={tag('SP')} unit={obj.unit} lo={num('SP_LO')} hi={num('SP_HI')} disabled={busy || !online || !canOp} onSet={(v) => write('SP', v, `SP ${txt('SP')} → ${v}`)} />
        {man && <NumEntry label="Manual output" eng={eng} name={tag('OUT_MAN')} unit="%" lo={num('OUT_LO')} hi={num('OUT_HI')} disabled={busy || !online || !canOp} onSet={(v) => write('OUT_MAN', v, `manual output → ${v} %`)} />}
      </>
    );
  } else if (type.name === 'DCS_ILOCK') {
    const act = num('ACTIVE') ?? 0, byp = num('BYP') ?? 0, first = num('FIRST_OUT') ?? 0;
    op = (
      <>
        <div className={`fp-state ${bool('TRIP') ? 'st-fault' : 'st-running'}`}>{bool('TRIP') === undefined ? '###' : bool('TRIP') ? 'TRIPPED' : 'HEALTHY'}</div>
        <table className="grid ilock"><thead><tr><th>#</th><th>Condition</th><th>First out</th><th>Bypass</th></tr></thead><tbody>
          {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => {
            const bit = 1 << (i - 1);
            return (
              <tr key={i}>
                <td>C{i}</td>
                <td className={act & bit ? 'red' : ''}>{act & bit ? 'active' : 'normal'}</td>
                <td>{first === i ? '◀ first' : ''}</td>
                <td><label className="chk"><input type="checkbox" checked={!!(byp & bit)} disabled={busy || !online || !canTune} onChange={async (ev) => {
                  const nv = ev.target.checked ? byp | bit : byp & ~bit;
                  if (ev.target.checked && !(await confirm(`${name}: bypass condition C${i}? The interlock will not trip on it.`))) return;
                  void write('BYP', nv, `${ev.target.checked ? 'bypass' : 'remove bypass of'} C${i}`);
                }} /> bypass</label></td>
              </tr>
            );
          })}
        </tbody></table>
        <div className="fp-actions small">{cmd('CMD_RESET', 'Reset', 'reset the interlock?')}</div>
        {!canTune && <p className="hint">Bypass needs a shift lead or engineer.</p>}
      </>
    );
  } else if (type.name === 'DCS_TOTAL') {
    op = (
      <>
        <div className="fp-value"><span>{txt('TOTAL', 2)}</span> <small>{obj.unit}</small></div>
        <div className="flags">{flag('DONE', 'Preset reached', '#2e9e44')}{flag('HOLD', 'Hold', '#6b7580')}</div>
        <table className="fp-tags"><tbody>{row('Flow', 'FLOW', obj.unit ? `${obj.unit}/h` : '')}{row('Preset', 'PRESET', obj.unit)}</tbody></table>
        <NumEntry label="Preset" eng={eng} name={tag('PRESET')} unit={obj.unit} disabled={busy || !online || !canOp} onSet={(v) => write('PRESET', v, `preset → ${v}`)} />
        <div className="fp-actions small">
          <button className="fp-btn" disabled={busy || !online || !canOp} onClick={() => void write('HOLD', !bool('HOLD'), bool('HOLD') ? 'release hold' : 'hold')}>{bool('HOLD') ? 'Release' : 'Hold'}</button>
          {cmd('CMD_RESET', 'Reset total', 'reset the total to 0?')}
        </div>
      </>
    );
  } else if (type.name === 'DCS_COMMWD') {
    op = <><div className={`fp-state ${bool('OK') ? 'st-running' : 'st-fault'}`}>{bool('OK') ? 'STATION SUPERVISED' : 'NO HEARTBEAT'}</div>
      <table className="fp-tags"><tbody>{row('Heartbeat', 'HB')}{row('Timeout', 'TMO', 'ms')}</tbody></table>
      <p className="hint">Set this object's HB as heartbeat tag under PLC and project, so this station writes it.</p></>;
  }

  // ---------------- parameters
  const params = type.members.filter((m) => m.access === 'w');
  const par = (
    <table className="grid params"><thead><tr><th>Parameter</th><th>Value</th><th>New value</th></tr></thead><tbody>
      {params.map((m) => <ParamRow key={m.name} m={m} obj={name} unit={m.unit ?? (['LIM_HH', 'LIM_H', 'LIM_L', 'LIM_LL', 'EU_LO', 'EU_HI', 'SIM_VAL', 'SP_LO', 'SP_HI', 'HYST', 'DEV_LIM'].includes(m.name) ? obj.unit : undefined)} eng={eng} disabled={busy || !online || !(m.level === 'eng' ? canTune : canOp)} write={write} confirm={confirm} />)}
    </tbody></table>
  );

  // ---------------- alarms
  const defs = eng.project.alarms.filter((a) => a.obj?.toUpperCase() === name.toUpperCase() || a.tag.toUpperCase().startsWith(name.toUpperCase() + '.'));
  const canShelve = eng.can('shelve');
  const alm = (
    <table className="grid"><thead><tr><th></th><th>Alarm</th><th>State</th><th></th></tr></thead><tbody>
      {defs.map((d) => {
        const s = eng.isaState(d);
        const a = eng.alarms.get(d.id);
        return (
          <tr key={d.id}>
            <td style={{ background: PRIORITY_COLOR[d.priority], width: 6, padding: 0 }} />
            <td>{d.text}</td>
            <td className={s === 'UNACK' || s === 'ACKED' ? 'red' : ''}>{ISA_LABEL[s]}</td>
            <td className="row-actions">
              {a && !a.acked && <button disabled={!canOp} onClick={() => eng.ack(d.id)}>Ack</button>}
              {s === 'SHLVD' ? <button disabled={!canShelve} onClick={() => eng.unshelve(d.id)}>Unshelve</button> : s !== 'OOSRV' && <button disabled={!canShelve} onClick={() => eng.shelve(d.id, 60, 'from faceplate')}>Shelve 1 h</button>}
              {s === 'OOSRV' ? <button disabled={!canShelve} onClick={() => eng.setOutOfService(d.id, false)}>In service</button> : <button disabled={!canShelve} onClick={async () => { if (await confirm(`Take "${d.text}" out of service? It is not evaluated until returned to service.`)) eng.setOutOfService(d.id, true, 'maintenance'); }}>Out of service</button>}
            </td>
          </tr>
        );
      })}
      {!defs.length && <tr><td colSpan={4} className="empty">This object raises no alarms.</td></tr>}
    </tbody></table>
  );

  const trendTags = (OBJECT_TREND[type.name] ?? []).map(tag).filter((t) => eng.tag(t));
  return (
    <div className="faceplate obj-fp" onMouseDown={(ev) => ev.stopPropagation()}>
      <div className="fp-head"><span>{name}<small className="dim"> {type.title}{obj.comment ? ` · ${obj.comment}` : ''}</small></span><button onClick={onClose} title="Close (Esc)">✕</button></div>
      <div className="fp-tabs">
        {([['op', 'Operation'], ['par', 'Parameters'], ['alm', `Alarms${defs.some((d) => eng.alarms.get(d.id)?.active) ? ' ●' : ''}`], ['trend', 'Trend'], ['info', 'Info']] as [Tab, string][]).map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      <div className="fp-body">
        {tab === 'op' && op}
        {tab === 'par' && <>{par}{!canTune && <p className="hint">Engineering parameters need a shift lead or engineer log-in.</p>}</>}
        {tab === 'alm' && alm}
        {tab === 'trend' && <>
          <svg width={360} height={180} className="fp-trend"><TrendChart w={360} h={180} tags={trendTags} span={600} c={ctx} /></svg>
          {onTrend && <button onClick={() => onTrend(trendTags)}>Open in trend viewer</button>}
        </>}
        {tab === 'info' && <>
          <p>{type.doc}</p>
          <table className="fp-tags"><tbody>
            <tr><td>Type</td><td className="mono">{type.name}</td></tr>
            {obj.area && <tr><td>Area</td><td>{obj.area}</td></tr>}
            {obj.comment && <tr><td>Description</td><td>{obj.comment}</td></tr>}
            <tr><td>Modbus block</td><td className="mono">HR {eng.tag(tag(type.members[0].name))?.reg}…</td></tr>
          </tbody></table>
        </>}
        {err && <div className="fp-err">{err}</div>}
        {!online && <p className="hint">Not connected: commands are disabled.</p>}
      </div>
    </div>
  );
}

function ParamRow({ m, obj, unit, eng, disabled, write, confirm }: { m: ObjMember; obj: string; unit?: string; eng: Engine; disabled: boolean; write(m: string, v: boolean | number, note: string): Promise<void>; confirm(t: string): Promise<boolean> }) {
  const name = `${obj}.${m.name}`;
  const l = eng.get(name);
  const [txt, setTxt] = useState('');
  const cur = l.q === 'good' ? fmtValue(eng.tag(name), l.v, m.type === 'REAL' ? 3 : undefined) : '###';
  const apply = async () => {
    const v = Number(txt);
    if (txt.trim() === '' || isNaN(v)) return;
    if (!(await confirm(`${obj}: ${m.text} ${cur} → ${v}${unit ? ' ' + unit : ''}?`))) return;
    await write(m.name, v, `${m.text} ${cur} → ${v}`);
    setTxt('');
  };
  return (
    <tr>
      <td>{m.text}{m.level === 'eng' && <span className="dim" title="engineering parameter"> ⚙</span>}</td>
      <td className="mono r">{m.type === 'BOOL' ? (l.q === 'good' ? (eng.bool(name) ? 'yes' : 'no') : '###') : cur}{unit && m.type !== 'BOOL' ? ` ${unit}` : ''}</td>
      <td>
        {m.type === 'BOOL'
          ? <button disabled={disabled || l.q !== 'good'} onClick={async () => { const nv = !eng.bool(name); if (await confirm(`${obj}: ${m.text} → ${nv ? 'yes' : 'no'}?`)) void write(m.name, nv, `${m.text} → ${nv ? 'yes' : 'no'}`); }}>{eng.bool(name) ? 'Switch off' : 'Switch on'}</button>
          : <span className="entry"><input className="num" disabled={disabled} value={txt} onChange={(ev) => setTxt(ev.target.value)} onKeyDown={(ev) => ev.key === 'Enter' && void apply()} /><button disabled={disabled || !txt.trim()} onClick={() => void apply()}>Set</button></span>}
      </td>
    </tr>
  );
}

function NumEntry({ label, eng, name, unit, lo, hi, disabled, onSet }: { label: string; eng: Engine; name: string; unit?: string; lo?: number; hi?: number; disabled: boolean; onSet(v: number): Promise<void> }) {
  const [txt, setTxt] = useState('');
  const [bad, setBad] = useState('');
  const apply = async () => {
    const v = Number(txt);
    if (txt.trim() === '' || isNaN(v)) return;
    if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi)) { setBad(`allowed ${lo ?? '−∞'} … ${hi ?? '∞'}`); return; }
    setBad('');
    await onSet(v);
    setTxt('');
  };
  return (
    <div className="fp-entry labeled">
      <span>{label}</span>
      <input disabled={disabled} value={txt} placeholder={fmtValue(eng.tag(name), eng.get(name).v)} onChange={(ev) => setTxt(ev.target.value)} onKeyDown={(ev) => ev.key === 'Enter' && void apply()} />
      <small>{unit}</small>
      <button className="fp-btn apply" disabled={disabled || !txt.trim()} onClick={() => void apply()}>Set</button>
      {bad && <span className="red">{bad}</span>}
    </div>
  );
}

function RangeBar({ lo, hi, marks, bars, label }: { lo: number; hi: number; marks: [string, number | undefined, boolean | undefined][]; bars: { v?: number; color: string; thin?: boolean }[]; label?: string }) {
  const W = 340, span = hi - lo || 1;
  const x = (v: number) => Math.max(0, Math.min(W, ((v - lo) / span) * W));
  return (
    <svg width={W + 20} height={label ? 44 : 38} className="rangebar">
      <g transform="translate(10,6)">
        <rect width={W} height={16} fill="#eef0f2" stroke="#5d6670" />
        {bars.map((b, i) => b.v === undefined ? null : b.thin
          ? <rect key={i} x={x(b.v) - 2} y={-3} width={4} height={22} fill={b.color} />
          : <rect key={i} width={x(b.v)} height={16} fill={b.color} opacity={0.85} />)}
        {marks.map(([k, v, en]) => v === undefined || !en ? null : <g key={k}><line x1={x(v)} x2={x(v)} y1={-2} y2={20} stroke={k.length === 2 ? '#d32f2f' : '#f57c00'} strokeWidth={2} /><text x={x(v)} y={30} textAnchor="middle" fontSize={9} fill="#5d6670">{k}</text></g>)}
        <text x={0} y={label ? 36 : 30} fontSize={9} fill="#5d6670">{lo}</text>
        <text x={W} y={label ? 36 : 30} fontSize={9} textAnchor="end" fill="#5d6670">{hi}</text>
        {label && <text x={W / 2} y={36} fontSize={9} textAnchor="middle" fill="#5d6670">{label}</text>}
      </g>
    </svg>
  );
}

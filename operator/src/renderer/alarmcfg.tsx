// Built-in alarm configuration for one tag: HH/H/L/LL limit alarms for analog values, a state alarm for BOOLs.
import { useState } from 'react';
import type { AlarmDef, HmiProject, HmiTag } from '../core/model';
import { PRIORITY_COLOR, PRIORITY_LABEL, uid } from '../core/model';
import { NumInput } from './editor';

type Kind = 'HH' | 'H' | 'L' | 'LL';
const KINDS: { k: Kind; cond: 'gt' | 'lt'; prio: AlarmDef['priority']; word: string }[] = [
  { k: 'HH', cond: 'gt', prio: 1, word: 'high high' },
  { k: 'H', cond: 'gt', prio: 3, word: 'high' },
  { k: 'L', cond: 'lt', prio: 3, word: 'low' },
  { k: 'LL', cond: 'lt', prio: 1, word: 'low low' },
];

interface Row { on: boolean; limit: number; prio: AlarmDef['priority']; text: string }

export function TagAlarmDialog({ project, tag, onSave, onClose }: { project: HmiProject; tag: HmiTag; onSave(alarms: AlarmDef[]): void; onClose(): void }) {
  const mine = project.alarms.filter((a) => a.tag.toUpperCase() === tag.name.toUpperCase());
  const desc = tag.comment || tag.name;
  const span = tag.max !== undefined && tag.min !== undefined ? tag.max - tag.min : 100;
  const base = tag.min ?? 0;
  const isBool = tag.type === 'BOOL';
  const first = mine.find((a) => a.kind) ?? mine[0];
  const [area, setArea] = useState(first?.area ?? '');
  const [delay, setDelay] = useState(first?.delayMs ?? 0);
  const [deadband, setDeadband] = useState(first?.deadband ?? +(span * 0.01).toFixed(3));
  const [enabled, setEnabled] = useState(first ? first.enabled !== false : true);
  const [rows, setRows] = useState<Record<Kind, Row>>(() => Object.fromEntries(KINDS.map(({ k, prio, word }, i) => {
    const a = mine.find((x) => x.kind === k);
    const def = base + span * [0.95, 0.85, 0.15, 0.05][i];
    return [k, { on: !!a, limit: a?.limit ?? +def.toFixed(2), prio: a?.priority ?? prio, text: a?.text ?? `${desc} ${word}` }];
  })) as Record<Kind, Row>);
  const dig = mine.find((x) => x.kind === 'D');
  const [dOn, setDOn] = useState(!!dig || (!mine.length && isBool));
  const [dCond, setDCond] = useState<'true' | 'false'>(dig?.cond === 'false' ? 'false' : 'true');
  const [dPrio, setDPrio] = useState<AlarmDef['priority']>(dig?.priority ?? 2);
  const [dText, setDText] = useState(dig?.text ?? desc);
  const custom = mine.filter((a) => !a.kind);

  const save = () => {
    const keep = project.alarms.filter((a) => a.tag.toUpperCase() !== tag.name.toUpperCase() || !a.kind);
    const out: AlarmDef[] = [];
    const common = { tag: tag.name, area: area || undefined, delayMs: delay || undefined, enabled: enabled ? undefined : false };
    if (isBool) {
      if (dOn) out.push({ id: dig?.id ?? uid('a'), kind: 'D', cond: dCond, priority: dPrio, text: dText, ...common });
    } else {
      for (const { k, cond } of KINDS) {
        const r = rows[k];
        if (!r.on) continue;
        out.push({ id: mine.find((x) => x.kind === k)?.id ?? uid('a'), kind: k, cond, limit: r.limit, priority: r.prio, text: r.text, deadband: deadband || undefined, ...common });
      }
    }
    onSave([...keep, ...out]);
  };
  const order = (a: Row, b: Row) => a.limit > b.limit;
  const bad = !isBool && ((rows.HH.on && rows.H.on && !order(rows.HH, rows.H)) || (rows.H.on && rows.L.on && !order(rows.H, rows.L)) || (rows.L.on && rows.LL.on && !order(rows.L, rows.LL)));
  const prioSel = (v: AlarmDef['priority'], set: (p: AlarmDef['priority']) => void) => (
    <select value={v} onChange={(e) => set(Number(e.target.value) as AlarmDef['priority'])} style={{ borderLeft: `6px solid ${PRIORITY_COLOR[v]}` }}>{[1, 2, 3, 4].map((x) => <option key={x} value={x}>{x} {PRIORITY_LABEL[x]}</option>)}</select>
  );

  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <div className="modal wide" onMouseDown={(e) => e.stopPropagation()}>
        <h3>Alarms of {tag.name} <span className="dim">{tag.type}{tag.unit ? `, ${tag.unit}` : ''}{tag.comment ? ` · ${tag.comment}` : ''}</span></h3>
        {!tag.table && <div className="bind-warn">This tag has no Modbus register, so the operator station cannot read it and its alarms will never trigger.</div>}
        {isBool ? (
          <table className="grid acfg"><thead><tr><th></th><th>Alarm when</th><th>Priority</th><th>Message</th></tr></thead><tbody>
            <tr><td><input type="checkbox" checked={dOn} onChange={(e) => setDOn(e.target.checked)} /></td>
              <td><select value={dCond} onChange={(e) => setDCond(e.target.value as 'true' | 'false')}><option value="true">TRUE</option><option value="false">FALSE</option></select></td>
              <td>{prioSel(dPrio, setDPrio)}</td>
              <td><input className="wide" value={dText} onChange={(e) => setDText(e.target.value)} /></td></tr>
          </tbody></table>
        ) : (
          <table className="grid acfg"><thead><tr><th></th><th>Limit</th><th>Value {tag.unit}</th><th>Priority</th><th>Message</th></tr></thead><tbody>
            {KINDS.map(({ k }) => {
              const r = rows[k];
              const set = (p: Partial<Row>) => setRows((x) => ({ ...x, [k]: { ...x[k], ...p } }));
              return (
                <tr key={k}>
                  <td><input type="checkbox" checked={r.on} onChange={(e) => set({ on: e.target.checked })} /></td>
                  <td><b>{k}</b></td>
                  <td><NumInput value={r.limit} onChange={(v) => set({ limit: v })} /></td>
                  <td>{prioSel(r.prio, (p) => set({ prio: p }))}</td>
                  <td><input className="wide" value={r.text} onChange={(e) => set({ text: e.target.value })} /></td>
                </tr>
              );
            })}
          </tbody></table>
        )}
        {bad && <p className="hint err">Limits must be ordered HH &gt; H &gt; L &gt; LL.</p>}
        <div className="acfg-common">
          {!isBool && <label>Deadband <NumInput value={deadband} onChange={setDeadband} /> {tag.unit}</label>}
          <label>Delay <NumInput value={delay} onChange={(v) => setDelay(Math.max(0, v))} /> ms</label>
          <label>Area <input value={area} onChange={(e) => setArea(e.target.value)} /></label>
          <label><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled</label>
        </div>
        {custom.length > 0 && <p className="hint">{custom.length} more alarm(s) on this tag are defined in the alarm list: {custom.map((a) => a.text).join('; ')}</p>}
        <p className="hint">{isBool ? '' : 'The deadband keeps a limit alarm active until the value is back by that much, so a value hovering at the limit does not flood the alarm list. '}The delay requires the condition to last before the alarm is raised.</p>
        <div className="modal-btns"><button onClick={onClose}>Cancel</button><button className="primary" disabled={bad} onClick={save}>Save alarms</button></div>
      </div>
    </div>
  );
}

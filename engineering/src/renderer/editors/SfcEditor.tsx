import type React from "react";
import { useState } from 'react';
import type { SfcBody, SfcStep, SfcTransition, SfcQualifier } from '../../core/project';
import { StEditor } from './StEditor';

const SW = 120, SH = 34, TW = 50;
const uid = (p: string) => `${p}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

export interface SfcEditorProps {
  body: SfcBody;
  onChange: (b: SfcBody) => void;
  live?: (name: string) => string | undefined;
  completions?: string[];
}

function tPos(t: SfcTransition, steps: Map<string, SfcStep>, all: SfcTransition[] = []) {
  if (t.x !== undefined && t.y !== undefined) return { x: t.x, y: t.y };
  // alternative branches: spread transitions leaving the same step side by side
  const sib = all.filter((o) => o.x === undefined && o.from.join() === t.from.join());
  const k = Math.max(0, sib.indexOf(t));
  const from = t.from.map((id) => steps.get(id)).filter(Boolean) as SfcStep[];
  const to = t.to.map((id) => steps.get(id)).filter(Boolean) as SfcStep[];
  const fx = from.length ? from.reduce((a, s) => a + s.x, 0) / from.length : 0;
  const fy = from.length ? Math.max(...from.map((s) => s.y)) : 0;
  const ty = to.length ? Math.min(...to.map((s) => s.y)) : fy + 120;
  const y = ty > fy ? (fy + SH + ty) / 2 : fy + SH + 30;
  if (sib.length > 1) {
    // the branch going down stays under the step, others move right
    const down = sib.findIndex((o) => o.to.some((id) => (steps.get(id)?.y ?? 0) > fy));
    const order = down >= 0 ? [sib[down], ...sib.filter((_, i) => i !== down)] : sib;
    return { x: fx + order.indexOf(t) * 170, y };
  }
  void k;
  return { x: fx, y };
}

export function SfcEditor({ body, onChange, live, completions }: SfcEditorProps) {
  const [sel, setSel] = useState<{ kind: 'step' | 'trans' | 'action'; id: string } | null>(null);
  const [drag, setDrag] = useState<{ kind: 'step' | 'trans'; id: string; dx: number; dy: number } | null>(null);
  const steps = new Map(body.steps.map((s) => [s.id, s]));
  const set = (p: Partial<SfcBody>) => onChange({ ...body, ...p });
  const patchStep = (id: string, p: Partial<SfcStep>) => set({ steps: body.steps.map((s) => (s.id === id ? { ...s, ...p } : s)) });
  const patchTrans = (id: string, p: Partial<SfcTransition>) => set({ transitions: body.transitions.map((t) => (t.id === id ? { ...t, ...p } : t)) });
  const nextName = () => { let i = body.steps.length; while (body.steps.some((s) => s.name.toUpperCase() === `S${i}`)) i++; return `S${i}`; };

  const addStepAfter = (side = false) => {
    const from = sel?.kind === 'step' ? steps.get(sel.id) : body.steps[body.steps.length - 1];
    const s: SfcStep = { id: uid('s'), name: nextName(), x: from ? from.x + (side ? 180 : 0) : 200, y: from ? from.y + 130 : 40, actions: [], initial: !from };
    const ts = from ? [{ id: uid('t'), from: [from.id], to: [s.id], condition: 'FALSE' }] : [];
    set({ steps: [...body.steps, s], transitions: [...body.transitions, ...ts] });
    setSel({ kind: 'step', id: s.id });
  };
  const addTransition = () => {
    const from = sel?.kind === 'step' ? sel.id : body.steps[0]?.id;
    if (!from) return;
    const t: SfcTransition = { id: uid('t'), from: [from], to: [body.steps[0].id], condition: 'FALSE' };
    set({ transitions: [...body.transitions, t] });
    setSel({ kind: 'trans', id: t.id });
  };
  const del = () => {
    if (!sel) return;
    if (sel.kind === 'step') set({ steps: body.steps.filter((s) => s.id !== sel.id), transitions: body.transitions.map((t) => ({ ...t, from: t.from.filter((x) => x !== sel.id), to: t.to.filter((x) => x !== sel.id) })).filter((t) => t.from.length && t.to.length) });
    if (sel.kind === 'trans') set({ transitions: body.transitions.filter((t) => t.id !== sel.id) });
    if (sel.kind === 'action') set({ actions: body.actions.filter((a) => a.name !== sel.id) });
    setSel(null);
  };

  const maxX = Math.max(800, ...body.steps.map((s) => s.x + 400));
  const maxY = Math.max(600, ...body.steps.map((s) => s.y + 200));
  const selStep = sel?.kind === 'step' ? steps.get(sel.id) : undefined;
  const selTrans = sel?.kind === 'trans' ? body.transitions.find((t) => t.id === sel.id) : undefined;
  const selAction = sel?.kind === 'action' ? body.actions.find((a) => a.name === sel.id) : undefined;
  const ref = { current: null as SVGSVGElement | null };

  const pt = (e: React.MouseEvent) => { const r = (e.currentTarget as Element).closest('svg')!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  return (
    <div className="graph-editor sfc">
      <div className="palette">
        <div className="palette-group">
          <div className="palette-title">Sequence</div>
          <button onClick={() => addStepAfter(false)}>Step + transition below</button>
          <button onClick={() => addStepAfter(true)} disabled={!selStep}>Alternative branch</button>
          <button onClick={addTransition} disabled={!body.steps.length}>Transition (jump)</button>
          <button onClick={del} disabled={!sel}>Delete selection</button>
        </div>
        <div className="palette-group">
          <div className="palette-title">Actions</div>
          {body.actions.map((a) => <button key={a.name} className={sel?.id === a.name ? 'active' : ''} onClick={() => setSel({ kind: 'action', id: a.name })}>{a.name}</button>)}
          <button onClick={() => { let n = 1; while (body.actions.some((a) => a.name === `Action${n}`)) n++; set({ actions: [...body.actions, { name: `Action${n}`, body: '' }] }); setSel({ kind: 'action', id: `Action${n}` }); }}>+ New action</button>
        </div>
        <div className="hint">Use a step's name in conditions: <code>Fill.X</code> is TRUE while active, <code>Fill.T</code> is its active time. An action that is a BOOL variable (no body) is driven TRUE while active.</div>
      </div>
      <div className="canvas-scroll">
        <svg ref={(e) => { ref.current = e; }} width={maxX} height={maxY} className="canvas"
          onMouseMove={(e) => {
            if (!drag) return;
            const p = pt(e);
            const x = Math.max(0, Math.round((p.x - drag.dx) / 10) * 10), y = Math.max(0, Math.round((p.y - drag.dy) / 10) * 10);
            if (drag.kind === 'step') patchStep(drag.id, { x, y }); else patchTrans(drag.id, { x, y });
          }}
          onMouseUp={() => setDrag(null)}
          onMouseDown={(e) => { if ((e.target as Element).tagName === 'svg' || (e.target as Element).classList.contains('bg')) setSel(null); }}>
          <rect className="bg" width="100%" height="100%" fill="transparent" />
          {body.transitions.map((t, k) => {
            const p = tPos(t, steps, body.transitions);
            const from = t.from.map((id) => steps.get(id)).filter(Boolean) as SfcStep[];
            const to = t.to.map((id) => steps.get(id)).filter(Boolean) as SfcStep[];
            const isSel = sel?.id === t.id;
            const lines: React.JSX.Element[] = [];
            const cx = p.x + SW / 2;
            for (const s of from) {
              const sx = s.x + SW / 2, sy = s.y + SH;
              lines.push(<path key={`f${s.id}`} d={`M${sx},${sy} V${sy + 10} H${cx} V${p.y}`} className="sfc-link" />);
            }
            for (const s of to) {
              const sx = s.x + SW / 2, sy = s.y;
              if (sy > p.y) lines.push(<path key={`t${s.id}`} d={`M${cx},${p.y} V${sy - 10} H${sx} V${sy}`} className="sfc-link arrow" />);
              else {
                const right = Math.max(...body.steps.map((q) => q.x + SW + (q.actions.length ? 180 : 0))) + 24 + k * 10;
                lines.push(<path key={`t${s.id}`} d={`M${cx},${p.y} V${p.y + 16} H${right} V${sy - 14} H${sx} V${sy}`} className="sfc-link arrow" />);
              }
            }
            return (
              <g key={t.id}>
                {lines}
                <g transform={`translate(${cx - TW / 2},${p.y - 3})`} onMouseDown={(e) => { e.stopPropagation(); const q = pt(e); setSel({ kind: 'trans', id: t.id }); setDrag({ kind: 'trans', id: t.id, dx: q.x - p.x, dy: q.y - p.y }); }}>
                  <rect x={-4} y={-6} width={TW + 8} height={18} fill="transparent" />
                  <rect width={TW} height={6} className={`sfc-trans ${isSel ? 'sel' : ''}`} />
                  <text x={TW + 8} y={7} className="sfc-cond">{t.condition}</text>
                  <text x={-6} y={7} textAnchor="end" className="sfc-prio">T{k + 1}</text>
                </g>
              </g>
            );
          })}
          {body.steps.map((s) => {
            const active = live?.(`${s.name}.X`) === 'TRUE';
            const tval = live?.(`${s.name}.T`);
            const isSel = sel?.id === s.id;
            return (
              <g key={s.id} transform={`translate(${s.x},${s.y})`} onMouseDown={(e) => { e.stopPropagation(); const q = pt(e); setSel({ kind: 'step', id: s.id }); setDrag({ kind: 'step', id: s.id, dx: q.x - s.x, dy: q.y - s.y }); }}>
                <rect width={SW} height={SH} className={`sfc-step ${isSel ? 'sel' : ''} ${active ? 'active' : ''}`} />
                {s.initial && <rect x={4} y={4} width={SW - 8} height={SH - 8} className={`sfc-step inner ${active ? 'active' : ''}`} />}
                <text x={SW / 2} y={SH / 2 + 5} textAnchor="middle" className="sfc-name">{s.name}</text>
                {active && tval && <text x={SW / 2} y={-4} textAnchor="middle" className="live-val">{tval}</text>}
                {s.actions.length > 0 && <line x1={SW} y1={SH / 2} x2={SW + 16} y2={SH / 2} className="sfc-link" />}
                {s.actions.map((a, i) => (
                  <g key={i} transform={`translate(${SW + 16},${i * 22})`}>
                    <rect width={28} height={22} className="sfc-act-q" /><text x={14} y={15} textAnchor="middle" className="sfc-act-text">{a.qualifier}</text>
                    <rect x={28} width={130} height={22} className="sfc-act" /><text x={34} y={15} className="sfc-act-text">{a.action}</text>
                  </g>
                ))}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="props wide">
        {!sel && <div className="hint">Select a step, transition or action. Drag steps and transitions to arrange the chart. Transitions are checked in the order T1, T2, … (left to right priority for alternative branches).</div>}
        {selStep && (
          <div className="form">
            <div className="form-title">Step</div>
            <label>Name<input value={selStep.name} onChange={(e) => patchStep(selStep.id, { name: e.target.value.replace(/[^A-Za-z0-9_]/g, '') })} /></label>
            <label className="inline"><input type="checkbox" checked={!!selStep.initial} onChange={(e) => patchStep(selStep.id, { initial: e.target.checked })} /> Initial step</label>
            <div className="form-sub">Actions</div>
            {selStep.actions.map((a, i) => (
              <div className="row" key={i}>
                <select value={a.qualifier} onChange={(e) => patchStep(selStep.id, { actions: selStep.actions.map((x, j) => (j === i ? { ...x, qualifier: e.target.value as SfcQualifier } : x)) })}>
                  {(['N', 'S', 'R', 'P1', 'P0'] as SfcQualifier[]).map((q) => <option key={q}>{q}</option>)}
                </select>
                <input value={a.action} placeholder="action or BOOL variable" onChange={(e) => patchStep(selStep.id, { actions: selStep.actions.map((x, j) => (j === i ? { ...x, action: e.target.value } : x)) })} />
                <button onClick={() => patchStep(selStep.id, { actions: selStep.actions.filter((_, j) => j !== i) })}>×</button>
              </div>
            ))}
            <button onClick={() => patchStep(selStep.id, { actions: [...selStep.actions, { qualifier: 'N', action: body.actions[0]?.name ?? '' }] })}>+ Add action</button>
            <div className="hint">N = while active, S/R = set/reset stored, P1 = once on entry, P0 = once on exit.</div>
          </div>
        )}
        {selTrans && (
          <div className="form">
            <div className="form-title">Transition T{body.transitions.indexOf(selTrans) + 1}</div>
            <label>Condition (ST expression)
              <input value={selTrans.condition} onChange={(e) => patchTrans(selTrans.id, { condition: e.target.value })} autoFocus />
            </label>
            <div className="form-sub">From steps</div>
            <div className="checks">{body.steps.map((s) => <label key={s.id} className="inline"><input type="checkbox" checked={selTrans.from.includes(s.id)} onChange={(e) => patchTrans(selTrans.id, { from: e.target.checked ? [...selTrans.from, s.id] : selTrans.from.filter((x) => x !== s.id) })} />{s.name}</label>)}</div>
            <div className="form-sub">To steps</div>
            <div className="checks">{body.steps.map((s) => <label key={s.id} className="inline"><input type="checkbox" checked={selTrans.to.includes(s.id)} onChange={(e) => patchTrans(selTrans.id, { to: e.target.checked ? [...selTrans.to, s.id] : selTrans.to.filter((x) => x !== s.id) })} />{s.name}</label>)}</div>
            <div className="hint">Several "from" steps = parallel convergence; several "to" steps = parallel divergence.</div>
            <button onClick={() => patchTrans(selTrans.id, { x: undefined, y: undefined })}>Auto position</button>
          </div>
        )}
        {selAction && (
          <div className="form grow">
            <div className="form-title">Action</div>
            <label>Name<input value={selAction.name} onChange={(e) => { const n = e.target.value.replace(/[^A-Za-z0-9_]/g, ''); set({ actions: body.actions.map((a) => (a.name === selAction.name ? { ...a, name: n } : a)), steps: body.steps.map((s) => ({ ...s, actions: s.actions.map((x) => (x.action === selAction.name ? { ...x, action: n } : x)) })) }); setSel({ kind: 'action', id: n }); }} /></label>
            <div className="form-sub">Body (Structured Text)</div>
            <div className="action-editor"><StEditor value={selAction.body} completions={completions} onChange={(v) => set({ actions: body.actions.map((a) => (a.name === selAction.name ? { ...a, body: v } : a)) })} minHeight={200} /></div>
          </div>
        )}
      </div>
    </div>
  );
}

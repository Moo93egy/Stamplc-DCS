import type React from "react";
import { useState } from 'react';
import type { LdBody, LdNode, LdCoil, LdRung } from '../../core/project';
import { BlockDef, findBlock, NATIVE_FBS } from '../../core/library';

const CW = 96, RH = 56, RAIL = 16;
const uid = (p: string) => `${p}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

type Sel = { rung: number; id: string } | { rung: number; id: null } | null;

interface Box { w: number; h: number }
function measure(nodes: LdNode[], user: BlockDef[]): Box {
  let w = 0, h = 1;
  for (const n of nodes) {
    if (n.type === 'parallel') {
      const bs = n.branches.map((b) => measure(b, user));
      w += Math.max(1, ...bs.map((b) => b.w)) + 0.3;
      h = Math.max(h, bs.reduce((a, b) => a + b.h, 0));
    } else if (n.type === 'block') {
      const def = findBlock(n.fbType, user);
      w += 1.9;
      h = Math.max(h, Math.ceil(Math.max(def?.inputs.length ?? 1, def?.outputs.length ?? 1) * 0.45 + 0.4));
    } else w += 1;
  }
  return { w: Math.max(w, 0), h };
}

/** Find the series array containing node `id` (searches parallel branches). */
function locate(nodes: LdNode[], id: string): { list: LdNode[]; index: number } | null {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.id === id) return { list: nodes, index: i };
    if (n.type === 'parallel') for (const b of n.branches) { const r = locate(b, id); if (r) return r; }
  }
  return null;
}
function findNode(nodes: LdNode[], id: string): LdNode | undefined {
  const r = locate(nodes, id);
  return r ? r.list[r.index] : undefined;
}
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

export interface LdEditorProps {
  body: LdBody;
  onChange: (b: LdBody) => void;
  user: BlockDef[];
  live?: (name: string) => string | undefined;
}

export function LdEditor({ body, onChange, user, live }: LdEditorProps) {
  const [sel, setSel] = useState<Sel>(null);
  const rungs = body.rungs;
  const setRungs = (r: LdRung[]) => onChange({ rungs: r });
  const mutate = (fn: (r: LdRung[]) => void) => { const r = clone(rungs); fn(r); setRungs(r); };
  const fbs = [...NATIVE_FBS, ...user.filter((u) => u.kind === 'fb')];

  const insertAfter = (node: LdNode) => mutate((r) => {
    const ri = sel?.rung ?? r.length - 1;
    if (ri < 0) { r.push({ id: uid('r'), elements: [node], coils: [] }); return; }
    const rung = r[ri];
    const loc = sel?.id ? locate(rung.elements, sel.id) : null;
    if (loc) loc.list.splice(loc.index + 1, 0, node); else rung.elements.push(node);
    setSel({ rung: ri, id: node.id });
  });
  const addParallel = () => mutate((r) => {
    if (!sel?.id) return;
    const rung = r[sel.rung];
    const loc = locate(rung.elements, sel.id);
    if (!loc) return;
    const n = loc.list[loc.index];
    const c: LdNode = { id: uid('c'), type: 'contact', var: '', mode: 'NO' };
    if (n.type === 'parallel') n.branches.push([c]);
    else loc.list[loc.index] = { id: uid('p'), type: 'parallel', branches: [[n], [c]] };
    setSel({ rung: sel.rung, id: c.id });
  });
  const addCoil = () => mutate((r) => {
    const ri = sel?.rung ?? r.length - 1;
    if (ri < 0) return;
    const c: LdCoil = { id: uid('k'), var: '', mode: 'normal' };
    r[ri].coils.push(c);
    setSel({ rung: ri, id: c.id });
  });
  const del = () => mutate((r) => {
    if (!sel) return;
    const rung = r[sel.rung];
    if (!sel.id) { r.splice(sel.rung, 1); setSel(null); return; }
    const ci = rung.coils.findIndex((c) => c.id === sel.id);
    if (ci >= 0) { rung.coils.splice(ci, 1); setSel(null); return; }
    const loc = locate(rung.elements, sel.id);
    if (loc) {
      loc.list.splice(loc.index, 1);
      // collapse empty / single-branch parallels
      const tidy = (nodes: LdNode[]) => {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (n.type !== 'parallel') continue;
          n.branches = n.branches.filter((b) => b.length);
          n.branches.forEach(tidy);
          if (n.branches.length === 0) { nodes.splice(i, 1); i--; }
          else if (n.branches.length === 1) { nodes.splice(i, 1, ...n.branches[0]); i--; }
        }
      };
      tidy(rung.elements);
    }
    setSel(null);
  });

  const selRung = sel ? rungs[sel.rung] : undefined;
  const selNode = sel?.id && selRung ? findNode(selRung.elements, sel.id) : undefined;
  const selCoil = sel?.id && selRung ? selRung.coils.find((c) => c.id === sel.id) : undefined;
  const patchNode = (p: Partial<LdNode>) => mutate((r) => { const n = findNode(r[sel!.rung].elements, sel!.id!); if (n) Object.assign(n, p); });
  const patchCoil = (p: Partial<LdCoil>) => mutate((r) => { const c = r[sel!.rung].coils.find((x) => x.id === sel!.id); if (c) Object.assign(c, p); });

  const isOn = (v: string) => live?.(v) === 'TRUE';

  // ---------- rendering
  const renderSeries = (nodes: LdNode[], ri: number, x: number, y: number, powered: boolean | undefined): { els: React.JSX.Element[]; x: number; out: boolean | undefined } => {
    const els: React.JSX.Element[] = [];
    let p = powered;
    for (const n of nodes) {
      if (n.type === 'contact') {
        const v = live?.(n.var);
        const closed = v === undefined ? undefined : n.mode === 'NC' ? v === 'FALSE' : v === 'TRUE';
        const pass = p === undefined || closed === undefined ? undefined : p && closed;
        const isSel = sel?.id === n.id;
        els.push(
          <g key={n.id} transform={`translate(${x},${y})`} onMouseDown={(e) => { e.stopPropagation(); setSel({ rung: ri, id: n.id }); }} className="ld-el">
            <rect x={0} y={-RH / 2 + 4} width={CW} height={RH - 8} className={`ld-hit ${isSel ? 'sel' : ''}`} />
            <line x1={0} y1={0} x2={CW / 2 - 10} y2={0} className={`ld-wire ${p ? 'on' : ''}`} />
            <line x1={CW / 2 + 10} y1={0} x2={CW} y2={0} className={`ld-wire ${pass ? 'on' : ''}`} />
            <line x1={CW / 2 - 10} y1={-12} x2={CW / 2 - 10} y2={12} className={`ld-sym ${closed ? 'on' : ''}`} />
            <line x1={CW / 2 + 10} y1={-12} x2={CW / 2 + 10} y2={12} className={`ld-sym ${closed ? 'on' : ''}`} />
            {n.mode === 'NC' && <line x1={CW / 2 - 8} y1={10} x2={CW / 2 + 8} y2={-10} className="ld-sym" />}
            {(n.mode === 'P' || n.mode === 'N') && <text x={CW / 2} y={5} textAnchor="middle" className="ld-mode">{n.mode}</text>}
            <text x={CW / 2} y={-17} textAnchor="middle" className="ld-var">{n.var || '???'}</text>
          </g>,
        );
        p = pass;
        x += CW;
      } else if (n.type === 'parallel') {
        const box = measure([n], user);
        const w = (box.w - 0.3) * CW;
        let by = y;
        let anyOn: boolean | undefined = p === undefined ? undefined : false;
        const ends: number[] = [];
        for (const b of n.branches) {
          const bm = measure(b, user);
          const r = renderSeries(b, ri, x + 0.15 * CW, by, p);
          els.push(...r.els);
          if (r.x < x + 0.15 * CW + w) els.push(<line key={`${n.id}-f${by}`} x1={r.x} y1={by} x2={x + 0.15 * CW + w} y2={by} className={`ld-wire ${r.out ? 'on' : ''}`} />);
          els.push(<line key={`${n.id}-l${by}`} x1={x} y1={by} x2={x + 0.15 * CW} y2={by} className={`ld-wire ${p ? 'on' : ''}`} />);
          els.push(<line key={`${n.id}-r${by}`} x1={x + 0.15 * CW + w} y1={by} x2={x + 0.3 * CW + w} y2={by} className={`ld-wire ${r.out ? 'on' : ''}`} />);
          if (r.out) anyOn = true; else if (r.out === undefined && anyOn === false) anyOn = undefined;
          ends.push(by);
          by += bm.h * RH;
        }
        const last = ends[ends.length - 1];
        els.push(<line key={`${n.id}-vl`} x1={x} y1={y} x2={x} y2={last} className={`ld-wire ${p ? 'on' : ''}`} />);
        els.push(<line key={`${n.id}-vr`} x1={x + 0.3 * CW + w} y1={y} x2={x + 0.3 * CW + w} y2={last} className={`ld-wire ${anyOn ? 'on' : ''}`} />);
        p = anyOn;
        x += w + 0.3 * CW;
      } else {
        const def = findBlock(n.fbType, user);
        const w = 1.9 * CW;
        const ins = def?.inputs ?? [], outs = def?.outputs ?? [];
        const h = Math.max(ins.length, outs.length) * 0.45 * RH + 22;
        const q = live?.(`${n.instance}.${n.powerOut ?? outs.find((o) => o.type === 'BOOL')?.name ?? 'Q'}`);
        const isSel = sel?.id === n.id;
        els.push(
          <g key={n.id} transform={`translate(${x},${y})`} onMouseDown={(e) => { e.stopPropagation(); setSel({ rung: ri, id: n.id }); }} className="ld-el">
            <line x1={0} y1={0} x2={14} y2={0} className={`ld-wire ${p ? 'on' : ''}`} />
            <line x1={w - 14} y1={0} x2={w} y2={0} className={`ld-wire ${q === 'TRUE' ? 'on' : ''}`} />
            <rect x={14} y={-14} width={w - 28} height={h} rx={3} className={`fbd-block fb ${isSel ? 'sel' : ''}`} />
            <text x={w / 2} y={-19} textAnchor="middle" className="fbd-inst">{n.instance || '???'}</text>
            <text x={w / 2} y={0} textAnchor="middle" className="fbd-title">{n.fbType}</text>
            {ins.slice(1).map((pin, i) => <text key={pin.name} x={18} y={14 + i * 0.45 * RH} className="pin-text">{pin.name}: {n.params[pin.name] ?? ''}</text>)}
            {outs.slice(1).map((pin, i) => <text key={pin.name} x={w - 18} y={14 + i * 0.45 * RH} textAnchor="end" className="pin-text">{pin.name}{live ? ` ${live(`${n.instance}.${pin.name}`) ?? ''}` : ''}</text>)}
          </g>,
        );
        p = q === undefined ? undefined : q === 'TRUE';
        x += w;
      }
    }
    return { els, x, out: p };
  };

  return (
    <div className="ld-editor">
      <div className="toolbar small">
        <button onClick={() => insertAfter({ id: uid('c'), type: 'contact', var: '', mode: 'NO' })} title="Insert a normally open contact after the selection">┤ ├ Contact</button>
        <button onClick={() => insertAfter({ id: uid('c'), type: 'contact', var: '', mode: 'NC' })}>┤/├ NC contact</button>
        <button onClick={addParallel} disabled={!selNode}>Parallel branch</button>
        <button onClick={() => insertAfter({ id: uid('b'), type: 'block', fbType: 'TON', instance: `T${Math.floor(Math.random() * 900 + 100)}`, params: { PT: 'T#1s' } })}>Block</button>
        <button onClick={addCoil}>( ) Coil</button>
        <span className="sep" />
        <button onClick={() => { const r: LdRung = { id: uid('r'), elements: [{ id: uid('c'), type: 'contact', var: '', mode: 'NO' }], coils: [{ id: uid('k'), var: '', mode: 'normal' }] }; mutate((x) => x.splice((sel?.rung ?? x.length - 1) + 1, 0, r)); }}>Add rung</button>
        <button onClick={() => sel && sel.rung > 0 && mutate((x) => { const [r] = x.splice(sel.rung, 1); x.splice(sel.rung - 1, 0, r); setSel({ ...sel, rung: sel.rung - 1 }); })}>Move up</button>
        <button onClick={() => sel && sel.rung < rungs.length - 1 && mutate((x) => { const [r] = x.splice(sel.rung, 1); x.splice(sel.rung + 1, 0, r); setSel({ ...sel, rung: sel.rung + 1 }); })}>Move down</button>
        <button onClick={del} disabled={!sel}>Delete</button>
      </div>
      <div className="ld-body">
        <div className="ld-rungs" onMouseDown={() => setSel(null)}>
          {rungs.map((r, ri) => {
            const m = measure(r.elements, user);
            const coilsH = Math.max(1, r.coils.length);
            const hRows = Math.max(m.h, coilsH);
            const width = Math.max(m.w * CW + CW * 1.5 + RAIL * 2 + 20, 360);
            const y0 = RH / 2 + 10;
            const ser = renderSeries(r.elements, ri, RAIL, y0, live ? true : undefined);
            const coilX = width - RAIL - CW;
            const rungOn = live ? (live(`_RUNG${ri}`) === 'TRUE') : undefined;
            return (
              <div key={r.id} className={`rung ${sel?.rung === ri ? 'sel' : ''}`} onMouseDown={(e) => { e.stopPropagation(); setSel({ rung: ri, id: null }); }}>
                <div className="rung-head">
                  <span className="rung-no">{String(ri + 1).padStart(3, '0')}</span>
                  <input className="rung-comment" placeholder="Rung comment" value={r.comment ?? ''} onChange={(e) => mutate((x) => { x[ri].comment = e.target.value; })} onMouseDown={(e) => e.stopPropagation()} />
                </div>
                <svg width={width} height={hRows * RH + 20}>
                  <line x1={RAIL} y1={4} x2={RAIL} y2={hRows * RH + 16} className={`ld-rail ${live ? 'on' : ''}`} />
                  <line x1={width - RAIL} y1={4} x2={width - RAIL} y2={hRows * RH + 16} className="ld-rail" />
                  {ser.els}
                  <line x1={ser.x} y1={y0} x2={coilX} y2={y0} className={`ld-wire ${rungOn ? 'on' : ''}`} />
                  {r.coils.length > 1 && <line x1={coilX} y1={y0} x2={coilX} y2={y0 + (r.coils.length - 1) * RH} className={`ld-wire ${rungOn ? 'on' : ''}`} />}
                  {r.coils.map((c, ci) => {
                    const cy = y0 + ci * RH;
                    const on = live ? isOn(c.var) : false;
                    const isSel = sel?.id === c.id;
                    return (
                      <g key={c.id} transform={`translate(${coilX},${cy})`} onMouseDown={(e) => { e.stopPropagation(); setSel({ rung: ri, id: c.id }); }} className="ld-el">
                        <rect x={0} y={-RH / 2 + 4} width={CW} height={RH - 8} className={`ld-hit ${isSel ? 'sel' : ''}`} />
                        <line x1={0} y1={0} x2={CW / 2 - 12} y2={0} className={`ld-wire ${rungOn ? 'on' : ''}`} />
                        <line x1={CW / 2 + 12} y1={0} x2={CW} y2={0} className="ld-wire" />
                        <path d={`M${CW / 2 - 6},-12 A14,14 0 0,0 ${CW / 2 - 6},12`} className={`ld-sym ${on ? 'on' : ''}`} />
                        <path d={`M${CW / 2 + 6},-12 A14,14 0 0,1 ${CW / 2 + 6},12`} className={`ld-sym ${on ? 'on' : ''}`} />
                        {c.mode !== 'normal' && <text x={CW / 2} y={5} textAnchor="middle" className="ld-mode">{{ negated: '/', set: 'S', reset: 'R', P: 'P', N: 'N' }[c.mode]}</text>}
                        <text x={CW / 2} y={-17} textAnchor="middle" className="ld-var">{c.var || '???'}</text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            );
          })}
          {rungs.length === 0 && <div className="hint">No rungs yet. Use "Add rung".</div>}
        </div>
        <div className="props">
          {!selNode && !selCoil && <div className="hint">Select a contact, coil or block to edit it. New elements are inserted after the selection.</div>}
          {selNode?.type === 'contact' && (
            <div className="form">
              <div className="form-title">Contact</div>
              <label>Variable<input autoFocus value={selNode.var} onChange={(e) => patchNode({ var: e.target.value })} /></label>
              <label>Type<select value={selNode.mode} onChange={(e) => patchNode({ mode: e.target.value as 'NO' })}>
                <option value="NO">Normally open</option><option value="NC">Normally closed</option><option value="P">Rising edge (P)</option><option value="N">Falling edge (N)</option>
              </select></label>
            </div>
          )}
          {selNode?.type === 'block' && (() => {
            const def = findBlock(selNode.fbType, user);
            return (
              <div className="form">
                <div className="form-title">Function block</div>
                <label>Type<select value={selNode.fbType} onChange={(e) => patchNode({ fbType: e.target.value, params: {} })}>{fbs.map((f) => <option key={f.name}>{f.name}</option>)}</select></label>
                <label>Instance<input value={selNode.instance} onChange={(e) => patchNode({ instance: e.target.value })} /></label>
                {def?.inputs.slice(1).map((p) => (
                  <label key={p.name}>{p.name} <small>{p.type}</small><input value={selNode.params[p.name] ?? ''} onChange={(e) => patchNode({ params: { ...selNode.params, [p.name]: e.target.value } })} /></label>
                ))}
                <div className="hint">Power flows into {def?.inputs[0]?.name} and out of the first BOOL output.</div>
              </div>
            );
          })()}
          {selCoil && (
            <div className="form">
              <div className="form-title">Coil</div>
              <label>Variable<input autoFocus value={selCoil.var} onChange={(e) => patchCoil({ var: e.target.value })} /></label>
              <label>Type<select value={selCoil.mode} onChange={(e) => patchCoil({ mode: e.target.value as 'normal' })}>
                <option value="normal">Normal</option><option value="negated">Negated</option><option value="set">Set (latch)</option><option value="reset">Reset (unlatch)</option><option value="P">Rising edge pulse</option><option value="N">Falling edge pulse</option>
              </select></label>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

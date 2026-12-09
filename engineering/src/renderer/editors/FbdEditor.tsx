import { useEffect, useMemo, useRef, useState } from 'react';
import type { FbdBody, FbdBlock, FbdWire } from '../../core/project';
import { BlockDef, blockInputs, findBlock, NATIVE_FBS, STANDARD_FUNCTIONS } from '../../core/library';

const W = 120, HEAD = 22, ROW = 20;
const uid = (p: string) => `${p}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

interface Geo { w: number; h: number; ins: { name: string; y: number }[]; outs: { name: string; y: number }[] }

function geometry(b: FbdBlock, user: BlockDef[]): Geo {
  if (b.kind === 'input') return { w: W, h: 26, ins: [], outs: [{ name: 'OUT', y: 13 }] };
  if (b.kind === 'output') return { w: W, h: 26, ins: [{ name: 'IN', y: 13 }], outs: [] };
  if (b.kind === 'comment') return { w: 200, h: 40, ins: [], outs: [] };
  const def = findBlock(b.type ?? '', user);
  const ins = def ? blockInputs(def, b.inputs) : [];
  const outs = def ? def.outputs : [];
  const rows = Math.max(ins.length, outs.length, 1);
  return {
    w: W, h: HEAD + rows * ROW + 6,
    ins: ins.map((p, i) => ({ name: p.name, y: HEAD + i * ROW + ROW / 2 })),
    outs: outs.map((p, i) => ({ name: p.name, y: HEAD + i * ROW + ROW / 2 })),
  };
}

export interface FbdEditorProps {
  body: FbdBody;
  onChange: (b: FbdBody) => void;
  user: BlockDef[];
  live?: (name: string) => string | undefined;
  errorElement?: string;
}

export function FbdEditor({ body, onChange, user, live, errorElement }: FbdEditorProps) {
  const [sel, setSel] = useState<{ kind: 'block' | 'wire'; id: string } | null>(null);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const [wiring, setWiring] = useState<{ block: string; pin: string; x: number; y: number; mx: number; my: number } | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const geos = useMemo(() => new Map(body.blocks.map((b) => [b.id, geometry(b, user)])), [body.blocks, user]);
  const blocks = useMemo(() => new Map(body.blocks.map((b) => [b.id, b])), [body.blocks]);

  const pt = (e: React.MouseEvent | MouseEvent) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: e.clientX - r.left + svg.current!.parentElement!.scrollLeft * 0, y: e.clientY - r.top };
  };
  const update = (blocksNew: FbdBlock[], wires = body.wires) => onChange({ blocks: blocksNew, wires });
  const patchBlock = (id: string, p: Partial<FbdBlock>) => update(body.blocks.map((b) => (b.id === id ? { ...b, ...p } : b)));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !(e.target as HTMLElement).closest('input,textarea,.cm-editor')) {
        if (sel.kind === 'block') onChange({ blocks: body.blocks.filter((b) => b.id !== sel.id), wires: body.wires.filter((w) => w.from.block !== sel.id && w.to.block !== sel.id) });
        else onChange({ ...body, wires: body.wires.filter((w) => w.id !== sel.id) });
        setSel(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sel, body, onChange]);

  const pinPos = (blockId: string, pin: string, out: boolean) => {
    const b = blocks.get(blockId)!; const g = geos.get(blockId)!;
    const p = (out ? g.outs : g.ins).find((x) => x.name === pin);
    return p ? { x: b.x + (out ? g.w : 0), y: b.y + p.y } : null;
  };

  const add = (kind: FbdBlock['kind'], type?: string) => {
    const scroll = svg.current?.parentElement;
    const x = Math.round(((scroll?.scrollLeft ?? 0) + 60) / 10) * 10;
    const y = Math.round(((scroll?.scrollTop ?? 0) + 40 + (body.blocks.length % 8) * 30) / 10) * 10;
    const def = type ? findBlock(type, user) : undefined;
    const b: FbdBlock = { id: uid('b'), kind, x, y, type: def?.name, expr: kind === 'input' ? 'TRUE' : kind === 'output' ? '' : kind === 'comment' ? 'Comment' : undefined, instance: def?.kind === 'fb' ? '' : undefined };
    update([...body.blocks, b]);
    setSel({ kind: 'block', id: b.id });
  };

  const wirePath = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const mx = Math.max(a.x + 15, (a.x + b.x) / 2);
    return `M${a.x},${a.y} H${mx} V${b.y} H${b.x}`;
  };

  const liveOfSource = (w: FbdWire): string | undefined => {
    if (!live) return undefined;
    const src = blocks.get(w.from.block);
    if (!src) return undefined;
    if (src.kind === 'input' && src.expr && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(src.expr.trim()) && !/^(TRUE|FALSE)$/i.test(src.expr.trim())) return live(src.expr.trim());
    if (src.kind === 'fb') return live(`${(src.instance && src.instance.trim()) || `_FBD_${src.id.replace(/[^A-Za-z0-9_]/g, '_')}`}.${w.from.pin}`);
    return undefined;
  };

  const maxX = Math.max(900, ...body.blocks.map((b) => b.x + 260));
  const maxY = Math.max(600, ...body.blocks.map((b) => b.y + 200));
  const selBlock = sel?.kind === 'block' ? blocks.get(sel.id) : undefined;
  const selDef = selBlock?.type ? findBlock(selBlock.type, user) : undefined;
  const allDefs = [...STANDARD_FUNCTIONS, ...NATIVE_FBS, ...user];
  const cats = [...new Set(allDefs.map((d) => d.category))];

  return (
    <div className="graph-editor">
      <div className="palette">
        <div className="palette-group">
          <div className="palette-title">Variables</div>
          <button onClick={() => add('input')}>Input variable</button>
          <button onClick={() => add('output')}>Output variable</button>
          <button onClick={() => add('comment')}>Comment</button>
        </div>
        {cats.map((c) => (
          <div className="palette-group" key={c}>
            <div className="palette-title">{c}</div>
            {allDefs.filter((d) => d.category === c).map((d) => <button key={d.name} title={d.doc} onClick={() => add(d.kind === 'fb' ? 'fb' : 'func', d.name)}>{d.name}</button>)}
          </div>
        ))}
      </div>
      <div className="canvas-scroll">
        <svg ref={svg} width={maxX} height={maxY} className="canvas"
          onMouseMove={(e) => {
            const p = pt(e);
            if (drag) patchBlock(drag.id, { x: Math.max(0, Math.round((p.x - drag.dx) / 10) * 10), y: Math.max(0, Math.round((p.y - drag.dy) / 10) * 10) });
            if (wiring) setWiring({ ...wiring, mx: p.x, my: p.y });
          }}
          onMouseUp={() => { setDrag(null); setWiring(null); }}
          onMouseDown={(e) => { if (e.target === svg.current) setSel(null); }}>
          <defs><pattern id="grid" width="10" height="10" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="0.6" fill="#c9d1db" /></pattern></defs>
          <rect width="100%" height="100%" fill="url(#grid)" pointerEvents="none" />
          {body.wires.map((w) => {
            const a = pinPos(w.from.block, w.from.pin, true), b = pinPos(w.to.block, w.to.pin, false);
            if (!a || !b) return null;
            const v = liveOfSource(w);
            const on = v === 'TRUE';
            return (
              <g key={w.id} onMouseDown={(e) => { e.stopPropagation(); setSel({ kind: 'wire', id: w.id }); }}>
                <path d={wirePath(a, b)} className={`wire ${sel?.id === w.id ? 'sel' : ''} ${on ? 'on' : ''}`} />
                <path d={wirePath(a, b)} stroke="transparent" strokeWidth={8} fill="none" />
                {v !== undefined && v !== 'TRUE' && v !== 'FALSE' && <text x={a.x + 6} y={a.y - 4} className="live-val">{v}</text>}
              </g>
            );
          })}
          {wiring && <path d={wirePath({ x: wiring.x, y: wiring.y }, { x: wiring.mx, y: wiring.my })} className="wire drafting" />}
          {body.blocks.map((b) => {
            const g = geos.get(b.id)!;
            const def = b.type ? findBlock(b.type, user) : undefined;
            const isSel = sel?.kind === 'block' && sel.id === b.id;
            const err = errorElement === b.id;
            const startDrag = (e: React.MouseEvent) => { e.stopPropagation(); const p = pt(e); setSel({ kind: 'block', id: b.id }); setDrag({ id: b.id, dx: p.x - b.x, dy: p.y - b.y }); };
            if (b.kind === 'comment') return (
              <g key={b.id} transform={`translate(${b.x},${b.y})`} onMouseDown={startDrag}>
                <rect width={g.w} height={g.h} className={`fbd-comment ${isSel ? 'sel' : ''}`} />
                <foreignObject width={g.w} height={g.h}><div className="fbd-comment-text">{b.expr}</div></foreignObject>
              </g>
            );
            if (b.kind === 'input' || b.kind === 'output') {
              const v = live && b.expr && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(b.expr.trim()) && !/^(TRUE|FALSE)$/i.test(b.expr.trim()) ? live(b.expr.trim()) : undefined;
              return (
                <g key={b.id} transform={`translate(${b.x},${b.y})`} onMouseDown={startDrag}>
                  <path d={b.kind === 'input' ? `M0,0 H${g.w - 10} L${g.w},13 L${g.w - 10},26 H0 Z` : `M10,0 H${g.w} V26 H10 L0,13 Z`} className={`fbd-var ${isSel ? 'sel' : ''} ${err ? 'err' : ''} ${v === 'TRUE' ? 'on' : ''}`} />
                  <text x={b.kind === 'input' ? 8 : 16} y={17} className="fbd-var-text">{b.expr || '???'}</text>
                  {v !== undefined && <text x={b.kind === 'input' ? 0 : 10} y={-4} className="live-val">{v}</text>}
                  {b.kind === 'input'
                    ? <circle cx={g.w} cy={13} r={4} className="pin out" onMouseDown={(e) => { e.stopPropagation(); const p = pt(e); setWiring({ block: b.id, pin: 'OUT', x: b.x + g.w, y: b.y + 13, mx: p.x, my: p.y }); }} />
                    : <circle cx={0} cy={13} r={4} className="pin in" onMouseUp={(e) => { e.stopPropagation(); if (wiring) connect(wiring.block, wiring.pin, b.id, 'IN'); }} />}
                </g>
              );
            }
            return (
              <g key={b.id} transform={`translate(${b.x},${b.y})`} onMouseDown={startDrag}>
                <rect width={g.w} height={g.h} rx={3} className={`fbd-block ${b.kind} ${isSel ? 'sel' : ''} ${err ? 'err' : ''}`} />
                <text x={g.w / 2} y={15} textAnchor="middle" className="fbd-title">{def?.name ?? b.type ?? '?'}</text>
                {b.kind === 'fb' && <text x={g.w / 2} y={-5} textAnchor="middle" className="fbd-inst">{b.instance || '(auto)'}</text>}
                {g.ins.map((p) => (
                  <g key={'i' + p.name}>
                    <line x1={-8} y1={p.y} x2={0} y2={p.y} className="pin-line" />
                    {b.negate?.includes(p.name) && <circle cx={-3} cy={p.y} r={3} className="neg" />}
                    <circle cx={-8} cy={p.y} r={4} className="pin in" onMouseUp={(e) => { e.stopPropagation(); if (wiring) connect(wiring.block, wiring.pin, b.id, p.name); }} />
                    <text x={4} y={p.y + 4} className="pin-text">{p.name}</text>
                  </g>
                ))}
                {g.outs.map((p) => (
                  <g key={'o' + p.name}>
                    <line x1={g.w} y1={p.y} x2={g.w + 8} y2={p.y} className="pin-line" />
                    <circle cx={g.w + 8} cy={p.y} r={4} className="pin out" onMouseDown={(e) => { e.stopPropagation(); const q = pt(e); setWiring({ block: b.id, pin: p.name, x: b.x + g.w + 8, y: b.y + p.y, mx: q.x, my: q.y }); }} />
                    <text x={g.w - 4} y={p.y + 4} textAnchor="end" className="pin-text">{p.name}</text>
                  </g>
                ))}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="props">
        {!selBlock && <div className="hint">Drag from an output pin (right) to an input pin (left) to connect. Select a block or wire and press Delete to remove it. Blocks run top to bottom, left to right, after their inputs.</div>}
        {selBlock && (
          <div className="form">
            <div className="form-title">{selBlock.kind === 'func' ? 'Function' : selBlock.kind === 'fb' ? 'Function block' : selBlock.kind === 'input' ? 'Input variable' : selBlock.kind === 'output' ? 'Output variable' : 'Comment'}</div>
            {(selBlock.kind === 'input' || selBlock.kind === 'output' || selBlock.kind === 'comment') && (
              <label>{selBlock.kind === 'comment' ? 'Text' : 'Variable / constant'}
                <input value={selBlock.expr ?? ''} onChange={(e) => patchBlock(selBlock.id, { expr: e.target.value })} autoFocus />
              </label>
            )}
            {selBlock.kind === 'fb' && (
              <label>Instance name<input value={selBlock.instance ?? ''} placeholder="(automatic)" onChange={(e) => patchBlock(selBlock.id, { instance: e.target.value })} /></label>
            )}
            {selDef?.extensible && (
              <label>Inputs<input type="number" min={selDef.inputs.length} max={16} value={selBlock.inputs ?? selDef.inputs.length} onChange={(e) => patchBlock(selBlock.id, { inputs: Math.max(selDef.inputs.length, parseInt(e.target.value) || 2) })} /></label>
            )}
            {selDef && (
              <div className="neg-list">Negate inputs:
                {blockInputs(selDef, selBlock.inputs).map((p) => (
                  <label key={p.name} className="inline"><input type="checkbox" checked={!!selBlock.negate?.includes(p.name)} onChange={(e) => patchBlock(selBlock.id, { negate: e.target.checked ? [...(selBlock.negate ?? []), p.name] : (selBlock.negate ?? []).filter((x) => x !== p.name) })} />{p.name}</label>
                ))}
              </div>
            )}
            {selDef?.doc && <div className="hint">{selDef.doc}</div>}
          </div>
        )}
      </div>
    </div>
  );

  function connect(fromBlock: string, fromPin: string, toBlock: string, toPin: string) {
    if (fromBlock === toBlock) return;
    const wires = body.wires.filter((w) => !(w.to.block === toBlock && w.to.pin === toPin));
    wires.push({ id: uid('w'), from: { block: fromBlock, pin: fromPin }, to: { block: toBlock, pin: toPin } });
    onChange({ ...body, wires });
    setWiring(null);
  }
}

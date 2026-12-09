// Graphics editor: symbol palette, drawing canvas with selection/move/resize/point editing, property panel.
import { useEffect, useMemo, useRef, useState, type DragEvent as RDragEvent, type MouseEvent as RMouseEvent } from 'react';
import type { Display, Element, HmiProject, HmiTag } from '../core/model';
import { displayPath, uid } from '../core/model';
import { makesLoop } from '../core/nav';
import { SYMBOL, SYMBOLS, bindings, type Field, type RenderCtx, type SymbolDef } from './symbols';

export interface EditorProps {
  project: HmiProject;
  display: Display;
  ctx: RenderCtx;
  selection: string[];
  setSelection(ids: string[]): void;
  /** Apply a change to the current display. undo=false merges into the previous undo step (drag in progress). */
  change(fn: (d: Display) => Display, undo?: boolean): void;
  grid: boolean;
  zoom: number;
  onMenu?(ev: { clientX: number; clientY: number }, e: Element | null, pos: { x: number; y: number }): void;
}

const GRID = 10;
const snap = (v: number, on: boolean) => (on ? Math.round(v / GRID) * GRID : Math.round(v));

export function bbox(e: Element) {
  if (e.points?.length) {
    const xs = e.points.map((p) => p[0] + e.x), ys = e.points.map((p) => p[1] + e.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }
  return { x: e.x, y: e.y, w: e.w, h: e.h };
}

export function newElement(type: string, x: number, y: number, extra: Record<string, unknown> = {}): Element {
  const def = SYMBOL.get(type)!;
  const [w, h] = def.size;
  const e: Element = { id: uid(), type, x: Math.round(x - (def.poly ? 0 : w / 2)), y: Math.round(y - (def.poly ? 0 : h / 2)), w, h, p: { ...def.defaults, ...extra } };
  if (def.poly) { e.points = [[0, 0], [w, 0]]; e.w = 0; e.h = 0; }
  return e;
}

type Drag =
  | { kind: 'move'; x0: number; y0: number; orig: Map<string, { x: number; y: number }>; moved: boolean }
  | { kind: 'resize'; id: string; handle: string; x0: number; y0: number; orig: Element }
  | { kind: 'point'; id: string; index: number; orig: Element }
  | { kind: 'band'; x0: number; y0: number; x1: number; y1: number; add: boolean };

export function EditCanvas(props: EditorProps) {
  const { display, ctx, selection, setSelection, change, grid, zoom } = props;
  const svgRef = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const sel = useMemo(() => new Set(selection), [selection]);

  const toLocal = (ev: { clientX: number; clientY: number }) => {
    const svg = svgRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = ev.clientX; pt.y = ev.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM()!.inverse());
    return { x: p.x, y: p.y };
  };

  const onElementDown = (ev: RMouseEvent, e: Element) => {
    ev.stopPropagation();
    if (ev.button !== 0) return;
    let ids = selection;
    if (ev.shiftKey || ev.ctrlKey) { ids = sel.has(e.id) ? selection.filter((x) => x !== e.id) : [...selection, e.id]; setSelection(ids); return; }
    if (!sel.has(e.id)) { ids = [e.id]; setSelection(ids); }
    const p = toLocal(ev);
    const orig = new Map(display.elements.filter((x) => ids.includes(x.id)).map((x) => [x.id, { x: x.x, y: x.y }]));
    setDrag({ kind: 'move', x0: p.x, y0: p.y, orig, moved: false });
  };

  const onBgDown = (ev: RMouseEvent) => {
    if (ev.button !== 0) return;
    const p = toLocal(ev);
    if (!ev.shiftKey) setSelection([]);
    setDrag({ kind: 'band', x0: p.x, y0: p.y, x1: p.x, y1: p.y, add: ev.shiftKey });
  };

  useEffect(() => {
    if (!drag) return;
    const move = (ev: MouseEvent) => {
      const p = toLocal(ev);
      if (drag.kind === 'move') {
        const dx = p.x - drag.x0, dy = p.y - drag.y0;
        if (!drag.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
        const first = drag.orig.values().next().value!;
        const sdx = snap(first.x + dx, grid) - first.x, sdy = snap(first.y + dy, grid) - first.y;
        change((d) => ({ ...d, elements: d.elements.map((e) => { const o = drag.orig.get(e.id); return o ? { ...e, x: o.x + sdx, y: o.y + sdy } : e; }) }), !drag.moved);
        if (!drag.moved) setDrag({ ...drag, moved: true });
      } else if (drag.kind === 'resize') {
        const o = drag.orig;
        let { x, y, w, h } = o;
        const px = snap(p.x, grid), py = snap(p.y, grid);
        if (drag.handle.includes('e')) w = Math.max(10, px - o.x);
        if (drag.handle.includes('s')) h = Math.max(10, py - o.y);
        if (drag.handle.includes('w')) { x = Math.min(px, o.x + o.w - 10); w = o.x + o.w - x; }
        if (drag.handle.includes('n')) { y = Math.min(py, o.y + o.h - 10); h = o.y + o.h - y; }
        change((d) => ({ ...d, elements: d.elements.map((e) => (e.id === drag.id ? { ...e, x, y, w, h } : e)) }), false);
      } else if (drag.kind === 'point') {
        const o = drag.orig;
        let px = snap(p.x, grid) - o.x, py = snap(p.y, grid) - o.y;
        // keep pipes orthogonal when close to it
        const pts = o.points!;
        const nb = [pts[drag.index - 1], pts[drag.index + 1]].filter(Boolean);
        for (const q of nb) { if (Math.abs(q[0] - px) < 8) px = q[0]; if (Math.abs(q[1] - py) < 8) py = q[1]; }
        change((d) => ({ ...d, elements: d.elements.map((e) => (e.id === drag.id ? { ...e, points: pts.map((q, i) => (i === drag.index ? [px, py] as [number, number] : q)) } : e)) }), false);
      } else if (drag.kind === 'band') setDrag({ ...drag, x1: p.x, y1: p.y });
    };
    const up = () => {
      if (drag.kind === 'band') {
        const x0 = Math.min(drag.x0, drag.x1), x1 = Math.max(drag.x0, drag.x1), y0 = Math.min(drag.y0, drag.y1), y1 = Math.max(drag.y0, drag.y1);
        if (x1 - x0 > 3 || y1 - y0 > 3) {
          const hit = display.elements.filter((e) => { const bb = bbox(e); return bb.x >= x0 && bb.y >= y0 && bb.x + bb.w <= x1 && bb.y + bb.h <= y1; }).map((e) => e.id);
          setSelection(drag.add ? [...new Set([...selection, ...hit])] : hit);
        }
      }
      setDrag(null);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
  });

  const onDrop = (ev: RDragEvent) => {
    ev.preventDefault();
    const p = toLocal(ev);
    const sym = ev.dataTransfer.getData('application/x-hmi-symbol');
    const tag = ev.dataTransfer.getData('application/x-hmi-tag');
    const objName = ev.dataTransfer.getData('application/x-hmi-object');
    let e: Element | null = null;
    if (sym) e = newElement(sym, snap(p.x, grid), snap(p.y, grid));
    else if (objName) {
      const o = props.project.objects?.find((x) => x.name === objName);
      const st = o && SYMBOLS.find((d) => d.objType === o.type);
      if (st) e = newElement(st.type, snap(p.x, grid), snap(p.y, grid), { obj: o!.name });
    }
    else if (tag) {
      const t = props.project.tags.find((x) => x.name === tag);
      const isBool = t?.type === 'BOOL';
      e = isBool
        ? newElement(t?.writable ? 'switch' : 'lamp', snap(p.x, grid), snap(p.y, grid), { tag, label: tag })
        : newElement(t?.writable ? 'setpoint' : 'value', snap(p.x, grid), snap(p.y, grid), { tag, label: tag });
    }
    if (e) { const ne = e; change((d) => ({ ...d, elements: [...d.elements, ne] })); setSelection([ne.id]); }
  };

  const one = selection.length === 1 ? display.elements.find((e) => e.id === selection[0]) : undefined;
  const oneDef = one ? SYMBOL.get(one.type) : undefined;
  const hs = 7 / zoom;

  const addPoint = (ev: RMouseEvent, e: Element) => {
    ev.stopPropagation();
    const p = toLocal(ev);
    const pts = e.points!;
    let best = 0, bd = Infinity;
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = [pts[i][0] + e.x, pts[i][1] + e.y], [bx, by] = [pts[i + 1][0] + e.x, pts[i + 1][1] + e.y];
      const t = Math.max(0, Math.min(1, ((p.x - ax) * (bx - ax) + (p.y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2 || 1)));
      const d = (ax + t * (bx - ax) - p.x) ** 2 + (ay + t * (by - ay) - p.y) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    const np: [number, number] = [snap(p.x, grid) - e.x, snap(p.y, grid) - e.y];
    change((d) => ({ ...d, elements: d.elements.map((x) => (x.id === e.id ? { ...x, points: [...pts.slice(0, best + 1), np, ...pts.slice(best + 1)] } : x)) }));
  };

  return (
    <div className="canvas-scroll" onDragOver={(ev) => ev.preventDefault()} onDrop={onDrop}>
      <svg ref={svgRef} className="canvas edit" width={display.w * zoom} height={display.h * zoom} viewBox={`0 0 ${display.w} ${display.h}`} onMouseDown={onBgDown}
        onContextMenu={(ev) => { ev.preventDefault(); props.onMenu?.(ev, null, toLocal(ev)); }}>
        <defs>
          <pattern id="grid" width={GRID} height={GRID} patternUnits="userSpaceOnUse"><path d={`M${GRID},0 L0,0 0,${GRID}`} fill="none" stroke="#00000014" strokeWidth={0.5} /></pattern>
        </defs>
        <rect x={0} y={0} width={display.w} height={display.h} fill={display.bg} />
        {grid && <rect x={0} y={0} width={display.w} height={display.h} fill="url(#grid)" pointerEvents="none" />}
        {display.elements.map((e) => {
          const def = SYMBOL.get(e.type);
          if (!def) return null;
          const bb = bbox(e);
          return (
            <g key={e.id} transform={`translate(${e.x},${e.y})`} onMouseDown={(ev) => onElementDown(ev, e)}
              onContextMenu={(ev) => { ev.preventDefault(); ev.stopPropagation(); if (!sel.has(e.id)) setSelection([e.id]); props.onMenu?.(ev, e, toLocal(ev)); }} onDoubleClick={def.poly ? (ev) => addPoint(ev, e) : undefined} className="el">
              {def.render(e, ctx)}
              {def.poly
                ? <polyline points={(e.points ?? []).map((p) => p.join(',')).join(' ')} fill="none" stroke="transparent" strokeWidth={Math.max(12, Number(e.p.width ?? 2) + 6)} />
                : <rect x={0} y={0} width={e.w} height={e.h} fill="transparent" />}
              {sel.has(e.id) && <rect x={bb.x - e.x - 3} y={bb.y - e.y - 3} width={bb.w + 6} height={bb.h + 6} fill="none" stroke="#1a73e8" strokeWidth={1.2 / zoom} strokeDasharray={`${4 / zoom} ${3 / zoom}`} pointerEvents="none" />}
            </g>
          );
        })}
        {one && oneDef && !oneDef.poly && ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((hd) => {
          const x = one.x + (hd.includes('e') ? one.w : hd.includes('w') ? 0 : one.w / 2);
          const y = one.y + (hd.includes('s') ? one.h : hd.includes('n') ? 0 : one.h / 2);
          return <rect key={hd} className={`handle h-${hd}`} x={x - hs / 2} y={y - hs / 2} width={hs} height={hs} onMouseDown={(ev) => { ev.stopPropagation(); setDrag({ kind: 'resize', id: one.id, handle: hd, x0: x, y0: y, orig: one }); }} />;
        })}
        {one && oneDef?.poly && one.points!.map((p, i) => (
          <circle key={i} className="handle pt" cx={one.x + p[0]} cy={one.y + p[1]} r={hs * 0.7}
            onMouseDown={(ev) => {
              ev.stopPropagation();
              if (ev.altKey && one.points!.length > 2) { change((d) => ({ ...d, elements: d.elements.map((x) => (x.id === one.id ? { ...x, points: one.points!.filter((_, k) => k !== i) } : x)) })); return; }
              setDrag({ kind: 'point', id: one.id, index: i, orig: one });
            }} />
        ))}
        {drag?.kind === 'band' && <rect x={Math.min(drag.x0, drag.x1)} y={Math.min(drag.y0, drag.y1)} width={Math.abs(drag.x1 - drag.x0)} height={Math.abs(drag.y1 - drag.y0)} fill="#1a73e81a" stroke="#1a73e8" strokeWidth={1 / zoom} pointerEvents="none" />}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------- palette
export function Palette({ ctx, onAdd }: { ctx: RenderCtx; onAdd(type: string): void }) {
  const groups = ['Objects', 'Process', 'Equipment', 'Valves', 'Indicators', 'Controls', 'Data', 'Shapes'] as const;
  return (
    <div className="palette">
      {groups.map((g) => (
        <div key={g}>
          <div className="pal-group">{g}</div>
          <div className="pal-grid">
            {SYMBOLS.filter((s) => s.group === g).map((s) => <PaletteItem key={s.type} def={s} ctx={ctx} onAdd={onAdd} />)}
          </div>
        </div>
      ))}
    </div>
  );
}

function PaletteItem({ def, ctx, onAdd }: { def: SymbolDef; ctx: RenderCtx; onAdd(type: string): void }) {
  const e = useMemo(() => {
    const x = newElement(def.type, 0, 0);
    x.x = 0; x.y = 0;
    if (def.poly) x.points = def.type === 'pipe' ? [[4, 30], [40, 30], [40, 10], [76, 10]] : [[4, 34], [76, 6]];
    if (def.type === 'pipe') x.p.width = 7;
    if ('label' in x.p && def.type !== 'button' && def.type !== 'navbutton' && def.type !== 'switch' && def.type !== 'lamp') x.p.label = '';
    if (def.type === 'trend') { x.p.title = ''; }
    return x;
  }, [def]);
  const vbW = def.poly ? 80 : e.w, vbH = def.poly ? 40 : e.h;
  const pad = def.type === 'tank' ? 24 : 6;
  return (
    <div className="pal-item" title={`${def.label}: drag onto the display or click to add`} draggable onDragStart={(ev) => ev.dataTransfer.setData('application/x-hmi-symbol', def.type)} onClick={() => onAdd(def.type)}>
      <svg viewBox={`${-pad} ${-pad} ${vbW + pad * 2} ${vbH + pad * 2}`} preserveAspectRatio="xMidYMid meet">{def.render(e, { ...ctx, run: false })}</svg>
      <span>{def.label}</span>
    </div>
  );
}

// ---------------------------------------------------------------- property panel
export function PropertyPanel({ project, display, selection, change, onDisplay, onAlarmCfg }: { project: HmiProject; display: Display; selection: string[]; change: EditorProps['change']; onDisplay(fn: (d: Display) => Display): void; onAlarmCfg(tag: string): void }) {
  const els = display.elements.filter((e) => selection.includes(e.id));
  if (!els.length) {
    return (
      <div className="props">
        <h3>Display</h3>
        <PropRow label="Name"><input value={display.name} onChange={(ev) => onDisplay((d) => ({ ...d, name: ev.target.value }))} /></PropRow>
        <PropRow label="Width"><NumInput value={display.w} onChange={(v) => onDisplay((d) => ({ ...d, w: Math.max(320, v) }))} /></PropRow>
        <PropRow label="Height"><NumInput value={display.h} onChange={(v) => onDisplay((d) => ({ ...d, h: Math.max(240, v) }))} /></PropRow>
        <PropRow label="Background"><input type="color" value={display.bg} onChange={(ev) => onDisplay((d) => ({ ...d, bg: ev.target.value }))} /></PropRow>
        <PropRow label="Title"><input value={display.title ?? ''} placeholder={display.name} onChange={(ev) => onDisplay((d) => ({ ...d, title: ev.target.value || undefined }))} /></PropRow>
        <PropRow label="Kind"><select value={display.kind ?? 'display'} onChange={(ev) => onDisplay((d) => ({ ...d, kind: ev.target.value === 'display' ? undefined : (ev.target.value as Display['kind']) }))}>
          <option value="display">Display</option><option value="popup">Pop-up window</option><option value="group">Group display (faceplates)</option></select></PropRow>
        {display.kind !== 'popup' && <PropRow label="Parent"><select value={display.parent ?? ''} onChange={(ev) => { const v = ev.target.value || undefined; if (v && makesLoop(project, display.id, v)) return; onDisplay((d) => ({ ...d, parent: v })); }}>
          <option value="">(top level)</option>{project.displays.filter((d) => d.id !== display.id && d.kind !== 'popup' && !makesLoop(project, display.id, d.id)).map((d) => <option key={d.id} value={d.id}>{displayPath(project, d.id).map((x) => x.name).join(' › ')}</option>)}</select></PropRow>}
        {display.kind === 'group' && <>
          <h3>Objects (up to 8)</h3>
          {(display.objects ?? []).map((o, i) => <PropRow key={i} label={`${i + 1}`}><select value={o} onChange={(ev) => onDisplay((d) => ({ ...d, objects: (d.objects ?? []).map((x, j) => (j === i ? ev.target.value : x)).filter(Boolean) }))}><option value="">(remove)</option>{(project.objects ?? []).map((x) => <option key={x.name} value={x.name}>{x.name} · {x.type.replace('DCS_', '')}</option>)}</select></PropRow>)}
          {(display.objects?.length ?? 0) < 8 && <PropRow label="Add"><select value="" onChange={(ev) => ev.target.value && onDisplay((d) => ({ ...d, objects: [...(d.objects ?? []), ev.target.value] }))}><option value="">(pick an object)</option>{(project.objects ?? []).filter((x) => !(display.objects ?? []).includes(x.name)).map((x) => <option key={x.name} value={x.name}>{x.name} · {x.type.replace('DCS_', '')}</option>)}</select></PropRow>}
          <p className="hint">A group display shows the faceplates of these objects side by side in runtime; the drawing is not used.</p>
        </>}
        {display.kind === 'popup' && <p className="hint">A pop-up opens in a movable window over the current display when a navigation button or menu points to it. Keep it small (e.g. 480 × 320).</p>}
        <p className="hint">Drag symbols from the library onto the display, or drag a tag from the Tags list to get a value, lamp, switch or set point bound to it. Shift-click or drag a frame to select several. Pipes: drag the points, double-click a pipe to add a point, Alt-click a point to remove it.</p>
        <h3>Keys</h3>
        <p className="hint">Del delete · Ctrl+C/V copy/paste · Ctrl+D duplicate · Ctrl+Z/Y undo/redo · arrows nudge (Shift = 10) · Ctrl+A select all</p>
      </div>
    );
  }
  if (els.length > 1) {
    return (
      <div className="props">
        <h3>{els.length} elements</h3>
        <p className="hint">Use the align buttons in the toolbar. Common position:</p>
        <PropRow label="X"><NumInput value={Math.min(...els.map((e) => bbox(e).x))} onChange={(v) => { const dx = v - Math.min(...els.map((e) => bbox(e).x)); change((d) => ({ ...d, elements: d.elements.map((e) => (selection.includes(e.id) ? { ...e, x: e.x + dx } : e)) })); }} /></PropRow>
        <PropRow label="Y"><NumInput value={Math.min(...els.map((e) => bbox(e).y))} onChange={(v) => { const dy = v - Math.min(...els.map((e) => bbox(e).y)); change((d) => ({ ...d, elements: d.elements.map((e) => (selection.includes(e.id) ? { ...e, y: e.y + dy } : e)) })); }} /></PropRow>
      </div>
    );
  }
  const e = els[0];
  const def = SYMBOL.get(e.type)!;
  const set = (patch: Partial<Element>) => change((d) => ({ ...d, elements: d.elements.map((x) => (x.id === e.id ? { ...x, ...patch } : x)) }));
  const setP = (k: string, v: unknown) => set({ p: { ...e.p, [k]: v } });
  return (
    <div className="props">
      <h3>{def.label}</h3>
      {!def.poly && <div className="xywh">
        <label>X<NumInput value={e.x} onChange={(v) => set({ x: v })} /></label>
        <label>Y<NumInput value={e.y} onChange={(v) => set({ y: v })} /></label>
        <label>W<NumInput value={e.w} onChange={(v) => set({ w: Math.max(4, v) })} /></label>
        <label>H<NumInput value={e.h} onChange={(v) => set({ h: Math.max(4, v) })} /></label>
      </div>}
      {def.fields.map((f) => <FieldEditor key={f.key} f={f} value={e.p[f.key]} onChange={(v) => setP(f.key, v)} project={project} />)}
      <BindingCheck e={e} project={project} />
      <ElementAlarms e={e} project={project} onAlarmCfg={onAlarmCfg} />
    </div>
  );
}

function BindingCheck({ e, project }: { e: Element; project: HmiProject }) {
  const tags = new Map(project.tags.map((t) => [t.name.toUpperCase(), t]));
  const msgs: string[] = [];
  for (const b of bindings(e)) {
    const t = tags.get(b.tag.toUpperCase());
    if (!t) msgs.push(`${b.tag}: not in the tag list`);
    else if (!t.table) msgs.push(`${b.tag}: no Modbus register, the HMI cannot read it`);
    else if (b.write && !t.writable) msgs.push(`${b.tag}: read-only, the HMI cannot write it`);
  }
  if (!msgs.length) return null;
  return <div className="bind-warn">{msgs.map((m) => <div key={m}>⚠ {m}</div>)}</div>;
}

function ElementAlarms({ e, project, onAlarmCfg }: { e: Element; project: HmiProject; onAlarmCfg(tag: string): void }) {
  const tags = [...new Set(bindings(e).map((b) => b.tag))].filter((t) => project.tags.some((x) => x.name.toUpperCase() === t.toUpperCase()));
  if (!tags.length) return null;
  return (
    <div className="el-alarms">
      <h3>Alarms</h3>
      {tags.map((t) => {
        const al = project.alarms.filter((a) => a.tag.toUpperCase() === t.toUpperCase());
        return (
          <div key={t} className="el-alarm-row">
            <span className="mono">{t}</span>
            <span className="dim">{al.length ? al.map((a) => a.kind ?? (a.cond === 'gt' ? '>' : a.cond === 'lt' ? '<' : a.cond.toUpperCase())).join(' ') : 'none'}</span>
            <button onClick={() => onAlarmCfg(t)}>Configure…</button>
          </div>
        );
      })}
    </div>
  );
}

function PropRow({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <label className="prop-row" title={hint}><span>{label}</span>{children}</label>;
}

export function NumInput({ value, onChange, placeholder }: { value: number | string | undefined; onChange(v: number): void; placeholder?: string }) {
  const [txt, setTxt] = useState(String(value ?? ''));
  useEffect(() => setTxt(String(value ?? '')), [value]);
  return <input className="num" value={txt} placeholder={placeholder} onChange={(ev) => { setTxt(ev.target.value); const v = Number(ev.target.value); if (ev.target.value.trim() !== '' && !isNaN(v)) onChange(v); }} />;
}

function FieldEditor({ f, value, onChange, project }: { f: Field; value: unknown; onChange(v: unknown): void; project: HmiProject }) {
  switch (f.kind) {
    case 'bool': return <PropRow label={f.label} hint={f.hint}><input type="checkbox" checked={!!value} onChange={(ev) => onChange(ev.target.checked)} /></PropRow>;
    case 'color': return <PropRow label={f.label} hint={f.hint}><input type="color" value={String(value || '#000000')} onChange={(ev) => onChange(ev.target.value)} /></PropRow>;
    case 'number': return <PropRow label={f.label} hint={f.hint}><input className="num" value={value === undefined ? '' : String(value)} placeholder={f.hint} onChange={(ev) => { const t = ev.target.value; onChange(t.trim() === '' ? '' : isNaN(Number(t)) ? t : Number(t)); }} /></PropRow>;
    case 'select': return <PropRow label={f.label} hint={f.hint}><select value={String(value ?? '')} onChange={(ev) => onChange(ev.target.value)}>{f.options!.map((o) => <option key={o}>{o}</option>)}</select></PropRow>;
    case 'display': return <PropRow label={f.label}><select value={String(value ?? '')} onChange={(ev) => onChange(ev.target.value)}><option value="">(choose)</option>{project.displays.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></PropRow>;
    case 'object': return <PropRow label={f.label}><select value={String(value ?? '')} onChange={(ev) => onChange(ev.target.value)}><option value="">(choose)</option>{(project.objects ?? []).filter((o) => !f.objType || o.type === f.objType).map((o) => <option key={o.name} value={o.name}>{o.name}{o.comment ? ` – ${o.comment}` : ''}</option>)}</select></PropRow>;
    case 'tag': return <PropRow label={f.label} hint={f.hint}><TagPicker value={String(value ?? '')} onChange={onChange} tags={project.tags} write={f.write} /></PropRow>;
    default: return <PropRow label={f.label} hint={f.hint}><input value={String(value ?? '')} placeholder={f.hint} onChange={(ev) => onChange(ev.target.value)} /></PropRow>;
  }
}

export function TagPicker({ value, onChange, tags, write }: { value: string; onChange(v: string): void; tags: HmiTag[]; write?: boolean }) {
  const id = useMemo(() => uid('dl'), []);
  const t = tags.find((x) => x.name.toUpperCase() === value.toUpperCase());
  const bad = value && (!t || !t.table || (write && !t.writable));
  return (
    <span className="tagpick">
      <input list={id} value={value} className={bad ? 'bad' : ''} placeholder="tag" onChange={(ev) => onChange(ev.target.value)} />
      <datalist id={id}>{tags.filter((x) => !write || x.writable).map((x) => <option key={x.name} value={x.name}>{x.type}{x.comment ? ` · ${x.comment}` : ''}</option>)}</datalist>
    </span>
  );
}

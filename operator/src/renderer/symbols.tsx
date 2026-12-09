// Process symbol library: how each element draws itself, its properties and its operator action.
import type { ReactNode } from 'react';
import type { Element, HmiTag } from '../core/model';
import { PRIORITY_COLOR } from '../core/model';
import { fmtValue, type Engine } from '../core/engine';
import { OBJECT_SYMBOLS, objectBindings } from './objsym';

export type FieldKind = 'text' | 'number' | 'color' | 'tag' | 'bool' | 'select' | 'display' | 'textarea' | 'object';
export interface Field { key: string; label: string; kind: FieldKind; options?: string[]; hint?: string; write?: boolean; objType?: string }
export type Faceplate = 'motor' | 'valve' | 'analog' | 'binary' | 'object' | 'none';

export interface RenderCtx {
  run: boolean;
  eng: Engine;
  blink: boolean;
  now: number;
  displayName(id: string): string;
}

export interface SymbolDef {
  type: string;
  label: string;
  group: 'Objects' | 'Process' | 'Equipment' | 'Valves' | 'Indicators' | 'Controls' | 'Data' | 'Shapes';
  /** process object symbols: the object type (DCS_MOTOR ...) */
  objType?: string;
  size: [number, number];
  defaults: Record<string, unknown>;
  fields: Field[];
  faceplate: Faceplate;
  /** points-based element (pipe, line) */
  poly?: boolean;
  render(e: Element, c: RenderCtx): ReactNode;
}

export const C = {
  stroke: '#2b333c', off: '#eef0f2', on: '#2e9e44', fault: '#d32f2f', bad: '#b03ab0', text: '#1f2a36', dim: '#5d6670',
  fluid: '#4f8fd6', field: '#ffffff', panel: '#c6cace', warn: '#f9c80e',
};

const s = (e: Element, k: string, d = '') => (e.p[k] as string | undefined) ?? d;
const n = (e: Element, k: string, d = 0) => { const v = e.p[k]; return typeof v === 'number' ? v : v !== undefined && v !== '' && !isNaN(Number(v)) ? Number(v) : d; };
const b = (e: Element, k: string) => !!e.p[k];

/** State of a bound BOOL: undefined in edit mode or when not bound, null when the value is bad. */
function bState(c: RenderCtx, tag: string): boolean | null | undefined {
  if (!c.run || !tag) return undefined;
  const l = c.eng.get(tag);
  if (l.q !== 'good') return null;
  return typeof l.v === 'boolean' ? l.v : (l.v ?? 0) !== 0;
}
function nState(c: RenderCtx, tag: string): number | null | undefined {
  if (!c.run || !tag) return undefined;
  const l = c.eng.get(tag);
  if (l.q !== 'good' || l.v === undefined) return null;
  return typeof l.v === 'boolean' ? (l.v ? 1 : 0) : l.v;
}

function Label({ e, y, size = 12 }: { e: Element; y?: number; size?: number }) {
  const t = s(e, 'label');
  if (!t) return null;
  return <text x={e.w / 2} y={y ?? e.h + 14} textAnchor="middle" fontSize={size} fill={C.text} fontWeight={600}>{t}</text>;
}

function BadMark({ w, h }: { w: number; h: number }) {
  return <g><rect x={1} y={1} width={w - 2} height={h - 2} fill="none" stroke={C.bad} strokeWidth={2} strokeDasharray="4 3" /><text x={w - 4} y={12} textAnchor="end" fontSize={11} fill={C.bad} fontWeight={700}>?</text></g>;
}

/** Fill for motors and valves: running/open, stopped, fault, bad value. */
function equipFill(c: RenderCtx, e: Element, runTag: string, faultTag: string): { fill: string; bad: boolean } {
  const run = bState(c, s(e, runTag));
  const fault = bState(c, s(e, faultTag));
  if (run === null) return { fill: C.off, bad: true };
  if (fault) return { fill: c.blink ? C.fault : '#f2b8b8', bad: false };
  if (run === undefined) return { fill: c.run ? C.off : '#e3e6e9', bad: false };
  return { fill: run ? C.on : C.off, bad: false };
}

function stateText(e: Element, v: number): string | undefined {
  const st = s(e, 'states');
  if (!st) return undefined;
  for (const part of st.split(';')) { const [k, txt] = part.split('='); if (txt !== undefined && Number(k) === v) return txt.trim(); }
  return undefined;
}

export function valueText(c: RenderCtx, e: Element, tagKey = 'tag'): { text: string; bad: boolean; tag?: HmiTag; v?: number } {
  const tag = s(e, tagKey);
  if (!c.run) return { text: tag || '—', bad: false };
  const t = c.eng.tag(tag);
  const l = c.eng.get(tag);
  if (!tag) return { text: '', bad: false };
  if (l.q !== 'good' || l.v === undefined) return { text: '###', bad: true, tag: t };
  const v = typeof l.v === 'boolean' ? (l.v ? 1 : 0) : l.v;
  const st = stateText(e, v);
  const d = e.p.decimals === undefined || e.p.decimals === '' ? undefined : n(e, 'decimals');
  return { text: st ?? fmtValue(t, l.v, d), bad: false, tag: t, v };
}

const unitOf = (c: RenderCtx, e: Element, tagKey = 'tag') => s(e, 'unit') || c.eng.tag(s(e, tagKey))?.unit || '';

// ---------------------------------------------------------------- definitions
const labelField: Field = { key: 'label', label: 'Label', kind: 'text' };

export const SYMBOLS: SymbolDef[] = [
  // ------------------------------------------------ process
  {
    type: 'tank', label: 'Tank', group: 'Process', size: [160, 240], faceplate: 'analog',
    defaults: { label: 'T-1', levelTag: '', min: 0, max: 100, unit: '%', color: C.fluid, hiTag: '', loTag: '', showValue: true },
    fields: [labelField, { key: 'levelTag', label: 'Level', kind: 'tag' }, { key: 'min', label: 'Min', kind: 'number' }, { key: 'max', label: 'Max', kind: 'number' }, { key: 'unit', label: 'Unit', kind: 'text' }, { key: 'color', label: 'Liquid', kind: 'color' }, { key: 'hiTag', label: 'High switch', kind: 'tag' }, { key: 'loTag', label: 'Low switch', kind: 'tag' }, { key: 'showValue', label: 'Show value', kind: 'bool' }],
    render(e, c) {
      const { w, h } = e;
      const r = Math.min(w * 0.18, 30);
      const lv = nState(c, s(e, 'levelTag'));
      const min = n(e, 'min'), max = n(e, 'max', 100);
      const frac = lv === undefined ? 0.55 : lv === null ? 0 : Math.max(0, Math.min(1, (lv - min) / (max - min || 1)));
      const innerTop = r, innerH = h - 2 * r;
      const ly = innerTop + innerH * (1 - frac);
      const clipId = `tk-${e.id}`;
      const hi = bState(c, s(e, 'hiTag')), lo = bState(c, s(e, 'loTag'));
      const shape = `M0,${r} Q0,0 ${w / 2},0 Q${w},0 ${w},${r} L${w},${h - r} Q${w},${h} ${w / 2},${h} Q0,${h} 0,${h - r} Z`;
      return (
        <g>
          <defs><clipPath id={clipId}><path d={shape} /></clipPath></defs>
          <path d={shape} fill="#f5f6f7" />
          <rect clipPath={`url(#${clipId})`} x={0} y={frac >= 0.999 ? 0 : ly} width={w} height={h} fill={s(e, 'color', C.fluid)} opacity={0.85} />
          <path d={shape} fill="none" stroke={C.stroke} strokeWidth={2} />
          {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={w - 10} x2={w} y1={innerTop + innerH * (1 - f)} y2={innerTop + innerH * (1 - f)} stroke={C.stroke} strokeWidth={1} />)}
          {s(e, 'hiTag') && <g><circle cx={-12} cy={innerTop + innerH * 0.1} r={6} fill={hi ? C.warn : C.off} stroke={C.stroke} /><text x={-22} y={innerTop + innerH * 0.1 + 4} textAnchor="end" fontSize={10} fill={C.dim}>H</text></g>}
          {s(e, 'loTag') && <g><circle cx={-12} cy={innerTop + innerH * 0.9} r={6} fill={lo ? C.warn : C.off} stroke={C.stroke} /><text x={-22} y={innerTop + innerH * 0.9 + 4} textAnchor="end" fontSize={10} fill={C.dim}>L</text></g>}
          {b(e, 'showValue') && (
            <g>
              <rect x={w / 2 - 44} y={h / 2 - 14} width={88} height={28} rx={3} fill="#ffffffd0" stroke={C.stroke} strokeWidth={1} />
              <text x={w / 2} y={h / 2 + 6} textAnchor="middle" fontSize={16} fontWeight={700} fill={lv === null ? C.bad : C.text}>
                {lv === undefined ? s(e, 'levelTag') || 'level' : lv === null ? '###' : `${lv.toFixed(1)} ${s(e, 'unit')}`}
              </text>
            </g>
          )}
          {lv === null && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'pump', label: 'Pump', group: 'Equipment', size: [70, 70], faceplate: 'motor',
    defaults: { label: 'P-1', runTag: '', faultTag: '', startTag: '', stopTag: '', cmdTag: '', facing: 'right' },
    fields: [labelField, { key: 'runTag', label: 'Running', kind: 'tag', hint: 'feedback' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'startTag', label: 'Start cmd', kind: 'tag', write: true, hint: 'pulse: written TRUE' }, { key: 'stopTag', label: 'Stop cmd', kind: 'tag', write: true, hint: 'pulse: written TRUE' }, { key: 'cmdTag', label: 'Run cmd', kind: 'tag', write: true, hint: 'maintained TRUE/FALSE' }, { key: 'facing', label: 'Outlet', kind: 'select', options: ['right', 'left', 'up', 'down'] }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'runTag', 'faultTag');
      const r = Math.min(w, h) / 2 - 2;
      const ang = { right: 0, down: 90, left: 180, up: 270 }[s(e, 'facing', 'right')] ?? 0;
      return (
        <g>
          <g transform={`rotate(${ang} ${w / 2} ${h / 2})`}>
            <rect x={w / 2} y={h / 2 - r} width={r} height={r * 0.45} fill={fill} stroke={C.stroke} strokeWidth={2} />
            <circle cx={w / 2} cy={h / 2} r={r} fill={fill} stroke={C.stroke} strokeWidth={2} />
            <path d={`M${w / 2 - r * 0.45},${h / 2 - r * 0.6} L${w / 2 + r * 0.65},${h / 2} L${w / 2 - r * 0.45},${h / 2 + r * 0.6} Z`} fill="none" stroke={C.stroke} strokeWidth={2} />
          </g>
          <path d={`M${w / 2 - r * 0.7},${h} L${w / 2 + r * 0.7},${h} L${w / 2 + r * 0.45},${h / 2 + r * 0.7} L${w / 2 - r * 0.45},${h / 2 + r * 0.7} Z`} fill={C.panel} stroke={C.stroke} strokeWidth={1.5} />
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'motor', label: 'Motor', group: 'Equipment', size: [60, 60], faceplate: 'motor',
    defaults: { label: 'M-1', runTag: '', faultTag: '', startTag: '', stopTag: '', cmdTag: '' },
    fields: [labelField, { key: 'runTag', label: 'Running', kind: 'tag' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'startTag', label: 'Start cmd', kind: 'tag', write: true, hint: 'pulse' }, { key: 'stopTag', label: 'Stop cmd', kind: 'tag', write: true, hint: 'pulse' }, { key: 'cmdTag', label: 'Run cmd', kind: 'tag', write: true, hint: 'maintained' }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'runTag', 'faultTag');
      const r = Math.min(w, h) / 2 - 2;
      return (
        <g>
          <circle cx={w / 2} cy={h / 2} r={r} fill={fill} stroke={C.stroke} strokeWidth={2} />
          <text x={w / 2} y={h / 2 + r * 0.35} textAnchor="middle" fontSize={r * 1.05} fontWeight={700} fill={C.stroke}>M</text>
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'fan', label: 'Fan / blower', group: 'Equipment', size: [70, 70], faceplate: 'motor',
    defaults: { label: 'F-1', runTag: '', faultTag: '', startTag: '', stopTag: '', cmdTag: '' },
    fields: [labelField, { key: 'runTag', label: 'Running', kind: 'tag' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'startTag', label: 'Start cmd', kind: 'tag', write: true }, { key: 'stopTag', label: 'Stop cmd', kind: 'tag', write: true }, { key: 'cmdTag', label: 'Run cmd', kind: 'tag', write: true }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'runTag', 'faultTag');
      const r = Math.min(w, h) / 2 - 2;
      const spin = c.run && bState(c, s(e, 'runTag')) ? (c.now / 6) % 360 : 0;
      return (
        <g>
          <circle cx={w / 2} cy={h / 2} r={r} fill={fill} stroke={C.stroke} strokeWidth={2} />
          <g transform={`rotate(${spin} ${w / 2} ${h / 2})`}>
            {[0, 120, 240].map((a) => <path key={a} transform={`rotate(${a} ${w / 2} ${h / 2})`} d={`M${w / 2},${h / 2} Q${w / 2 + r * 0.5},${h / 2 - r * 0.9} ${w / 2},${h / 2 - r * 0.85} Q${w / 2 - r * 0.3},${h / 2 - r * 0.5} ${w / 2},${h / 2}`} fill={C.stroke} />)}
          </g>
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'valve', label: 'Valve', group: 'Valves', size: [60, 60], faceplate: 'valve',
    defaults: { label: 'XV-1', openTag: '', cmdTag: '', faultTag: '', vertical: false },
    fields: [labelField, { key: 'openTag', label: 'Open', kind: 'tag', hint: 'feedback or command' }, { key: 'cmdTag', label: 'Open cmd', kind: 'tag', write: true, hint: 'maintained TRUE/FALSE' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'vertical', label: 'Vertical', kind: 'bool' }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'openTag', 'faultTag');
      const vy = h * 0.62, hw = w / 2 - 2, hh = h * 0.24;
      return (
        <g>
          <g transform={b(e, 'vertical') ? `rotate(90 ${w / 2} ${vy})` : undefined}>
            <path d={`M${w / 2 - hw},${vy - hh} L${w / 2 + hw},${vy + hh} L${w / 2 + hw},${vy - hh} L${w / 2 - hw},${vy + hh} Z`} fill={fill} stroke={C.stroke} strokeWidth={2} strokeLinejoin="round" />
          </g>
          <line x1={w / 2} y1={vy} x2={w / 2} y2={h * 0.18} stroke={C.stroke} strokeWidth={2} />
          <path d={`M${w / 2 - w * 0.22},${h * 0.18} A${w * 0.22},${h * 0.16} 0 0 1 ${w / 2 + w * 0.22},${h * 0.18} Z`} fill={fill} stroke={C.stroke} strokeWidth={2} />
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'heater', label: 'Heater / exchanger', group: 'Process', size: [100, 60], faceplate: 'binary',
    defaults: { label: 'E-1', tag: '', onColor: '#e65100' },
    fields: [labelField, { key: 'tag', label: 'Active', kind: 'tag' }, { key: 'onColor', label: 'Active color', kind: 'color' }],
    render(e, c) {
      const { w, h } = e;
      const on = bState(c, s(e, 'tag'));
      const col = on ? s(e, 'onColor', '#e65100') : C.stroke;
      const zig = Array.from({ length: 7 }, (_, i) => `${10 + (i * (w - 20)) / 6},${i % 2 ? h * 0.25 : h * 0.75}`).join(' ');
      return (
        <g>
          <rect x={0} y={0} width={w} height={h} rx={h / 2} fill={C.off} stroke={C.stroke} strokeWidth={2} />
          <polyline points={zig} fill="none" stroke={col} strokeWidth={3} strokeLinejoin="round" />
          {on === null && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'pipe', label: 'Pipe', group: 'Process', size: [160, 0], faceplate: 'none', poly: true,
    defaults: { color: '#5d6d7e', width: 10, flowTag: '', flowColor: C.fluid },
    fields: [{ key: 'flowTag', label: 'Flowing', kind: 'tag', hint: 'animates when TRUE' }, { key: 'color', label: 'Pipe', kind: 'color' }, { key: 'flowColor', label: 'Fluid', kind: 'color' }, { key: 'width', label: 'Width', kind: 'number' }],
    render(e, c) {
      const pts = (e.points ?? []).map((p) => p.join(',')).join(' ');
      const wd = n(e, 'width', 10);
      const flow = bState(c, s(e, 'flowTag'));
      const off = -((c.now / 25) % (wd * 3));
      return (
        <g>
          <polyline points={pts} fill="none" stroke={C.stroke} strokeWidth={wd + 3} strokeLinejoin="round" strokeLinecap="butt" />
          <polyline points={pts} fill="none" stroke={flow ? s(e, 'flowColor', C.fluid) : s(e, 'color', '#5d6d7e')} strokeWidth={wd} strokeLinejoin="round" />
          {flow && <polyline points={pts} fill="none" stroke="#ffffffa0" strokeWidth={Math.max(2, wd / 3)} strokeDasharray={`${wd} ${wd * 2}`} strokeDashoffset={off} strokeLinejoin="round" />}
          {flow === null && <polyline points={pts} fill="none" stroke={C.bad} strokeWidth={2} strokeDasharray="4 4" />}
        </g>
      );
    },
  },
  // ------------------------------------------------ indicators
  {
    type: 'value', label: 'Value', group: 'Indicators', size: [140, 44], faceplate: 'analog',
    defaults: { label: '', tag: '', unit: '', decimals: '', states: '', hi: '', lo: '' },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag' }, { key: 'unit', label: 'Unit', kind: 'text', hint: 'empty = tag unit' }, { key: 'decimals', label: 'Decimals', kind: 'number', hint: 'empty = tag setting' }, { key: 'states', label: 'State texts', kind: 'text', hint: '0=Idle;1=Run' }, { key: 'hi', label: 'High limit', kind: 'number', hint: 'red above' }, { key: 'lo', label: 'Low limit', kind: 'number', hint: 'red below' }],
    render(e, c) {
      const { w, h } = e;
      const vt = valueText(c, e);
      const lbl = s(e, 'label');
      const hiS = s(e, 'hi'), loS = s(e, 'lo');
      const lim = vt.v !== undefined && ((hiS !== '' && vt.v > Number(hiS)) || (loS !== '' && vt.v < Number(loS)));
      const top = lbl ? 16 : 0;
      const writable = c.run && !!vt.tag?.writable;
      return (
        <g>
          {lbl && <text x={2} y={11} fontSize={11} fill={C.dim}>{lbl}</text>}
          <rect x={0} y={top} width={w} height={h - top} rx={2} fill={lim ? (c.blink ? C.fault : '#f2b8b8') : '#e9ecef'} stroke={writable ? '#3a6ea5' : C.stroke} strokeWidth={1} />
          <text x={w - 6 - (unitOf(c, e) ? 30 : 0)} y={top + (h - top) / 2 + 6} textAnchor="end" fontSize={Math.min(18, (h - top) * 0.62)} fontWeight={700} fontFamily="Consolas, monospace" fill={vt.bad ? C.bad : C.text}>{vt.text}</text>
          {unitOf(c, e) && <text x={w - 4} y={top + (h - top) / 2 + 5} textAnchor="end" fontSize={11} fill={C.dim}>{unitOf(c, e)}</text>}
        </g>
      );
    },
  },
  {
    type: 'lamp', label: 'Indicator lamp', group: 'Indicators', size: [140, 30], faceplate: 'binary',
    defaults: { label: 'Status', tag: '', onColor: C.on, offColor: C.off, blink: false, invert: false },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag' }, { key: 'onColor', label: 'On color', kind: 'color' }, { key: 'offColor', label: 'Off color', kind: 'color' }, { key: 'blink', label: 'Blink when on', kind: 'bool' }, { key: 'invert', label: 'On when FALSE', kind: 'bool' }],
    render(e, c) {
      const { w, h } = e;
      let on = bState(c, s(e, 'tag'));
      if (on !== null && on !== undefined && b(e, 'invert')) on = !on;
      const r = h / 2 - 3;
      const col = on === null ? '#dcc7dc' : on && !(b(e, 'blink') && !c.blink) ? s(e, 'onColor', C.on) : s(e, 'offColor', C.off);
      return (
        <g>
          <rect x={0} y={0} width={w} height={h} rx={3} fill="#e9ecef" stroke={C.stroke} strokeWidth={1} />
          <circle cx={h / 2} cy={h / 2} r={r} fill={col} stroke={C.stroke} strokeWidth={1.5} />
          <text x={h + 2} y={h / 2 + 4.5} fontSize={12.5} fill={C.text} fontWeight={600}>{s(e, 'label')}</text>
          {on === null && <BadMark w={w} h={h} />}
        </g>
      );
    },
  },
  {
    type: 'bar', label: 'Bar graph', group: 'Indicators', size: [34, 200], faceplate: 'analog',
    defaults: { tag: '', min: 0, max: 100, color: C.fluid, vertical: true, spTag: '' },
    fields: [{ key: 'tag', label: 'Tag', kind: 'tag' }, { key: 'min', label: 'Min', kind: 'number' }, { key: 'max', label: 'Max', kind: 'number' }, { key: 'color', label: 'Color', kind: 'color' }, { key: 'vertical', label: 'Vertical', kind: 'bool' }, { key: 'spTag', label: 'Set point', kind: 'tag', hint: 'marker' }],
    render(e, c) {
      const { w, h } = e;
      const v = nState(c, s(e, 'tag'));
      const sp = nState(c, s(e, 'spTag'));
      const min = n(e, 'min'), max = n(e, 'max', 100);
      const fr = (x: number) => Math.max(0, Math.min(1, (x - min) / (max - min || 1)));
      const f = v === undefined ? 0.6 : v === null ? 0 : fr(v);
      const vert = b(e, 'vertical');
      return (
        <g>
          <rect x={0} y={0} width={w} height={h} fill="#f5f6f7" stroke={C.stroke} strokeWidth={1.5} />
          {vert ? <rect x={2} y={2 + (h - 4) * (1 - f)} width={w - 4} height={(h - 4) * f} fill={s(e, 'color', C.fluid)} /> : <rect x={2} y={2} width={(w - 4) * f} height={h - 4} fill={s(e, 'color', C.fluid)} />}
          {typeof sp === 'number' && (vert
            ? <path d={`M${-2},${h - h * fr(sp)} l-7,-5 v10 Z M${w + 2},${h - h * fr(sp)} l7,-5 v10 Z`} fill={C.stroke} />
            : <path d={`M${w * fr(sp)},-2 l-5,-7 h10 Z`} fill={C.stroke} />)}
          {v === null && <BadMark w={w} h={h} />}
        </g>
      );
    },
  },
  {
    type: 'gauge', label: 'Gauge', group: 'Indicators', size: [150, 150], faceplate: 'analog',
    defaults: { label: '', tag: '', min: 0, max: 100, unit: '', hi: '', lo: '' },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag' }, { key: 'min', label: 'Min', kind: 'number' }, { key: 'max', label: 'Max', kind: 'number' }, { key: 'unit', label: 'Unit', kind: 'text' }, { key: 'hi', label: 'High zone from', kind: 'number' }, { key: 'lo', label: 'Low zone below', kind: 'number' }],
    render(e, c) {
      const { w, h } = e;
      const cx = w / 2, cy = h / 2 + 6, r = Math.min(w, h) / 2 - 10;
      const min = n(e, 'min'), max = n(e, 'max', 100);
      const v = nState(c, s(e, 'tag'));
      const fr = (x: number) => Math.max(0, Math.min(1, (x - min) / (max - min || 1)));
      const ang = (f: number) => (-210 + f * 240) * Math.PI / 180;
      const pt = (f: number, rr: number) => [cx + rr * Math.cos(ang(f)), cy + rr * Math.sin(ang(f))];
      const arc = (f0: number, f1: number, rr: number) => { const [x0, y0] = pt(f0, rr), [x1, y1] = pt(f1, rr); return `M${x0},${y0} A${rr},${rr} 0 ${f1 - f0 > 0.75 ? 1 : 0} 1 ${x1},${y1}`; };
      const f = v === undefined ? 0.4 : v === null ? 0 : fr(v);
      const [nx, ny] = pt(f, r - 8);
      const hiS = s(e, 'hi'), loS = s(e, 'lo');
      return (
        <g>
          <circle cx={cx} cy={cy - 6} r={Math.min(w, h) / 2 - 2} fill="#eef0f2" stroke={C.stroke} strokeWidth={1.5} />
          <path d={arc(0, 1, r)} fill="none" stroke="#9aa3ad" strokeWidth={6} />
          {hiS !== '' && <path d={arc(fr(Number(hiS)), 1, r)} fill="none" stroke={C.fault} strokeWidth={6} />}
          {loS !== '' && <path d={arc(0, fr(Number(loS)), r)} fill="none" stroke={C.warn} strokeWidth={6} />}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => { const [a, bb] = pt(t, r - 6), [x2, y2] = pt(t, r + 4); return <line key={t} x1={a} y1={bb} x2={x2} y2={y2} stroke={C.stroke} strokeWidth={1.5} />; })}
          <line x1={cx} y1={cy} x2={nx} y2={ny} stroke={v === null ? C.bad : C.stroke} strokeWidth={3} strokeLinecap="round" />
          <circle cx={cx} cy={cy} r={5} fill={C.stroke} />
          <text x={cx} y={cy + r * 0.55} textAnchor="middle" fontSize={15} fontWeight={700} fontFamily="Consolas, monospace" fill={v === null ? C.bad : C.text}>{v === undefined ? s(e, 'tag') || 'value' : v === null ? '###' : `${v.toFixed(1)}`}</text>
          <text x={cx} y={cy + r * 0.55 + 14} textAnchor="middle" fontSize={11} fill={C.dim}>{unitOf(c, e)}</text>
          <Label e={e} y={h + 4} />
        </g>
      );
    },
  },
  // ------------------------------------------------ controls
  {
    type: 'button', label: 'Push button', group: 'Controls', size: [120, 40], faceplate: 'none',
    defaults: { label: 'START', tag: '', action: 'set', value: '1', color: '#5d6d7e', confirm: false },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag', write: true }, { key: 'action', label: 'Action', kind: 'select', options: ['set', 'reset', 'toggle', 'momentary', 'value'], hint: 'set writes TRUE (pulse commands the PLC resets)' }, { key: 'value', label: 'Value', kind: 'text', hint: 'for action "value"' }, { key: 'color', label: 'Color', kind: 'color' }, { key: 'confirm', label: 'Ask to confirm', kind: 'bool' }],
    render(e, c) {
      const { w, h } = e;
      const t = c.run ? c.eng.tag(s(e, 'tag')) : undefined;
      const disabled = c.run && (!t?.writable || c.eng.state !== 'online');
      const col = s(e, 'color', '#5d6d7e');
      return (
        <g className={c.run && !disabled ? 'hmi-btn' : undefined} opacity={disabled ? 0.55 : 1}>
          <rect x={0} y={0} width={w} height={h} rx={4} fill={col} stroke={C.stroke} strokeWidth={1.5} />
          <rect x={2} y={2} width={w - 4} height={h / 2 - 2} rx={3} fill="#ffffff22" />
          <text x={w / 2} y={h / 2 + 5} textAnchor="middle" fontSize={Math.min(15, h * 0.4)} fontWeight={700} fill="#fff">{s(e, 'label')}</text>
        </g>
      );
    },
  },
  {
    type: 'switch', label: 'Selector switch', group: 'Controls', size: [240, 36], faceplate: 'binary',
    defaults: { label: 'Mode', tag: '', onText: 'ON', offText: 'OFF' },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag', write: true }, { key: 'onText', label: 'TRUE text', kind: 'text' }, { key: 'offText', label: 'FALSE text', kind: 'text' }],
    render(e, c) {
      const { w, h } = e;
      const on = bState(c, s(e, 'tag'));
      const lw = s(e, 'label') ? Math.min(w * 0.36, 110) : 0;
      const sw = (w - lw) / 2;
      const seg = (i: number, txt: string, act: boolean) => (
        <g key={i}>
          <rect x={lw + i * sw} y={0} width={sw} height={h} fill={act ? (i ? '#3a6ea5' : '#69737d') : '#e9ecef'} stroke={C.stroke} strokeWidth={1} />
          <text x={lw + i * sw + sw / 2} y={h / 2 + 4.5} textAnchor="middle" fontSize={12.5} fontWeight={700} fill={act ? '#fff' : C.dim}>{txt}</text>
        </g>
      );
      return (
        <g>
          {lw > 0 && <text x={0} y={h / 2 + 4.5} fontSize={12.5} fontWeight={600} fill={C.text}>{s(e, 'label')}</text>}
          {seg(0, s(e, 'offText', 'OFF'), on === false)}
          {seg(1, s(e, 'onText', 'ON'), on === true)}
          {on === null && <BadMark w={w} h={h} />}
        </g>
      );
    },
  },
  {
    type: 'setpoint', label: 'Set point entry', group: 'Controls', size: [140, 50], faceplate: 'analog',
    defaults: { label: 'Set point', tag: '', unit: '', decimals: '' },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag', write: true }, { key: 'unit', label: 'Unit', kind: 'text' }, { key: 'decimals', label: 'Decimals', kind: 'number' }],
    render(e, c) {
      const { w, h } = e;
      const vt = valueText(c, e);
      const top = 16;
      return (
        <g className={c.run ? 'hmi-btn' : undefined}>
          <text x={2} y={11} fontSize={11} fill={C.dim}>{s(e, 'label')}</text>
          <rect x={0} y={top} width={w} height={h - top} rx={2} fill={C.field} stroke="#3a6ea5" strokeWidth={1.5} />
          <text x={w - 8 - (unitOf(c, e) ? 30 : 0)} y={top + (h - top) / 2 + 6} textAnchor="end" fontSize={Math.min(18, (h - top) * 0.6)} fontWeight={700} fontFamily="Consolas, monospace" fill={vt.bad ? C.bad : '#1d4f86'}>{vt.text}</text>
          {unitOf(c, e) && <text x={w - 4} y={top + (h - top) / 2 + 5} textAnchor="end" fontSize={11} fill={C.dim}>{unitOf(c, e)}</text>}
          <path d={`M6,${top + 6} l6,0 l-3,5 Z`} fill="#3a6ea5" />
        </g>
      );
    },
  },
  {
    type: 'navbutton', label: 'Display link', group: 'Controls', size: [150, 36], faceplate: 'none',
    defaults: { label: 'Overview', target: '' },
    fields: [labelField, { key: 'target', label: 'Display', kind: 'display' }],
    render(e, c) {
      const { w, h } = e;
      return (
        <g className={c.run ? 'hmi-btn' : undefined}>
          <rect x={0} y={0} width={w} height={h} rx={3} fill="#e9ecef" stroke={C.stroke} strokeWidth={1.5} />
          <rect x={0} y={0} width={5} height={h} fill="#3a6ea5" />
          <text x={w / 2 + 2} y={h / 2 + 4.5} textAnchor="middle" fontSize={13} fontWeight={600} fill={C.text}>{s(e, 'label') || c.displayName(s(e, 'target'))}</text>
        </g>
      );
    },
  },
  // ------------------------------------------------ data
  {
    type: 'trend', label: 'Trend', group: 'Data', size: [420, 200], faceplate: 'none',
    defaults: { title: 'Trend', tag1: '', tag2: '', tag3: '', tag4: '', span: 120, min: '', max: '' },
    fields: [{ key: 'title', label: 'Title', kind: 'text' }, { key: 'tag1', label: 'Pen 1', kind: 'tag' }, { key: 'tag2', label: 'Pen 2', kind: 'tag' }, { key: 'tag3', label: 'Pen 3', kind: 'tag' }, { key: 'tag4', label: 'Pen 4', kind: 'tag' }, { key: 'span', label: 'Time span s', kind: 'number' }, { key: 'min', label: 'Y min', kind: 'number', hint: 'empty = auto' }, { key: 'max', label: 'Y max', kind: 'number', hint: 'empty = auto' }],
    render(e, c) {
      return <TrendChart w={e.w} h={e.h} title={s(e, 'title')} tags={[1, 2, 3, 4].map((i) => s(e, `tag${i}`)).filter(Boolean)} span={n(e, 'span', 120)} min={s(e, 'min')} max={s(e, 'max')} c={c} />;
    },
  },
  {
    type: 'alarmlist', label: 'Alarm list', group: 'Data', size: [700, 200], faceplate: 'none',
    defaults: { rows: 6 },
    fields: [{ key: 'rows', label: 'Rows', kind: 'number' }],
    render(e, c) {
      const { w, h } = e;
      const rows = Math.max(1, n(e, 'rows', 6));
      const rh = (h - 24) / rows;
      const list = c.run ? c.eng.alarmList().slice(0, rows) : [];
      return (
        <g>
          <rect x={0} y={0} width={w} height={h} fill="#f5f6f7" stroke={C.stroke} strokeWidth={1} />
          <rect x={0} y={0} width={w} height={22} fill="#39424c" />
          {['Time', 'Pri', 'Area', 'Message', 'State'].map((t, i) => <text key={t} x={[8, 100, 140, 260, w - 110][i]} y={15} fontSize={11.5} fill="#fff" fontWeight={600}>{t}</text>)}
          {!c.run && <text x={w / 2} y={h / 2 + 10} textAnchor="middle" fontSize={12} fill={C.dim}>Active and unacknowledged alarms</text>}
          {list.map((a, i) => {
            const y = 24 + i * rh;
            const col = PRIORITY_COLOR[a.def.priority];
            const flash = !a.acked && !c.blink;
            return (
              <g key={a.def.id} data-alarm={a.def.id}>
                <rect x={1} y={y} width={w - 2} height={rh - 1} fill={a.acked ? '#eef0f2' : flash ? '#fff' : col + '40'} />
                <rect x={1} y={y} width={6} height={rh - 1} fill={col} />
                <text x={12} y={y + rh / 2 + 4} fontSize={12} fontFamily="Consolas, monospace" fill={C.text}>{new Date(a.since).toLocaleTimeString()}</text>
                <text x={100} y={y + rh / 2 + 4} fontSize={12} fill={C.text}>{a.def.priority}</text>
                <text x={140} y={y + rh / 2 + 4} fontSize={12} fill={C.text}>{a.def.area ?? ''}</text>
                <text x={260} y={y + rh / 2 + 4} fontSize={12} fill={C.text} fontWeight={a.acked ? 400 : 700}>{a.def.text}</text>
                <text x={w - 110} y={y + rh / 2 + 4} fontSize={12} fill={a.active ? C.fault : C.dim} fontWeight={600}>{a.active ? (a.acked ? 'ACTIVE' : 'NEW') : 'CLEARED'}</text>
              </g>
            );
          })}
        </g>
      );
    },
  },
  // ------------------------------------------------ v0.2 additions
  {
    type: 'htank', label: 'Horizontal vessel', group: 'Process', size: [260, 110], faceplate: 'analog',
    defaults: { label: 'V-1', levelTag: '', min: 0, max: 100, unit: '%', color: C.fluid, showValue: true },
    fields: [labelField, { key: 'levelTag', label: 'Level', kind: 'tag' }, { key: 'min', label: 'Min', kind: 'number' }, { key: 'max', label: 'Max', kind: 'number' }, { key: 'unit', label: 'Unit', kind: 'text' }, { key: 'color', label: 'Liquid', kind: 'color' }, { key: 'showValue', label: 'Show value', kind: 'bool' }],
    render(e, c) {
      const { w, h } = e;
      const r = Math.min(h / 2, w * 0.2);
      const lv = nState(c, s(e, 'levelTag'));
      const min = n(e, 'min'), max = n(e, 'max', 100);
      const f = lv === undefined ? 0.5 : lv === null ? 0 : Math.max(0, Math.min(1, (lv - min) / (max - min || 1)));
      const shape = `M${r},0 L${w - r},0 A${r},${h / 2} 0 0 1 ${w - r},${h} L${r},${h} A${r},${h / 2} 0 0 1 ${r},0 Z`;
      const id = `ht-${e.id}`;
      return (
        <g>
          <defs><clipPath id={id}><path d={shape} /></clipPath></defs>
          <path d={shape} fill="#f5f6f7" />
          <rect clipPath={`url(#${id})`} x={0} y={h * (1 - f)} width={w} height={h * f} fill={s(e, 'color', C.fluid)} opacity={0.85} />
          <path d={shape} fill="none" stroke={C.stroke} strokeWidth={2} />
          <path d={`M${w * 0.2},${h} l-8,14 h16 Z M${w * 0.8},${h} l-8,14 h16 Z`} fill={C.panel} stroke={C.stroke} strokeWidth={1.5} />
          {b(e, 'showValue') && <text x={w / 2} y={h / 2 + 6} textAnchor="middle" fontSize={15} fontWeight={700} fill={lv === null ? C.bad : C.text}>{lv === undefined ? s(e, 'levelTag') || 'level' : lv === null ? '###' : `${lv.toFixed(1)} ${s(e, 'unit')}`}</text>}
          {lv === null && <BadMark w={w} h={h} />}
          <Label e={e} y={h + 28} />
        </g>
      );
    },
  },
  {
    type: 'silo', label: 'Silo / hopper', group: 'Process', size: [120, 220], faceplate: 'analog',
    defaults: { label: 'S-1', levelTag: '', min: 0, max: 100, unit: '%', color: '#c9a66b', showValue: true },
    fields: [labelField, { key: 'levelTag', label: 'Level', kind: 'tag' }, { key: 'min', label: 'Min', kind: 'number' }, { key: 'max', label: 'Max', kind: 'number' }, { key: 'unit', label: 'Unit', kind: 'text' }, { key: 'color', label: 'Material', kind: 'color' }, { key: 'showValue', label: 'Show value', kind: 'bool' }],
    render(e, c) {
      const { w, h } = e;
      const cone = h * 0.3, out = w * 0.15;
      const shape = `M0,0 L${w},0 L${w},${h - cone} L${w / 2 + out / 2},${h} L${w / 2 - out / 2},${h} L0,${h - cone} Z`;
      const lv = nState(c, s(e, 'levelTag'));
      const min = n(e, 'min'), max = n(e, 'max', 100);
      const f = lv === undefined ? 0.6 : lv === null ? 0 : Math.max(0, Math.min(1, (lv - min) / (max - min || 1)));
      const id = `si-${e.id}`;
      return (
        <g>
          <defs><clipPath id={id}><path d={shape} /></clipPath></defs>
          <path d={shape} fill="#f5f6f7" />
          <rect clipPath={`url(#${id})`} x={0} y={h * (1 - f)} width={w} height={h * f} fill={s(e, 'color', '#c9a66b')} />
          <path d={shape} fill="none" stroke={C.stroke} strokeWidth={2} />
          {b(e, 'showValue') && <text x={w / 2} y={h * 0.35} textAnchor="middle" fontSize={14} fontWeight={700} fill={lv === null ? C.bad : C.text}>{lv === undefined ? s(e, 'levelTag') || 'level' : lv === null ? '###' : `${lv.toFixed(1)} ${s(e, 'unit')}`}</text>}
          {lv === null && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'hex', label: 'Heat exchanger', group: 'Process', size: [70, 70], faceplate: 'binary',
    defaults: { label: 'E-1', tag: '', onColor: '#e65100' },
    fields: [labelField, { key: 'tag', label: 'Active', kind: 'tag' }, { key: 'onColor', label: 'Active color', kind: 'color' }],
    render(e, c) {
      const { w, h } = e;
      const on = bState(c, s(e, 'tag'));
      const r = Math.min(w, h) / 2 - 2;
      return (
        <g>
          <circle cx={w / 2} cy={h / 2} r={r} fill={C.off} stroke={C.stroke} strokeWidth={2} />
          <polyline points={`0,${h / 2} ${w * 0.3},${h / 2} ${w * 0.42},${h * 0.28} ${w * 0.58},${h * 0.72} ${w * 0.7},${h / 2} ${w},${h / 2}`} fill="none" stroke={on ? s(e, 'onColor', '#e65100') : C.stroke} strokeWidth={2.5} />
          {on === null && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'filter', label: 'Filter', group: 'Process', size: [50, 70], faceplate: 'binary',
    defaults: { label: 'F-1', tag: '', onColor: C.warn },
    fields: [labelField, { key: 'tag', label: 'Clogged', kind: 'tag', hint: 'BOOL, colors the filter' }, { key: 'onColor', label: 'Alarm color', kind: 'color' }],
    render(e, c) {
      const { w, h } = e;
      const on = bState(c, s(e, 'tag'));
      return (
        <g>
          <path d={`M${w / 2},0 L${w},${h / 2} L${w / 2},${h} L0,${h / 2} Z`} fill={on ? s(e, 'onColor', C.warn) : C.off} stroke={C.stroke} strokeWidth={2} />
          <line x1={w / 2} y1={4} x2={w / 2} y2={h - 4} stroke={C.stroke} strokeWidth={1.5} strokeDasharray="4 3" />
          {on === null && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'arrow', label: 'Flow arrow', group: 'Process', size: [60, 24], faceplate: 'none',
    defaults: { color: C.stroke, direction: 'right', tag: '', onColor: C.fluid },
    fields: [{ key: 'direction', label: 'Direction', kind: 'select', options: ['right', 'left', 'up', 'down'] }, { key: 'color', label: 'Color', kind: 'color' }, { key: 'tag', label: 'Active', kind: 'tag' }, { key: 'onColor', label: 'Active color', kind: 'color' }],
    render(e, c) {
      const { w, h } = e;
      const ang = { right: 0, down: 90, left: 180, up: 270 }[s(e, 'direction', 'right')] ?? 0;
      const on = bState(c, s(e, 'tag'));
      const vert = ang === 90 || ang === 270;
      const L = vert ? h : w, T = vert ? w : h;
      return (
        <g transform={`translate(${w / 2},${h / 2}) rotate(${ang})`}>
          <path d={`M${-L / 2},${-T * 0.18} L${L / 2 - T * 0.6},${-T * 0.18} L${L / 2 - T * 0.6},${-T / 2} L${L / 2},0 L${L / 2 - T * 0.6},${T / 2} L${L / 2 - T * 0.6},${T * 0.18} L${-L / 2},${T * 0.18} Z`} fill={on ? s(e, 'onColor', C.fluid) : s(e, 'color', C.stroke)} />
        </g>
      );
    },
  },
  {
    type: 'compressor', label: 'Compressor', group: 'Equipment', size: [70, 70], faceplate: 'motor',
    defaults: { label: 'K-1', runTag: '', faultTag: '', startTag: '', stopTag: '', cmdTag: '' },
    fields: [labelField, { key: 'runTag', label: 'Running', kind: 'tag' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'startTag', label: 'Start cmd', kind: 'tag', write: true }, { key: 'stopTag', label: 'Stop cmd', kind: 'tag', write: true }, { key: 'cmdTag', label: 'Run cmd', kind: 'tag', write: true }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'runTag', 'faultTag');
      const r = Math.min(w, h) / 2 - 2, cx = w / 2, cy = h / 2;
      return (
        <g>
          <circle cx={cx} cy={cy} r={r} fill={fill} stroke={C.stroke} strokeWidth={2} />
          <path d={`M${cx - r * 0.7},${cy - r * 0.7} L${cx + r * 0.85},${cy - r * 0.35} M${cx - r * 0.7},${cy + r * 0.7} L${cx + r * 0.85},${cy + r * 0.35}`} stroke={C.stroke} strokeWidth={2} />
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'agitator', label: 'Agitator / mixer', group: 'Equipment', size: [60, 120], faceplate: 'motor',
    defaults: { label: 'A-1', runTag: '', faultTag: '', startTag: '', stopTag: '', cmdTag: '' },
    fields: [labelField, { key: 'runTag', label: 'Running', kind: 'tag' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'startTag', label: 'Start cmd', kind: 'tag', write: true }, { key: 'stopTag', label: 'Stop cmd', kind: 'tag', write: true }, { key: 'cmdTag', label: 'Run cmd', kind: 'tag', write: true }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'runTag', 'faultTag');
      const run = bState(c, s(e, 'runTag'));
      const k = run ? Math.cos(c.now / 120) : 1;
      const mr = Math.min(w / 2, h * 0.16);
      return (
        <g>
          <circle cx={w / 2} cy={mr + 1} r={mr} fill={fill} stroke={C.stroke} strokeWidth={2} />
          <text x={w / 2} y={mr + 1 + mr * 0.38} textAnchor="middle" fontSize={mr * 1.05} fontWeight={700} fill={C.stroke}>M</text>
          <line x1={w / 2} y1={mr * 2} x2={w / 2} y2={h - 8} stroke={C.stroke} strokeWidth={3} />
          <path d={`M${w / 2 - (w / 2 - 2) * k},${h - 14} L${w / 2 + (w / 2 - 2) * k},${h - 2} M${w / 2 - (w / 2 - 2) * k},${h - 2} L${w / 2 + (w / 2 - 2) * k},${h - 14}`} stroke={C.stroke} strokeWidth={4} strokeLinecap="round" />
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'conveyor', label: 'Conveyor', group: 'Equipment', size: [260, 40], faceplate: 'motor',
    defaults: { label: 'CV-1', runTag: '', faultTag: '', startTag: '', stopTag: '', cmdTag: '' },
    fields: [labelField, { key: 'runTag', label: 'Running', kind: 'tag' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'startTag', label: 'Start cmd', kind: 'tag', write: true }, { key: 'stopTag', label: 'Stop cmd', kind: 'tag', write: true }, { key: 'cmdTag', label: 'Run cmd', kind: 'tag', write: true }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'runTag', 'faultTag');
      const run = bState(c, s(e, 'runTag'));
      const r = h / 2 - 2;
      const rollers = Math.max(2, Math.floor(w / (h * 1.2)));
      return (
        <g>
          <rect x={1} y={1} width={w - 2} height={h - 2} rx={r} fill={fill} stroke={C.stroke} strokeWidth={2} />
          <rect x={1} y={1} width={w - 2} height={h - 2} rx={r} fill="none" stroke={C.stroke} strokeWidth={2} strokeDasharray="10 8" strokeDashoffset={run ? -(c.now / 30) % 18 : 0} opacity={0.5} />
          {Array.from({ length: rollers }, (_, i) => <circle key={i} cx={r + 2 + (i * (w - 2 * r - 4)) / (rollers - 1)} cy={h / 2} r={r * 0.55} fill="#fff" stroke={C.stroke} strokeWidth={1.5} />)}
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'cylinder', label: 'Cylinder', group: 'Equipment', size: [120, 36], faceplate: 'binary',
    defaults: { label: 'Y-1', tag: '', onText: 'EXTEND', offText: 'RETRACT' },
    fields: [labelField, { key: 'tag', label: 'Extended', kind: 'tag', hint: 'writable = can be commanded' }, { key: 'onText', label: 'TRUE text', kind: 'text' }, { key: 'offText', label: 'FALSE text', kind: 'text' }],
    render(e, c) {
      const { w, h } = e;
      const on = bState(c, s(e, 'tag'));
      const bw = w * 0.55;
      const rod = on ? w - bw : w * 0.12;
      return (
        <g>
          <rect x={0} y={0} width={bw} height={h} rx={3} fill={on ? C.on : C.off} stroke={C.stroke} strokeWidth={2} />
          <rect x={bw * 0.5 + (on ? bw * 0.4 : 0) - 3} y={3} width={6} height={h - 6} fill={C.stroke} />
          <rect x={bw} y={h / 2 - 3} width={rod} height={6} fill="#8d959e" stroke={C.stroke} strokeWidth={1} />
          <rect x={bw + rod - 2} y={h * 0.2} width={6} height={h * 0.6} fill={C.stroke} />
          {on === null && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'cvalve', label: 'Control valve', group: 'Valves', size: [60, 76], faceplate: 'analog',
    defaults: { label: 'FV-1', posTag: '', outTag: '', faultTag: '', vertical: false },
    fields: [labelField, { key: 'posTag', label: 'Position %', kind: 'tag', hint: 'feedback' }, { key: 'outTag', label: 'Output %', kind: 'tag', write: true, hint: 'set point to the valve' }, { key: 'faultTag', label: 'Fault', kind: 'tag' }, { key: 'vertical', label: 'Vertical', kind: 'bool' }],
    render(e, c) {
      const { w, h } = e;
      const pos = nState(c, s(e, 'posTag') || s(e, 'outTag'));
      const fault = bState(c, s(e, 'faultTag'));
      const open = pos !== undefined && pos !== null && pos > 1;
      const fill = fault ? (c.blink ? C.fault : '#f2b8b8') : pos === null ? C.off : pos === undefined ? '#e3e6e9' : open ? C.on : C.off;
      const vy = h * 0.55, hw = w / 2 - 2, hh = h * 0.18;
      return (
        <g>
          <g transform={b(e, 'vertical') ? `rotate(90 ${w / 2} ${vy})` : undefined}>
            <path d={`M${w / 2 - hw},${vy - hh} L${w / 2 + hw},${vy + hh} L${w / 2 + hw},${vy - hh} L${w / 2 - hw},${vy + hh} Z`} fill={fill} stroke={C.stroke} strokeWidth={2} strokeLinejoin="round" />
          </g>
          <line x1={w / 2} y1={vy} x2={w / 2} y2={h * 0.22} stroke={C.stroke} strokeWidth={2} />
          <path d={`M${w / 2 - w * 0.3},${h * 0.22} A${w * 0.3},${h * 0.2} 0 0 1 ${w / 2 + w * 0.3},${h * 0.22} Z`} fill={fill} stroke={C.stroke} strokeWidth={2} />
          <text x={w / 2} y={h - 1} textAnchor="middle" fontSize={11} fontWeight={700} fontFamily="Consolas, monospace" fill={pos === null ? C.bad : C.text}>{pos === undefined ? '' : pos === null ? '###' : `${pos.toFixed(0)}%`}</text>
          {pos === null && <BadMark w={w} h={h} />}
          <Label e={e} y={h + 14} />
        </g>
      );
    },
  },
  {
    type: 'valve3', label: '3-way valve', group: 'Valves', size: [60, 60], faceplate: 'valve',
    defaults: { label: 'XV-3', openTag: '', cmdTag: '', faultTag: '' },
    fields: [labelField, { key: 'openTag', label: 'To branch', kind: 'tag', hint: 'TRUE = flow to the bottom port' }, { key: 'cmdTag', label: 'Command', kind: 'tag', write: true }, { key: 'faultTag', label: 'Fault', kind: 'tag' }],
    render(e, c) {
      const { w, h } = e;
      const st = bState(c, s(e, 'openTag'));
      const cx = w / 2, cy = h * 0.4, a = w / 2 - 2, t = h * 0.2;
      const port = (on: boolean) => (st === undefined ? '#e3e6e9' : st === null ? C.off : on ? C.on : C.off);
      return (
        <g>
          <path d={`M${cx - a},${cy - t} L${cx},${cy} L${cx - a},${cy + t} Z`} fill={port(true)} stroke={C.stroke} strokeWidth={2} />
          <path d={`M${cx + a},${cy - t} L${cx},${cy} L${cx + a},${cy + t} Z`} fill={port(!st)} stroke={C.stroke} strokeWidth={2} />
          <path d={`M${cx - t},${h - 2} L${cx},${cy} L${cx + t},${h - 2} Z`} fill={port(!!st)} stroke={C.stroke} strokeWidth={2} />
          {st === null && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'checkvalve', label: 'Check valve', group: 'Valves', size: [50, 30], faceplate: 'none',
    defaults: { direction: 'right' },
    fields: [{ key: 'direction', label: 'Flow', kind: 'select', options: ['right', 'left'] }],
    render(e) {
      const { w, h } = e;
      const flip = s(e, 'direction', 'right') === 'left';
      return (
        <g transform={flip ? `translate(${w},0) scale(-1,1)` : undefined}>
          <path d={`M2,2 L${w - 8},${h / 2} L2,${h - 2} Z`} fill={C.off} stroke={C.stroke} strokeWidth={2} />
          <line x1={w - 6} y1={1} x2={w - 6} y2={h - 1} stroke={C.stroke} strokeWidth={3} />
        </g>
      );
    },
  },
  {
    type: 'damper', label: 'Damper', group: 'Valves', size: [50, 50], faceplate: 'valve',
    defaults: { label: 'D-1', openTag: '', cmdTag: '', faultTag: '' },
    fields: [labelField, { key: 'openTag', label: 'Open', kind: 'tag' }, { key: 'cmdTag', label: 'Open cmd', kind: 'tag', write: true }, { key: 'faultTag', label: 'Fault', kind: 'tag' }],
    render(e, c) {
      const { w, h } = e;
      const { fill, bad } = equipFill(c, e, 'openTag', 'faultTag');
      const open = bState(c, s(e, 'openTag'));
      const ang = open ? 90 : 35;
      return (
        <g>
          <rect x={1} y={1} width={w - 2} height={h - 2} fill={fill} stroke={C.stroke} strokeWidth={2} />
          <line x1={w / 2} y1={6} x2={w / 2} y2={h - 6} stroke={C.stroke} strokeWidth={3} transform={`rotate(${ang} ${w / 2} ${h / 2})`} />
          <circle cx={w / 2} cy={h / 2} r={3} fill={C.stroke} />
          {bad && <BadMark w={w} h={h} />}
          <Label e={e} />
        </g>
      );
    },
  },
  {
    type: 'instrument', label: 'Instrument bubble', group: 'Indicators', size: [64, 64], faceplate: 'analog',
    defaults: { func: 'TT', loop: '101', tag: '', unit: '', decimals: '', hi: '', lo: '' },
    fields: [{ key: 'func', label: 'Function', kind: 'text', hint: 'e.g. TT, PT, FT, LIC' }, { key: 'loop', label: 'Loop no.', kind: 'text' }, { key: 'tag', label: 'Value', kind: 'tag' }, { key: 'unit', label: 'Unit', kind: 'text' }, { key: 'decimals', label: 'Decimals', kind: 'number' }, { key: 'hi', label: 'High limit', kind: 'number' }, { key: 'lo', label: 'Low limit', kind: 'number' }],
    render(e, c) {
      const { w, h } = e;
      const r = Math.min(w, h) / 2 - 2;
      const vt = valueText(c, e);
      const hiS = s(e, 'hi'), loS = s(e, 'lo');
      const lim = vt.v !== undefined && ((hiS !== '' && vt.v > Number(hiS)) || (loS !== '' && vt.v < Number(loS)));
      return (
        <g>
          <circle cx={w / 2} cy={r + 2} r={r} fill={lim ? (c.blink ? C.fault : '#f2b8b8') : '#fff'} stroke={C.stroke} strokeWidth={2} />
          <line x1={w / 2 - r} y1={r + 2} x2={w / 2 + r} y2={r + 2} stroke={C.stroke} strokeWidth={1.5} />
          <text x={w / 2} y={r - 2} textAnchor="middle" fontSize={r * 0.55} fontWeight={700} fill={C.text}>{s(e, 'func')}</text>
          <text x={w / 2} y={r + 2 + r * 0.6} textAnchor="middle" fontSize={r * 0.5} fill={C.text}>{s(e, 'loop')}</text>
          {(c.run || s(e, 'tag')) && <text x={w / 2} y={2 * r + 18} textAnchor="middle" fontSize={13} fontWeight={700} fontFamily="Consolas, monospace" fill={vt.bad ? C.bad : C.text}>{vt.text} {unitOf(c, e)}</text>}
        </g>
      );
    },
  },
  {
    type: 'multistate', label: 'Multi-state indicator', group: 'Indicators', size: [140, 34], faceplate: 'analog',
    defaults: { label: '', tag: '', states: '0=Stopped:#c6cace;1=Running:#2e9e44;2=Fault:#d32f2f' },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag' }, { key: 'states', label: 'States', kind: 'text', hint: 'value=Text:#color;…' }],
    render(e, c) {
      const { w, h } = e;
      const v = nState(c, s(e, 'tag'));
      const parts = s(e, 'states').split(';').map((p) => { const m = /^\s*(-?\d+)\s*=\s*([^:]*)(?::\s*(#[0-9a-fA-F]{3,8}))?\s*$/.exec(p); return m ? { v: Number(m[1]), text: m[2], color: m[3] } : null; }).filter(Boolean) as { v: number; text: string; color?: string }[];
      const st = v === undefined ? parts[0] : v === null ? undefined : parts.find((p) => p.v === v);
      const top = s(e, 'label') ? 15 : 0;
      return (
        <g>
          {top > 0 && <text x={2} y={11} fontSize={11} fill={C.dim}>{s(e, 'label')}</text>}
          <rect x={0} y={top} width={w} height={h - top} rx={3} fill={st?.color ?? (v === null ? '#dcc7dc' : '#e9ecef')} stroke={C.stroke} strokeWidth={1.2} />
          <text x={w / 2} y={top + (h - top) / 2 + 5} textAnchor="middle" fontSize={13} fontWeight={700} fill={st?.color && st.color !== '#c6cace' ? '#fff' : C.text}>{v === null ? '###' : st ? st.text : `state ${v}`}</text>
        </g>
      );
    },
  },
  {
    type: 'clock', label: 'Date and time', group: 'Indicators', size: [170, 30], faceplate: 'none',
    defaults: { format: 'datetime', color: C.text, size: 15 },
    fields: [{ key: 'format', label: 'Format', kind: 'select', options: ['datetime', 'time', 'date'] }, { key: 'size', label: 'Font size', kind: 'number' }, { key: 'color', label: 'Color', kind: 'color' }],
    render(e, c) {
      const d = new Date(c.now);
      const f = s(e, 'format', 'datetime');
      const txt = f === 'time' ? d.toLocaleTimeString() : f === 'date' ? d.toLocaleDateString() : d.toLocaleString();
      return <text x={e.w / 2} y={e.h / 2 + n(e, 'size', 15) * 0.35} textAnchor="middle" fontSize={n(e, 'size', 15)} fontFamily="Consolas, monospace" fill={s(e, 'color', C.text)}>{txt}</text>;
    },
  },
  {
    type: 'slider', label: 'Slider', group: 'Controls', size: [220, 44], faceplate: 'none',
    defaults: { label: 'Output', tag: '', min: 0, max: 100, unit: '%' },
    fields: [labelField, { key: 'tag', label: 'Tag', kind: 'tag', write: true }, { key: 'min', label: 'Min', kind: 'number' }, { key: 'max', label: 'Max', kind: 'number' }, { key: 'unit', label: 'Unit', kind: 'text' }],
    render(e, c) {
      const { w, h } = e;
      const v = nState(c, s(e, 'tag'));
      const min = n(e, 'min'), max = n(e, 'max', 100);
      const f = v === undefined ? 0.4 : v === null ? 0 : Math.max(0, Math.min(1, (v - min) / (max - min || 1)));
      const y = h - 12, x0 = 8, x1 = w - 8;
      return (
        <g className={c.run ? 'hmi-btn' : undefined}>
          <text x={2} y={12} fontSize={11} fill={C.dim}>{s(e, 'label')}</text>
          <text x={w - 2} y={12} textAnchor="end" fontSize={12} fontWeight={700} fontFamily="Consolas, monospace" fill={v === null ? C.bad : '#1d4f86'}>{v === undefined ? s(e, 'tag') : v === null ? '###' : `${v.toFixed(1)} ${s(e, 'unit')}`}</text>
          <rect x={0} y={y - 10} width={w} height={20} fill="transparent" />
          <line x1={x0} y1={y} x2={x1} y2={y} stroke="#9aa3ad" strokeWidth={6} strokeLinecap="round" />
          <line x1={x0} y1={y} x2={x0 + (x1 - x0) * f} y2={y} stroke="#3a6ea5" strokeWidth={6} strokeLinecap="round" />
          <circle cx={x0 + (x1 - x0) * f} cy={y} r={8} fill="#fff" stroke="#3a6ea5" strokeWidth={2} />
        </g>
      );
    },
  },
  // ------------------------------------------------ shapes
  {
    type: 'text', label: 'Text', group: 'Shapes', size: [160, 24], faceplate: 'none',
    defaults: { text: 'Text', size: 14, color: C.text, bold: false, align: 'left' },
    fields: [{ key: 'text', label: 'Text', kind: 'text' }, { key: 'size', label: 'Font size', kind: 'number' }, { key: 'color', label: 'Color', kind: 'color' }, { key: 'bold', label: 'Bold', kind: 'bool' }, { key: 'align', label: 'Align', kind: 'select', options: ['left', 'center', 'right'] }],
    render(e) {
      const al = s(e, 'align', 'left');
      const x = al === 'center' ? e.w / 2 : al === 'right' ? e.w : 0;
      const sz = n(e, 'size', 14);
      return <text x={x} y={e.h / 2 + sz * 0.35} textAnchor={al === 'center' ? 'middle' : al === 'right' ? 'end' : 'start'} fontSize={sz} fill={s(e, 'color', C.text)} fontWeight={b(e, 'bold') ? 700 : 400}>{s(e, 'text')}</text>;
    },
  },
  {
    type: 'panel', label: 'Group box', group: 'Shapes', size: [300, 200], faceplate: 'none',
    defaults: { title: 'GROUP', fill: '#c9cdd2' },
    fields: [{ key: 'title', label: 'Title', kind: 'text' }, { key: 'fill', label: 'Fill', kind: 'color' }],
    render(e) {
      return (
        <g>
          <rect x={0} y={0} width={e.w} height={e.h} rx={3} fill={s(e, 'fill', '#c9cdd2')} stroke="#8d959e" strokeWidth={1} />
          <rect x={0} y={0} width={e.w} height={24} rx={3} fill="#39424c" />
          <text x={10} y={16} fontSize={12} fontWeight={700} fill="#fff" letterSpacing={0.5}>{s(e, 'title')}</text>
        </g>
      );
    },
  },
  {
    type: 'rect', label: 'Rectangle', group: 'Shapes', size: [120, 80], faceplate: 'none',
    defaults: { fill: '#e9ecef', stroke: C.stroke, strokeWidth: 1.5, radius: 0, tag: '', onFill: C.on },
    fields: [{ key: 'fill', label: 'Fill', kind: 'color' }, { key: 'stroke', label: 'Line', kind: 'color' }, { key: 'strokeWidth', label: 'Line width', kind: 'number' }, { key: 'radius', label: 'Corner', kind: 'number' }, { key: 'tag', label: 'Color by', kind: 'tag', hint: 'BOOL: on fill when TRUE' }, { key: 'onFill', label: 'On fill', kind: 'color' }],
    render(e, c) {
      const on = bState(c, s(e, 'tag'));
      return <rect x={0} y={0} width={e.w} height={e.h} rx={n(e, 'radius')} fill={on ? s(e, 'onFill', C.on) : s(e, 'fill', '#e9ecef')} stroke={s(e, 'stroke', C.stroke)} strokeWidth={n(e, 'strokeWidth', 1.5)} />;
    },
  },
  {
    type: 'ellipse', label: 'Ellipse', group: 'Shapes', size: [80, 80], faceplate: 'none',
    defaults: { fill: '#e9ecef', stroke: C.stroke, strokeWidth: 1.5, tag: '', onFill: C.on },
    fields: [{ key: 'fill', label: 'Fill', kind: 'color' }, { key: 'stroke', label: 'Line', kind: 'color' }, { key: 'strokeWidth', label: 'Line width', kind: 'number' }, { key: 'tag', label: 'Color by', kind: 'tag' }, { key: 'onFill', label: 'On fill', kind: 'color' }],
    render(e, c) {
      const on = bState(c, s(e, 'tag'));
      return <ellipse cx={e.w / 2} cy={e.h / 2} rx={e.w / 2} ry={e.h / 2} fill={on ? s(e, 'onFill', C.on) : s(e, 'fill', '#e9ecef')} stroke={s(e, 'stroke', C.stroke)} strokeWidth={n(e, 'strokeWidth', 1.5)} />;
    },
  },
  {
    type: 'line', label: 'Line', group: 'Shapes', size: [120, 0], faceplate: 'none', poly: true,
    defaults: { color: C.stroke, width: 2, dashed: false },
    fields: [{ key: 'color', label: 'Color', kind: 'color' }, { key: 'width', label: 'Width', kind: 'number' }, { key: 'dashed', label: 'Dashed', kind: 'bool' }],
    render(e) {
      return <polyline points={(e.points ?? []).map((p) => p.join(',')).join(' ')} fill="none" stroke={s(e, 'color', C.stroke)} strokeWidth={n(e, 'width', 2)} strokeDasharray={b(e, 'dashed') ? '6 4' : undefined} />;
    },
  },
];

SYMBOLS.unshift(...OBJECT_SYMBOLS);
export const SYMBOL = new Map(SYMBOLS.map((d) => [d.type, d]));

/** Tag names an element is bound to, with the property they are bound through. */
export function bindings(e: Element): { key: string; tag: string; write: boolean }[] {
  const def = SYMBOL.get(e.type);
  if (!def) return [];
  if (def.objType) return objectBindings(e, def.objType);
  return def.fields.filter((f) => f.kind === 'tag' && s(e, f.key)).map((f) => ({ key: f.key, tag: s(e, f.key), write: !!f.write }));
}

// ---------------------------------------------------------------- trend chart
export const PEN_COLORS = ['#1d63b8', '#d35400', '#2e9e44', '#8e44ad', '#c0392b', '#16a085', '#7f8c8d', '#b7950b'];

/** Reduce a long series to about `n` buckets keeping each bucket's first, min, max and last point. */
function decimate(pts: [number, number][], t0: number, t1: number, n: number): [number, number][] {
  if (pts.length <= n * 4) return pts;
  const out: [number, number][] = [];
  const bw = (t1 - t0) / n;
  let i = 0;
  while (i < pts.length) {
    const b = Math.floor((pts[i][0] - t0) / bw);
    let j = i, mn = i, mx = i;
    while (j + 1 < pts.length && Math.floor((pts[j + 1][0] - t0) / bw) === b) { j++; if (pts[j][1] < pts[mn][1]) mn = j; if (pts[j][1] > pts[mx][1]) mx = j; }
    for (const k of [...new Set([i, Math.min(mn, mx), Math.max(mn, mx), j])]) out.push(pts[k]);
    i = j + 1;
  }
  return out;
}

export function TrendChart({ w, h, title, tags, span, min, max, c, end, cursor, data }: { w: number; h: number; title?: string; tags: string[]; span: number; min?: string; max?: string; c: RenderCtx; end?: number; cursor?: number; data?: Map<string, { t: number[]; v: number[] }> }) {
  const padL = 46, padR = 10, padT = title ? 22 : 8, padB = 22;
  const pw = w - padL - padR, ph = h - padT - padB;
  const tEnd = end ?? c.now, t0 = tEnd - span * 1000;
  const series = tags.map((t) => {
    const hist = data ? data.get(t.toUpperCase()) : c.run ? c.eng.history.get(t.toUpperCase()) : undefined;
    const pts: [number, number][] = [];
    if (hist) {
      let i = hist.t.length - 1;
      while (i > 0 && hist.t[i] > tEnd) i--;
      let j = i;
      while (j > 0 && hist.t[j - 1] >= t0) j--;
      if (j > 0) j--;
      for (let k = j; k <= i; k++) pts.push([hist.t[k], hist.v[k]]);
      if (data && pts.length && hist.t[i] <= tEnd && tEnd <= Date.now() && c.eng.get(t).q === 'good') pts.push([tEnd, pts[pts.length - 1][1]]);   // hold the last value to the right edge
    }
    return { tag: t, pts: decimate(pts, t0, tEnd, Math.max(50, Math.round(w / 2))) };
  });
  let lo = min !== undefined && min !== '' ? Number(min) : Infinity, hi = max !== undefined && max !== '' ? Number(max) : -Infinity;
  const auto = { lo: lo === Infinity, hi: hi === -Infinity };
  if (auto.lo || auto.hi) {
    for (const s2 of series) for (const [, v] of s2.pts) { if (auto.lo) lo = Math.min(lo, v); if (auto.hi) hi = Math.max(hi, v); }
    if (!isFinite(lo)) lo = 0;
    if (!isFinite(hi)) hi = 1;
    if (hi - lo < 1e-9) { hi += 1; lo -= auto.lo ? 1 : 0; }
    const pad = (hi - lo) * 0.08;
    if (auto.hi) hi += pad;
    if (auto.lo) lo -= pad;
  }
  const X = (t: number) => padL + ((t - t0) / (span * 1000)) * pw;
  const Y = (v: number) => padT + ph - ((v - lo) / (hi - lo || 1)) * ph;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const fmt = (v: number) => (Math.abs(hi - lo) < 10 ? v.toFixed(1) : v.toFixed(0));
  return (
    <g>
      <rect x={0} y={0} width={w} height={h} fill="#f5f6f7" stroke={C.stroke} strokeWidth={1} />
      {title && <text x={8} y={15} fontSize={12} fontWeight={700} fill={C.text}>{title}</text>}
      {title && series.map((s2, i) => {
        const v = c.run ? c.eng.get(s2.tag).v : undefined;
        return <text key={s2.tag} x={w - 8 - (series.length - 1 - i) * 130} y={15} textAnchor="end" fontSize={11} fill={PEN_COLORS[i]} fontWeight={600}>{s2.tag}{v !== undefined ? ` ${fmtValue(c.eng.tag(s2.tag), v)}` : ''}</text>;
      })}
      <rect x={padL} y={padT} width={pw} height={ph} fill="#fff" stroke="#9aa3ad" strokeWidth={1} />
      {ticks.map((f) => <g key={f}>
        <line x1={padL} x2={padL + pw} y1={padT + ph * f} y2={padT + ph * f} stroke="#e1e4e8" />
        <text x={padL - 4} y={padT + ph * f + 4} textAnchor="end" fontSize={10} fill={C.dim}>{fmt(hi - (hi - lo) * f)}</text>
        <line y1={padT} y2={padT + ph} x1={padL + pw * f} x2={padL + pw * f} stroke="#e1e4e8" />
        {(pw > 420 || f === 0 || f === 0.5 || f === 1) && <text y={h - 6} x={padL + pw * f} textAnchor={f === 0 ? 'start' : f === 1 ? 'end' : 'middle'} fontSize={10} fill={C.dim}>{f === 1 && !end ? 'now' : span > 86400 ? new Date(t0 + span * 1000 * f).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : new Date(t0 + span * 1000 * f).toLocaleTimeString()}</text>}
      </g>)}
      <svg x={padL} y={padT} width={pw} height={ph} overflow="hidden">
        {series.map((s2, i) => s2.pts.length > 1 && (
          <polyline key={s2.tag} transform={`translate(${-padL},${-padT})`} fill="none" stroke={PEN_COLORS[i]} strokeWidth={1.8}
            points={s2.pts.map(([t, v], k) => { const prev = s2.pts[k - 1]; return (prev && c.eng.tag(s2.tag)?.type === 'BOOL' ? `${X(t)},${Y(prev[1])} ` : '') + `${X(t)},${Y(v)}`; }).join(' ')} />
        ))}
      </svg>
      {!c.run && <text x={padL + pw / 2} y={padT + ph / 2} textAnchor="middle" fontSize={12} fill={C.dim}>{tags.join(', ') || 'no pens'}</text>}
      {cursor !== undefined && cursor >= t0 && cursor <= tEnd && <line x1={X(cursor)} x2={X(cursor)} y1={padT} y2={padT + ph} stroke="#222" strokeDasharray="3 3" />}
    </g>
  );
}

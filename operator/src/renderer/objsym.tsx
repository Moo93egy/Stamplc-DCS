// Process object symbols: one symbol per object type of the engineering library (DCS_MOTOR, DCS_VALVE,
// DCS_AI, DCS_PID, DCS_ILOCK, DCS_TOTAL). The symbol is bound to an object by name and reads the object's
// interface members (OBJ.STATE, OBJ.PV ...), so the engineer drops it and picks the object, nothing else.
import type { Element } from '../core/model';
import { PRIORITY_COLOR } from '../core/model';
import { fmtValue } from '../core/engine';
import { objectType } from '../plc/objects';
import { C, type RenderCtx, type SymbolDef } from './symbols';

const s = (e: Element, k: string, d = '') => (e.p[k] as string | undefined) ?? d;

/** Member value helpers. undefined in edit mode, null when the value is bad. */
export function mv(c: RenderCtx, obj: string, member: string): number | null | undefined {
  if (!c.run || !obj) return undefined;
  const l = c.eng.get(`${obj}.${member}`);
  if (l.q !== 'good' || l.v === undefined) return null;
  return typeof l.v === 'boolean' ? (l.v ? 1 : 0) : l.v;
}
export const mb = (c: RenderCtx, obj: string, member: string) => { const v = mv(c, obj, member); return v === undefined || v === null ? v : v !== 0; };
export function mtext(c: RenderCtx, obj: string, member: string, decimals?: number) {
  if (!c.run) return member;
  const name = `${obj}.${member}`;
  const l = c.eng.get(name);
  if (l.q !== 'good') return '###';
  return fmtValue(c.eng.tag(name), l.v, decimals);
}

export const STATE_TEXT: Record<string, string[]> = {
  DCS_MOTOR: ['STOPPED', 'RUNNING', 'FAILED', 'INTERLOCKED'],
  DCS_VALVE: ['CLOSED', 'OPEN', 'FAILED', 'INTERLOCKED', 'MOVING'],
};

function ModeBadge({ c, obj, x, y }: { c: RenderCtx; obj: string; x: number; y: number }) {
  const man = mb(c, obj, 'MAN');
  if (man === undefined || man === null) return null;
  return (
    <g transform={`translate(${x},${y})`}>
      <rect width={14} height={14} rx={2} fill={man ? '#fff3c4' : '#e4ecf6'} stroke={C.stroke} strokeWidth={1} />
      <text x={7} y={11} textAnchor="middle" fontSize={10} fontWeight={700} fill={C.text}>{man ? 'M' : 'A'}</text>
    </g>
  );
}

function Bad({ w, h }: { w: number; h: number }) {
  return <g><rect x={1} y={1} width={w - 2} height={h - 2} fill="none" stroke={C.bad} strokeWidth={2} strokeDasharray="4 3" /><text x={w - 4} y={12} textAnchor="end" fontSize={11} fill={C.bad} fontWeight={700}>?</text></g>;
}

function Name({ e, w, y }: { e: Element; w: number; y: number }) {
  const t = s(e, 'label') || s(e, 'obj');
  return t ? <text x={w / 2} y={y} textAnchor="middle" fontSize={12} fill={C.text} fontWeight={600}>{t}</text> : null;
}

/** Fill of a motor or valve from STATE (0 off, 1 on, 2 failed, 3 interlocked, 4 moving). */
function stateFill(c: RenderCtx, obj: string): { fill: string; ring?: string; bad: boolean } {
  const st = mv(c, obj, 'STATE');
  if (st === undefined) return { fill: '#e3e6e9', bad: false };
  if (st === null) return { fill: C.off, bad: true };
  if (st === 2) return { fill: c.blink ? C.fault : '#f2b8b8', bad: false };
  if (st === 3) return { fill: mb(c, obj, 'OUT') || mb(c, obj, 'RUN') || mb(c, obj, 'OPENED') ? C.on : C.off, ring: C.warn, bad: false };
  if (st === 4) return { fill: c.blink ? C.on : C.off, bad: false };
  return { fill: st === 1 ? C.on : C.off, bad: false };
}

const objField = (objType: string) => ({ key: 'obj', label: 'Object', kind: 'object' as const, objType });
const labelField = { key: 'label', label: 'Label (empty: object name)', kind: 'text' as const };

export const OBJECT_SYMBOLS: SymbolDef[] = [
  {
    type: 'obj_motor', label: 'Motor / pump object', group: 'Objects', size: [70, 70], faceplate: 'object', objType: 'DCS_MOTOR',
    defaults: { obj: '', label: '', shape: 'pump' },
    fields: [objField('DCS_MOTOR'), labelField, { key: 'shape', label: 'Shape', kind: 'select', options: ['pump', 'motor', 'fan'] }],
    render(e, c) {
      const { w, h } = e;
      const obj = s(e, 'obj');
      const { fill, ring, bad } = stateFill(c, obj);
      const r = Math.min(w, h) / 2 - 3;
      const cx = w / 2, cy = h / 2;
      const shape = s(e, 'shape', 'pump');
      return (
        <g>
          {ring && <circle cx={cx} cy={cy} r={r + 3} fill="none" stroke={ring} strokeWidth={4} />}
          {shape === 'pump' && <rect x={cx} y={cy - r} width={r} height={r * 0.45} fill={fill} stroke={C.stroke} strokeWidth={2} />}
          <circle cx={cx} cy={cy} r={r} fill={fill} stroke={C.stroke} strokeWidth={2} />
          {shape === 'pump' && <path d={`M${cx - r * 0.45},${cy - r * 0.6} L${cx + r * 0.65},${cy} L${cx - r * 0.45},${cy + r * 0.6} Z`} fill="none" stroke={C.stroke} strokeWidth={2} />}
          {shape === 'motor' && <text x={cx} y={cy + r * 0.35} textAnchor="middle" fontSize={r * 1.05} fontWeight={700} fill={C.stroke}>M</text>}
          {shape === 'fan' && [0, 120, 240].map((a) => <path key={a} transform={`rotate(${a} ${cx} ${cy})`} d={`M${cx},${cy} C${cx + r * 0.2},${cy - r * 0.9} ${cx + r * 0.7},${cy - r * 0.6} ${cx},${cy}`} fill={C.stroke} />)}
          <ModeBadge c={c} obj={obj} x={w - 12} y={-4} />
          {bad && <Bad w={w} h={h} />}
          <Name e={e} w={w} y={h + 14} />
        </g>
      );
    },
  },
  {
    type: 'obj_valve', label: 'Valve object', group: 'Objects', size: [60, 50], faceplate: 'object', objType: 'DCS_VALVE',
    defaults: { obj: '', label: '' },
    fields: [objField('DCS_VALVE'), labelField],
    render(e, c) {
      const { w, h } = e;
      const obj = s(e, 'obj');
      const { fill, ring, bad } = stateFill(c, obj);
      const vy = h * 0.6;
      return (
        <g>
          <line x1={w / 2} y1={vy} x2={w / 2} y2={h * 0.12} stroke={C.stroke} strokeWidth={2} />
          <rect x={w / 2 - 9} y={0} width={18} height={h * 0.14} fill={C.panel} stroke={C.stroke} strokeWidth={1.5} />
          <path d={`M2,${vy - h * 0.3} L${w - 2},${vy + h * 0.3} L${w - 2},${vy - h * 0.3} L2,${vy + h * 0.3} Z`} fill={fill} stroke={ring ?? C.stroke} strokeWidth={ring ? 4 : 2} strokeLinejoin="round" />
          <ModeBadge c={c} obj={obj} x={w - 10} y={-6} />
          {bad && <Bad w={w} h={h} />}
          <Name e={e} w={w} y={h + 14} />
        </g>
      );
    },
  },
  {
    type: 'obj_ai', label: 'Measurement object', group: 'Objects', size: [150, 52], faceplate: 'object', objType: 'DCS_AI',
    defaults: { obj: '', label: '', decimals: '' },
    fields: [objField('DCS_AI'), labelField, { key: 'decimals', label: 'Decimals', kind: 'number' }],
    render(e, c) {
      const { w, h } = e;
      const obj = s(e, 'obj');
      const d = e.p.decimals === '' || e.p.decimals === undefined ? undefined : Number(e.p.decimals);
      const hh = mb(c, obj, 'HH') || mb(c, obj, 'LL'), hi = mb(c, obj, 'H') || mb(c, obj, 'L');
      const bad = mb(c, obj, 'BAD') || mv(c, obj, 'PV') === null;
      const sim = mb(c, obj, 'SIM');
      const border = bad ? C.bad : hh ? PRIORITY_COLOR[1] : hi ? PRIORITY_COLOR[3] : C.stroke;
      const unit = c.eng.project?.objects?.find((o) => o.name.toUpperCase() === obj.toUpperCase())?.unit ?? '';
      return (
        <g>
          <rect width={w} height={h} rx={3} fill={C.field} stroke={border} strokeWidth={hh || hi || bad ? 3 : 1.5} />
          <text x={6} y={14} fontSize={11} fill={C.dim} fontWeight={600}>{s(e, 'label') || obj}</text>
          <text x={w - 6} y={h - 10} textAnchor="end" fontSize={20} fontFamily="monospace" fontWeight={700} fill={bad ? C.bad : C.text}>{c.run ? mtext(c, obj, 'PV', d) : '0.0'}</text>
          <text x={6} y={h - 10} fontSize={11} fill={C.dim}>{unit}</text>
          {sim && <g transform={`translate(${w - 18},3)`}><rect width={14} height={13} rx={2} fill="#c9a6ff" /><text x={7} y={10.5} textAnchor="middle" fontSize={9} fontWeight={700}>S</text></g>}
          {c.run && (hh || hi) && <text x={w - 6} y={14} textAnchor="end" fontSize={10} fontWeight={700} fill={border}>{['HH', 'H', 'L', 'LL'].filter((k) => mb(c, obj, k)).join(' ')}</text>}
        </g>
      );
    },
  },
  {
    type: 'obj_pid', label: 'PID controller object', group: 'Objects', size: [170, 78], faceplate: 'object', objType: 'DCS_PID',
    defaults: { obj: '', label: '' },
    fields: [objField('DCS_PID'), labelField],
    render(e, c) {
      const { w, h } = e;
      const obj = s(e, 'obj');
      const man = mb(c, obj, 'MAN');
      const dev = mb(c, obj, 'DEV');
      const bad = mv(c, obj, 'PV') === null;
      const row = (y: number, k: string, m: string) => (
        <g><text x={8} y={y} fontSize={11} fill={C.dim}>{k}</text><text x={w - 8} y={y} textAnchor="end" fontSize={13} fontFamily="monospace" fontWeight={700} fill={C.text}>{c.run ? mtext(c, obj, m) : '0.0'}</text></g>
      );
      return (
        <g>
          <rect width={w} height={h} rx={3} fill={C.field} stroke={dev ? PRIORITY_COLOR[3] : C.stroke} strokeWidth={dev ? 3 : 1.5} />
          <text x={8} y={14} fontSize={11} fontWeight={700} fill={C.text}>{s(e, 'label') || obj}</text>
          <text x={w - 8} y={14} textAnchor="end" fontSize={11} fontWeight={700} fill={man ? '#9a6b00' : '#1d63b8'}>{man === undefined || man === null ? 'PID' : man ? 'MAN' : 'AUTO'}</text>
          {row(32, 'PV', 'PV')}{row(50, 'SP', 'SP')}{row(68, 'OUT %', 'OUT')}
          {bad && <Bad w={w} h={h} />}
        </g>
      );
    },
  },
  {
    type: 'obj_ilock', label: 'Interlock object', group: 'Objects', size: [150, 40], faceplate: 'object', objType: 'DCS_ILOCK',
    defaults: { obj: '', label: '' },
    fields: [objField('DCS_ILOCK'), labelField],
    render(e, c) {
      const { w, h } = e;
      const obj = s(e, 'obj');
      const trip = mb(c, obj, 'TRIP');
      const byp = mb(c, obj, 'BYP_ACT');
      const bad = trip === null;
      return (
        <g>
          <rect width={w} height={h} rx={3} fill={trip ? (c.blink ? '#f2b8b8' : '#fbe1e1') : C.field} stroke={trip ? C.fault : C.stroke} strokeWidth={trip ? 3 : 1.5} />
          <text x={8} y={16} fontSize={11} fontWeight={700} fill={C.text}>{s(e, 'label') || obj}</text>
          <text x={8} y={h - 7} fontSize={12} fontWeight={700} fill={trip ? C.fault : C.on}>{trip === undefined ? 'INTERLOCK' : trip === null ? '###' : trip ? `TRIP (${mtext(c, obj, 'FIRST_OUT')})` : 'HEALTHY'}</text>
          {byp && <g transform={`translate(${w - 34},4)`}><rect width={30} height={14} rx={2} fill={C.warn} /><text x={15} y={11} textAnchor="middle" fontSize={9} fontWeight={700}>BYP</text></g>}
          {bad && <Bad w={w} h={h} />}
        </g>
      );
    },
  },
  {
    type: 'obj_total', label: 'Totalizer object', group: 'Objects', size: [160, 46], faceplate: 'object', objType: 'DCS_TOTAL',
    defaults: { obj: '', label: '' },
    fields: [objField('DCS_TOTAL'), labelField],
    render(e, c) {
      const { w, h } = e;
      const obj = s(e, 'obj');
      const unit = c.eng.project?.objects?.find((o) => o.name.toUpperCase() === obj.toUpperCase())?.unit ?? '';
      return (
        <g>
          <rect width={w} height={h} rx={3} fill={C.field} stroke={C.stroke} strokeWidth={1.5} />
          <text x={6} y={14} fontSize={11} fill={C.dim} fontWeight={600}>Σ {s(e, 'label') || obj}</text>
          <text x={w - 6} y={h - 9} textAnchor="end" fontSize={17} fontFamily="monospace" fontWeight={700} fill={C.text}>{c.run ? mtext(c, obj, 'TOTAL', 1) : '0.0'}</text>
          <text x={6} y={h - 9} fontSize={11} fill={C.dim}>{unit}</text>
          {mb(c, obj, 'DONE') && <text x={w - 6} y={14} textAnchor="end" fontSize={10} fontWeight={700} fill={C.on}>DONE</text>}
        </g>
      );
    },
  },
];

/** Tags an object symbol reads: every non-command member of its object. */
export function objectBindings(e: Element, objTypeName: string): { key: string; tag: string; write: boolean }[] {
  const obj = s(e, 'obj');
  const t = objectType(objTypeName);
  if (!obj || !t) return [];
  return t.members.filter((m) => m.access !== 'cmd').map((m) => ({ key: m.name, tag: `${obj}.${m.name}`, write: m.access !== 'r' }));
}

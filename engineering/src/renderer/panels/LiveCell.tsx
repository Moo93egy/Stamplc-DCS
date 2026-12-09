import { useState } from 'react';
import type { DebugVar } from '../../core/compiler';
import { decodeVar, formatValue, parseValue, Target } from '../target';

/** Online value of one variable: click a BOOL to toggle, double-click to write, F to force, U to unforce. */
export function LiveCell({ v, ram, target, forced, onError }: { v?: DebugVar; ram: Uint8Array | null; target: Target | null; forced: Set<number>; onError: (msg: string) => void }) {
  const [edit, setEdit] = useState<string | null>(null);
  if (!v || !ram || !target) return <td className="val muted">{v ? '' : ''}</td>;
  const val = decodeVar(ram, v);
  const isForced = forced.has(v.addr);
  const act = (fn: () => Promise<void>) => fn().catch((e) => onError((e as Error).message));
  return (
    <td className={`val live ${isForced ? 'forced' : ''}`} onDoubleClick={() => v.type !== 'BOOL' && setEdit(formatValue(v.type, val))}>
      {edit !== null ? (
        <input autoFocus value={edit} onChange={(e) => setEdit(e.target.value)} onBlur={() => setEdit(null)}
          onKeyDown={(e) => { if (e.key === 'Enter') { act(() => target.write(v, parseValue(v.type, edit))); setEdit(null); } if (e.key === 'Escape') setEdit(null); }} />
      ) : v.type === 'BOOL' ? (
        <span className={`bool ${val ? 'true' : ''}`} title="Click to toggle" onClick={() => act(() => target.write(v, !val))}>{formatValue(v.type, val)}</span>
      ) : <span title="Double-click to write">{formatValue(v.type, val)}</span>}
      <span className="force-btns">
        <button className="tiny" title={isForced ? 'Force (change value)' : 'Force: hold this value every cycle'} onClick={() => act(() => target.force(v, v.type === 'BOOL' ? !val : val))}>F</button>
        {isForced && <button className="tiny" title="Remove force" onClick={() => act(() => target.unforce(v))}>U</button>}
      </span>
    </td>
  );
}

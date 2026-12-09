// Context menu and the object/tag details window.
import { useEffect, useState } from 'react';
import type { Element, HmiProject } from '../core/model';
import { PRIORITY_COLOR } from '../core/model';
import { TABLE_LABEL } from '../core/modbus';
import { fmtValue, type Engine } from '../core/engine';
import { SYMBOL, bindings } from './symbols';

export interface MenuItem { label?: string; onClick?: () => void; disabled?: boolean; sep?: boolean; sub?: MenuItem[]; key?: string; danger?: boolean }
export interface MenuState { x: number; y: number; title?: string; items: MenuItem[] }

export function ContextMenu({ m, onClose }: { m: MenuState; onClose(): void }) {
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    const close = () => onClose();
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('blur', close); window.removeEventListener('keydown', key); };
  }, [onClose]);
  const x = Math.min(m.x, window.innerWidth - 250), y = Math.min(m.y, window.innerHeight - 30 - m.items.length * 26);
  const list = (items: MenuItem[], sub = false, rowY = 0) => (
    <div className={`ctx ${sub ? 'sub' : ''}`} onMouseDown={(e) => e.stopPropagation()}
      style={sub ? { top: Math.min(-4, window.innerHeight - 12 - rowY - items.length * 24), ...(x + 460 > window.innerWidth ? { left: 'auto', right: '100%' } : {}) } : undefined}>
      {!sub && m.title && <div className="ctx-title">{m.title}</div>}
      {items.map((it, i) => it.sep ? <div key={i} className="ctx-sep" /> : (
        <div key={i} className={`ctx-item ${it.disabled ? 'dis' : ''} ${it.danger ? 'danger' : ''}`} onMouseEnter={() => !sub && setOpen(it.sub ? i : null)}
          onClick={() => { if (it.disabled || it.sub) return; onClose(); it.onClick?.(); }}>
          <span>{it.label}</span>{it.key && <span className="ctx-key">{it.key}</span>}{it.sub && <span className="ctx-key">▸</span>}
          {it.sub && open === i && list(it.sub, true, Math.max(4, y) + 30 + i * 25)}
        </div>
      ))}
    </div>
  );
  return <div className="ctx-host" style={{ left: x, top: Math.max(4, y) }}>{list(m.items)}</div>;
}

/** Window with every tag an object is bound to: register, live value, quality, alarms. */
export function ObjectInfo({ e, project, eng, onClose, onTrend, onAlarmCfg }: { e: Element; project: HmiProject; eng: Engine; onClose(): void; onTrend(tags: string[]): void; onAlarmCfg(tag: string): void }) {
  const def = SYMBOL.get(e.type);
  const bs = bindings(e);
  const title = String(e.p.label || e.p.title || e.p.text || def?.label || e.type);
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <div className="modal wide" onMouseDown={(x) => x.stopPropagation()}>
        <h3>{title} <span className="dim">{def?.label}</span></h3>
        {!bs.length && <p className="hint">This object is not bound to any tag.</p>}
        {bs.length > 0 && <table className="grid small"><thead><tr><th>Property</th><th>Tag</th><th>Type</th><th>Register</th><th>Access</th><th>Value</th><th>Quality</th><th>Alarms</th><th></th></tr></thead><tbody>
          {bs.map((b) => {
            const t = project.tags.find((x) => x.name.toUpperCase() === b.tag.toUpperCase());
            const l = eng.get(b.tag);
            const al = project.alarms.filter((a) => a.tag.toUpperCase() === b.tag.toUpperCase());
            const act = eng.alarmsOf([b.tag]);
            const field = def?.fields.find((f) => f.key === b.key);
            return (
              <tr key={b.key}>
                <td>{field?.label ?? b.key}</td>
                <td className="mono"><b>{b.tag}</b>{t?.comment ? <div className="dim">{t.comment}</div> : null}</td>
                <td>{t?.type ?? <span className="red">missing</span>}</td>
                <td className="mono">{t?.table ? `${TABLE_LABEL[t.table]} ${t.reg}` : <span className="red">none</span>}</td>
                <td>{t?.writable ? 'read/write' : 'read'}{b.write && !t?.writable ? <span className="red"> (needs write)</span> : ''}</td>
                <td className="mono r">{l.q === 'good' ? `${fmtValue(t, l.v)}${t?.unit ? ' ' + t.unit : ''}` : '###'}</td>
                <td className={l.q === 'bad' ? 'red' : ''} title={l.err}>{l.q}{l.err ? `: ${l.err}` : ''}</td>
                <td>{al.length ? <span>{al.length} defined{act.length ? <> · <b style={{ color: PRIORITY_COLOR[Math.min(...act.map((a) => a.def.priority))] }}>{act.filter((a) => a.active).length} active</b></> : ''}</span> : <span className="dim">none</span>}</td>
                <td><button onClick={() => onTrend([b.tag])}>Trend</button> <button onClick={() => onAlarmCfg(b.tag)}>Alarms…</button></td>
              </tr>
            );
          })}
        </tbody></table>}
        <div className="modal-btns"><button className="primary" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

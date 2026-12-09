import { useMemo, useState } from 'react';
import { renameGlobal, summarize } from '../../core/xref';
import { isIdent } from '../../core/tags';
import { normAddr } from '../../core/tags';
import { decodeVar, formatValue } from '../target';
import type { PanelCtx } from './ctx';

type Scope = 'global' | 'local' | 'all';

/** Cross reference: every variable with its reads, writes and calls in all programs; click a use to open it. */
export function XrefView(ctx: PanelCtx & { selected: string | null; setSelected: (k: string | null) => void }) {
  const { project, xref, openPou, selected, setSelected, varByPath, ram, target } = ctx;
  const [text, setText] = useState('');
  const [scope, setScope] = useState<Scope>('global');
  const [onlyIssues, setOnlyIssues] = useState(false);
  const tagByName = useMemo(() => new Map((project.tags ?? []).map((t) => [t.name.toUpperCase(), t])), [project.tags]);
  const entries = useMemo(() => [...xref.values()].filter((e) => {
    if (scope === 'global' && e.scope !== 'Global') return false;
    if (scope === 'local' && e.scope === 'Global') return false;
    if (text && !`${e.scope}.${e.name}`.toLowerCase().includes(text.toLowerCase())) return false;
    if (onlyIssues) { const s = summarize(e); return e.uses.length === 0 || s.writerPous.length > 1 || (s.writes === 0 && !normAddr(tagByName.get(e.key)?.io).startsWith('%I') && e.scope === 'Global'); }
    return true;
  }).sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'Global' ? -1 : b.scope === 'Global' ? 1 : a.scope.localeCompare(b.scope))), [xref, scope, text, onlyIssues, tagByName]);
  const cur = selected ? xref.get(selected) : undefined;
  const curTag = cur && cur.scope === 'Global' ? tagByName.get(cur.key) : undefined;
  const curVar = cur ? varByPath.get(cur.key) : undefined;

  return (
    <div className="editor-pane xref">
      <div className="pane-title">Cross references <small>Where each variable is read (R), written (W) or called (C). Variables written in more than one program, or never used, are flagged.</small></div>
      <div className="xref-split">
        <div className="xref-list">
          <div className="toolbar small">
            <input placeholder="Find variable" value={text} onChange={(e) => setText(e.target.value)} style={{ flex: 1 }} />
            <select value={scope} onChange={(e) => setScope(e.target.value as Scope)}><option value="global">Global</option><option value="local">Local</option><option value="all">All</option></select>
            <label className="inline"><input type="checkbox" checked={onlyIssues} onChange={(e) => setOnlyIssues(e.target.checked)} /> Issues</label>
          </div>
          <table className="grid compact">
            <thead><tr><th>Variable</th><th>Scope</th><th>R</th><th>W</th><th>C</th><th>Programs</th></tr></thead>
            <tbody>
              {entries.map((e) => {
                const s = summarize(e);
                const issue = e.uses.length === 0 ? 'unused' : s.writerPous.length > 1 ? `written in ${s.writerPous.length} programs` : '';
                return (
                  <tr key={e.key} className={`${selected === e.key ? 'sel' : ''} ${issue ? 'warnrow' : ''}`} onClick={() => setSelected(e.key)} title={issue}>
                    <td><b>{e.name}</b>{issue && <span className="flag"> ⚠</span>}</td><td className="muted">{e.scope}</td>
                    <td>{s.reads || ''}</td><td>{s.writes || ''}</td><td>{s.calls || ''}</td><td className="muted">{s.pous.join(', ')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="xref-detail">
          {!cur ? <div className="empty">Select a variable to see where it is used.</div> : (
            <>
              <div className="xref-head">
                <b>{cur.name}</b> <span className="muted">{cur.scope === 'Global' ? 'global variable' : `local in ${cur.scope}`}</span>
                {curTag && <span className="muted"> · {curTag.type}{curTag.io ? ` AT ${curTag.io}` : ''}{curTag.modbus ? ` · Modbus ${curTag.modbus}` : ''}</span>}
                {curVar && ram && target && <span className="live-pill">{formatValue(curVar.type, decodeVar(ram, curVar))}</span>}
                {cur.scope === 'Global' && <button className="tiny" style={{ marginLeft: 10 }} title="Rename in the variable list, communication settings and every program" onClick={() => {
                  const n = prompt(`Rename ${cur.name} everywhere to`, cur.name);
                  if (!n || n === cur.name) return;
                  if (!isIdent(n)) { ctx.log('error', `"${n}" is not a valid name`); return; }
                  if (xref.has(n.toUpperCase())) { ctx.log('error', `${n} already exists`); return; }
                  ctx.update((p) => renameGlobal(p, cur.name, n));
                  setSelected(n.toUpperCase());
                  ctx.log('info', `Renamed ${cur.name} to ${n} in ${summarize(cur).pous.length} program unit(s).`);
                }}>Rename everywhere…</button>}
                {curTag?.comment && <div className="muted">{curTag.comment}</div>}
              </div>
              <table className="grid compact">
                <thead><tr><th>Access</th><th>Program unit</th><th>Language</th><th>Where</th></tr></thead>
                <tbody>
                  {cur.uses.map((u, i) => (
                    <tr key={i} className="clickable" onClick={() => openPou(u.pouId, u.line)}>
                      <td><span className={`acc ${u.access}`}>{u.access === 'read' ? 'R' : u.access === 'write' ? 'W' : 'C'}</span></td>
                      <td>{u.pou}</td><td><span className={`lang-badge ${u.lang}`}>{u.lang}</span></td><td>{u.where}</td>
                    </tr>
                  ))}
                  {!cur.uses.length && <tr><td colSpan={4} className="muted">Not used in any program.</td></tr>}
                </tbody>
              </table>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

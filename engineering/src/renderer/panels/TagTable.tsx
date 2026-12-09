import { useMemo, useState } from 'react';
import { autoAssignModbus, checkTags, ELEMENTARY, IO_CHANNELS, normAddr, Tag } from '../../core/tags';
import { summarize } from '../../core/xref';
import { StEditor } from '../editors/StEditor';
import { LiveCell } from './LiveCell';
import { mergeTagsCsv, tagsToCsv } from '../../core/csv';
import { exportText, pickTextFile } from '../host';
import type { PanelCtx } from './ctx';

type Filter = 'all' | 'io' | 'modbus' | 'unused' | 'problems';
type SortKey = 'row' | 'name' | 'type' | 'io' | 'modbus' | 'used';

/** Global variable list: one row per tag with type, I/O address, retain, Modbus register and live value. */
export function TagTable(ctx: PanelCtx) {
  const { project, update, xref, ram, target, forced, varByPath, log, openXref, build } = ctx;
  const tags = project.tags ?? [];
  const [filter, setFilter] = useState<Filter>('all');
  const [text, setText] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'row', dir: 1 });
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [advanced, setAdvanced] = useState(!!project.globals.trim());
  const problems = useMemo(() => checkTags(tags), [tags]);
  const probOf = (i: number) => problems.filter((p) => p.index === i);
  const usedIo = new Map(tags.map((t) => [normAddr(t.io), t.name] as const).filter(([a]) => a));

  const setTags = (fn: (t: Tag[]) => Tag[]) => update((p) => ({ ...p, tags: fn(p.tags ?? []) }));
  const patch = (i: number, pt: Partial<Tag>) => setTags((ts) => ts.map((t, j) => (j === i ? { ...t, ...pt } : t)));
  const add = () => {
    let n = tags.length + 1;
    while (tags.some((t) => t.name.toUpperCase() === `TAG${n}`)) n++;
    setTags((ts) => [...ts, { name: `Tag${n}`, type: 'BOOL' }]);
  };
  const remove = () => { if (sel.size && confirm(`Delete ${sel.size} tag(s)?`)) { setTags((ts) => ts.filter((_, i) => !sel.has(i))); setSel(new Set()); } };
  const declareIo = () => setTags((ts) => {
    const out = [...ts];
    for (const c of IO_CHANNELS) {
      if (out.some((t) => normAddr(t.io) === c.addr)) continue;
      let name = c.suggested;
      while (out.some((t) => t.name.toUpperCase() === name.toUpperCase())) name += '_';
      out.push({ name, type: c.type, io: c.addr, comment: c.signal });
    }
    return out;
  });

  const rows = tags.map((t, i) => ({ t, i, s: summarize(xref.get(t.name.toUpperCase())) }))
    .filter(({ t, i, s }) => {
      if (text && !`${t.name} ${t.comment ?? ''} ${t.io ?? ''} ${t.modbus ?? ''}`.toLowerCase().includes(text.toLowerCase())) return false;
      if (filter === 'io') return !!t.io;
      if (filter === 'modbus') return !!t.modbus;
      if (filter === 'unused') return s.reads + s.writes + s.calls === 0;
      if (filter === 'problems') return probOf(i).length > 0 || s.writerPous.length > 1;
      return true;
    });
  const key = (r: (typeof rows)[number]): string | number => {
    switch (sort.key) {
      case 'name': return r.t.name.toUpperCase();
      case 'type': return r.t.type.toUpperCase();
      case 'io': return normAddr(r.t.io) || '~';
      case 'modbus': return (r.t.modbus ?? '~').toUpperCase();
      case 'used': return -(r.s.reads + r.s.writes + r.s.calls);
      default: return r.i;
    }
  };
  rows.sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * sort.dir; });
  const th = (k: SortKey, label: string, title?: string) => (
    <th className="sortable" title={title} onClick={() => setSort((s) => ({ key: k, dir: s.key === k ? (-s.dir as 1 | -1) : 1 }))}>{label}{sort.key === k ? (sort.dir > 0 ? ' ▴' : ' ▾') : ''}</th>
  );
  const online = !!(target && ram && build?.ok);

  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Variable list <small>Global variables of the resource. Assign I/O channels and Modbus registers here; usage comes from the cross reference.</small></div>
      <div className="toolbar small">
        <button onClick={add}>+ Tag</button>
        <button onClick={remove} disabled={!sel.size}>Delete</button>
        <span className="sep" />
        <button onClick={declareIo} title="Create a tag for every I/O channel that has none">Declare unassigned I/O</button>
        <button onClick={() => setTags((ts) => autoAssignModbus(ts))} title="Give every tag without a register the next free one (inputs read-only)">Auto-assign Modbus</button>
        <button onClick={() => setTags((ts) => ts.map((t) => ({ ...t, modbus: undefined, modbusWrite: undefined })))} disabled={!tags.some((t) => t.modbus)}>Clear Modbus</button>
        <button onClick={async () => {
          const f = await pickTextFile('.csv,.txt');
          if (!f) return;
          const r = mergeTagsCsv(tags, f.text);
          setTags(() => r.tags);
          log(r.errors.length ? 'warning' : 'info', `${f.name}: ${r.added} tags added, ${r.updated} updated${r.errors.length ? `; ${r.errors.join('; ')}` : ''}`);
        }} title="Columns: Name, Type, IO, Init, Retain, Constant, Modbus, ModbusWrite, Comment. Existing names are updated.">Import CSV…</button>
        <button onClick={() => exportText(tagsToCsv(tags), `${project.name}-tags.csv`, 'csv')} disabled={!tags.length}>Export CSV…</button>
        <span className="sep" />
        <input placeholder="Filter by name, comment, address" value={text} onChange={(e) => setText(e.target.value)} style={{ width: 200 }} />
        {(['all', 'io', 'modbus', 'unused', 'problems'] as Filter[]).map((f) => (
          <button key={f} className={filter === f ? 'active' : ''} onClick={() => setFilter(f)}>{{ all: `All (${tags.length})`, io: 'I/O', modbus: 'Modbus', unused: 'Unused', problems: 'Problems' }[f]}</button>
        ))}
      </div>
      <table className="grid tags">
        <thead>
          <tr>
            <th style={{ width: 24 }}><input type="checkbox" checked={sel.size > 0 && sel.size === tags.length} onChange={(e) => setSel(e.target.checked ? new Set(tags.map((_, i) => i)) : new Set())} /></th>
            {th('row', '#')}{th('name', 'Name')}{th('type', 'Data type')}{th('io', 'I/O address', 'Hardware channel (AT address)')}
            <th>Initial value</th><th title="Keep the value through power loss and warm start">Retain</th><th title="Constant">Const</th>
            {th('modbus', 'Modbus', 'Server register: HR n, IR n, COIL n or DI n')}<th title="Modbus clients may write this tag">Write</th>
            <th title="Publish to the MQTT broker as <base topic>/<name> (set up MQTT on the Communication page)">MQTT</th>
            {th('used', 'Used', 'Reads / writes in programs; click for the cross reference')}
            {online && <th>Online value</th>}
            <th>Comment</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ t, i, s }) => {
            const pr = probOf(i);
            const multiWriter = s.writerPous.length > 1;
            const v = varByPath.get(t.name.toUpperCase());
            return (
              <tr key={i} className={`${sel.has(i) ? 'sel' : ''} ${pr.some((p) => p.severity === 'error') ? 'bad' : pr.length || multiWriter ? 'warnrow' : ''}`}
                title={[...pr.map((p) => p.message), ...(multiWriter ? [`written in ${s.writerPous.join(', ')}`] : [])].join('\n') || undefined}>
                <td><input type="checkbox" checked={sel.has(i)} onChange={(e) => { const n = new Set(sel); if (e.target.checked) n.add(i); else n.delete(i); setSel(n); }} /></td>
                <td className="muted">{i + 1}</td>
                <td><input className="cell name" value={t.name} onChange={(e) => patch(i, { name: e.target.value })} /></td>
                <td><input className="cell" list="tag-types" value={t.type} onChange={(e) => patch(i, { type: e.target.value })} /></td>
                <td>
                  <select className="cell" value={normAddr(t.io)} onChange={(e) => {
                    const a = e.target.value;
                    if (a === '__custom') { const c = prompt('Direct address, e.g. %MW10 or %MX4.0', t.io ?? ''); if (c !== null) patch(i, { io: c.trim().toUpperCase() || undefined }); return; }
                    const chn = IO_CHANNELS.find((c) => c.addr === a);
                    patch(i, { io: a || undefined, ...(chn && !tags[i].comment ? { comment: chn.signal } : {}), ...(chn ? { type: chn.type } : {}) });
                  }}>
                    <option value="">—</option>
                    {[...new Set(IO_CHANNELS.map((c) => c.group))].map((g) => (
                      <optgroup key={g} label={g}>
                        {IO_CHANNELS.filter((c) => c.group === g).map((c) => {
                          const owner = usedIo.get(c.addr);
                          return <option key={c.addr} value={c.addr}>{c.addr} {c.suggested}{owner && owner !== t.name ? ` (${owner})` : ''}</option>;
                        })}
                      </optgroup>
                    ))}
                    {t.io && !IO_CHANNELS.some((c) => c.addr === normAddr(t.io)) && <option value={normAddr(t.io)}>{normAddr(t.io)}</option>}
                    <option value="__custom">Other address…</option>
                  </select>
                </td>
                <td><input className="cell short" value={t.init ?? ''} placeholder={t.io?.startsWith('%I') ? '' : 'default'} disabled={!!t.io?.startsWith('%I')} onChange={(e) => patch(i, { init: e.target.value || undefined })} /></td>
                <td className="c"><input type="checkbox" checked={!!t.retain} disabled={!!t.io || !!t.constant} onChange={(e) => patch(i, { retain: e.target.checked || undefined })} /></td>
                <td className="c"><input type="checkbox" checked={!!t.constant} disabled={!!t.io} onChange={(e) => patch(i, { constant: e.target.checked || undefined, retain: undefined })} /></td>
                <td><input className="cell short" value={t.modbus ?? ''} placeholder="—" onChange={(e) => patch(i, { modbus: e.target.value || undefined })} /></td>
                <td className="c"><input type="checkbox" checked={!!t.modbusWrite} disabled={!t.modbus || /^(IR|DI)/i.test(t.modbus)} onChange={(e) => patch(i, { modbusWrite: e.target.checked || undefined })} /></td>
                <td className="c"><input type="checkbox" checked={!!t.mqtt} disabled={!!t.constant} onChange={(e) => patch(i, { mqtt: e.target.checked || undefined })} /></td>
                <td className={`used ${s.reads + s.writes + s.calls === 0 ? 'unused' : ''}`} onClick={() => openXref(t.name.toUpperCase())}>
                  {s.reads + s.writes + s.calls === 0 ? 'unused' : <>{s.reads}R {s.writes}W <small>{s.pous.join(', ')}</small></>}
                </td>
                {online && <LiveCell v={v} ram={ram} target={target} forced={forced} onError={(m) => log('error', `${t.name}: ${m}`)} />}
                <td><input className="cell wide" value={t.comment ?? ''} onChange={(e) => patch(i, { comment: e.target.value || undefined })} /></td>
              </tr>
            );
          })}
          {!rows.length && <tr><td colSpan={13} className="muted c">{tags.length ? 'No tag matches the filter.' : 'No tags yet. Add one, or declare all I/O channels.'}</td></tr>}
        </tbody>
      </table>
      <datalist id="tag-types">{[...ELEMENTARY, 'ARRAY[0..9] OF INT', 'ARRAY[0..7] OF BYTE'].map((t) => <option key={t} value={t} />)}</datalist>
      {problems.length > 0 && <div className="problems">{problems.slice(0, 12).map((p, k) => <div key={k} className={`msg ${p.severity}`}>Row {p.index + 1}: {p.message}</div>)}</div>}
      <div className="sub-title clickable" onClick={() => setAdvanced(!advanced)}>{advanced ? '▾' : '▸'} Advanced declarations <small>VAR_GLOBAL text for structures, arrays with initialisers and anything the table cannot hold</small></div>
      {advanced && <StEditor value={project.globals} onChange={(v) => update((p) => ({ ...p, globals: v }))} errorLines={build?.diagnostics.filter((d) => d.file === 'Globals').map((d) => d.line)} minHeight={80} />}
    </div>
  );
}

// Engineering pages of the operator tool: tag list, alarm configuration, PLC connection and import.
import { useMemo, useState } from 'react';
import type { AlarmDef, HmiProject, HmiTag } from '../core/model';
import { PRIORITY_LABEL, uid } from '../core/model';
import { TABLE_LABEL, type Table } from '../core/modbus';
import { fmtValue, type Engine } from '../core/engine';
import { SYMBOL, bindings } from './symbols';
import { NumInput, TagPicker } from './editor';

type Upd = (fn: (p: HmiProject) => HmiProject) => void;

/** Where each tag is used: displays, alarms. */
export function tagUsage(p: HmiProject): Map<string, string[]> {
  const m = new Map<string, string[]>();
  const add = (tag: string, where: string) => { const k = tag.toUpperCase(); const l = m.get(k) ?? []; if (!l.includes(where)) l.push(where); m.set(k, l); };
  for (const d of p.displays) for (const e of d.elements) for (const b of bindings(e)) add(b.tag, `${d.name}: ${String(e.p.label || e.p.title || SYMBOL.get(e.type)?.label)}`);
  for (const a of p.alarms) add(a.tag, `Alarm: ${a.text}`);
  return m;
}

export function bindingProblems(p: HmiProject): string[] {
  const tags = new Map(p.tags.map((t) => [t.name.toUpperCase(), t]));
  const out: string[] = [];
  for (const d of p.displays) for (const e of d.elements) for (const b of bindings(e)) {
    const t = tags.get(b.tag.toUpperCase());
    const where = `${d.name} / ${String(e.p.label || e.p.title || SYMBOL.get(e.type)?.label)}`;
    if (!t) out.push(`${where}: tag ${b.tag} does not exist`);
    else if (!t.table) out.push(`${where}: ${b.tag} has no Modbus register in the PLC project`);
    else if (b.write && !t.writable) out.push(`${where}: ${b.tag} is read-only for the HMI`);
  }
  for (const a of p.alarms) { const t = tags.get(a.tag.toUpperCase()); if (!t) out.push(`Alarm "${a.text}": tag ${a.tag} does not exist`); else if (!t.table) out.push(`Alarm "${a.text}": ${a.tag} has no Modbus register`); }
  return out;
}

export function TagsPage({ project, update, eng, live, filter, setFilter, onAlarmCfg }: { project: HmiProject; update: Upd; eng: Engine; live: boolean; filter: string; setFilter(f: string): void; onAlarmCfg(tag: string): void }) {
  const [show, setShow] = useState<'all' | 'reachable' | 'unreachable' | 'used'>('all');
  const usage = useMemo(() => tagUsage(project), [project]);
  const setTag = (name: string, patch: Partial<HmiTag>) => update((p) => ({ ...p, tags: p.tags.map((t) => (t.name === name ? { ...t, ...patch } : t)) }));
  const list = project.tags.filter((t) => {
    if (filter && !`${t.name} ${t.comment ?? ''}`.toLowerCase().includes(filter.toLowerCase())) return false;
    if (show === 'reachable') return !!t.table;
    if (show === 'unreachable') return !t.table;
    if (show === 'used') return usage.has(t.name.toUpperCase());
    return true;
  });
  const addManual = () => {
    let i = 1;
    while (project.tags.some((t) => t.name === `Tag${i}`)) i++;
    update((p) => ({ ...p, tags: [...p.tags, { name: `Tag${i}`, type: 'INT', table: 'hr', reg: 0, writable: true, source: 'manual' }] }));
  };
  const unreachable = project.tags.filter((t) => !t.table).length;
  return (
    <div className="page">
      <div className="page-head">
        <h2>Tags</h2>
        <input placeholder="filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <select value={show} onChange={(e) => setShow(e.target.value as typeof show)}>
          <option value="all">All ({project.tags.length})</option><option value="reachable">Reachable</option><option value="unreachable">No register ({unreachable})</option><option value="used">Used in the HMI</option>
        </select>
        <button onClick={addManual} title="A tag addressed directly by Modbus register, for PLC data that is not in the engineering project">+ Manual tag</button>
      </div>
      {unreachable > 0 && <p className="hint">{unreachable} tag(s) have no Modbus register. The HMI reads the PLC over Modbus TCP, so give them a register in StamPLC Engineering (Variable list, column Modbus, or "Auto-assign Modbus"), download, then use Re-import.</p>}
      <table className="grid tags">
        <thead><tr><th>Name</th><th>Type</th><th>Register</th><th>Write</th><th>PLC I/O</th><th>Unit</th><th>Decimals</th><th>Min</th><th>Max</th>{live && <th>Value</th>}<th>Used in</th><th>Alarms</th><th>Comment</th></tr></thead>
        <tbody>
          {list.map((t) => {
            const manual = t.source === 'manual';
            const l = eng.get(t.name);
            const use = usage.get(t.name.toUpperCase()) ?? [];
            return (
              <tr key={t.name} className={!t.table ? 'unreach' : ''}>
                <td>{manual ? <input value={t.name} onChange={(e) => setTag(t.name, { name: e.target.value })} /> : <b>{t.name}</b>}</td>
                <td>{manual ? <select value={t.type} onChange={(e) => setTag(t.name, { type: e.target.value })}>{['BOOL', 'INT', 'UINT', 'DINT', 'UDINT', 'REAL', 'LREAL', 'WORD', 'DWORD'].map((x) => <option key={x}>{x}</option>)}</select> : t.type}</td>
                <td className="mono">{manual
                  ? <span className="reg"><select value={t.table} onChange={(e) => setTag(t.name, { table: e.target.value as Table })}>{(['coil', 'di', 'hr', 'ir'] as Table[]).map((x) => <option key={x} value={x}>{TABLE_LABEL[x]}</option>)}</select><NumInput value={t.reg} onChange={(v) => setTag(t.name, { reg: Math.max(0, Math.round(v)) })} /></span>
                  : t.table ? `${TABLE_LABEL[t.table]} ${t.reg}${t.swap ? ' (swap)' : ''}${t.source === 'default-map' ? ' · default map' : ''}` : <span className="red">none</span>}</td>
                <td>{manual ? <input type="checkbox" checked={!!t.writable} disabled={t.table === 'di' || t.table === 'ir'} onChange={(e) => setTag(t.name, { writable: e.target.checked })} /> : t.writable ? '✓' : ''}</td>
                <td className="mono">{t.io}</td>
                <td><input className="short" value={t.unit ?? ''} onChange={(e) => setTag(t.name, { unit: e.target.value || undefined })} /></td>
                <td><input className="short" value={t.decimals ?? ''} onChange={(e) => setTag(t.name, { decimals: e.target.value === '' ? undefined : Number(e.target.value) })} /></td>
                <td><input className="short" value={t.min ?? ''} onChange={(e) => setTag(t.name, { min: e.target.value === '' ? undefined : Number(e.target.value) })} /></td>
                <td><input className="short" value={t.max ?? ''} onChange={(e) => setTag(t.name, { max: e.target.value === '' ? undefined : Number(e.target.value) })} /></td>
                {live && <td className={`mono r ${l.q === 'bad' ? 'red' : ''}`} title={l.err}>{l.q === 'good' ? fmtValue(t, l.v) : l.q === 'bad' ? 'bad' : ''}</td>}
                <td className="dim" title={use.join('\n')}>{use.length ? `${use.length}×` : ''}</td>
                <td><button className="mini" onClick={() => onAlarmCfg(t.name)}>{(() => { const al = project.alarms.filter((a) => a.tag.toUpperCase() === t.name.toUpperCase()); return al.length ? al.map((a) => a.kind ?? (a.cond === 'gt' ? '>' : a.cond === 'lt' ? '<' : a.cond === 'true' ? 'T' : 'F')).join(' ') : '＋'; })()}</button></td>
                <td className="dim">{manual ? <><input value={t.comment ?? ''} onChange={(e) => setTag(t.name, { comment: e.target.value })} /> <button onClick={() => update((p) => ({ ...p, tags: p.tags.filter((x) => x !== t) }))}>✕</button></> : t.comment}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function AlarmDefsPage({ project, update, onAlarmCfg }: { project: HmiProject; update: Upd; onAlarmCfg(tag: string): void }) {
  const [area, setArea] = useState('');
  const [q, setQ] = useState('');
  const setA = (id: string, patch: Partial<AlarmDef>) => update((p) => ({ ...p, alarms: p.alarms.map((a) => (a.id === id ? { ...a, ...patch } : a)) }));
  const reach = project.tags.filter((t) => t.table);
  return (
    <div className="page">
      <div className="page-head">
        <h2>Alarm configuration</h2>
        <button onClick={() => update((p) => ({ ...p, alarms: [...p.alarms, { id: uid('a'), tag: '', cond: 'true', priority: 2, text: 'New alarm', area: '' }] }))}>+ Alarm</button>
        <input placeholder="filter" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={area} onChange={(e) => setArea(e.target.value)}><option value="">All areas</option>{[...new Set(project.alarms.map((a) => a.area ?? ''))].filter(Boolean).map((a) => <option key={a}>{a}</option>)}</select>
        <button onClick={() => update((p) => ({ ...p, alarms: p.alarms.map((a) => ({ ...a, enabled: undefined })) }))}>Enable all</button>
        <button title="One alarm for every BOOL tag whose name or comment suggests an alarm" onClick={() => {
          const have = new Set(project.alarms.map((a) => a.tag.toUpperCase()));
          const add = reach.filter((t) => t.type === 'BOOL' && !have.has(t.name.toUpperCase()) && /alarm|fault|trip|high|low|over|error|fail/i.test(`${t.name} ${t.comment ?? ''}`))
            .map((t): AlarmDef => ({ id: uid('a'), tag: t.name, cond: 'true', priority: 2, text: t.comment || t.name, area: '' }));
          update((p) => ({ ...p, alarms: [...p.alarms, ...add] }));
        }}>Suggest from tags</button>
      </div>
      <p className="hint">The operator station evaluates these conditions on every poll. A communication failure with the PLC is always alarmed (priority 1). For HH/H/L/LL limits of a tag use <b>Tag…</b>, the Alarms column of the tag list, or right-click a symbol › Configure alarms.</p>
      <table className="grid alarmdefs">
        <thead><tr><th>On</th><th>Priority</th><th>Tag</th><th>Type</th><th>Condition</th><th>Limit</th><th>Deadband</th><th>Delay ms</th><th>Area</th><th>Message</th><th></th></tr></thead>
        <tbody>
          {project.alarms.filter((a) => (!area || a.area === area) && (!q || `${a.tag} ${a.text}`.toLowerCase().includes(q.toLowerCase()))).map((a) => {
            const t = project.tags.find((x) => x.name.toUpperCase() === a.tag.toUpperCase());
            return (
              <tr key={a.id} className={a.enabled === false ? 'unreach' : ''}>
                <td><input type="checkbox" checked={a.enabled !== false} onChange={(e) => setA(a.id, { enabled: e.target.checked ? undefined : false })} /></td>
                <td><select value={a.priority} onChange={(e) => setA(a.id, { priority: Number(e.target.value) as AlarmDef['priority'] })}>{[1, 2, 3, 4].map((x) => <option key={x} value={x}>{x} {PRIORITY_LABEL[x]}</option>)}</select></td>
                <td><TagPicker value={a.tag} tags={reach} onChange={(v) => setA(a.id, { tag: v })} /></td>
                <td>{a.kind ?? 'custom'}</td>
                <td><select value={a.cond} onChange={(e) => setA(a.id, { cond: e.target.value as AlarmDef['cond'] })}>
                  <option value="true">is TRUE / ≠ 0</option><option value="false">is FALSE / = 0</option><option value="gt">&gt; limit</option><option value="lt">&lt; limit</option>
                </select></td>
                <td>{(a.cond === 'gt' || a.cond === 'lt') && <NumInput value={a.limit ?? 0} onChange={(v) => setA(a.id, { limit: v })} />}{t?.unit && (a.cond === 'gt' || a.cond === 'lt') ? ` ${t.unit}` : ''}</td>
                <td>{(a.cond === 'gt' || a.cond === 'lt') && <NumInput value={a.deadband ?? 0} onChange={(v) => setA(a.id, { deadband: Math.max(0, v) || undefined })} />}</td>
                <td><NumInput value={a.delayMs ?? 0} onChange={(v) => setA(a.id, { delayMs: Math.max(0, v) })} /></td>
                <td><input value={a.area ?? ''} onChange={(e) => setA(a.id, { area: e.target.value })} /></td>
                <td><input className="wide" value={a.text} onChange={(e) => setA(a.id, { text: e.target.value })} /></td>
                <td className="row-actions">{t && <button onClick={() => onAlarmCfg(t.name)} title="Limit alarm dialog for this tag">Tag…</button>}<button onClick={() => update((p) => ({ ...p, alarms: p.alarms.filter((x) => x.id !== a.id) }))}>✕</button></td>
              </tr>
            );
          })}
          {!project.alarms.length && <tr><td colSpan={11} className="empty">No alarms configured.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export interface SettingsActions {
  importFile(): void;
  importPlc(): void;
  reimport(): void;
  discover(): Promise<{ address: string; name: string; fw: string }[]>;
  setPassword(pw: string): void;
}

export function SettingsPage({ project, update, actions, eng, extra }: { project: HmiProject; update: Upd; actions: SettingsActions; eng: Engine; extra?: React.ReactNode }) {
  const [found, setFound] = useState<{ address: string; name: string; fw: string }[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [pw, setPw] = useState('');
  const plc = project.plc;
  const setPlc = (patch: Partial<HmiProject['plc']>) => update((p) => ({ ...p, plc: { ...p.plc, ...patch } }));
  const problems = bindingProblems(project);
  return (
    <div className="page settings">
      <h2>Project</h2>
      <div className="form">
        <label>Name <input value={project.name} onChange={(e) => update((p) => ({ ...p, name: e.target.value }))} /></label>
        <label>Start display <select value={project.startDisplay ?? ''} onChange={(e) => update((p) => ({ ...p, startDisplay: e.target.value || undefined }))}><option value="">(first)</option>{project.displays.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
      </div>

      <h2>PLC connection</h2>
      <p className="hint">The operator station reads and writes the StamPLC over <b>Modbus TCP</b> (the PLC's Modbus server, up to 4 clients at once), so it runs alongside StamPLC Engineering without taking over its online link.</p>
      <div className="form">
        <label>PLC address <input value={plc.host} onChange={(e) => setPlc({ host: e.target.value.trim() })} /></label>
        <button disabled={searching} onClick={async () => { setSearching(true); setFound(await actions.discover()); setSearching(false); }}>{searching ? 'Searching…' : 'Find PLCs'}</button>
        <label>Port <NumInput value={plc.port} onChange={(v) => setPlc({ port: v })} /></label>
        <label>Unit id <NumInput value={plc.unitId} onChange={(v) => setPlc({ unitId: v })} /></label>
        <label>Poll ms <NumInput value={plc.pollMs} onChange={(v) => setPlc({ pollMs: Math.max(50, v) })} /></label>
        <label>Timeout ms <NumInput value={plc.timeoutMs} onChange={(v) => setPlc({ timeoutMs: Math.max(100, v) })} /></label>
      </div>
      {found && <div className="found">{found.length ? found.map((f) => <button key={f.address} onClick={() => setPlc({ host: f.address })}>{f.name} · {f.address} · fw {f.fw}</button>) : <span className="dim">No StamPLC answered on this network.</span>}</div>}
      {eng.client && <p className="dim mono">Link {eng.linkName}: {eng.client.stats.req} requests, {eng.client.stats.err} errors, {eng.client.stats.timeouts} timeouts, last answer {eng.client.stats.lastRttMs} ms, poll cycle {eng.cycleMs} ms</p>}

      {extra}

      <h2>Tags from the engineering project</h2>
      <p>{project.source?.projectName ? <>Imported from <b>{project.source.projectName}</b> {project.source.from === 'plc' ? '(read from the PLC)' : project.source.path ? `(${project.source.path})` : ''} on {project.source.importedAt ? new Date(project.source.importedAt).toLocaleString() : '?'}. {project.tags.length} tags.</> : 'No engineering project imported yet.'}</p>
      <div className="form">
        <button onClick={actions.importFile}>Import .splcproj…</button>
        <button onClick={actions.importPlc} title="Uploads the project archive that StamPLC Engineering stores on the PLC with every download (engineering port 5020)">Read project from PLC</button>
        <button disabled={!project.source?.path && !project.plcProject} onClick={actions.reimport}>Re-import</button>
      </div>
      <p className="hint">Reading from the PLC briefly uses the engineering link (port 5020); if StamPLC Engineering is online at that moment it will be disconnected.</p>

      <h2>Binding check</h2>
      {problems.length ? <ul className="problems">{problems.map((m) => <li key={m}>{m}</li>)}</ul> : <p className="ok">All bindings point to reachable tags.</p>}

      <h2>Operator lock</h2>
      <p className="hint">With a password, switching from runtime to edit mode asks for it. Start the operator station directly in runtime with <code>"StamPLC Operator.exe" --runtime --kiosk yourfile.splchmi</code>.</p>
      <div className="form">
        <label>Password <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={project.editPasswordHash ? '(set)' : '(none)'} /></label>
        <button onClick={() => { actions.setPassword(pw); setPw(''); }}>{pw ? 'Set password' : 'Remove password'}</button>
      </div>
    </div>
  );
}

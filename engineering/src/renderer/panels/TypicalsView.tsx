import { useMemo, useState } from 'react';
import { applyTypicals, examplePumpTypical, expandInstance, outOfDateInstances, placeholdersOf, typicalFromExisting, type Typical, type TypicalInstance } from '../../core/typicals';
import { assignObjectRegisters, OBJECT_TYPES, type ProcessObject } from '../../core/objects';
import type { Tag } from '../../core/tags';
import type { PanelCtx } from './ctx';

const newId = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Typicals: engineering templates (tags + process objects + ST program) with placeholders, instantiated many times. */
export function TypicalsView(ctx: PanelCtx) {
  const { project, update, log, openPou } = ctx;
  const typs = project.typicals ?? [];
  const insts = project.typicalInstances ?? [];
  const [sel, setSel] = useState<string | null>(typs[0]?.id ?? null);
  const [fromBase, setFromBase] = useState('');
  const cur = typs.find((t) => t.id === sel) ?? null;
  const stale = useMemo(() => new Set(outOfDateInstances(project)), [project]);
  const setTyp = (fn: (t: Typical) => Typical) => update((p) => ({ ...p, typicals: (p.typicals ?? []).map((t) => (t.id === sel ? fn(t) : t)) }));
  const setInsts = (fn: (i: TypicalInstance[]) => TypicalInstance[]) => update((p) => ({ ...p, typicalInstances: fn(p.typicalInstances ?? []) }));
  const params = cur ? [...cur.params.map((x) => x.name.toUpperCase()), ...placeholdersOf(cur).filter((n) => !cur.params.some((x) => x.name.toUpperCase() === n))] : [];
  const mine = insts.filter((i) => i.typical === sel);

  const addTypical = (t: Typical) => { update((p) => ({ ...p, typicals: [...(p.typicals ?? []), t] })); setSel(t.id); };
  const removeTypical = () => {
    if (!cur) return;
    if (mine.length && !confirm(`${cur.name} has ${mine.length} instance(s). Delete the typical and its instances? The generated items stay until you press Apply.`)) return;
    update((p) => ({ ...p, typicals: (p.typicals ?? []).filter((t) => t.id !== cur.id), typicalInstances: (p.typicalInstances ?? []).filter((i) => i.typical !== cur.id) }));
    setSel(null);
  };
  const apply = () => {
    const r = applyTypicals(project);
    update(() => ({ ...r.project, objects: assignObjectRegisters(r.project.objects ?? []) }));
    const { added, updated, removed, errors } = r.report;
    log(errors.length ? 'warning' : 'info', `Typicals applied: ${added} added, ${updated} updated, ${removed} removed${errors.length ? `. Not applied: ${errors.join('; ')}` : ''}`);
  };
  const addInstance = () => {
    if (!cur) return;
    let n = mine.length + 1, name = `${cur.name.replace(/[^A-Za-z0-9_]/g, '')}${n}`;
    while (insts.some((i) => i.name.toUpperCase() === name.toUpperCase())) name = `${cur.name.replace(/[^A-Za-z0-9_]/g, '')}${++n}`;
    setInsts((is) => [...is, { id: newId('ti'), typical: cur.id, name, values: {} }]);
  };
  const instPatch = (id: string, pt: Partial<TypicalInstance>) => setInsts((is) => is.map((i) => (i.id === id ? { ...i, ...pt } : i)));
  const tagPatch = (k: number, pt: Partial<Tag>) => setTyp((t) => ({ ...t, tags: t.tags.map((g, j) => (j === k ? { ...g, ...pt } : g)) }));
  const objPatch = (k: number, pt: Partial<ProcessObject>) => setTyp((t) => ({ ...t, objects: t.objects.map((o, j) => (j === k ? { ...o, ...pt } : o)) }));

  return (
    <div className="editor-pane scroll typicals">
      <div className="pane-title">Typicals <small>Engineering templates: tags, process objects and a control program with placeholders such as {'{TAG}'} (the instance name) or {'{AREA}'}. Instances fill in the values; Apply writes them into the project. Change the typical and press Apply again to update every instance.</small></div>
      <div className="toolbar small">
        <select value={sel ?? ''} onChange={(e) => setSel(e.target.value || null)}>
          {!typs.length && <option value="">No typicals</option>}
          {typs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <button onClick={() => addTypical({ id: newId('typ'), name: 'NewTypical', params: [], tags: [], objects: [], program: { name: '{TAG}_CTRL', vars: 'VAR\nEND_VAR', st: '' } })}>+ Typical</button>
        <button onClick={() => addTypical({ ...examplePumpTypical(newId('typ')) })} title="A pump with DCS_MOTOR object, feedback input and dry-run protection">+ Example pump</button>
        <button onClick={removeTypical} disabled={!cur}>Delete</button>
        <span className="sep" />
        <input placeholder="e.g. P101" value={fromBase} onChange={(e) => setFromBase(e.target.value)} style={{ width: 90 }} title="Name part of existing tags, objects and program to turn into {TAG}" />
        <button disabled={!fromBase.trim()} onClick={() => { const t = typicalFromExisting(project, `From_${fromBase.trim()}`, fromBase.trim(), newId('typ')); if (!t.tags.length && !t.objects.length && !t.program) { log('warning', `Nothing in the project contains "${fromBase}"`); return; } addTypical(t); }}>Make typical from existing…</button>
        <span className="sep" />
        <button className="primary" onClick={apply} disabled={!insts.length && !project.tags?.some((t) => t.typical)}>Apply to project{stale.size ? ` (${stale.size} out of date)` : ''}</button>
      </div>

      {cur && (
        <>
          <div className="typ-form">
            <label>Name<input value={cur.name} onChange={(e) => setTyp((t) => ({ ...t, name: e.target.value }))} /></label>
            <label className="grow">Description<input value={cur.description ?? ''} onChange={(e) => setTyp((t) => ({ ...t, description: e.target.value || undefined }))} /></label>
          </div>

          <div className="sub-title">Parameters <small>{'{TAG}'} is always the instance name. Placeholders used but not listed here are shown in the instance table too.</small></div>
          <table className="grid compact">
            <thead><tr><th>Placeholder</th><th>Default</th><th>Meaning</th><th /></tr></thead>
            <tbody>
              {cur.params.map((x, k) => (
                <tr key={k}>
                  <td><input className="cell" value={x.name} onChange={(e) => setTyp((t) => ({ ...t, params: t.params.map((q, j) => (j === k ? { ...q, name: e.target.value.toUpperCase() } : q)) }))} /></td>
                  <td><input className="cell" value={x.default ?? ''} onChange={(e) => setTyp((t) => ({ ...t, params: t.params.map((q, j) => (j === k ? { ...q, default: e.target.value || undefined } : q)) }))} /></td>
                  <td><input className="cell wide" value={x.comment ?? ''} onChange={(e) => setTyp((t) => ({ ...t, params: t.params.map((q, j) => (j === k ? { ...q, comment: e.target.value || undefined } : q)) }))} /></td>
                  <td><button className="typ-add" onClick={() => setTyp((t) => ({ ...t, params: t.params.filter((_, j) => j !== k) }))}>✕</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="typ-add" onClick={() => setTyp((t) => ({ ...t, params: [...t.params, { name: `P${t.params.length + 1}` }] }))}>+ Parameter</button>

          <div className="sub-title">Tags</div>
          <table className="grid compact">
            <thead><tr><th>Name</th><th>Type</th><th>I/O address</th><th>Initial value</th><th>Retain</th><th>Modbus</th><th>MQTT</th><th>Comment</th><th /></tr></thead>
            <tbody>
              {cur.tags.map((g, k) => (
                <tr key={k}>
                  <td><input className="cell name" value={g.name} onChange={(e) => tagPatch(k, { name: e.target.value })} /></td>
                  <td><input className="cell short" value={g.type} onChange={(e) => tagPatch(k, { type: e.target.value })} /></td>
                  <td><input className="cell short" value={g.io ?? ''} placeholder="—" onChange={(e) => tagPatch(k, { io: e.target.value || undefined })} /></td>
                  <td><input className="cell short" value={g.init ?? ''} onChange={(e) => tagPatch(k, { init: e.target.value || undefined })} /></td>
                  <td className="c"><input type="checkbox" checked={!!g.retain} onChange={(e) => tagPatch(k, { retain: e.target.checked || undefined })} /></td>
                  <td><input className="cell short" value={g.modbus ?? ''} placeholder="per instance" onChange={(e) => tagPatch(k, { modbus: e.target.value || undefined })} /></td>
                  <td className="c"><input type="checkbox" checked={!!g.mqtt} onChange={(e) => tagPatch(k, { mqtt: e.target.checked || undefined })} /></td>
                  <td><input className="cell wide" value={g.comment ?? ''} onChange={(e) => tagPatch(k, { comment: e.target.value || undefined })} /></td>
                  <td><button onClick={() => setTyp((t) => ({ ...t, tags: t.tags.filter((_, j) => j !== k) }))}>✕</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="typ-add" onClick={() => setTyp((t) => ({ ...t, tags: [...t.tags, { name: `{TAG}_Var${t.tags.length + 1}`, type: 'BOOL' }] }))}>+ Tag</button>

          <div className="sub-title">Process objects</div>
          <table className="grid compact">
            <thead><tr><th>Name</th><th>Type</th><th>Area</th><th>Unit</th><th>Retain</th><th>Description</th><th /></tr></thead>
            <tbody>
              {cur.objects.map((o, k) => (
                <tr key={k}>
                  <td><input className="cell name" value={o.name} onChange={(e) => objPatch(k, { name: e.target.value })} /></td>
                  <td><select className="cell" value={o.type} onChange={(e) => objPatch(k, { type: e.target.value })}>{OBJECT_TYPES.map((x) => <option key={x.name} value={x.name}>{x.title}</option>)}</select></td>
                  <td><input className="cell short" value={o.area ?? ''} onChange={(e) => objPatch(k, { area: e.target.value || undefined })} /></td>
                  <td><input className="cell short" value={o.unit ?? ''} onChange={(e) => objPatch(k, { unit: e.target.value || undefined })} /></td>
                  <td className="c"><input type="checkbox" checked={!!o.retain} onChange={(e) => objPatch(k, { retain: e.target.checked || undefined })} /></td>
                  <td><input className="cell wide" value={o.comment ?? ''} onChange={(e) => objPatch(k, { comment: e.target.value || undefined })} /></td>
                  <td><button onClick={() => setTyp((t) => ({ ...t, objects: t.objects.filter((_, j) => j !== k) }))}>✕</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="typ-add" onClick={() => setTyp((t) => ({ ...t, objects: [...t.objects, { name: t.objects.length ? `{TAG}_${t.objects.length + 1}` : '{TAG}', type: 'DCS_MOTOR' }] }))}>+ Object</button>

          <div className="sub-title">Control program (ST) <small>One program per instance. Leave it empty for typicals without logic.</small></div>
          <div className="typ-form">
            <label>Program name<input value={cur.program?.name ?? '{TAG}_CTRL'} onChange={(e) => setTyp((t) => ({ ...t, program: { name: e.target.value, vars: t.program?.vars ?? '', st: t.program?.st ?? '', task: t.program?.task } }))} /></label>
            <label>Task<select value={cur.program?.task ?? ''} onChange={(e) => setTyp((t) => ({ ...t, program: { name: t.program?.name ?? '{TAG}_CTRL', vars: t.program?.vars ?? '', st: t.program?.st ?? '', task: e.target.value || undefined } }))}>
              <option value="">{project.tasks[0]?.name ?? 'first task'} (default)</option>
              {project.tasks.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
            </select></label>
          </div>
          <div className="typ-code">
            <textarea spellCheck={false} rows={4} value={cur.program?.vars ?? ''} placeholder="VAR ... END_VAR" onChange={(e) => setTyp((t) => ({ ...t, program: { name: t.program?.name ?? '{TAG}_CTRL', vars: e.target.value, st: t.program?.st ?? '', task: t.program?.task } }))} />
            <textarea spellCheck={false} rows={10} value={cur.program?.st ?? ''} placeholder="(* ST body with {TAG} placeholders *)" onChange={(e) => setTyp((t) => ({ ...t, program: { name: t.program?.name ?? '{TAG}_CTRL', vars: t.program?.vars ?? '', st: e.target.value, task: t.program?.task } }))} />
          </div>

          <div className="sub-title">Instances of {cur.name} <small>{mine.length} instance(s)</small></div>
          <table className="grid compact">
            <thead><tr><th>Name ({'{TAG}'})</th>{params.map((n) => <th key={n}>{n}</th>)}<th>Task</th><th>Generates</th><th>State</th><th /></tr></thead>
            <tbody>
              {mine.map((i) => {
                const e = expandInstance(cur, i);
                const pou = project.pous.find((x) => x.typical === i.id);
                return (
                  <tr key={i.id} className={e.errors.length ? 'bad' : ''} title={e.errors.join('\n') || undefined}>
                    <td><input className="cell name" value={i.name} onChange={(ev) => instPatch(i.id, { name: ev.target.value })} /></td>
                    {params.map((n) => {
                      const def = cur.params.find((x) => x.name.toUpperCase() === n)?.default;
                      return <td key={n}><input className="cell short" value={i.values[n] ?? ''} placeholder={def ?? '—'} onChange={(ev) => instPatch(i.id, { values: { ...i.values, [n]: ev.target.value } })} /></td>;
                    })}
                    <td><select className="cell" value={i.task ?? ''} onChange={(ev) => instPatch(i.id, { task: ev.target.value || undefined })}><option value="">typical's</option>{project.tasks.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}</select></td>
                    <td className="muted small">{e.tags.length} tags, {e.objects.length} objects{e.pou ? `, ${e.pou.name}` : ''}</td>
                    <td>{e.errors.length ? <span className="bad-text">{e.errors[0]}</span> : !pou && !project.tags?.some((t) => t.typical === i.id) ? 'not applied' : stale.has(i.name) ? 'out of date' : <a onClick={() => pou && openPou(pou.id)}>applied</a>}</td>
                    <td><button onClick={() => setInsts((is) => is.filter((x) => x.id !== i.id))}>✕</button></td>
                  </tr>
                );
              })}
              {!mine.length && <tr><td colSpan={params.length + 5} className="muted c">No instances yet.</td></tr>}
            </tbody>
          </table>
          <button className="typ-add" onClick={addInstance}>+ Instance</button>
        </>
      )}
      {!cur && <div className="hint">No typical selected. Add one, start from the example pump, or make one from existing items (type their common name part, e.g. P101).</div>}
    </div>
  );
}

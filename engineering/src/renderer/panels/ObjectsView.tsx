import { useMemo, useState } from 'react';
import { assignObjectRegisters, blockWidth, memberOffsets, OBJECT_TYPES, objectType, ProcessObject } from '../../core/objects';
import { mergeObjectsCsv, objectsToCsv } from '../../core/csv';
import { decodeVar, formatValue } from '../target';
import { exportText, pickTextFile } from '../host';
import { LiveCell } from './LiveCell';
import type { PanelCtx } from './ctx';

const STATE_TEXT: Record<string, string[]> = {
  DCS_MOTOR: ['Stopped', 'Running', 'Failed', 'Interlocked'],
  DCS_VALVE: ['Closed', 'Open', 'Failed', 'Interlocked', 'Moving'],
};

/** Process objects: engineered instances of the DCS library blocks, each with a Modbus register block for the operator tool. */
export function ObjectsView(ctx: PanelCtx) {
  const { project, update, build, ram, target, forced, varByPath, log, xref, openXref } = ctx;
  const objs = project.objects ?? [];
  const [sel, setSel] = useState<number | null>(objs.length ? 0 : null);
  const [text, setText] = useState('');
  const [newType, setNewType] = useState('DCS_MOTOR');
  const setObjs = (fn: (o: ProcessObject[]) => ProcessObject[]) => update((p) => ({ ...p, objects: fn(p.objects ?? []) }));
  const patch = (i: number, pt: Partial<ProcessObject>) => setObjs((os) => os.map((o, j) => (j === i ? { ...o, ...pt } : o)));
  const online = !!(target && ram && build?.ok);
  const problems = useMemo(() => build?.diagnostics.filter((d) => d.file === 'Objects') ?? [], [build]);

  const add = () => {
    const t = objectType(newType)!;
    const prefix = { DCS_MOTOR: 'M', DCS_VALVE: 'V', DCS_AI: 'AI', DCS_PID: 'PIC', DCS_ILOCK: 'IL', DCS_TOTAL: 'FQ' }[t.name] ?? 'OBJ';
    let n = 101;
    while (objs.some((o) => o.name.toUpperCase() === `${prefix}${n}`)) n++;
    setObjs((os) => assignObjectRegisters([...os, { name: `${prefix}${n}`, type: t.name, comment: t.title }]));
    setSel(objs.length);
  };
  const remove = () => { if (sel !== null && confirm(`Delete ${objs[sel].name}?`)) { setObjs((os) => os.filter((_, i) => i !== sel)); setSel(null); } };
  const importCsv = async () => {
    const f = await pickTextFile('.csv,.txt');
    if (!f) return;
    const r = mergeObjectsCsv(objs, f.text);
    setObjs(() => assignObjectRegisters(r.objects));
    log(r.errors.length ? 'warning' : 'info', `${f.name}: ${r.added} objects added, ${r.updated} updated${r.errors.length ? `; ${r.errors.join('; ')}` : ''}`);
  };

  const rows = objs.map((o, i) => ({ o, i })).filter(({ o }) => !text || `${o.name} ${o.type} ${o.area ?? ''} ${o.comment ?? ''}`.toLowerCase().includes(text.toLowerCase()));
  const cur = sel !== null ? objs[sel] : undefined;
  const curType = cur ? objectType(cur.type) : undefined;
  const live = (o: ProcessObject, member: string) => {
    const v = varByPath.get(`${o.name}.${member}`.toUpperCase());
    return v && ram ? decodeVar(ram, v) : undefined;
  };
  const summary = (o: ProcessObject): string => {
    if (!online) return '';
    const t = objectType(o.type);
    if (!t) return '';
    const st = live(o, 'STATE');
    if (STATE_TEXT[t.name] && st !== undefined) return `${STATE_TEXT[t.name][Number(st)] ?? st}${live(o, 'MAN') ? ' · MAN' : ' · AUTO'}`;
    if (t.name === 'DCS_AI') { const pv = live(o, 'PV'); return `${formatValue('REAL', pv as number)} ${o.unit ?? ''}${live(o, 'BAD') ? ' · BAD' : ''}`; }
    if (t.name === 'DCS_PID') return `PV ${formatValue('REAL', live(o, 'PV') as number)} SP ${formatValue('REAL', live(o, 'SP') as number)} OUT ${formatValue('REAL', live(o, 'OUT') as number)}${live(o, 'MAN') ? ' · MAN' : ''}`;
    if (t.name === 'DCS_ILOCK') return live(o, 'TRIP') ? `TRIP (first out C${live(o, 'FIRST_OUT')})` : 'healthy';
    if (t.name === 'DCS_TOTAL') return `${formatValue('REAL', live(o, 'TOTAL') as number)} ${o.unit ?? ''}`;
    return '';
  };
  const callSnippet = (o: ProcessObject) => {
    const t = objectType(o.type);
    if (!t) return '';
    const inBlock = /VAR_INPUT([\s\S]*?)END_VAR/.exec(t.source)?.[1] ?? '';
    const ins = t.wiring.filter((w) => new RegExp(`\\b${w}\\s*:`).test(inBlock));
    const outs = t.wiring.filter((w) => !ins.includes(w));
    return `${o.name}(${ins.map((w) => `${w} := ???`).join(', ')});\n${outs.map((w) => `??? := ${o.name}.${w};`).join('\n')}`;
  };

  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Process objects <small>Motors, valves, measurements, controllers, interlocks and totalizers. Each object gets a block of holding registers, so the operator tool finds its faceplate, alarms and trend without extra engineering.</small></div>
      <div className="toolbar small">
        <select value={newType} onChange={(e) => setNewType(e.target.value)}>{OBJECT_TYPES.map((t) => <option key={t.name} value={t.name}>{t.title}</option>)}</select>
        <button onClick={add}>+ Object</button>
        <button onClick={remove} disabled={sel === null}>Delete</button>
        <span className="sep" />
        <button onClick={() => setObjs((os) => assignObjectRegisters(os))} title="Give every object without a register block the next free one (HR 1000, 1050, ...)">Auto-assign registers</button>
        <button onClick={importCsv} title="Columns: Name, Type, Area, Unit, Retain, HR, Comment">Import CSV…</button>
        <button onClick={() => exportText(objectsToCsv(objs), `${project.name}-objects.csv`, 'csv')} disabled={!objs.length}>Export CSV…</button>
        <span className="sep" />
        <input placeholder="Filter" value={text} onChange={(e) => setText(e.target.value)} style={{ width: 160 }} />
      </div>
      <table className="grid tags">
        <thead><tr><th>#</th><th>Name</th><th>Type</th><th>Area</th><th>Unit</th><th title="Keep run hours, totals and parameters through power loss">Retain</th><th title="First holding register of the object's block">Modbus block</th><th>Used</th>{online && <th>Online</th>}<th>Description</th></tr></thead>
        <tbody>
          {rows.map(({ o, i }) => {
            const t = objectType(o.type);
            const used = xref.get(o.name.toUpperCase());
            const pr = problems.filter((d) => d.message.startsWith(`${o.name}:`) || d.message.startsWith(`"${o.name}"`) || d.message.startsWith(`${o.name} `));
            return (
              <tr key={i} className={`${sel === i ? 'sel' : ''} ${pr.length ? 'bad' : ''}`} title={pr.map((p) => p.message).join('\n') || undefined} onClick={() => setSel(i)}>
                <td className="muted">{i + 1}</td>
                <td><input className="cell name" value={o.name} onChange={(e) => patch(i, { name: e.target.value })} /></td>
                <td><select className="cell" value={o.type} onChange={(e) => patch(i, { type: e.target.value })}>{OBJECT_TYPES.map((x) => <option key={x.name} value={x.name}>{x.title}</option>)}</select></td>
                <td><input className="cell short" value={o.area ?? ''} placeholder="—" onChange={(e) => patch(i, { area: e.target.value || undefined })} /></td>
                <td><input className="cell short" value={o.unit ?? ''} placeholder="—" onChange={(e) => patch(i, { unit: e.target.value || undefined })} /></td>
                <td className="c"><input type="checkbox" checked={!!o.retain} onChange={(e) => patch(i, { retain: e.target.checked || undefined })} /></td>
                <td><input className="cell short" value={o.hr ?? ''} placeholder="auto" onChange={(e) => patch(i, { hr: e.target.value.trim() === '' ? undefined : parseInt(e.target.value.replace(/^HR\s*/i, '')) || 0 })} />
                  {t && o.hr !== undefined && <small className="muted"> –{o.hr + blockWidth(t) - 1}</small>}</td>
                <td className={`used ${!used ? 'unused' : ''}`} onClick={() => openXref(o.name.toUpperCase())}>{used ? 'yes' : 'not called'}</td>
                {online && <td className="val">{summary(o)}</td>}
                <td><input className="cell wide" value={o.comment ?? ''} onChange={(e) => patch(i, { comment: e.target.value || undefined })} /></td>
              </tr>
            );
          })}
          {!rows.length && <tr><td colSpan={10} className="muted c">{objs.length ? 'No object matches the filter.' : 'No process objects yet. Pick a type and press + Object.'}</td></tr>}
        </tbody>
      </table>
      {cur && curType && (
        <>
          <div className="sub-title">{cur.name} <small>{curType.title}: {curType.doc}</small></div>
          <div className="obj-detail">
            <div>
              <div className="muted small">Call it once per cycle in a program and wire the process signals, for example:</div>
              <pre className="snippet">{callSnippet(cur)}</pre>
              <div className="muted small">Alarms raised in the operator tool: {curType.alarms.length ? curType.alarms.map((a) => `${a.text} (P${a.priority})`).join(', ') : 'none'}</div>
            </div>
            <table className="grid">
              <thead><tr><th>Member</th><th>Type</th><th>Register</th><th>Operator access</th>{online && <th>Online</th>}<th>Meaning</th></tr></thead>
              <tbody>
                {memberOffsets(curType).map(({ member, offset }) => (
                  <tr key={member.name}>
                    <td className="mono">{member.name}</td><td>{member.type}</td>
                    <td className="mono">{cur.hr !== undefined ? `HR ${cur.hr + offset}` : '—'}</td>
                    <td>{member.access === 'r' ? 'read' : member.access === 'cmd' ? 'command' : member.level === 'eng' ? 'write (engineer)' : 'write (operator)'}</td>
                    {online && <LiveCell v={varByPath.get(`${cur.name}.${member.name}`.toUpperCase())} ram={ram} target={target} forced={forced} onError={(m) => log('error', `${cur.name}.${member.name}: ${m}`)} />}
                    <td>{member.text}{member.unit ? ` (${member.unit})` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

// v0.4 engineering pages: remote I/O modules, peer links (lateral communication), commissioning
// (loop-check list, force overview, AI simulation switches) and documentation export.
import { useMemo, useState } from 'react';
import { RIO_TYPES, rioType, loopCheckRows, type RemoteModule, type RioChannel, type LoopCheck } from '../../core/remoteio';
import { peerOffer, type PeerItem, type PeerLink } from '../../core/peers';
import { IO_CHANNELS, normAddr } from '../../core/tags';
import { DOC_SECTIONS, projectDocument, type DocSection } from '../../core/docgen';
import { assignObjectRegisters } from '../../core/objects';
import { decodeVar, formatValue } from '../target';
import { exportText, host, pickTextFile } from '../host';
import { LiveCell } from './LiveCell';
import type { PanelCtx } from './ctx';
import type { Project } from '../../core/project';

const KIND_COLOR: Record<string, string> = { DI: '#2e7d32', DO: '#c62828', AI: '#1d63b8', AO: '#8e44ad' };

// ---------------------------------------------------------------- remote I/O
export function RemoteIoView(ctx: PanelCtx) {
  const { project, update, build, ram, target, forced, varByPath, log, openTab } = ctx;
  const mods = project.remoteIo ?? [];
  const [sel, setSel] = useState<number | null>(mods.length ? 0 : null);
  const [newType, setNewType] = useState('AI4-420');
  const setMods = (fn: (m: RemoteModule[]) => RemoteModule[]) => update((p) => ({ ...p, remoteIo: fn(p.remoteIo ?? []) }));
  const patch = (i: number, pt: Partial<RemoteModule>) => setMods((ms) => ms.map((m, j) => (j === i ? { ...m, ...pt } : m)));
  const patchCh = (i: number, k: number, pt: Partial<RioChannel>) => setMods((ms) => ms.map((m, j) => {
    if (j !== i) return m;
    const ch = [...m.channels];
    while (ch.length <= k) ch.push({});
    ch[k] = { ...ch[k], ...pt };
    return { ...m, channels: ch };
  }));
  const tags = project.tags ?? [];
  const ais = (project.objects ?? []).filter((o) => o.type === 'DCS_AI');
  const online = !!(target && ram && build?.ok);
  const problems = build?.diagnostics.filter((d) => d.file === 'Remote I/O') ?? [];
  const rs485Master = project.comms?.rs485.mode === 'modbus_rtu_master';
  const add = () => {
    const t = rioType(newType)!;
    let n = mods.length + 1;
    while (mods.some((m) => m.name.toUpperCase() === `RIO${n}`)) n++;
    setMods((ms) => [...ms, { name: `RIO${n}`, type: t.id, via: 'rs485', unit: n + 1, periodMs: t.kind === 'DI' ? 100 : 200, channels: [] }]);
    setSel(mods.length);
  };
  const m = sel !== null ? mods[sel] : undefined;
  const t = m ? rioType(m.type) : undefined;
  const okVar = m ? varByPath.get(`${m.name.toUpperCase()}_OK`) : undefined;
  const stVar = m ? varByPath.get(`${m.name.toUpperCase()}_ST`) : undefined;
  const st = ram && stVar ? Number(decodeVar(ram, stVar)) : undefined;
  const fitting = (kind: string) => tags.filter((x) => !x.constant && (kind === 'DI' || kind === 'DO' ? x.type.trim().toUpperCase() === 'BOOL' : ['INT', 'DINT', 'REAL', 'LREAL'].includes(x.type.trim().toUpperCase())));
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Remote I/O <small>Modbus RTU / TCP I/O modules under the controller: analog and extra digital I/O with signal quality</small></div>
      {!rs485Master && mods.some((x) => x.via === 'rs485') && <div className="warn-box">Modules on RS485 need the RS485 port in Modbus RTU master mode. <button onClick={() => update((p) => ({ ...p, comms: p.comms ? { ...p.comms, rs485: { ...p.comms.rs485, mode: 'modbus_rtu_master' } } : p.comms }))}>Set RS485 to master</button> <button onClick={() => openTab('comms')}>Communication…</button></div>}
      <div className="rio-layout">
        <div className="rio-tree">
          <div className="rio-node plc">▣ StamPLC <small>8 DI, 4 relays on board</small></div>
          <div className="rio-bus">RS485 · Modbus RTU</div>
          {mods.map((x, i) => x.via === 'rs485' && <RioNode key={i} m={x} sel={sel === i} onClick={() => setSel(i)} ram={ram} vb={varByPath} />)}
          <div className="rio-bus">Wi-Fi · Modbus TCP</div>
          {mods.map((x, i) => x.via === 'tcp' && <RioNode key={i} m={x} sel={sel === i} onClick={() => setSel(i)} ram={ram} vb={varByPath} />)}
          <div className="rio-add">
            <select value={newType} onChange={(e) => setNewType(e.target.value)}>{RIO_TYPES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select>
            <button onClick={add}>+ Add module</button>
          </div>
          <div className="hint">{rioType(newType)?.desc}</div>
        </div>
        <div className="rio-detail">
          {!m || !t ? <div className="hint">Add a module from the catalogue. Each module becomes one poll list entry, its channels a generated array <code>NAME_IO</code>, and its quality <code>NAME_OK</code>. Bind channels to tags, or analog channels straight to a DCS_AI object (its BAD flag follows the module).</div> : (
            <>
              <div className="form rio-form">
                <label>Name <input value={m.name} onChange={(e) => patch(sel!, { name: e.target.value.replace(/\W/g, '') })} /></label>
                <label>Type <select value={m.type} onChange={(e) => patch(sel!, { type: e.target.value })}>{RIO_TYPES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
                <label>Bus <select value={m.via} onChange={(e) => patch(sel!, { via: e.target.value as RemoteModule['via'] })}><option value="rs485">RS485 (RTU)</option><option value="tcp">Modbus TCP</option></select></label>
                {m.via === 'tcp' && <label>IP address <input value={m.host ?? ''} onChange={(e) => patch(sel!, { host: e.target.value.trim() })} placeholder="192.168.1.60" /></label>}
                {m.via === 'tcp' && <label>Port <input className="num" value={m.port ?? 502} onChange={(e) => patch(sel!, { port: Number(e.target.value) || 502 })} /></label>}
                <label>Unit id <input className="num" value={m.unit} onChange={(e) => patch(sel!, { unit: Number(e.target.value) || 1 })} /></label>
                <label>First register <input className="num" value={m.start ?? t.start} onChange={(e) => patch(sel!, { start: Number(e.target.value) || 0 })} /></label>
                <label>Period ms <input className="num" value={m.periodMs} onChange={(e) => patch(sel!, { periodMs: Math.max(10, Number(e.target.value) || 200) })} /></label>
                {(t.kind === 'DI' || t.kind === 'AI') && <label>On bad quality inputs <select value={m.failInputs ?? (t.kind === 'DI' ? 'zero' : 'hold')} onChange={(e) => patch(sel!, { failInputs: e.target.value as 'hold' | 'zero' })}><option value="hold">hold last value</option><option value="zero">go to 0 / FALSE</option></select></label>}
                <label>Comment <input value={m.comment ?? ''} onChange={(e) => patch(sel!, { comment: e.target.value })} /></label>
                <button onClick={() => { setMods((ms) => ms.filter((_, j) => j !== sel)); setSel(null); }}>Delete module</button>
              </div>
              {online && <div className={`quality ${okVar && ram && decodeVar(ram, okVar) ? 'good' : 'bad'}`}>Quality {okVar && ram ? (decodeVar(ram, okVar) ? 'GOOD' : 'BAD') : '?'}{st !== undefined && <> · status {(st & 0xff) === 0 ? 'OK' : (st & 0xff) === 0xff ? 'timeout' : `exception ${st & 0xff}`} · {st >> 8} errors in a row</>}</div>}
              <p className="hint">{t.desc}. {t.raw ? `Raw ${t.raw.lo}…${t.raw.hi} is scaled to the REAL tag's range (default ${t.raw.eu[0]}…${t.raw.eu[1]} ${t.raw.unit}); INT tags get the raw value.` : ''}</p>
              <table className="grid">
                <thead><tr><th style={{ width: 50 }}>Ch</th><th style={{ width: 50 }}>Kind</th><th>Signal</th>{t.raw && <><th style={{ width: 80 }}>EU low</th><th style={{ width: 80 }}>EU high</th></>}<th>Comment</th>{online && <th style={{ width: 130 }}>Raw</th>}{online && <th style={{ width: 130 }}>Tag value</th>}</tr></thead>
                <tbody>
                  {Array.from({ length: t.channels }, (_, k) => {
                    const c = m.channels[k] ?? {};
                    const bind = c.obj ? `obj:${c.obj}` : c.tag ? `tag:${c.tag}` : '';
                    const rawVar = varByPath.get(`${m.name.toUpperCase()}_IO[${k}]`);
                    const tagVar = c.tag ? varByPath.get(c.tag.toUpperCase()) : c.obj ? varByPath.get(`${c.obj.toUpperCase()}.PV`) : undefined;
                    return (
                      <tr key={k}>
                        <td>{k + 1}</td><td><span className="kind" style={{ background: KIND_COLOR[t.kind] }}>{t.kind}</span></td>
                        <td><select className="cell" value={bind} onChange={(e) => { const v = e.target.value; patchCh(sel!, k, v.startsWith('obj:') ? { obj: v.slice(4), tag: undefined } : v.startsWith('tag:') ? { tag: v.slice(4), obj: undefined } : { tag: undefined, obj: undefined }); }}>
                          <option value="">— spare —</option>
                          {t.kind === 'AI' && ais.length > 0 && <optgroup label="Analog input objects">{ais.map((o) => <option key={o.name} value={`obj:${o.name}`}>{o.name} (DCS_AI){o.comment ? ` · ${o.comment}` : ''}</option>)}</optgroup>}
                          <optgroup label="Tags">{fitting(t.kind).map((x) => <option key={x.name} value={`tag:${x.name}`}>{x.name} : {x.type}</option>)}</optgroup>
                        </select></td>
                        {t.raw && <><td><input className="cell num" disabled={!c.tag} value={c.euLo ?? ''} placeholder={String(t.raw.eu[0])} onChange={(e) => patchCh(sel!, k, { euLo: e.target.value === '' ? undefined : Number(e.target.value) })} /></td>
                          <td><input className="cell num" disabled={!c.tag} value={c.euHi ?? ''} placeholder={String(t.raw.eu[1])} onChange={(e) => patchCh(sel!, k, { euHi: e.target.value === '' ? undefined : Number(e.target.value) })} /></td></>}
                        <td><input className="cell" value={c.comment ?? ''} onChange={(e) => patchCh(sel!, k, { comment: e.target.value })} /></td>
                        {online && <LiveCell v={rawVar} ram={ram} target={target} forced={forced} onError={(x) => log('error', x)} />}
                        {online && <LiveCell v={tagVar} ram={ram} target={target} forced={forced} onError={(x) => log('error', x)} />}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
          {problems.length > 0 && <ul className="problems">{problems.map((d, i) => <li key={i} className={d.severity}>{d.message}</li>)}</ul>}
        </div>
      </div>
    </div>
  );
}

function RioNode({ m, sel, onClick, ram, vb }: { m: RemoteModule; sel: boolean; onClick(): void; ram: Uint8Array | null; vb: PanelCtx['varByPath'] }) {
  const t = rioType(m.type);
  const ok = vb.get(`${m.name.toUpperCase()}_OK`);
  const q = ram && ok ? (decodeVar(ram, ok) ? 'good' : 'bad') : '';
  const used = m.channels.filter((c) => c.tag || c.obj).length;
  return (
    <div className={`rio-node ${sel ? 'sel' : ''}`} onClick={onClick}>
      <span className={`led ${q}`} />
      <span className="kind" style={{ background: KIND_COLOR[t?.kind ?? 'DI'] }}>{t?.kind}</span>
      <b>{m.name}</b> <small>{t?.label} · {m.via === 'tcp' ? m.host : `unit ${m.unit}`} · {used}/{t?.channels}</small>
    </div>
  );
}

// ---------------------------------------------------------------- peers
export function PeersView(ctx: PanelCtx) {
  const { project, update, build, ram, target, forced, varByPath, log } = ctx;
  const links = project.peers ?? [];
  const [sel, setSel] = useState<number | null>(links.length ? 0 : null);
  const [peerProj, setPeerProj] = useState<Record<string, Project>>({});
  const [filter, setFilter] = useState('');
  const setLinks = (fn: (l: PeerLink[]) => PeerLink[]) => update((p) => ({ ...p, peers: fn(p.peers ?? []) }));
  const patch = (i: number, pt: Partial<PeerLink>) => setLinks((ls) => ls.map((l, j) => (j === i ? { ...l, ...pt } : l)));
  const l = sel !== null ? links[sel] : undefined;
  const pp = l ? peerProj[l.name] : undefined;
  const offer = useMemo(() => (pp ? peerOffer(pp) : []), [pp]);
  const tags = project.tags ?? [];
  const online = !!(target && ram && build?.ok);
  const problems = build?.diagnostics.filter((d) => d.file === 'Peers') ?? [];
  const loadPeer = async () => {
    const f = await pickTextFile('.splcproj,.json');
    if (!f || !l) return;
    try { const p = JSON.parse(f.text) as Project; if (p.format !== 'splc-project') throw new Error('not a StamPLC project'); setPeerProj((x) => ({ ...x, [l.name]: p })); patch(sel!, { project: p.name }); log('info', `${p.name}: ${peerOffer(p).length} values served over Modbus`); } catch (e) { log('error', String(e)); }
  };
  const addItem = (it: PeerItem) => patch(sel!, { items: [...(l?.items ?? []), it] });
  const pick = (o: ReturnType<typeof peerOffer>[number], dir: 'read' | 'write') => {
    // local tag: existing with the same name, or a new one
    let local = o.name.replace(/\./g, '_').replace(/:/g, '_');
    if (!tags.some((t) => t.name.toUpperCase() === local.toUpperCase())) update((p) => ({ ...p, tags: [...(p.tags ?? []), { name: local, type: o.type, comment: `${dir === 'read' ? 'from' : 'to'} ${l!.name}: ${o.comment ?? o.name}` }] }));
    else local = tags.find((t) => t.name.toUpperCase() === local.toUpperCase())!.name;
    addItem({ dir, local, table: o.table, reg: o.reg, remote: o.name, swap: o.swap });
  };
  const okVar = l ? varByPath.get(`${l.name.toUpperCase()}_OK`) : undefined;
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Peer links <small>Lateral communication: variables read from or written to other StamPLCs over Modbus TCP</small></div>
      <div className="rio-layout">
        <div className="rio-tree">
          {links.map((x, i) => <div key={i} className={`rio-node ${sel === i ? 'sel' : ''}`} onClick={() => setSel(i)}><b>{x.name}</b> <small>{x.host} · {x.items.length} items{x.project ? ` · ${x.project}` : ''}</small></div>)}
          <div className="rio-add"><button onClick={() => { let n = links.length + 1; while (links.some((x) => x.name === `PEER${n}`)) n++; setLinks((ls) => [...ls, { name: `PEER${n}`, host: '192.168.1.51', periodMs: 500, items: [] }]); setSel(links.length); }}>+ Add peer</button></div>
          <div className="hint">The peer serves its values on its Modbus TCP server (tags with a Modbus register, and process objects). This PLC polls them as a Modbus TCP client: at most 4 different hosts together with the poll list.</div>
        </div>
        <div className="rio-detail">
          {!l ? <div className="hint">Add a peer link for each other controller this PLC exchanges data with.</div> : (
            <>
              <div className="form rio-form">
                <label>Name <input value={l.name} onChange={(e) => patch(sel!, { name: e.target.value.replace(/\W/g, '') })} /></label>
                <label>IP address <input value={l.host} onChange={(e) => patch(sel!, { host: e.target.value.trim() })} /></label>
                <label>Port <input className="num" value={l.port ?? 502} onChange={(e) => patch(sel!, { port: Number(e.target.value) || 502 })} /></label>
                <label>Unit <input className="num" value={l.unit ?? 1} onChange={(e) => patch(sel!, { unit: Number(e.target.value) || 1 })} /></label>
                <label>Period ms <input className="num" value={l.periodMs} onChange={(e) => patch(sel!, { periodMs: Math.max(10, Number(e.target.value) || 500) })} /></label>
                <button onClick={() => void loadPeer()}>Open peer project…</button>
                <button onClick={() => { setLinks((ls) => ls.filter((_, j) => j !== sel)); setSel(null); }}>Delete link</button>
              </div>
              {online && okVar && ram && <div className={`quality ${decodeVar(ram, okVar) ? 'good' : 'bad'}`}>Link {decodeVar(ram, okVar) ? 'GOOD' : 'BAD'}</div>}
              <table className="grid">
                <thead><tr><th style={{ width: 70 }}>Direction</th><th>Local tag</th><th>Peer value</th><th style={{ width: 70 }}>Table</th><th style={{ width: 80 }}>Register</th>{online && <th style={{ width: 130 }}>Value</th>}{online && <th style={{ width: 90 }}>Status</th>}<th style={{ width: 30 }}></th></tr></thead>
                <tbody>
                  {l.items.map((it, k) => {
                    const sv = varByPath.get(`${l.name.toUpperCase()}_ST[${k}]`);
                    const s = ram && sv ? Number(decodeVar(ram, sv)) : undefined;
                    return (
                      <tr key={k}>
                        <td><select className="cell" value={it.dir} onChange={(e) => patch(sel!, { items: l.items.map((x, j) => (j === k ? { ...x, dir: e.target.value as PeerItem['dir'] } : x)) })}><option value="read">read ←</option><option value="write">write →</option></select></td>
                        <td><select className="cell" value={it.local} onChange={(e) => patch(sel!, { items: l.items.map((x, j) => (j === k ? { ...x, local: e.target.value } : x)) })}>{[it.local, ...tags.map((t) => t.name).filter((n) => n !== it.local)].map((n) => <option key={n}>{n}</option>)}</select></td>
                        <td className="mono">{it.remote ?? ''}</td>
                        <td><select className="cell" value={it.table} onChange={(e) => patch(sel!, { items: l.items.map((x, j) => (j === k ? { ...x, table: e.target.value as PeerItem['table'] } : x)) })}>{['hr', 'ir', 'coil', 'di'].map((x) => <option key={x}>{x}</option>)}</select></td>
                        <td><input className="cell num" value={it.reg} onChange={(e) => patch(sel!, { items: l.items.map((x, j) => (j === k ? { ...x, reg: Number(e.target.value) || 0 } : x)) })} /></td>
                        {online && <LiveCell v={varByPath.get(it.local.toUpperCase())} ram={ram} target={target} forced={forced} onError={(x) => log('error', x)} />}
                        {online && <td className={s !== undefined && (s & 0xff) ? 'red' : ''}>{s === undefined ? '' : (s & 0xff) === 0 ? 'OK' : (s & 0xff) === 0xff ? 'timeout' : `exc ${s & 0xff}`}</td>}
                        <td><button className="tiny" onClick={() => patch(sel!, { items: l.items.filter((_, j) => j !== k) })}>✕</button></td>
                      </tr>
                    );
                  })}
                  {!l.items.length && <tr><td colSpan={8} className="muted">No items. Open the peer project to pick its values, or add one by register.</td></tr>}
                </tbody>
              </table>
              <button onClick={() => addItem({ dir: 'read', local: tags[0]?.name ?? '', table: 'hr', reg: 0 })}>+ Item by register</button>
              {pp && <>
                <div className="sub-title">Values served by {pp.name} <input placeholder="filter" value={filter} onChange={(e) => setFilter(e.target.value)} /></div>
                <table className="grid">
                  <thead><tr><th>Name</th><th>Type</th><th>Register</th><th>Comment</th><th style={{ width: 150 }}></th></tr></thead>
                  <tbody>{offer.filter((o) => !filter || `${o.name} ${o.comment ?? ''}`.toLowerCase().includes(filter.toLowerCase())).slice(0, 300).map((o) => (
                    <tr key={o.name}><td className="mono">{o.name}</td><td>{o.type}</td><td>{o.table} {o.reg}</td><td className="muted">{o.comment}</td>
                      <td><button className="tiny" onClick={() => pick(o, 'read')}>Read</button>{o.writable && <button className="tiny" onClick={() => pick(o, 'write')}>Write</button>}</td></tr>
                  ))}</tbody>
                </table>
              </>}
            </>
          )}
          {problems.length > 0 && <ul className="problems">{problems.map((d, i) => <li key={i} className={d.severity}>{d.message}</li>)}</ul>}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- commissioning
export function CommissioningView(ctx: PanelCtx & { user: string }) {
  const { project, update, build, ram, target, forced, varByPath, log } = ctx;
  const [tab, setTab] = useState<'loop' | 'force' | 'sim'>('loop');
  const [only, setOnly] = useState<'all' | 'open' | 'fail'>('all');
  const tags = project.tags ?? [];
  const onboard = tags.filter((t) => t.io && IO_CHANNELS.some((c) => c.addr === normAddr(t.io))).map((t) => ({ io: normAddr(t.io), tag: t.name, comment: t.comment }));
  const rows = loopCheckRows(project.remoteIo ?? [], onboard, project.loopChecks);
  const shown = rows.filter((r) => only === 'all' || (only === 'open' ? !r.check : r.check?.result === 'fail'));
  const done = rows.filter((r) => r.check?.result === 'ok').length;
  const online = !!(target && ram && build?.ok);
  const setCheck = (key: string, c: LoopCheck | undefined) => update((p) => { const lc = { ...(p.loopChecks ?? {}) }; if (c) lc[key] = c; else delete lc[key]; return { ...p, loopChecks: lc }; });
  const forcedVars = useMemo(() => (build?.vars ?? []).filter((v) => forced.has(v.addr)).slice(0, 300), [build, forced]);
  const ais = assignObjectRegisters(project.objects ?? []).filter((o) => o.type === 'DCS_AI');
  const exportCsv = () => {
    const lines = ['Module;Channel;Kind;Signal;Comment;Result;By;Date;Note', ...rows.map((r) => [r.module, r.channel, r.kind, r.signal, r.comment, r.check?.result ?? 'open', r.check?.by ?? '', r.check?.at ?? '', r.check?.note ?? ''].map((x) => String(x).replace(/;/g, ',')).join(';'))];
    void exportText(lines.join('\r\n'), `${project.name}-loop-check.csv`, 'csv');
  };
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Commissioning <small>loop check per channel, forces, simulation of analog inputs</small></div>
      <div className="tabs-inline">
        <button className={tab === 'loop' ? 'on' : ''} onClick={() => setTab('loop')}>Loop-check list ({done}/{rows.length})</button>
        <button className={tab === 'force' ? 'on' : ''} onClick={() => setTab('force')}>Forces ({forced.size})</button>
        <button className={tab === 'sim' ? 'on' : ''} onClick={() => setTab('sim')}>AI simulation ({ais.length})</button>
      </div>
      {tab === 'loop' && <>
        <div className="loop-progress"><div style={{ width: `${rows.length ? (100 * done) / rows.length : 0}%` }} /></div>
        <div className="form">
          <label>Show <select value={only} onChange={(e) => setOnly(e.target.value as typeof only)}><option value="all">all channels</option><option value="open">not checked</option><option value="fail">failed</option></select></label>
          <button onClick={exportCsv}>Export CSV</button>
          <span className="hint">Check each signal from the field device to the tag (and back for outputs), then mark it. Checked by: <b>{ctx.user}</b></span>
        </div>
        <table className="grid">
          <thead><tr><th>Module</th><th>Ch</th><th>Kind</th><th>Signal</th><th>Comment</th>{online && <th style={{ width: 130 }}>Live</th>}<th style={{ width: 90 }}>Result</th><th>Checked</th><th>Note</th><th style={{ width: 150 }}></th></tr></thead>
          <tbody>
            {shown.map((r) => {
              const v = r.signal ? varByPath.get(r.signal.toUpperCase()) : undefined;
              return (
                <tr key={r.key} className={r.check?.result === 'ok' ? 'ok-row' : r.check?.result === 'fail' ? 'fail-row' : ''}>
                  <td>{r.module}</td><td>{r.channel}</td><td><span className="kind" style={{ background: KIND_COLOR[r.kind] ?? '#555' }}>{r.kind}</span></td>
                  <td className="mono">{r.signal || <span className="muted">spare</span>}</td><td className="muted">{r.comment}</td>
                  {online && (v ? <LiveCell v={v} ram={ram} target={target} forced={forced} onError={(x) => log('error', x)} /> : <td />)}
                  <td>{r.check ? (r.check.result === 'ok' ? '✔ OK' : '✖ failed') : 'open'}</td>
                  <td className="muted">{r.check ? `${r.check.by}, ${new Date(r.check.at).toLocaleDateString()}` : ''}</td>
                  <td><input className="cell" value={r.check?.note ?? ''} disabled={!r.check} onChange={(e) => r.check && setCheck(r.key, { ...r.check, note: e.target.value })} /></td>
                  <td>{!r.signal ? null : <><button className="tiny" onClick={() => setCheck(r.key, { by: ctx.user, at: new Date().toISOString(), result: 'ok', note: r.check?.note })}>OK</button><button className="tiny" onClick={() => setCheck(r.key, { by: ctx.user, at: new Date().toISOString(), result: 'fail', note: r.check?.note })}>Fail</button>{r.check && <button className="tiny" onClick={() => setCheck(r.key, undefined)}>Reset</button>}</>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </>}
      {tab === 'force' && <>
        <div className="form">
          <button disabled={!target || !forced.size} onClick={() => target && void target.unforce(null).then(() => log('info', 'All forces removed'), (e) => log('error', String(e)))}>Remove all forces</button>
          <span className="hint">{target ? `${forced.size} forced byte(s) in the PLC. Forces stay active after the IDE disconnects; remove them before handing the plant over.` : 'Go online to see the forces in the PLC.'}</span>
        </div>
        <table className="grid">
          <thead><tr><th>Variable</th><th>Type</th><th>Address</th><th style={{ width: 160 }}>Value</th><th style={{ width: 80 }}></th></tr></thead>
          <tbody>
            {forcedVars.map((v) => (
              <tr key={v.path}><td className="mono">{v.path}</td><td>{v.type}</td><td className="mono">{v.addr}{v.bit !== null && v.bit !== undefined ? `.${v.bit}` : ''}</td>
                <td className="forced">{ram ? formatValue(v.type, decodeVar(ram, v)) : ''}</td>
                <td><button className="tiny" onClick={() => target && void target.unforce(v).catch((e) => log('error', String(e)))}>Remove</button></td></tr>
            ))}
            {!forcedVars.length && <tr><td colSpan={5} className="muted">No forces.</td></tr>}
          </tbody>
        </table>
      </>}
      {tab === 'sim' && <>
        <p className="hint">Every DCS_AI object has a simulation switch: with SIM on, the object uses SIM_VAL instead of the field value, and the operator tool shows "SIM". Use it to test logic and alarms before the field is wired.</p>
        <table className="grid">
          <thead><tr><th>Object</th><th>Comment</th>{online && <><th style={{ width: 120 }}>PV</th><th style={{ width: 120 }}>SIM</th><th style={{ width: 140 }}>SIM_VAL</th></>}</tr></thead>
          <tbody>
            {ais.map((o) => (
              <tr key={o.name}><td className="mono">{o.name}</td><td className="muted">{o.comment}</td>
                {online && <><LiveCell v={varByPath.get(`${o.name.toUpperCase()}.PV`)} ram={ram} target={target} forced={forced} onError={(x) => log('error', x)} />
                  <LiveCell v={varByPath.get(`${o.name.toUpperCase()}.SIM`)} ram={ram} target={target} forced={forced} onError={(x) => log('error', x)} />
                  <LiveCell v={varByPath.get(`${o.name.toUpperCase()}.SIM_VAL`)} ram={ram} target={target} forced={forced} onError={(x) => log('error', x)} /></>}
              </tr>
            ))}
            {!ais.length && <tr><td colSpan={5} className="muted">No analog input objects.</td></tr>}
          </tbody>
        </table>
      </>}
    </div>
  );
}

// ---------------------------------------------------------------- documentation
export function DocumentationView(ctx: PanelCtx & { user: string }) {
  const { project, build, log } = ctx;
  const [sections, setSections] = useState<Record<DocSection, boolean>>(() => Object.fromEntries(DOC_SECTIONS.map((s) => [s.id, true])) as Record<DocSection, boolean>);
  const [rev, setRev] = useState('A');
  const [author, setAuthor] = useState(ctx.user);
  const hash = build?.ok && build.image ? new DataView(build.image.buffer, build.image.byteOffset).getUint32(32, true).toString(16).padStart(8, '0') : undefined;
  const html = useMemo(() => projectDocument(project, { sections, revision: rev, author, buildHash: hash }), [project, sections, rev, author, hash]);
  const safe = project.name.replace(/[^\w.-]+/g, '_');
  return (
    <div className="editor-pane doc-pane">
      <div className="pane-title">Documentation <small>project handover document: title block, I/O lists, programs, cross reference</small></div>
      <div className="doc-checks">
        {DOC_SECTIONS.map((s) => <label key={s.id} className="doc-check"><input type="checkbox" checked={sections[s.id]} onChange={(e) => setSections((x) => ({ ...x, [s.id]: e.target.checked }))} /> {s.label}</label>)}
      </div>
      <div className="form">
        <label>Revision <input value={rev} onChange={(e) => setRev(e.target.value)} style={{ width: 60 }} /></label>
        <label>Author <input value={author} onChange={(e) => setAuthor(e.target.value)} /></label>
        {host?.printPdf && <button className="primary" onClick={() => void host!.printPdf!(html, `${safe}-documentation.pdf`).then((p) => p && log('info', `Documentation saved: ${p}`), (e) => log('error', String(e)))}>Save as PDF…</button>}
        <button onClick={() => void exportText(html, `${safe}-documentation.html`, 'html')}>Save as HTML…</button>
        {!hash && <span className="hint">Build the project first to print the build hash in the title block.</span>}
      </div>
      <iframe className="doc-preview" title="preview" srcDoc={html} sandbox="" />
    </div>
  );
}

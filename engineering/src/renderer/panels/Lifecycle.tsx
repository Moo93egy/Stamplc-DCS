import { useState } from 'react';
import { compareProjects, CompareItem, diffLines } from '../../core/compare';
import type { Project } from '../../core/project';
import type { HistoryRecord } from '../../core/protocol';
import { DeviceTarget } from '../target';
import type { PanelCtx } from './ctx';

const CHANGE_LABEL = { added: 'only on this PC', removed: 'only in the PLC', changed: 'different' } as const;

/** Compare the open project with the project archive stored in the connected PLC. */
export function CompareView(ctx: PanelCtx & { loadProject: (p: Project) => void }) {
  const { project, target, status, build, log } = ctx;
  const [plc, setPlc] = useState<Project | null>(null);
  const [items, setItems] = useState<CompareItem[] | null>(null);
  const [sel, setSel] = useState<CompareItem | null>(null);
  const [busy, setBusy] = useState(false);
  const dev = target instanceof DeviceTarget ? target : null;
  const localHash = build?.ok && build.image ? new DataView(build.image.buffer, build.image.byteOffset).getUint32(32, true) : null;
  const run = async () => {
    if (!dev) return;
    setBusy(true);
    try {
      const data = await dev.client.upload(1);
      if (!data) { log('warning', 'The PLC holds no project archive to compare with.'); setItems(null); return; }
      const p = JSON.parse(new TextDecoder().decode(data)) as Project;
      setPlc(p);
      setItems(compareProjects(project, p));
      setSel(null);
    } catch (e) { log('error', `Compare failed: ${(e as Error).message}`); }
    finally { setBusy(false); }
  };
  const groups = items ? [...new Set(items.map((i) => i.area))] : [];
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Compare with PLC <small>Online/offline compare of the project on this PC against the project stored in the controller with its last download.</small></div>
      <div className="toolbar small">
        <button className="primary" onClick={run} disabled={!dev || busy}>{busy ? 'Reading…' : 'Compare now'}</button>
        {!dev && <span className="muted">Connect to a StamPLC first (USB or Wi-Fi).</span>}
        {status?.buildHash !== undefined && <span className="muted">Running build {status.buildHash.toString(16).toUpperCase().padStart(8, '0')}{localHash !== null ? `, this PC builds ${localHash.toString(16).toUpperCase().padStart(8, '0')}` : ''}{localHash !== null && status.buildHash === localHash ? ' (identical code)' : ''}</span>}
        {plc && <button onClick={() => { if (confirm('Replace the project on this PC with the one from the PLC?')) ctx.loadProject(plc); }}>Take the PLC version</button>}
      </div>
      {items && items.length === 0 && <div className="msg info">No differences: the PLC holds exactly this project.</div>}
      {items && items.length > 0 && (
        <div className="compare">
          <table className="grid">
            <thead><tr><th>Area</th><th>Item</th><th>Difference</th><th>Detail</th></tr></thead>
            <tbody>
              {groups.flatMap((g) => items.filter((i) => i.area === g).map((i, k) => (
                <tr key={g + k} className={`${sel === i ? 'sel' : ''} ${i.change}`} onClick={() => setSel(i)} style={{ cursor: i.left !== undefined ? 'pointer' : undefined }}>
                  <td>{k === 0 ? g : ''}</td><td className="mono">{i.name}</td><td className={`chg ${i.change}`}>{CHANGE_LABEL[i.change]}</td><td>{i.detail}</td>
                </tr>
              )))}
            </tbody>
          </table>
          {sel && sel.left !== undefined && (
            <div className="diff">
              <div className="sub-title">{sel.name} <small>red: only in the PLC, green: only on this PC</small></div>
              <pre>{diffLines(sel.right ?? '', sel.left ?? '').map((l, i) => <div key={i} className={`dl ${l.op === '+' ? 'add' : l.op === '-' ? 'del' : ''}`}>{l.op === '=' ? ' ' : l.op} {l.text}</div>)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Download history kept in the PLC (firmware 0.3): who downloaded which version, when, and why. */
export function HistoryView(ctx: PanelCtx) {
  const { target, log } = ctx;
  const [rows, setRows] = useState<HistoryRecord[] | null>(null);
  const dev = target instanceof DeviceTarget ? target : null;
  const read = async () => {
    if (!dev) return;
    try { setRows((await dev.client.history()).slice().reverse()); }
    catch (e) { log('error', `Reading the download history failed: ${(e as Error).message}`); }
  };
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Download history <small>The last 20 downloads, kept in the controller (firmware 0.3 or later).</small></div>
      <div className="toolbar small">
        <button className="primary" onClick={read} disabled={!dev}>Read from PLC</button>
        {!dev && <span className="muted">Connect to a StamPLC first.</span>}
      </div>
      {rows && (
        <table className="grid">
          <thead><tr><th>Version</th><th>Time</th><th>User</th><th>Kind</th><th>Project</th><th>Build</th><th>Comment</th></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}><td>{r.version}</td><td className="mono">{new Date(r.time).toLocaleString()}</td><td>{r.user}</td><td>{r.mode === 'online' ? 'online change' : 'download'}</td><td>{r.project}</td><td className="mono">{(r.build_hash >>> 0).toString(16).toUpperCase().padStart(8, '0')}</td><td>{r.comment}</td></tr>
            ))}
            {!rows.length && <tr><td colSpan={7} className="muted c">No downloads recorded yet.</td></tr>}
          </tbody>
        </table>
      )}
    </div>
  );
}

// PLC hardware diagnostics view.
import { useEffect, useRef, useState } from 'react';
import type { HmiProject } from '../core/model';
import type { Engine } from '../core/engine';
import type { SimPlc } from '../core/simplc';
import { CAN_STATE, HW_BITS, RESET_REASON, deviceDiagSource, fmtUptime, simDiagSource, type DiagSnapshot, type DiagSource } from '../core/diag';
import { engineeringLink } from './host';

const Led = ({ on, color = '#2e9e44', label, x, y }: { on?: boolean; color?: string; label: string; x: number; y: number }) => (
  <g transform={`translate(${x},${y})`}>
    <circle r={9} fill={on ? color : '#4b5561'} stroke="#111" strokeWidth={1.5} />
    {on && <circle r={13} fill={color} opacity={0.25} />}
    <text y={26} textAnchor="middle" fontSize={11} fill="#cfd6de">{label}</text>
  </g>
);

function Board({ s }: { s: DiagSnapshot }) {
  const io = s.io;
  const rgb = io.led[0] ? '#ff3b30' : io.led[1] ? '#34c759' : io.led[2] ? '#0a84ff' : undefined;
  return (
    <svg width={560} height={250} className="diag-board">
      <rect x={1} y={1} width={558} height={248} rx={10} fill="#2b3036" stroke="#111" strokeWidth={2} />
      <text x={18} y={26} fontSize={13} fontWeight={700} fill="#e6ebf1">{s.device?.name ?? 'StamPLC'}</text>
      <text x={540} y={26} textAnchor="end" fontSize={11} fill="#9aa7b5">fw {s.device?.fw}</text>
      <rect x={18} y={40} width={150} height={86} rx={3} fill="#0b2a4a" stroke="#111" />
      <text x={93} y={72} textAnchor="middle" fontSize={14} fontWeight={700} fill={s.state === 'RUNNING' ? '#7CFC9A' : s.state === 'FAULTED' ? '#ff6b6b' : '#ffd54f'}>{s.state}</text>
      <text x={93} y={92} textAnchor="middle" fontSize={11} fill="#b5d3f5">{fmtUptime(s.uptimeMs)}</text>
      <text x={93} y={110} textAnchor="middle" fontSize={11} fill="#b5d3f5">{isNaN(s.io.temp) ? '' : `${s.io.temp.toFixed(1)} °C  ${s.io.vin.toFixed(1)} V`}</text>
      <circle cx={200} cy={60} r={10} fill={rgb ?? '#4b5561'} stroke="#111" strokeWidth={1.5} />
      <text x={200} y={86} textAnchor="middle" fontSize={11} fill="#cfd6de">RGB</text>
      <circle cx={240} cy={60} r={10} fill={io.buzzer ? '#ffb300' : '#4b5561'} stroke="#111" strokeWidth={1.5} />
      <text x={240} y={86} textAnchor="middle" fontSize={11} fill="#cfd6de">Buzzer</text>
      {['A', 'B', 'C'].map((k, i) => <g key={k}><circle cx={300 + i * 44} cy={60} r={14} fill={io.btn[i] ? '#0a84ff' : '#5d6670'} stroke="#111" strokeWidth={1.5} /><text x={300 + i * 44} y={65} textAnchor="middle" fontSize={13} fontWeight={700} fill="#fff">{k}</text></g>)}
      <text x={18} y={152} fontSize={11} fill="#9aa7b5">DIGITAL INPUTS (opto 5–36 V)</text>
      {io.di.map((on, i) => <Led key={i} on={on} label={`DI${i + 1}`} x={30 + i * 40} y={175} />)}
      <text x={360} y={152} fontSize={11} fill="#9aa7b5">RELAY OUTPUTS</text>
      {io.relays.map((on, i) => <Led key={i} on={on} color="#ff9f0a" label={`R${i + 1}`} x={372 + i * 46} y={175} />)}
    </svg>
  );
}

const Bar = ({ v, max, warn, label, text }: { v: number; max: number; warn: number; label: string; text: string }) => (
  <div className="dbar"><span>{label}</span><div><i style={{ width: `${Math.min(100, (v / max) * 100)}%`, background: v >= warn ? '#d32f2f' : '#3a6ea5' }} /></div><b>{text}</b></div>
);

export function DiagnosticsPage({ project, sim, eng, confirm, simTarget, onStartSim }: { project: HmiProject; sim: SimPlc | null; eng: Engine; confirm(t: string): Promise<boolean>; simTarget?: boolean; onStartSim?(): Promise<unknown> }) {
  const [src, setSrc] = useState<DiagSource | null>(null);
  const [snap, setSnap] = useState<DiagSnapshot | null>(null);
  const [err, setErr] = useState('');
  const [log, setLog] = useState('');
  const [busy, setBusy] = useState(false);
  const srcRef = useRef<DiagSource | null>(null);

  useEffect(() => { if (sim) { const s = simDiagSource(sim); srcRef.current = s; setSrc(s); } return () => { srcRef.current?.close(); srcRef.current = null; }; }, [sim]);
  useEffect(() => {
    if (!src) return;
    let alive = true;
    const tick = async () => {
      try { const s = await src.read(); if (alive) { setSnap(s); setErr(''); } }
      catch (e) { if (alive) setErr(e instanceof Error ? e.message : String(e)); }
      if (alive) timer = setTimeout(tick, 1000);
    };
    let timer = setTimeout(tick, 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [src]);

  const connect = async () => {
    if (!(await confirm(`Open the diagnostics link to ${project.plc.host}:5020? The PLC serves one engineering connection: if StamPLC Engineering is online it will be disconnected while this page is open. The operator connection (Modbus) is not affected.`))) return;
    setBusy(true); setErr('');
    try {
      const link = await engineeringLink(project.plc.host);
      link.onClose(() => { setErr('Diagnostics link closed by the PLC (another engineering client connected?)'); setSrc(null); });
      const s = await deviceDiagSource(link);
      srcRef.current = s; setSrc(s);
      eng.log('SYSTEM', `Diagnostics link opened to ${s.name}`);
    } catch (e) { setErr(`Could not open the diagnostics link: ${e instanceof Error ? e.message : e}`); }
    setBusy(false);
  };
  const disconnect = () => { srcRef.current?.close(); srcRef.current = null; setSrc(null); setSnap(null); eng.log('SYSTEM', 'Diagnostics link closed'); };

  const taskNames = project.plcProject?.tasks ?? [];
  const d = snap?.diag;
  const st = eng.client?.stats;
  return (
    <div className="page diag">
      <div className="page-head">
        <h2>PLC diagnostics</h2>
        {!sim && simTarget && onStartSim && <button className="primary" onClick={() => void onStartSim()}>Start simulator</button>}
        {!sim && !simTarget && (src ? <button onClick={disconnect}>Close diagnostics link</button> : <button className="primary" disabled={busy} onClick={() => void connect()}>{busy ? 'Connecting…' : `Connect to ${project.plc.host}`}</button>)}
        {src && <span className="pill link-online">{src.name}</span>}
        {snap && <span className="dim">updated {new Date(snap.t).toLocaleTimeString()}</span>}
      </div>
      {err && <div className="fp-err">{err}</div>}
      <div className="diag-grid">
        <section>
          <h3>Operator link (Modbus TCP)</h3>
          <table className="kv"><tbody>
            <tr><td>State</td><td><span className={`pill link-${eng.state}`}>{eng.state}</span> {eng.linkName}</td></tr>
            <tr><td>Requests / errors / timeouts</td><td className="mono">{st ? `${st.req} / ${st.err} / ${st.timeouts}` : '-'}</td></tr>
            <tr><td>Answer time</td><td className="mono">{st ? `${st.lastRttMs} ms` : '-'}</td></tr>
            <tr><td>Poll cycle</td><td className="mono">{eng.cycleMs} ms (set {project.plc.pollMs} ms)</td></tr>
            <tr><td>Tags polled</td><td className="mono">{project.tags.filter((t) => t.table).length} of {project.tags.length}, {project.tags.filter((t) => t.table && eng.get(t.name).q === 'bad').length} bad</td></tr>
          </tbody></table>
        </section>
        {!snap && !sim && <section><h3>Controller</h3><p className="hint">{simTarget ? 'The data source is the built-in simulator. Start it (or press Connect) to see the simulated controller and board.' : <>Controller, hardware and communication diagnostics come over the engineering link. Press Connect; the link stays open only while this page is shown.</>}</p></section>}
        {snap && <>
          <section className="wide"><Board s={snap} /></section>
          <section>
            <h3>Controller</h3>
            <table className="kv"><tbody>
              <tr><td>State</td><td><b className={snap.state === 'RUNNING' ? 'ok' : 'red'}>{snap.state}</b>{snap.fault ? ` · ${snap.fault}` : ''}</td></tr>
              <tr><td>Device</td><td>{snap.device?.name} · fw {snap.device?.fw}</td></tr>
              <tr><td>MAC</td><td className="mono">{snap.device?.mac}</td></tr>
              <tr><td>Up time</td><td className="mono">{fmtUptime(snap.uptimeMs)}</td></tr>
              {d && <tr><td>Last reset</td><td>{RESET_REASON[d.resetReason] ?? d.resetReason}</td></tr>}
              {snap.forces !== undefined && <tr><td>Forced values</td><td className={snap.forces ? 'red' : ''}>{snap.forces ? `${snap.forces} force entries active` : 'none'}</td></tr>}
            </tbody></table>
          </section>
          <section>
            <h3>Resources</h3>
            {d ? <>
              <Bar label="CPU load" v={d.cpuLoad} max={100} warn={80} text={`${d.cpuLoad} %`} />
              <Bar label="Heap used" v={320 - d.freeHeap / 1024} max={320} warn={290} text={`${(d.freeHeap / 1024).toFixed(0)} KB free (min ${(d.minFreeHeap / 1024).toFixed(0)})`} />
              <Bar label="Chip temp" v={d.chipTemp} max={100} warn={80} text={`${d.chipTemp.toFixed(1)} °C`} />
            </> : <p className="hint">This firmware does not report DIAG.</p>}
            <Bar label="Board temp" v={snap.io.temp} max={100} warn={60} text={`${snap.io.temp.toFixed(1)} °C`} />
            <Bar label="Supply" v={snap.io.vin} max={36} warn={30} text={`${snap.io.vin.toFixed(2)} V · ${snap.io.amps.toFixed(3)} A`} />
          </section>
          <section>
            <h3>Tasks</h3>
            <table className="grid small"><thead><tr><th>Task</th><th>Interval</th><th>Cycles</th><th>Last µs</th><th>Max µs</th><th>Overruns</th></tr></thead><tbody>
              {snap.tasks.map((t, i) => <tr key={i}><td>{taskNames[i]?.name ?? `Task ${i}`}</td><td>{taskNames[i] ? `${taskNames[i].intervalMs} ms` : ''}</td><td className="mono r">{t.cycles}</td><td className="mono r">{t.lastUs}</td><td className="mono r">{t.maxUs}</td><td className={`mono r ${t.overruns ? 'red' : ''}`}>{t.overruns}</td></tr>)}
            </tbody></table>
          </section>
          <section>
            <h3>Hardware modules</h3>
            {d ? <table className="kv"><tbody>{HW_BITS.map((h, i) => <tr key={h}><td>{h}</td><td>{d.hwOk & (1 << i) ? <b className="ok">OK</b> : <b className={i === 6 ? 'dim' : 'red'}>{i === 6 ? 'no card' : 'NOT RESPONDING'}</b>}</td></tr>)}</tbody></table> : <p className="hint">Not reported by this firmware.</p>}
          </section>
          <section>
            <h3>Network and fieldbus</h3>
            <table className="kv"><tbody>
              {snap.wifi && <tr><td>Wi-Fi</td><td>{snap.wifi.state} {snap.wifi.ssid} · {snap.wifi.ip} · {snap.wifi.rssi} dBm</td></tr>}
              {d && <>
                <tr><td>Modbus TCP server</td><td className="mono">{d.tcp.clients} clients · {d.tcp.req} req · {d.tcp.err} exc</td></tr>
                <tr><td>RS485 Modbus RTU</td><td className="mono">rx {d.rtu.rx} · tx {d.rtu.tx} · err {d.rtu.err}</td></tr>
                <tr><td>CAN</td><td className="mono">{CAN_STATE[d.can.state] ?? d.can.state} · rx {d.can.rx} · tx {d.can.tx} · err {d.can.err}</td></tr>
                {d.poll.map((p, i) => <tr key={i}><td>Poll {i + 1}</td><td className="mono">ok {p.ok} · err {p.err} · {p.lastExc === 0 ? 'ok' : p.lastExc === 0xff ? 'timeout' : `exception ${p.lastExc}`}</td></tr>)}
              </>}
            </tbody></table>
          </section>
          <section className="wide">
            <h3>Device log <button disabled={!src} onClick={async () => { try { const t = await src!.readLog(); setLog((l) => `${l}${t}`.slice(-20000) || '(no new lines)'); } catch (e) { setErr(String(e)); } }}>Read log</button> <button onClick={() => setLog('')}>Clear</button></h3>
            <pre className="devlog">{log || '(empty)'}</pre>
          </section>
        </>}
      </div>
    </div>
  );
}

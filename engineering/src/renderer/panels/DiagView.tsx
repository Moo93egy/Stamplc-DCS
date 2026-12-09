import { useEffect, useRef, useState } from 'react';
import { CAN_STATE, DeviceDiag, HW_BITS, RESET_REASON } from '../../core/protocol';
import { defaultComms } from '../../core/devconfig';
import { IO_CHANNELS, normAddr } from '../../core/tags';
import { DeviceTarget } from '../target';
import type { PanelCtx } from './ctx';

const fmtUptime = (ms: number) => { const s = Math.floor(ms / 1000); const d = Math.floor(s / 86400); return `${d ? d + 'd ' : ''}${String(Math.floor((s % 86400) / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const EXC: Record<number, string> = { 0: 'OK', 1: 'illegal function', 2: 'illegal address', 3: 'illegal value', 4: 'device failure', 6: 'busy', 10: 'gateway path', 11: 'gateway target', 255: 'timeout / not polled yet' };
const HEAP_TOTAL = 320 * 1024;

function Bar({ value, max, warn = 0.7, bad = 0.9, label }: { value: number; max: number; warn?: number; bad?: number; label: string }) {
  const f = max > 0 ? Math.min(1, value / max) : 0;
  return <div className="bar" title={label}><div className={`fill ${f >= bad ? 'bad' : f >= warn ? 'warn' : ''}`} style={{ width: `${f * 100}%` }} /><span>{label}</span></div>;
}

/** Controller, hardware, I/O and communication diagnostics of the connected StamPLC (or the simulator). */
export function DiagView(ctx: PanelCtx) {
  const { project, target, status, ram, forced, log } = ctx;
  const [diag, setDiag] = useState<DeviceDiag | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [wifi, setWifi] = useState<{ state: string; ip: string; rssi: number; ssid: string } | null>(null);
  const [logText, setLogText] = useState('');
  const [ssid, setSsid] = useState(''); const [pass, setPass] = useState('');
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (!target) { setDiag(null); setWifi(null); return; }
    let stop = false, n = 0;
    const loop = async () => {
      while (!stop) {
        try {
          const d = await target.diag();
          if (stop) break;
          setDiag(d); setUnsupported(d === null);
          if (n++ % 5 === 0) setWifi(await target.wifi());
        } catch { /* connection errors are reported by the main loop */ }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    loop();
    return () => { stop = true; };
  }, [target]);

  const readLog = async () => {
    if (!target) return;
    try { const t = await target.readLog(); setLogText((x) => (x + (t ? (x && !x.endsWith('\n') ? '\n' : '') + t : '')).slice(-20000)); setTimeout(() => logRef.current?.scrollTo(0, 1e9), 0); }
    catch (e) { log('error', `Log read failed: ${(e as Error).message}`); }
  };
  const dev = target instanceof DeviceTarget ? target : null;
  const bit = (addr: number, b: number) => !!ram && ((ram[addr] >> b) & 1) === 1;
  const real = (addr: number) => (ram ? new DataView(ram.buffer, ram.byteOffset).getFloat32(addr, true) : NaN);
  const tagFor = (addr: string) => (project.tags ?? []).find((t) => normAddr(t.io) === addr)?.name;
  const comms = project.comms ?? defaultComms();

  if (!target) return (
    <div className="editor-pane scroll"><div className="pane-title">Diagnostics</div>
      <div className="empty">Connect to a StamPLC (USB or Wi-Fi) or start the simulator to see controller, hardware, I/O and communication status.</div></div>
  );
  return (
    <div className="editor-pane scroll diag">
      <div className="pane-title">Diagnostics <small>{status?.info ?? ''} · refreshed every second</small></div>
      {unsupported && <div className="msg warning">This firmware does not report hardware diagnostics (DIAG). Update to firmware 0.2 for chip, memory and communication status. Controller and I/O status below still work.</div>}
      <div className="cards">
        <fieldset>
          <legend>Controller</legend>
          <div className="kv"><span>State</span><b className={`state ${status?.state.toLowerCase() ?? ''}`}>{status?.state ?? '—'}</b></div>
          {status?.fault && <div className="kv"><span>Fault</span><b className="bad">{status.fault}</b></div>}
          {dev?.info && <div className="kv"><span>Device</span><b>{dev.info.deviceName} · fw {dev.info.fwVersion} · {dev.info.mac}</b></div>}
          {diag && <div className="kv"><span>Up time</span><b>{fmtUptime(diag.uptimeMs)}</b></div>}
          {diag && <div className="kv"><span>Last reset</span><b className={[4, 5, 6, 7, 9].includes(diag.resetReason) ? 'bad' : ''}>{RESET_REASON[diag.resetReason] ?? diag.resetReason}</b></div>}
          <div className="sub-title">Tasks</div>
          {(status?.tasks ?? []).map((t, i) => {
            const task = project.tasks[i];
            const iv = (task?.intervalMs ?? 10) * 1000;
            const ov = (t as { overruns?: number }).overruns;
            return (
              <div key={i} className="task-diag">
                <span>{task?.name ?? `Task ${i}`} <small>{task?.intervalMs} ms</small></span>
                <Bar value={t.maxUs} max={iv} label={`${t.lastUs} µs (max ${t.maxUs} µs) of ${iv} µs`} />
                <small className="muted">{t.cycles} cycles{ov ? ` · ${ov} overruns` : ''}</small>
              </div>
            );
          })}
        </fieldset>

        <fieldset>
          <legend>Resources and power</legend>
          {diag && <Bar value={diag.cpuLoad} max={100} label={`CPU load ${diag.cpuLoad} %`} />}
          {diag && <Bar value={HEAP_TOTAL - diag.freeHeap} max={HEAP_TOTAL} label={`Heap free ${(diag.freeHeap / 1024).toFixed(0)} KB (lowest ${(diag.minFreeHeap / 1024).toFixed(0)} KB)`} />}
          {diag && <div className="kv"><span>Chip temperature</span><b>{diag.chipTemp.toFixed(1)} °C</b></div>}
          <div className="kv"><span>Board temperature</span><b>{Number.isNaN(real(4)) ? '—' : `${real(4).toFixed(1)} °C`}</b></div>
          <div className="kv"><span>Supply voltage</span><b className={real(8) < 9 ? 'bad' : ''}>{Number.isNaN(real(8)) ? '—' : `${real(8).toFixed(2)} V`}</b></div>
          <div className="kv"><span>Supply current</span><b>{Number.isNaN(real(12)) ? '—' : `${real(12).toFixed(3)} A`}</b></div>
          <div className="kv"><span>Wi-Fi</span><b>{wifi ? `${wifi.state}${wifi.ssid ? ' to ' + wifi.ssid : ''}${wifi.ip && wifi.ip !== '0.0.0.0' ? ' · ' + wifi.ip : ''}${wifi.rssi ? ` · ${wifi.rssi} dBm` : ''}` : '—'}</b></div>
        </fieldset>

        <fieldset>
          <legend>Hardware modules</legend>
          {HW_BITS.map((name, i) => (
            <div key={name} className="kv"><span><i className={`dot ${!diag ? '' : diag.hwOk & (1 << i) ? 'ok' : i === 6 ? 'off' : 'bad'}`} />{name}</span>
              <b>{!diag ? '—' : diag.hwOk & (1 << i) ? (i === 6 ? 'inserted' : 'OK') : i === 6 ? 'not used' : 'not responding'}</b></div>
          ))}
        </fieldset>
      </div>

      <fieldset className="io-diag">
        <legend>I/O status {forced.size > 0 && <span className="forced-badge">{forced.size} forced byte(s)</span>}</legend>
        <div className="io-strip">
          {IO_CHANNELS.map((c) => {
            if (c.type !== 'BOOL') return null;
            const on = bit(c.byte, c.bit!);
            return (
              <div key={c.addr} className={`io-cell ${c.dir} ${on ? 'on' : ''} ${forced.has(c.byte) ? 'forced' : ''}`} title={`${c.addr} ${c.signal}`}>
                <div className="led" /><b>{c.suggested}</b><small>{tagFor(c.addr) ?? c.addr}</small>
              </div>
            );
          })}
        </div>
      </fieldset>

      <fieldset>
        <legend>Communication</legend>
        <table className="grid compact">
          <thead><tr><th>Interface</th><th>Configuration</th><th>State</th><th>Received</th><th>Sent</th><th>Errors</th></tr></thead>
          <tbody>
            <tr><td>RS485</td><td>{comms.rs485.mode === 'device' ? 'device setting' : comms.rs485.mode.replace(/_/g, ' ')}</td><td>{diag ? (diag.rtu.rx || diag.rtu.tx ? 'active' : 'idle') : '—'}</td><td>{diag?.rtu.rx ?? '—'}</td><td>{diag?.rtu.tx ?? '—'}</td><td className={diag?.rtu.err ? 'bad' : ''}>{diag?.rtu.err ?? '—'}</td></tr>
            <tr><td>Modbus TCP server</td><td>{comms.modbusTcp.server ? `port ${comms.modbusTcp.port}` : 'off'}</td><td>{diag ? `${diag.tcp.clients} client(s)` : '—'}</td><td>{diag?.tcp.req ?? '—'}</td><td /><td className={diag?.tcp.err ? 'bad' : ''}>{diag?.tcp.err ?? '—'}</td></tr>
            <tr><td>CAN</td><td>{comms.can.enabled ? `${comms.can.bitrate / 1000} kbit/s` : 'off'}</td><td className={diag && diag.can.state >= 2 ? 'bad' : ''}>{diag ? CAN_STATE[diag.can.state] ?? diag.can.state : '—'}</td><td>{diag?.can.rx ?? '—'}</td><td>{diag?.can.tx ?? '—'}</td><td className={diag?.can.err ? 'bad' : ''}>{diag?.can.err ?? '—'}</td></tr>
          </tbody>
        </table>
        {comms.poll.length > 0 && (
          <table className="grid compact">
            <thead><tr><th>#</th><th>Poll target</th><th>Function</th><th>Tag</th><th>Good</th><th>Failed</th><th>Last result</th></tr></thead>
            <tbody>{comms.poll.map((p, i) => {
              const d = diag?.poll[i];
              return (
                <tr key={i} className={d && d.lastExc !== 0 ? 'warnrow' : ''}>
                  <td>{i + 1}</td><td>{p.via === 'tcp' ? `${p.host}:${p.port ?? 502}` : 'RS485'} unit {p.unit}</td><td>FC{p.fc} @ {p.start}</td><td>{p.tag}</td>
                  <td>{d?.ok ?? '—'}</td><td>{d?.err ?? '—'}</td><td>{d ? <><i className={`dot ${d.lastExc === 0 ? 'ok' : 'bad'}`} />{EXC[d.lastExc] ?? `exception ${d.lastExc}`}</> : '—'}</td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
      </fieldset>

      <div className="cards">
        <fieldset style={{ flex: 2 }}>
          <legend>Device log</legend>
          <div className="row"><button onClick={readLog}>Read log</button><button onClick={() => setLogText('')}>Clear</button></div>
          <pre ref={logRef} className="code log">{logText || 'Press Read log to fetch the messages buffered on the device (TRACE output, faults, configuration warnings).'}</pre>
        </fieldset>
        {dev && (
          <fieldset>
            <legend>Device settings</legend>
            <label>Wi-Fi network (SSID)<input value={ssid} onChange={(e) => setSsid(e.target.value)} placeholder={wifi?.ssid || ''} /></label>
            <label>Password<input type="password" value={pass} onChange={(e) => setPass(e.target.value)} /></label>
            <div className="row">
              <button onClick={() => dev.client.setWifi(ssid, pass).then(() => log('info', ssid ? `Wi-Fi set to ${ssid}.` : 'Wi-Fi disabled.')).catch((e) => log('error', `Wi-Fi: ${(e as Error).message}`))}>Apply Wi-Fi</button>
              <button onClick={() => dev.client.rtcSet(BigInt(Math.floor(Date.now() / 1000))).then(() => log('info', 'Device clock set to PC time.')).catch((e) => log('error', `Clock: ${(e as Error).message}`))}>Set clock to PC time</button>
            </div>
          </fieldset>
        )}
      </div>
    </div>
  );
}

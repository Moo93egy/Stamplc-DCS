import { BAUDS, CAN_BITRATES, CanRx, CanTx, CommsSettings, defaultComms, defaultMqtt, FC_LABEL, MqttSettings, PollEntry } from '../../core/devconfig';
import { parseModbus, modbusWidth, TABLE_LABEL } from '../../core/tags';
import type { PanelCtx } from './ctx';

const hex = (n: number) => '0x' + n.toString(16).toUpperCase();
const parseId = (s: string) => { const t = s.trim(); const n = /^0x/i.test(t) ? parseInt(t.slice(2), 16) : parseInt(t, 10); return Number.isFinite(n) ? n : 0; };

/** Industrial communication of the StamPLC: network, RS485 Modbus RTU, Modbus TCP, CAN. */
export function CommsView(ctx: PanelCtx) {
  const { project, update, build, openTab } = ctx;
  const c: CommsSettings = project.comms ?? defaultComms();
  const set = (fn: (c: CommsSettings) => CommsSettings) => update((p) => ({ ...p, comms: fn(p.comms ?? defaultComms()) }));
  const tags = project.tags ?? [];
  const tagNames = tags.map((t) => t.name);
  const mapped = tags.map((t) => ({ t, r: parseModbus(t.modbus) })).filter((x) => x.r).sort((a, b) => (a.r!.table === b.r!.table ? a.r!.reg - b.r!.reg : a.r!.table.localeCompare(b.r!.table)));
  const problems = build?.diagnostics.filter((d) => d.file === 'Communication') ?? [];

  const pollPatch = (i: number, pt: Partial<PollEntry>) => set((x) => ({ ...x, poll: x.poll.map((p, j) => (j === i ? { ...p, ...pt } : p)) }));
  const rxPatch = (i: number, pt: Partial<CanRx>) => set((x) => ({ ...x, can: { ...x.can, rx: x.can.rx.map((p, j) => (j === i ? { ...p, ...pt } : p)) } }));
  const mq: MqttSettings = { ...defaultMqtt(), ...(c.mqtt ?? {}) };
  const mqPatch = (pt: Partial<MqttSettings>) => set((x) => ({ ...x, mqtt: { ...defaultMqtt(), ...(x.mqtt ?? {}), ...pt } }));
  const mqttTags = tags.filter((t) => t.mqtt);
  const txPatch = (i: number, pt: Partial<CanTx>) => set((x) => ({ ...x, can: { ...x.can, tx: x.can.tx.map((p, j) => (j === i ? { ...p, ...pt } : p)) } }));
  const tagSelect = (value: string | undefined, onChange: (v: string) => void, optional = false) => (
    <select className="cell" value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">{optional ? '—' : 'choose tag'}</option>
      {tagNames.map((n) => <option key={n} value={n}>{n}</option>)}
      {value && !tagNames.includes(value) && <option value={value}>{value} (missing)</option>}
    </select>
  );

  return (
    <div className="editor-pane scroll comms">
      <div className="pane-title">Communication <small>Settings travel with every download (device firmware 0.2 or later). Variables are exchanged at the cycle boundary of the first task.</small></div>
      {problems.length > 0 && <div className="problems">{problems.map((d, i) => <div key={i} className={`msg ${d.severity}`}>{d.message}</div>)}</div>}

      <div className="cards">
        <fieldset>
          <legend>Network (Wi-Fi)</legend>
          <label className="inline"><input type="checkbox" checked={c.net.dhcp} onChange={(e) => set((x) => ({ ...x, net: { ...x.net, dhcp: e.target.checked } }))} /> Get address by DHCP</label>
          {!c.net.dhcp && (['ip', 'mask', 'gw'] as const).map((k) => (
            <label key={k}>{{ ip: 'IP address', mask: 'Subnet mask', gw: 'Gateway' }[k]}<input value={c.net[k]} onChange={(e) => set((x) => ({ ...x, net: { ...x.net, [k]: e.target.value } }))} /></label>
          ))}
          <label>Host name<input value={c.net.hostname} placeholder="device default" onChange={(e) => set((x) => ({ ...x, net: { ...x.net, hostname: e.target.value } }))} /></label>
          <div className="hint">The Wi-Fi network name and password are set on the device (Diagnostics page or the device screen), never stored in the project.</div>
        </fieldset>

        <fieldset>
          <legend>RS485 port</legend>
          <label>Mode
            <select value={c.rs485.mode} onChange={(e) => set((x) => ({ ...x, rs485: { ...x.rs485, mode: e.target.value as CommsSettings['rs485']['mode'] } }))}>
              <option value="device">Keep device setting (Modbus RTU slave)</option>
              <option value="off">Off</option>
              <option value="modbus_rtu_slave">Modbus RTU slave</option>
              <option value="modbus_rtu_master">Modbus RTU master</option>
            </select>
          </label>
          {c.rs485.mode !== 'device' && c.rs485.mode !== 'off' && (
            <>
              <div className="row">
                <label>Baud<select value={c.rs485.baud} onChange={(e) => set((x) => ({ ...x, rs485: { ...x.rs485, baud: +e.target.value } }))}>{BAUDS.map((b) => <option key={b}>{b}</option>)}</select></label>
                <label>Parity<select value={c.rs485.parity} onChange={(e) => set((x) => ({ ...x, rs485: { ...x.rs485, parity: e.target.value as 'N' } }))}><option value="N">None</option><option value="E">Even</option><option value="O">Odd</option></select></label>
                <label>Stop<select value={c.rs485.stop} onChange={(e) => set((x) => ({ ...x, rs485: { ...x.rs485, stop: +e.target.value as 1 } }))}><option>1</option><option>2</option></select></label>
              </div>
              {c.rs485.mode === 'modbus_rtu_slave'
                ? <label>Slave address (unit id)<input type="number" min={1} max={247} value={c.rs485.unitId} onChange={(e) => set((x) => ({ ...x, rs485: { ...x.rs485, unitId: +e.target.value } }))} /></label>
                : <label>Response timeout (ms)<input type="number" min={20} value={c.rs485.timeoutMs} onChange={(e) => set((x) => ({ ...x, rs485: { ...x.rs485, timeoutMs: +e.target.value } }))} /></label>}
            </>
          )}
          <div className="hint">TX G0, RX G39, direction G46. 8 data bits.</div>
        </fieldset>

        <fieldset>
          <legend>Modbus TCP server</legend>
          <label className="inline"><input type="checkbox" checked={c.modbusTcp.server} onChange={(e) => set((x) => ({ ...x, modbusTcp: { ...x.modbusTcp, server: e.target.checked } }))} /> Enabled</label>
          <div className="row">
            <label>Port<input type="number" value={c.modbusTcp.port} onChange={(e) => set((x) => ({ ...x, modbusTcp: { ...x.modbusTcp, port: +e.target.value } }))} /></label>
            <label>Unit id<input type="number" min={1} max={247} value={c.modbusTcp.unitId} onChange={(e) => set((x) => ({ ...x, modbusTcp: { ...x.modbusTcp, unitId: +e.target.value } }))} /></label>
          </div>
          <label className="inline"><input type="checkbox" checked={!!c.swapWords} onChange={(e) => set((x) => ({ ...x, swapWords: e.target.checked || undefined }))} /> Low word first for 32/64-bit values</label>
          <label title="Only these operator stations may write (Modbus has no password). Reads stay open. Firmware 0.3.">Write allowed from
            <input value={(c.allowWrite ?? []).join(', ')} placeholder="any client" onChange={(e) => set((x) => ({ ...x, allowWrite: e.target.value.split(/[ ,;]+/).filter(Boolean) }))} /></label>
        </fieldset>

        <fieldset>
          <legend>MQTT publisher</legend>
          <label className="inline"><input type="checkbox" checked={mq.enabled} onChange={(e) => mqPatch({ enabled: e.target.checked })} /> Publish to a broker (firmware 0.5)</label>
          <div className="row">
            <label>Broker host<input value={mq.host} placeholder="192.168.1.10 or broker.local" onChange={(e) => mqPatch({ host: e.target.value })} /></label>
            <label>Port<input type="number" value={mq.port} onChange={(e) => mqPatch({ port: +e.target.value })} /></label>
          </div>
          <div className="row">
            <label>Client id<input value={mq.clientId} placeholder="device name" onChange={(e) => mqPatch({ clientId: e.target.value })} /></label>
            <label>Base topic<input value={mq.baseTopic} placeholder="stamplc/<device name>" onChange={(e) => mqPatch({ baseTopic: e.target.value })} /></label>
          </div>
          <div className="row">
            <label>User<input value={mq.user} onChange={(e) => mqPatch({ user: e.target.value })} /></label>
            <label title="Stored in the project file and sent to the device in the configuration">Password<input type="password" value={mq.password} onChange={(e) => mqPatch({ password: e.target.value })} /></label>
          </div>
          <div className="row">
            <label title="How often the device checks the published tags for changes">Scan (ms)<input type="number" value={mq.scanMs} onChange={(e) => mqPatch({ scanMs: +e.target.value })} /></label>
            <label title="Republish every value at this period; 0 = only on change">Republish (ms)<input type="number" value={mq.publishMs} onChange={(e) => mqPatch({ publishMs: +e.target.value })} /></label>
            <label>Keep-alive (s)<input type="number" value={mq.keepaliveS} onChange={(e) => mqPatch({ keepaliveS: +e.target.value })} /></label>
          </div>
          <div className="row">
            <label title="While the broker cannot be reached, changes are kept in flash and sent later with their original time stamps. 0 = off.">Store-and-forward (KiB)<input type="number" min={0} max={1024} value={mq.bufferKb} onChange={(e) => mqPatch({ bufferKb: +e.target.value })} /></label>
          </div>
          <label className="inline"><input type="checkbox" checked={mq.retain} onChange={(e) => mqPatch({ retain: e.target.checked })} /> Retained value messages</label>
          <label className="inline"><input type="checkbox" checked={mq.soe} onChange={(e) => mqPatch({ soe: e.target.checked })} /> Publish sequence of events to &lt;base&gt;/soe</label>
          <div className="hint">{mqttTags.length ? `${mqttTags.length} tag(s) published: ${mqttTags.slice(0, 8).map((t) => t.name).join(', ')}${mqttTags.length > 8 ? ' …' : ''}` : 'No tag is published yet. Tick MQTT in the '}{!mqttTags.length && <a onClick={() => openTab('tags')}>variable list</a>}{!mqttTags.length && '.'} Payload {'{"v":value,"ts":ms}'}; status on &lt;base&gt;/status.</div>
        </fieldset>

        <fieldset>
          <legend>Clock and fail-safe outputs</legend>
          <label title="The device sets its real-time clock from this server every 10 minutes (firmware 0.3)">SNTP time server
            <input value={c.ntp ?? ''} placeholder="off, e.g. pool.ntp.org" onChange={(e) => set((x) => ({ ...x, ntp: e.target.value || undefined }))} /></label>
          <div className="hint">State of each output when the PLC stops or faults (firmware 0.3). Power-up is always off.</div>
          <table className="grid compact">
            <tbody>
              {['%QX0.0', '%QX0.1', '%QX0.2', '%QX0.3', '%QX1.0', '%QX1.1', '%QX1.2', '%QX1.3'].map((a, i) => {
                const owner = tags.find((t) => (t.io ?? '').toUpperCase() === a)?.name;
                return (
                  <tr key={a}>
                    <td className="mono">{a}</td><td>{['Relay 1', 'Relay 2', 'Relay 3', 'Relay 4', 'LED red', 'LED green', 'LED blue', 'Buzzer'][i]}{owner ? ` (${owner})` : ''}</td>
                    <td><select className="cell" value={c.failsafe?.[a] ?? 'off'} onChange={(e) => set((x) => ({ ...x, failsafe: { ...(x.failsafe ?? {}), [a]: e.target.value as 'off' } }))}>
                      <option value="off">Off</option><option value="on">On</option><option value="hold">Hold last value</option></select></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </fieldset>
      </div>

      <div className="sub-title">Modbus server map <small>RTU slave and TCP server share it. Assign registers in the <a onClick={() => openTab('tags')}>variable list</a> (Modbus column).</small></div>
      {mapped.length === 0 ? (
        <div className="hint">No tag has a Modbus register, so the device uses its default map: coils 0–31 → %QX0.0…, discrete inputs 0–31 → %IX0.0…, holding registers 0–63 → %MW0…, input registers 0–31 → %IW0….</div>
      ) : (
        <table className="grid compact">
          <thead><tr><th>Table</th><th>Register</th><th>Count</th><th>Tag</th><th>Type</th><th>Access</th><th>Comment</th></tr></thead>
          <tbody>{mapped.map(({ t, r }) => (
            <tr key={t.name}><td>{TABLE_LABEL[r!.table]}</td><td>{r!.reg}{(modbusWidth(t.type, r!.table) ?? 1) > 1 ? `–${r!.reg + (modbusWidth(t.type, r!.table) ?? 1) - 1}` : ''}</td><td>{modbusWidth(t.type, r!.table) ?? '?'}</td>
              <td><b>{t.name}</b></td><td>{t.type}</td><td>{t.modbusWrite && (r!.table === 'hr' || r!.table === 'coil') ? 'read/write' : 'read'}</td><td className="muted">{t.comment}</td></tr>
          ))}</tbody>
        </table>
      )}

      <div className="sub-title">Modbus master poll list <small>RTU master on RS485, or Modbus TCP client to other devices. Optional status tag (WORD): low byte 0 ok / exception / 16#FF timeout, high byte consecutive errors.</small></div>
      <table className="grid compact">
        <thead><tr><th>#</th><th>Via</th><th>Host (TCP)</th><th>Unit</th><th>Function</th><th>Start reg.</th><th>Tag</th><th>Period ms</th><th>Status tag</th><th>Swap</th><th /></tr></thead>
        <tbody>
          {c.poll.map((p, i) => (
            <tr key={i}>
              <td className="muted">{i + 1}</td>
              <td><select className="cell" value={p.via} onChange={(e) => pollPatch(i, { via: e.target.value as 'tcp' })}><option value="rs485">RS485</option><option value="tcp">TCP</option></select></td>
              <td>{p.via === 'tcp' ? <><input className="cell" style={{ width: 110 }} value={p.host ?? ''} placeholder="192.168.1.60" onChange={(e) => pollPatch(i, { host: e.target.value })} />:<input className="cell" style={{ width: 50 }} type="number" value={p.port ?? 502} onChange={(e) => pollPatch(i, { port: +e.target.value })} /></> : <span className="muted">—</span>}</td>
              <td><input className="cell" style={{ width: 50 }} type="number" min={0} max={255} value={p.unit} onChange={(e) => pollPatch(i, { unit: +e.target.value })} /></td>
              <td><select className="cell" value={p.fc} onChange={(e) => pollPatch(i, { fc: +e.target.value })}>{Object.entries(FC_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>
              <td><input className="cell" style={{ width: 70 }} type="number" min={0} max={65535} value={p.start} onChange={(e) => pollPatch(i, { start: +e.target.value })} /></td>
              <td>{tagSelect(p.tag, (v) => pollPatch(i, { tag: v }))}</td>
              <td><input className="cell" style={{ width: 70 }} type="number" min={10} value={p.periodMs} onChange={(e) => pollPatch(i, { periodMs: +e.target.value })} /></td>
              <td>{tagSelect(p.statusTag, (v) => pollPatch(i, { statusTag: v || undefined }), true)}</td>
              <td className="c"><input type="checkbox" checked={!!p.swap} onChange={(e) => pollPatch(i, { swap: e.target.checked || undefined })} /></td>
              <td><button className="tiny" onClick={() => set((x) => ({ ...x, poll: x.poll.filter((_, j) => j !== i) }))}>×</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => set((x) => ({ ...x, poll: [...x.poll, { via: x.rs485.mode === 'modbus_rtu_master' ? 'rs485' : 'tcp', unit: 1, fc: 3, start: 0, tag: '', periodMs: 500 }] }))}>+ Poll entry</button>

      <div className="sub-title">CAN bus <small>TWAI on G42 TX / G43 RX. Data bytes are copied to and from the tag as stored in memory (little-endian).</small></div>
      <div className="row">
        <label className="inline"><input type="checkbox" checked={c.can.enabled} onChange={(e) => set((x) => ({ ...x, can: { ...x.can, enabled: e.target.checked } }))} /> Enabled</label>
        <label className="inline">Bit rate <select value={c.can.bitrate} onChange={(e) => set((x) => ({ ...x, can: { ...x.can, bitrate: +e.target.value } }))}>{CAN_BITRATES.map((b) => <option key={b} value={b}>{b / 1000} kbit/s</option>)}</select></label>
      </div>
      {c.can.enabled && (
        <div className="cards">
          <fieldset>
            <legend>Receive</legend>
            <table className="grid compact">
              <thead><tr><th>CAN id</th><th>29-bit</th><th>Tag</th><th>Status tag</th><th>Timeout ms</th><th /></tr></thead>
              <tbody>{c.can.rx.map((e, i) => (
                <tr key={i}>
                  <td><input className="cell" style={{ width: 80 }} defaultValue={hex(e.id)} onBlur={(ev) => rxPatch(i, { id: parseId(ev.target.value) })} /></td>
                  <td className="c"><input type="checkbox" checked={e.ext} onChange={(ev) => rxPatch(i, { ext: ev.target.checked })} /></td>
                  <td>{tagSelect(e.tag, (v) => rxPatch(i, { tag: v }))}</td>
                  <td>{tagSelect(e.statusTag, (v) => rxPatch(i, { statusTag: v || undefined }), true)}</td>
                  <td><input className="cell" style={{ width: 60 }} type="number" value={e.timeoutMs ?? 1000} onChange={(ev) => rxPatch(i, { timeoutMs: +ev.target.value })} /></td>
                  <td><button className="tiny" onClick={() => set((x) => ({ ...x, can: { ...x.can, rx: x.can.rx.filter((_, j) => j !== i) } }))}>×</button></td>
                </tr>
              ))}</tbody>
            </table>
            <button onClick={() => set((x) => ({ ...x, can: { ...x.can, rx: [...x.can.rx, { id: 0x100 + x.can.rx.length, ext: false, tag: '' }] } }))}>+ Receive frame</button>
          </fieldset>
          <fieldset>
            <legend>Transmit</legend>
            <table className="grid compact">
              <thead><tr><th>CAN id</th><th>29-bit</th><th>Tag</th><th>Period ms</th><th /></tr></thead>
              <tbody>{c.can.tx.map((e, i) => (
                <tr key={i}>
                  <td><input className="cell" style={{ width: 80 }} defaultValue={hex(e.id)} onBlur={(ev) => txPatch(i, { id: parseId(ev.target.value) })} /></td>
                  <td className="c"><input type="checkbox" checked={e.ext} onChange={(ev) => txPatch(i, { ext: ev.target.checked })} /></td>
                  <td>{tagSelect(e.tag, (v) => txPatch(i, { tag: v }))}</td>
                  <td><input className="cell" style={{ width: 60 }} type="number" value={e.periodMs} onChange={(ev) => txPatch(i, { periodMs: +ev.target.value })} /></td>
                  <td><button className="tiny" onClick={() => set((x) => ({ ...x, can: { ...x.can, tx: x.can.tx.filter((_, j) => j !== i) } }))}>×</button></td>
                </tr>
              ))}</tbody>
            </table>
            <button onClick={() => set((x) => ({ ...x, can: { ...x.can, tx: [...x.can.tx, { id: 0x200 + x.can.tx.length, ext: false, tag: '', periodMs: 100 }] } }))}>+ Transmit frame</button>
          </fieldset>
        </div>
      )}
      {build?.configDoc && (
        <details className="cfg-preview"><summary>Device configuration of the last build ({JSON.stringify(build.configDoc).length} bytes)</summary><pre className="code">{JSON.stringify(build.configDoc, null, 1)}</pre></details>
      )}
    </div>
  );
}

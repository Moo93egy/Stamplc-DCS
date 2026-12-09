import { IO_CHANNELS, normAddr, Tag } from '../../core/tags';
import { LiveCell } from './LiveCell';
import type { PanelCtx } from './ctx';

/** Hardware structure of the resource: the StamPLC with every I/O channel and the tag assigned to it. */
export function HardwareView(ctx: PanelCtx) {
  const { project, update, ram, target, forced, log, openXref, openTab, build } = ctx;
  const tags = project.tags ?? [];
  const setTags = (fn: (t: Tag[]) => Tag[]) => update((p) => ({ ...p, tags: fn(p.tags ?? []) }));
  const assign = (addr: string, value: string) => {
    const chn = IO_CHANNELS.find((c) => c.addr === addr)!;
    setTags((ts) => {
      let out = ts.map((t) => (normAddr(t.io) === addr ? { ...t, io: undefined } : t));
      if (value === '__new') {
        let name = chn.suggested;
        while (out.some((t) => t.name.toUpperCase() === name.toUpperCase())) name += '_';
        out = [...out, { name, type: chn.type, io: addr, comment: chn.signal }];
      } else if (value) out = out.map((t) => (t.name === value ? { ...t, io: addr, type: chn.type, retain: undefined, constant: undefined } : t));
      return out;
    });
  };
  const groups = [...new Set(IO_CHANNELS.map((c) => c.group))];
  const online = !!(target && ram && build?.ok);
  const comms = project.comms;
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Hardware structure <small>Resource StamPLC · M5Stack Stamp-S3A (ESP32-S3FN8, 8 MB flash)</small></div>
      <div className="hw-top">
        <div className="form">
          <label>Project name<input value={project.name} onChange={(e) => update((p) => ({ ...p, name: e.target.value }))} /></label>
          <label>Description<textarea value={project.description ?? ''} onChange={(e) => update((p) => ({ ...p, description: e.target.value }))} rows={2} /></label>
          <div className="hint">Limits: 96 KB code, 32 KB data, 4 KB retain, up to 8 cyclic tasks (min. 1 ms). USB-C or Wi-Fi (TCP 5020).</div>
        </div>
        <div className="ifaces">
          <div className="iface" onClick={() => openTab('comms')}><b>RS485</b><span>{!comms || comms.rs485.mode === 'device' ? 'Modbus RTU slave (device setting)' : comms.rs485.mode.replace(/_/g, ' ').replace('modbus rtu', 'Modbus RTU')}{comms && comms.rs485.mode !== 'device' && comms.rs485.mode !== 'off' ? `, ${comms.rs485.baud} ${comms.rs485.parity}` : ''}</span></div>
          <div className="iface" onClick={() => openTab('comms')}><b>Wi-Fi / Modbus TCP</b><span>{comms?.modbusTcp.server === false ? 'server off' : `server port ${comms?.modbusTcp.port ?? 502}`}{comms?.poll.some((p) => p.via === 'tcp') ? ', client' : ''}</span></div>
          <div className="iface" onClick={() => openTab('comms')}><b>CAN</b><span>{comms?.can.enabled ? `${comms.can.bitrate / 1000} kbit/s, ${comms.can.rx.length} rx / ${comms.can.tx.length} tx` : 'off'}</span></div>
          <div className="iface" onClick={() => openTab('diag')}><b>Diagnostics</b><span>CPU, memory, chips, comms health</span></div>
        </div>
      </div>
      {groups.map((g) => (
        <div key={g} className="hw-group">
          <div className="sub-title">{g}</div>
          <table className="grid">
            <thead><tr><th style={{ width: 80 }}>Address</th><th style={{ width: 60 }}>Type</th><th>Signal</th><th style={{ width: 220 }}>Assigned tag</th><th style={{ width: 200 }}>Comment</th>{online && <th style={{ width: 140 }}>Online</th>}</tr></thead>
            <tbody>
              {IO_CHANNELS.filter((c) => c.group === g).map((c) => {
                const tag = tags.find((t) => normAddr(t.io) === c.addr);
                const candidates = tags.filter((t) => !t.io && t.type.trim().toUpperCase() === c.type && !t.constant);
                const v = ctx.varByPath.get(tag?.name.toUpperCase() ?? '') ?? (ram ? { path: c.addr, type: c.type, addr: c.byte, bit: c.bit, size: c.type === 'REAL' ? 4 : 1 } : undefined);
                return (
                  <tr key={c.addr}>
                    <td><code>{c.addr}</code></td><td>{c.type}</td><td>{c.signal}</td>
                    <td><div className="assign">
                      <select className="cell" value={tag?.name ?? ''} onChange={(e) => assign(c.addr, e.target.value)}>
                        <option value="">— not assigned —</option>
                        {tag && <option value={tag.name}>{tag.name}</option>}
                        {candidates.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
                        {!tag && <option value="__new">+ new tag {c.suggested}</option>}
                      </select>
                      {tag && <button className="tiny" title="Cross reference" onClick={() => openXref(tag.name.toUpperCase())}>⇄</button>}
                    </div></td>
                    <td className="muted">{tag?.comment ?? ''}</td>
                    {online && <LiveCell v={v} ram={ram} target={target} forced={forced} onError={(m) => log('error', `${c.addr}: ${m}`)} />}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
      <div className="hint">Marker memory %MX0.0 … %MD124 (128 bytes) can be assigned in the variable list with "Other address". Without a Modbus map the device serves coils → %QX, discrete inputs → %IX, holding registers → %MW, input registers → %IW.</div>
    </div>
  );
}

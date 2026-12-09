import { SimTarget, Target } from '../target';

/** StamPLC front: inputs on top, outputs below. In simulation the inputs are clickable. */
export function IoPanel({ target, ram, onChange, forced }: { target: Target | null; ram: Uint8Array | null; varsReady: boolean; onChange: () => void; forced: Set<number> }) {
  const sim = target instanceof SimTarget ? target : null;
  const bit = (addr: number, b: number) => (ram ? ((ram[addr] >> b) & 1) === 1 : false);
  const real = (addr: number) => (ram ? new DataView(ram.buffer, ram.byteOffset).getFloat32(addr, true) : 0);
  const di = (i: number) => (sim ? sim.io.di[i] : bit(0, i));
  const btn = (i: number) => (sim ? sim.io.btn[i] : bit(1, i));
  const r = bit(0x41, 0), g = bit(0x41, 1), b = bit(0x41, 2);
  return (
    <div className="io">
      <div className="panel-title">StamPLC I/O {sim ? <small>(simulated, click inputs)</small> : target ? <small>(live)</small> : <small>(offline)</small>}</div>
      <div className="io-row">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className={`io-pt in ${di(i) ? 'on' : ''} ${forced.has(0) ? 'forced' : ''} ${sim ? 'click' : ''}`} onClick={() => { if (sim) { sim.io.di[i] = !sim.io.di[i]; onChange(); } }}>
            <div className="led" /><span>DI{i + 1}</span>
          </div>
        ))}
      </div>
      <div className="io-row">
        {['A', 'B', 'C'].map((n, i) => (
          <div key={n} className={`io-btn ${btn(i) ? 'on' : ''} ${sim ? 'click' : ''}`}
            onMouseDown={() => { if (sim) { sim.io.btn[i] = true; onChange(); } }}
            onMouseUp={() => { if (sim) { sim.io.btn[i] = false; onChange(); } }}
            onMouseLeave={() => { if (sim && sim.io.btn[i]) { sim.io.btn[i] = false; onChange(); } }}>{n}</div>
        ))}
        <div className="rgb" style={{ background: r || g || b ? `rgb(${r ? 255 : 30},${g ? 220 : 30},${b ? 255 : 30})` : '#2a2f36' }} title="RGB LED" />
        <div className={`buzzer ${bit(0x41, 3) ? 'on' : ''}`} title="Buzzer">♪</div>
      </div>
      <div className="io-analog">
        {sim ? (
          <>
            <label>Temp <input type="range" min={-10} max={90} step={0.5} value={sim.io.temp} onChange={(e) => { sim.io.temp = parseFloat(e.target.value); onChange(); }} /> <b>{sim.io.temp.toFixed(1)} °C</b></label>
            <label>VIN <input type="range" min={0} max={36} step={0.1} value={sim.io.vin} onChange={(e) => { sim.io.vin = parseFloat(e.target.value); onChange(); }} /> <b>{sim.io.vin.toFixed(1)} V</b></label>
          </>
        ) : (
          <div className="analog-ro">Temp <b>{real(4).toFixed(1)} °C</b> · VIN <b>{real(8).toFixed(1)} V</b> · I <b>{real(12).toFixed(2)} A</b></div>
        )}
      </div>
      <div className="io-row">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className={`io-pt out ${bit(0x40, i) ? 'on' : ''} ${forced.has(0x40) ? 'forced' : ''}`}><div className="relay" /><span>Relay {i + 1}</span></div>
        ))}
      </div>
    </div>
  );
}

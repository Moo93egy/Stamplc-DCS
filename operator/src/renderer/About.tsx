// About window: what this tool is, its version, the companion tools and the author.
import React, { useEffect } from 'react';

declare const __APP_VERSION__: string;
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

export type AboutTool = 'engineering' | 'operator';

const TOOLS = {
  engineering: {
    name: 'StamPLC Engineering',
    what: 'Engineering tool for the M5Stack StamPLC controller. Write control programs in all four IEC 61131-3 languages (Structured Text, Function Block Diagram, Ladder Diagram and Sequential Function Chart), compile them to compact bytecode and download them over USB or Wi-Fi in seconds, without reflashing.',
    features: [
      'Project tree, variable/tag table, cross reference and rename everywhere',
      'Hardware I/O assignment, diagnostics, online values, forcing and online change',
      'Process object library (motor, valve, analog input, PID, interlock, totalizer) and typicals',
      'Modbus RTU/TCP, CAN and MQTT configuration, remote I/O and peer links',
      'User roles, download password and audit trail',
    ],
  },
  operator: {
    name: 'StamPLC Operator',
    what: 'Operator station (HMI) for StamPLC controllers. Draw process displays, then operate the plant live over Modbus TCP, or test everything against the built-in simulator.',
    features: [
      'Process graphics editor with a symbol library and faceplates for process objects',
      'Alarm management: life cycle, shelving, alarm list and alarm KPIs',
      'Trends, event journal, sequence of events and shift log',
      'Several controllers, network overview, OPC UA server and station redundancy',
      'User roles, kiosk mode and audit trail',
    ],
  },
} as const;

export function AboutDialog({ tool, onClose }: { tool: AboutTool; onClose: () => void }) {
  const me = TOOLS[tool];
  const other = TOOLS[tool === 'engineering' ? 'operator' : 'engineering'];
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' || e.key === 'Enter') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const muted: React.CSSProperties = { color: '#5a6672', fontSize: 12 };
  return (
    <div className="modal-bg" style={{ zIndex: 200 }} onMouseDown={onClose}>
      <div className="modal" role="dialog" aria-label={`About ${me.name}`} style={{ width: 520, maxWidth: '90vw', padding: 0, overflow: 'hidden', color: '#1d2730' }} onMouseDown={(e) => e.stopPropagation()}>
        <div style={{ background: 'linear-gradient(135deg,#1f3b57,#2f6690)', color: '#fff', padding: '18px 20px' }}>
          <div style={{ fontSize: 20, fontWeight: 600 }}>{me.name}</div>
          <div style={{ opacity: 0.85, fontSize: 13, marginTop: 2 }}>Version {APP_VERSION} · IEC 61131-3 · M5Stack StamPLC</div>
        </div>
        <div style={{ padding: '14px 20px', display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13, lineHeight: 1.45 }}>
          <div>{me.what}</div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>{me.features.map((f) => <li key={f}>{f}</li>)}</ul>
          <div style={{ borderTop: '1px solid #dde3e8', paddingTop: 10 }}>
            <b>The StamPLC tool family</b>
            <div style={muted}>
              <b>{me.name}</b> (this tool) works together with <b>{other.name}</b>: {other.what}
              {' '}Both talk to the <b>StamPLC runtime firmware</b> running on the controller.
            </div>
          </div>
          <div style={{ borderTop: '1px solid #dde3e8', paddingTop: 10, display: 'grid', gridTemplateColumns: '90px 1fr', rowGap: 3 }}>
            <span style={muted}>Author</span><b>MOO</b>
            <span style={muted}>Version</span><span>{APP_VERSION}</span>
            <span style={muted}>Built with</span><span>Electron, React, TypeScript</span>
          </div>
          <div style={muted}>M5Stack and StamPLC are names of their respective owners and are used only to identify the supported hardware.</div>
        </div>
        <div className="modal-btns modal-buttons" style={{ display: 'flex', justifyContent: 'flex-end', padding: '0 20px 16px' }}>
          <button className="primary" autoFocus onClick={onClose}>OK</button>
        </div>
      </div>
    </div>
  );
}

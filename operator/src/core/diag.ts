// PLC hardware and runtime diagnostics for the operator station.
// The firmware reports controller state, cycle times, heap/CPU, chip status and communication counters only on the
// engineering link (TCP 5020, protocol.md STATUS/DIAG/READ_MEM), which takes one client. The diagnostics view therefore
// opens that link only while it is shown and only after the operator confirms; with the simulator the data comes
// straight from the simulated PLC.
import { PlcClient, HW_BITS, RESET_REASON, CAN_STATE, type DeviceDiag, type Transport } from '../plc/protocol';
import type { SimPlc } from './simplc';

export { HW_BITS, RESET_REASON, CAN_STATE };

export interface IoImage { di: boolean[]; btn: boolean[]; relays: boolean[]; led: boolean[]; buzzer: boolean; temp: number; vin: number; amps: number }
export interface DiagSnapshot {
  t: number;
  source: 'simulator' | 'device';
  device?: { name: string; fw: string; mac: string };
  state: string;
  fault?: string;
  uptimeMs: number;
  tasks: { cycles: number; lastUs: number; maxUs: number; overruns: number }[];
  diag?: DeviceDiag;
  wifi?: { state: string; ip: string; rssi: number; ssid: string };
  io: IoImage;
  forces?: number;
}

export function decodeIo(i: Uint8Array, q: Uint8Array): IoImage {
  const dv = new DataView(i.buffer, i.byteOffset, i.byteLength);
  return {
    di: Array.from({ length: 8 }, (_, k) => !!(i[0] & (1 << k))),
    btn: Array.from({ length: 3 }, (_, k) => !!(i[1] & (1 << k))),
    relays: Array.from({ length: 4 }, (_, k) => !!(q[0] & (1 << k))),
    led: Array.from({ length: 3 }, (_, k) => !!(q[1] & (1 << k))),
    buzzer: !!(q[1] & 8),
    temp: i.length >= 8 ? dv.getFloat32(4, true) : NaN,
    vin: i.length >= 12 ? dv.getFloat32(8, true) : NaN,
    amps: i.length >= 16 ? dv.getFloat32(12, true) : NaN,
  };
}

export const FAULT_TEXT = ['', 'division by zero', 'array index out of range', 'bad address', 'stack overflow', 'stack underflow', 'bad opcode', 'watchdog', 'step limit'];

export interface DiagSource { name: string; read(): Promise<DiagSnapshot>; readLog(): Promise<string>; close(): void }

export function simDiagSource(sim: SimPlc): DiagSource {
  const boot = Date.now();
  return {
    name: 'simulator',
    async read() {
      const ram = sim.vm.ram;
      const io = decodeIo(ram.slice(0, 16), ram.slice(0x40, 0x42));
      return {
        t: Date.now(), source: 'simulator', device: { name: 'StamPLC simulator', fw: 'built-in', mac: '-' },
        state: sim.vm.state, fault: sim.vm.fault.code ? `${FAULT_TEXT[sim.vm.fault.code] ?? sim.vm.fault.code} in task ${sim.vm.fault.task}` : undefined,
        uptimeMs: Date.now() - boot,
        tasks: sim.vm.tasks.map((t) => ({ cycles: t.cycles, lastUs: t.lastUs, maxUs: t.maxUs, overruns: t.overruns ?? 0 })),
        diag: { freeHeap: 182000, minFreeHeap: 171500, cpuLoad: 6, chipTemp: 41, resetReason: 1, uptimeMs: Date.now() - boot, hwOk: 0b0111111, wifiRssi: -52, rtu: { rx: 0, tx: 0, err: 0 }, tcp: { clients: 1, req: sim.requests, err: 0 }, can: { state: 0, rx: 0, tx: 0, err: 0 }, poll: [] },
        wifi: { state: 'connected', ip: '127.0.0.1', rssi: -52, ssid: 'simulated' },
        io, forces: sim.vm.forces.length,
      };
    },
    async readLog() { const t = sim.vm.trace.join('\n'); sim.vm.trace = []; return t; },
    close() { /* nothing */ },
  };
}

/** Diagnostics over the engineering link. `link` is an open TCP connection to port 5020. */
export async function deviceDiagSource(link: Transport & { close(): void }): Promise<DiagSource> {
  const client = new PlcClient(link);
  client.retries = 1;
  const info = await client.hello();
  let diagOk = true;
  let wifi: DiagSnapshot['wifi'];
  let lastWifi = 0;
  return {
    name: info.deviceName,
    async read() {
      const st = await client.status();
      let diag: DeviceDiag | undefined;
      if (diagOk) diag = await client.diag().catch(() => { diagOk = false; return undefined; });
      const i = await client.readMem(0, 16);
      const q = await client.readMem(0x40, 2);
      if (Date.now() - lastWifi > 5000) { wifi = await client.wifiStatus().catch(() => undefined); lastWifi = Date.now(); }
      const forces = await client.listForces().then((f) => f.length).catch(() => undefined);
      return {
        t: Date.now(), source: 'device', device: { name: info.deviceName, fw: info.fwVersion, mac: info.mac },
        state: st.state, fault: st.faultCode ? `${FAULT_TEXT[st.faultCode] ?? `code ${st.faultCode}`} in task ${st.faultTask} at pc ${st.faultPc}` : undefined,
        uptimeMs: st.uptimeMs, tasks: st.tasks, diag, wifi, io: decodeIo(i, q), forces,
      };
    },
    readLog: () => client.logRead(),
    close: () => link.close(),
  };
}

export function fmtUptime(ms: number) {
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `${d ? `${d} d ` : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

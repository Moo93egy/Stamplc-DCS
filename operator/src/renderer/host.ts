// Host services (Electron preload bridge) with browser fallbacks for development.
import type { Connection } from '../core/engine';
import { PlcClient } from '../plc/protocol';
import { memoryStore, type DataStore } from '../core/historian';

interface HmiHost {
  isElectron: true;
  launch(): Promise<{ runtime: boolean; kiosk: boolean; file: { path: string; text: string } | null }>;
  openFile(name: string, ext: string[]): Promise<{ path: string; text: string } | null>;
  readFile(p: string): Promise<{ path: string; text: string }>;
  saveFile(path: string | null, text: string, suggested: string, name: string, ext: string): Promise<string | null>;
  fullscreen(on?: boolean): Promise<boolean>;
  tcpOpen(id: string, host: string, port: number): Promise<boolean>;
  tcpWrite(id: string, data: Uint8Array): Promise<void>;
  tcpClose(id: string): Promise<void>;
  onTcpData(id: string, cb: (d: Uint8Array) => void): void;
  onTcpClosed(id: string, cb: (why: string) => void): void;
  discover(): Promise<{ address: string; name: string; fw: string }[]>;
  dataRoot(): Promise<string>;
  dataAppend(rel: string, text: string): Promise<void>;
  dataWrite(rel: string, text: string): Promise<void>;
  dataRead(rel: string): Promise<string | null>;
  dataList(rel: string): Promise<string[]>;
  dataRemove(rel: string): Promise<void>;
  dataOpen(): Promise<string>;
  station(): Promise<string>;
  opcuaStart?(opts: unknown, model: unknown): Promise<string>;
  opcuaStop?(): Promise<void>;
  opcuaStatus?(): Promise<{ endpoint: string; sessions: number } | null>;
  opcuaUpdate?(values: Record<string, [unknown, string, number]>): void;
  onOpcuaWrite?(cb: (name: string, value: unknown) => Promise<void>): void;
  syncStart?(opts: unknown): Promise<void>;
  syncStop?(): Promise<void>;
  syncStatus?(): Promise<{ station: string; host: string; ok: boolean; last: number }[] | null>;
  syncSend?(m: unknown): void;
  onSync?(cb: (m: SyncMsg) => void): void;
}

export const host: HmiHost | undefined = (window as unknown as { hmiHost?: HmiHost }).hmiHost;

export async function openFile(name: string, ext: string[]): Promise<{ path: string | null; text: string } | null> {
  if (host) return host.openFile(name, ext);
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = ext.map((e) => '.' + e).join(',');
    inp.onchange = async () => { const f = inp.files?.[0]; resolve(f ? { path: null, text: await f.text() } : null); };
    inp.click();
  });
}

export async function saveFile(path: string | null, text: string, suggested: string, name: string, ext: string): Promise<string | null> {
  if (host) return host.saveFile(path, text, suggested, name, ext);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
  a.download = suggested;
  a.click();
  return null;
}

/** Modbus TCP connection to the PLC. */
export function tcpConnector(hostName: string, port: number) {
  return async (): Promise<Connection> => {
    if (!host) throw new Error('TCP connections need the desktop app');
    const id = 'modbus';
    let onData: (d: Uint8Array) => void = () => undefined;
    let onClose: (why: string) => void = () => undefined;
    host.onTcpData(id, (d) => onData(d));
    host.onTcpClosed(id, (why) => onClose(why));
    await host.tcpOpen(id, hostName, port);
    return {
      name: `${hostName}:${port}`,
      write: (d) => host.tcpWrite(id, d),
      onData: (cb) => { onData = cb; },
      onClose: (cb) => { onClose = cb; },
      close: () => { onClose = () => undefined; void host.tcpClose(id); },
    };
  };
}

/** Reads the engineering project archive stored on the PLC (download kind 1) over the engineering protocol, port 5020. */
export async function uploadProjectFromPlc(hostName: string): Promise<{ text: string; device: string }> {
  if (!host) throw new Error('Reading from the PLC needs the desktop app');
  const id = 'splc';
  let onData: (d: Uint8Array) => void = () => undefined;
  host.onTcpData(id, (d) => onData(d));
  host.onTcpClosed(id, () => undefined);
  await host.tcpOpen(id, hostName, 5020);
  try {
    const client = new PlcClient({ write: (d) => host.tcpWrite(id, d), onData: (cb) => { onData = cb; } });
    const info = await client.hello();
    const data = await client.upload(1);
    if (!data) throw new Error(`${info.deviceName} holds no project. Download the project from StamPLC Engineering first.`);
    return { text: new TextDecoder().decode(data), device: info.deviceName };
  } finally {
    await host.tcpClose(id);
  }
}

export const discover = () => (host ? host.discover() : Promise.resolve([]));

export async function sha256(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Engineering link (TCP 5020) for the diagnostics view. */
export async function engineeringLink(hostName: string): Promise<{ write(d: Uint8Array): Promise<void>; onData(cb: (d: Uint8Array) => void): void; close(): void; onClose(cb: (why: string) => void): void }> {
  if (!host) throw new Error('The engineering link needs the desktop app');
  const id = 'diag';
  let onData: (d: Uint8Array) => void = () => undefined;
  let onClose: (why: string) => void = () => undefined;
  host.onTcpData(id, (d) => onData(d));
  host.onTcpClosed(id, (why) => onClose(why));
  await host.tcpOpen(id, hostName, 5020);
  return { write: (d) => host.tcpWrite(id, d), onData: (cb) => { onData = cb; }, onClose: (cb) => { onClose = cb; }, close: () => { onClose = () => undefined; void host.tcpClose(id); } };
}

const browserStore = memoryStore();
/** Station data folder for one HMI project (sub folder named after the project). */
export function dataStore(project: string): DataStore {
  const sub = project.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '') || 'project';
  if (!host) return { ...browserStore, append: (r, t) => browserStore.append(`${sub}/${r}`, t), read: (r) => browserStore.read(`${sub}/${r}`), write: (r, t) => browserStore.write(`${sub}/${r}`, t), list: (d) => browserStore.list(`${sub}/${d}`), remove: (r) => browserStore.remove(`${sub}/${r}`), location: 'memory (browser build)' };
  return {
    append: (r, t) => host.dataAppend(`${sub}/${r}`, t),
    read: (r) => host.dataRead(`${sub}/${r}`),
    write: (r, t) => host.dataWrite(`${sub}/${r}`, t),
    list: (d) => host.dataList(`${sub}/${d}`),
    remove: (r) => host.dataRemove(`${sub}/${r}`),
    location: sub,
  };
}
export const openDataFolder = () => host?.dataOpen();
export const stationName = async () => (host ? host.station().catch(() => 'station') : 'browser');

/** Message between redundant operator stations. */
export type SyncMsg =
  | { type: 'state-request'; station: string }
  | { type: 'action'; station: string; action: import('../core/engine').AlarmAction }
  | { type: 'note'; station: string; note: import('../core/model').ShiftNote }
  | { type: 'state'; station: string; state: import('../core/engine').PersistedAlarmState; acked: { id: string; since: number }[] };

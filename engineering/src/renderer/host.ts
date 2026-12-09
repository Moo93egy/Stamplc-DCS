// Host services: files and device links. Works in Electron (preferred) and in a plain browser (dev).
import type { Transport } from '../core/protocol';

interface SerialPortInfo { portId: string; portName: string; displayName?: string; vendorId?: string; productId?: string }
interface SplcHost {
  isElectron: true;
  openFile(): Promise<{ path: string; text: string } | null>;
  saveFile(path: string | null, text: string, suggested?: string): Promise<string | null>;
  exportFile(data: Uint8Array, suggested: string, ext: string): Promise<string | null>;
  onSerialPorts(cb: (ports: SerialPortInfo[]) => void): void;
  chooseSerial(portId: string): Promise<void>;
  tcpOpen(host: string, port: number): Promise<boolean>;
  tcpWrite(data: Uint8Array): Promise<void>;
  tcpClose(): Promise<void>;
  onTcpData(cb: (d: Uint8Array) => void): void;
  onTcpClosed(cb: (why: string) => void): void;
  discover(): Promise<{ address: string; name: string; fw: string }[]>;
  printPdf?(html: string, suggested: string): Promise<string | null>;
}

export const host: SplcHost | undefined = (window as unknown as { splcHost?: SplcHost }).splcHost;

export async function openProjectFile(): Promise<{ path: string | null; text: string } | null> {
  if (host) return host.openFile();
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.splcproj,.json';
    inp.onchange = async () => { const f = inp.files?.[0]; resolve(f ? { path: null, text: await f.text() } : null); };
    inp.click();
  });
}

export async function saveProjectFile(path: string | null, text: string, suggested: string): Promise<string | null> {
  if (host) return host.saveFile(path, text, suggested);
  downloadBlob(new Blob([text], { type: 'application/json' }), suggested);
  return null;
}

export async function exportBinary(data: Uint8Array, suggested: string, ext: string) {
  if (host) return host.exportFile(data, suggested, ext);
  downloadBlob(new Blob([data.slice().buffer as ArrayBuffer]), suggested);
  return null;
}

function downloadBlob(b: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(b);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- serial (Web Serial API)
interface WebSerialPort {
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  getInfo(): { usbVendorId?: number; usbProductId?: number };
}
const serialApi = (navigator as unknown as { serial?: { requestPort(o?: unknown): Promise<WebSerialPort> } }).serial;
export const serialSupported = !!serialApi;

let portChooser: ((ports: SerialPortInfo[]) => Promise<string>) | null = null;
/** The UI registers a chooser that shows the port list (Electron delivers the list from the main process). */
export function setSerialPortChooser(fn: (ports: SerialPortInfo[]) => Promise<string>) {
  portChooser = fn;
  host?.onSerialPorts(async (ports) => host.chooseSerial(await (portChooser ? portChooser(ports) : Promise.resolve(ports[0]?.portId ?? ''))));
}

export interface Link extends Transport { name: string; close(): Promise<void> }

export async function openSerialLink(): Promise<Link> {
  if (!serialApi) throw new Error('Serial ports are not available in this environment');
  // Espressif USB-JTAG/serial (ESP32-S3 native USB) is 0x303a
  const port = await serialApi.requestPort({});
  await port.open({ baudRate: 115200 });
  let onData: (d: Uint8Array) => void = () => undefined;
  let closed = false;
  const reader = port.readable!.getReader();
  const writer = port.writable!.getWriter();
  (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) onData(value);
      }
    } catch { /* port lost */ }
  })();
  const info = port.getInfo();
  return {
    name: `USB ${info.usbVendorId?.toString(16) ?? ''}:${info.usbProductId?.toString(16) ?? ''}`,
    write: (d) => writer.write(d),
    onData: (cb) => { onData = cb; },
    close: async () => { closed = true; try { await reader.cancel(); reader.releaseLock(); writer.releaseLock(); await port.close(); } catch { /* ignore */ } },
  };
}

export async function openTcpLink(address: string): Promise<Link> {
  if (!host) throw new Error('TCP connections need the desktop app');
  const [h, p] = address.split(':');
  await host.tcpOpen(h, p ? parseInt(p) : 5020);
  let onData: (d: Uint8Array) => void = () => undefined;
  host.onTcpData((d) => onData(d));
  return { name: `TCP ${address}`, write: (d) => host.tcpWrite(d), onData: (cb) => { onData = cb; }, close: () => host.tcpClose() };
}

/** Let the person pick a text file (CSV, JSON); works in Electron and the browser. */
export function pickTextFile(accept: string): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = accept;
    inp.onchange = async () => { const f = inp.files?.[0]; resolve(f ? { name: f.name, text: await f.text() } : null); };
    inp.click();
  });
}

export const exportText = (text: string, suggested: string, ext: string) => exportBinary(new TextEncoder().encode(text), suggested, ext);

/** Let the person pick a binary file (firmware image). */
export function pickBinaryFile(accept: string): Promise<{ name: string; data: Uint8Array } | null> {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = accept;
    inp.onchange = async () => { const f = inp.files?.[0]; resolve(f ? { name: f.name, data: new Uint8Array(await f.arrayBuffer()) } : null); };
    inp.click();
  });
}

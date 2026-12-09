// Diagnostics source against the firmware host simulator (engineering protocol on :5020).
import net from 'node:net';
import { deviceDiagSource, HW_BITS } from '../src/core/diag';
const sock = net.connect(Number(process.env.PORT ?? 5020), process.env.HOST ?? '127.0.0.1');
async function main() {
  await new Promise<void>((r, j) => { sock.once('connect', () => r()); sock.once('error', j); });
  const link = { write: (d: Uint8Array) => { sock.write(d); }, onData: (cb: (d: Uint8Array) => void) => { sock.on("data", (b: Buffer) => cb(new Uint8Array(b))); }, close: () => { sock.destroy(); } };
  const src = await deviceDiagSource(link);
  for (let i = 0; i < 2; i++) {
    const s = await src.read();
    console.log(JSON.stringify({ name: src.name, state: s.state, up: s.uptimeMs, tasks: s.tasks.length, diag: !!s.diag, hw: s.diag ? HW_BITS.filter((_, k) => s.diag!.hwOk & (1 << k)) : null, wifi: s.wifi, di: s.io.di, relays: s.io.relays, forces: s.forces }));
    await new Promise((r) => setTimeout(r, 500));
  }
  const log = await src.readLog();
  console.log('log bytes', log.length);
  src.close();
  console.log('DIAG OK');

}
main().catch((e) => { console.error(e); process.exit(1); });

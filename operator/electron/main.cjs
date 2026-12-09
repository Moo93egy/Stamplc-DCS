// StamPLC Operator, Electron main process: window, files, TCP sockets (Modbus TCP and the engineering
// protocol for reading the project from the PLC) and UDP discovery.
const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const net = require('node:net');
const dgram = require('node:dgram');

let win;
const sockets = new Map(); // id -> net.Socket

// Command line: StamPLC-Operator.exe [--runtime] [--kiosk] [file.splchmi]
const args = process.argv.slice(app.isPackaged ? 1 : 2);
const launch = {
  runtime: args.includes('--runtime'),
  kiosk: args.includes('--kiosk'),
  file: args.find((a) => /\.splchmi$/i.test(a)) || null,
};

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 920, minWidth: 1000, minHeight: 640,
    title: 'StamPLC Operator', kiosk: launch.kiosk, backgroundColor: '#20262e',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  Menu.setApplicationMenu(null);
  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen());
    if (input.type === 'keyDown' && input.key === 'F12' && input.control && input.shift) win.webContents.toggleDevTools();
  });
}

ipcMain.handle('launch', async () => {
  let file = null;
  if (launch.file) { try { file = { path: path.resolve(launch.file), text: await fs.readFile(launch.file, 'utf8') }; } catch { /* ignore */ } }
  return { runtime: launch.runtime, kiosk: launch.kiosk, file };
});

ipcMain.handle('file:open', async (_e, { name, ext }) => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name, extensions: ext }], properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return null;
  return { path: r.filePaths[0], text: await fs.readFile(r.filePaths[0], 'utf8') };
});
ipcMain.handle('file:read', async (_e, p) => ({ path: p, text: await fs.readFile(p, 'utf8') }));
ipcMain.handle('file:save', async (_e, { path: p, text, suggested, name, ext }) => {
  let target = p;
  if (!target) {
    const r = await dialog.showSaveDialog(win, { defaultPath: suggested, filters: [{ name, extensions: [ext] }] });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
  }
  await fs.writeFile(target, text, 'utf8');
  return target;
});
ipcMain.handle('fullscreen', (_e, on) => { win.setFullScreen(on === undefined ? !win.isFullScreen() : !!on); return win.isFullScreen(); });

ipcMain.handle('tcp:open', (_e, { id, host, port }) => new Promise((resolve, reject) => {
  const old = sockets.get(id);
  if (old) { old.destroy(); sockets.delete(id); }
  let done = false;
  const s = net.createConnection({ host, port });
  s.setNoDelay(true);
  s.setKeepAlive(true, 5000);
  const timer = setTimeout(() => { if (!done) { done = true; s.destroy(); reject(new Error('connection timeout')); } }, 4000);
  s.on('connect', () => { done = true; clearTimeout(timer); sockets.set(id, s); resolve(true); });
  s.on('data', (d) => win && !win.isDestroyed() && win.webContents.send('tcp:data', id, new Uint8Array(d)));
  s.on('error', (err) => { if (!done) { done = true; clearTimeout(timer); reject(new Error(err.message)); } else if (sockets.get(id) === s) win && win.webContents.send('tcp:closed', id, err.message); });
  s.on('close', () => { if (sockets.get(id) === s) { sockets.delete(id); win && !win.isDestroyed() && win.webContents.send('tcp:closed', id, 'closed'); } });
}));
ipcMain.handle('tcp:write', (_e, id, data) => { const s = sockets.get(id); if (!s) throw new Error('not connected'); s.write(Buffer.from(data)); });
ipcMain.handle('tcp:close', (_e, id) => { const s = sockets.get(id); if (s) { sockets.delete(id); s.destroy(); } });

ipcMain.handle('udp:discover', () => new Promise((resolve) => {
  const found = [];
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    try {
      let o = 20;
      const fwLen = msg[o]; const fw = msg.slice(o + 1, o + 1 + fwLen).toString(); o += 1 + fwLen;
      const nLen = msg[o]; const name = msg.slice(o + 1, o + 1 + nLen).toString();
      found.push({ address: rinfo.address, name, fw });
    } catch { found.push({ address: rinfo.address, name: '?', fw: '?' }); }
  });
  sock.on('error', () => resolve(found));
  sock.bind(() => { sock.setBroadcast(true); sock.send(Buffer.from('SPLC'), 5021, '255.255.255.255'); });
  setTimeout(() => { try { sock.close(); } catch { /* ignore */ } resolve(found); }, 1500);
}));

// Station data folder (historian, event journal, audit trail, alarm state): Documents/StamPLC Operator/<project>
// or the folder given with --data <dir>.
const dataArg = args.indexOf('--data');
const dataRoot = () => (dataArg >= 0 && args[dataArg + 1]) ? path.resolve(args[dataArg + 1]) : path.join(app.getPath('documents'), 'StamPLC Operator');
function dataPath(rel) {
  const root = dataRoot();
  const p = path.resolve(root, rel);
  if (!p.startsWith(root + path.sep)) throw new Error('path outside the data folder');
  return p;
}
ipcMain.handle('data:root', () => dataRoot());
ipcMain.handle('data:append', async (_e, rel, text) => { const p = dataPath(rel); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.appendFile(p, text, 'utf8'); });
ipcMain.handle('data:write', async (_e, rel, text) => { const p = dataPath(rel); await fs.mkdir(path.dirname(p), { recursive: true }); const tmp = p + '.tmp'; await fs.writeFile(tmp, text, 'utf8'); await fs.rename(tmp, p); });
ipcMain.handle('data:read', async (_e, rel) => { try { return await fs.readFile(dataPath(rel), 'utf8'); } catch { return null; } });
ipcMain.handle('data:list', async (_e, rel) => { try { return await fs.readdir(dataPath(rel)); } catch { return []; } });
ipcMain.handle('data:remove', async (_e, rel) => { await fs.rm(dataPath(rel), { force: true }); });
ipcMain.handle('data:open', async () => { const { shell } = require('electron'); await fs.mkdir(dataRoot(), { recursive: true }); return shell.openPath(dataRoot()); });
ipcMain.handle('station', () => require('node:os').hostname());

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

// ---------------------------------------------------------------- OPC UA server (station gateway)
let opcSrv = null;
let opcWriteSeq = 0;
const opcPending = new Map();
ipcMain.handle('opcua:start', async (_e, opts, model) => {
  const { StationOpcUa } = require('./opcua.cjs');
  if (opcSrv) await opcSrv.stop();
  opcSrv = new StationOpcUa(opts, (name, value) => new Promise((resolve, reject) => {
    const id = ++opcWriteSeq;
    opcPending.set(id, { resolve, reject });
    setTimeout(() => { if (opcPending.delete(id)) reject(new Error('timeout')); }, 5000);
    if (win && !win.isDestroyed()) win.webContents.send('opcua:write', id, name, typeof value === 'bigint' ? Number(value) : value);
  }));
  return opcSrv.start(model);
});
ipcMain.on('opcua:write-result', (_e, id, ok, err) => { const p = opcPending.get(id); if (!p) return; opcPending.delete(id); if (ok) p.resolve(); else p.reject(new Error(err || 'refused')); });
ipcMain.on('opcua:update', (_e, values) => { if (opcSrv) opcSrv.update(values); });
ipcMain.handle('opcua:status', () => (opcSrv ? { endpoint: opcSrv.endpoint(), sessions: opcSrv.sessions() } : null));
ipcMain.handle('opcua:stop', async () => { if (opcSrv) await opcSrv.stop(); opcSrv = null; });

// ---------------------------------------------------------------- redundant stations
let sync = null;
ipcMain.handle('sync:start', async (_e, opts) => {
  const { StationSync } = require('./sync.cjs');
  if (sync) sync.stop();
  sync = new StationSync(opts, (m) => { if (win && !win.isDestroyed()) win.webContents.send('sync:msg', m); });
  await sync.start();
});
ipcMain.on('sync:send', (_e, m) => { if (sync) sync.send(m); });
ipcMain.handle('sync:status', () => (sync ? sync.status() : null));
ipcMain.handle('sync:stop', () => { if (sync) sync.stop(); sync = null; });

// Electron main process: window, file dialogs, Web Serial port picker, TCP link and UDP discovery.
const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const net = require('node:net');
const dgram = require('node:dgram');

let win;
let tcp = null;
let pendingSerialCallback = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 920, minWidth: 1000, minHeight: 640,
    title: 'StamPLC Engineering',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  Menu.setApplicationMenu(null);

  // Web Serial: let the renderer choose the port instead of Chromium's picker.
  win.webContents.session.on('select-serial-port', (event, portList, _wc, callback) => {
    event.preventDefault();
    pendingSerialCallback = callback;
    win.webContents.send('serial:ports', portList.map((p) => ({ portId: p.portId, portName: p.portName, displayName: p.displayName, vendorId: p.vendorId, productId: p.productId })));
  });
  win.webContents.session.setPermissionCheckHandler((_wc, permission) => permission === 'serial' || permission === 'clipboard-sanitized-write');
  win.webContents.session.setDevicePermissionHandler((details) => details.deviceType === 'serial');

  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
}

ipcMain.handle('serial:choose', (_e, portId) => {
  if (pendingSerialCallback) { pendingSerialCallback(portId || ''); pendingSerialCallback = null; }
});

ipcMain.handle('file:open', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'StamPLC project', extensions: ['splcproj', 'json'] }], properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return null;
  return { path: r.filePaths[0], text: await fs.readFile(r.filePaths[0], 'utf8') };
});
ipcMain.handle('file:save', async (_e, { path: p, text, suggested }) => {
  let target = p;
  if (!target) {
    const r = await dialog.showSaveDialog(win, { defaultPath: suggested || 'project.splcproj', filters: [{ name: 'StamPLC project', extensions: ['splcproj'] }] });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
  }
  await fs.writeFile(target, text, 'utf8');
  return target;
});
ipcMain.handle('file:export', async (_e, { data, suggested, ext }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: suggested, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
  if (r.canceled || !r.filePath) return null;
  await fs.writeFile(r.filePath, Buffer.from(data));
  return r.filePath;
});

ipcMain.handle('tcp:open', (_e, { host, port }) => new Promise((resolve, reject) => {
  if (tcp) { tcp.destroy(); tcp = null; }
  const s = net.createConnection({ host, port: port || 5020 }, () => { tcp = s; resolve(true); });
  s.setNoDelay(true);
  s.on('data', (d) => win && win.webContents.send('tcp:data', new Uint8Array(d)));
  s.on('error', (err) => { if (tcp !== s) reject(err.message); else win && win.webContents.send('tcp:closed', err.message); });
  s.on('close', () => { if (tcp === s) { tcp = null; win && win.webContents.send('tcp:closed', 'closed'); } });
  setTimeout(() => { if (tcp !== s) { s.destroy(); reject('connection timeout'); } }, 4000);
}));
ipcMain.handle('tcp:write', (_e, data) => { if (tcp) tcp.write(Buffer.from(data)); });
ipcMain.handle('tcp:close', () => { if (tcp) tcp.destroy(); tcp = null; });

ipcMain.handle('udp:discover', () => new Promise((resolve) => {
  const found = [];
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    // HELLO response payload (without status byte): proto u16, max_payload u16, 4x u32, fw str, name str, mac[6]
    try {
      let o = 20;
      const fwLen = msg[o]; const fw = msg.slice(o + 1, o + 1 + fwLen).toString(); o += 1 + fwLen;
      const nLen = msg[o]; const name = msg.slice(o + 1, o + 1 + nLen).toString();
      found.push({ address: rinfo.address, name, fw });
    } catch { found.push({ address: rinfo.address, name: '?', fw: '?' }); }
  });
  sock.bind(() => {
    sock.setBroadcast(true);
    sock.send(Buffer.from('SPLC'), 5021, '255.255.255.255');
  });
  setTimeout(() => { try { sock.close(); } catch { /* ignore */ } resolve(found); }, 1500);
}));

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

// Project documentation: render the generated HTML in a hidden window and print it to PDF.
ipcMain.handle('doc:pdf', async (_e, { html, suggested }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: suggested || 'documentation.pdf', filters: [{ name: 'PDF', extensions: ['pdf'] }] });
  if (r.canceled || !r.filePath) return null;
  const os = require('node:os');
  const tmp = path.join(os.tmpdir(), `splc-doc-${Date.now()}.html`);
  await fs.writeFile(tmp, html, 'utf8');
  const w = new BrowserWindow({ show: false, webPreferences: { offscreen: true, javascript: false } });
  try {
    await w.loadFile(tmp);
    const pdf = await w.webContents.printToPDF({ pageSize: 'A4', printBackground: true, displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: '<div style="font-size:7pt;width:100%;text-align:center;color:#666"><span class="pageNumber"></span> / <span class="totalPages"></span></div>', margins: { top: 0.5, bottom: 0.6, left: 0.45, right: 0.45 } });
    await fs.writeFile(r.filePath, pdf);
  } finally { w.destroy(); fs.rm(tmp, { force: true }).catch(() => undefined); }
  return r.filePath;
});

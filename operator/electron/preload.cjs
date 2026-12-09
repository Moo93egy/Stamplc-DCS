const { contextBridge, ipcRenderer } = require('electron');
const dataCbs = new Map();
const closeCbs = new Map();
ipcRenderer.on('tcp:data', (_e, id, d) => { const cb = dataCbs.get(id); if (cb) cb(d); });
ipcRenderer.on('tcp:closed', (_e, id, why) => { const cb = closeCbs.get(id); if (cb) cb(why); });
let opcWriteCb = null, syncCb = null;
ipcRenderer.on('opcua:write', (_e, id, name, value) => {
  if (!opcWriteCb) { ipcRenderer.send('opcua:write-result', id, false, 'runtime not running'); return; }
  Promise.resolve(opcWriteCb(name, value)).then(() => ipcRenderer.send('opcua:write-result', id, true), (e) => ipcRenderer.send('opcua:write-result', id, false, String(e && e.message || e)));
});
ipcRenderer.on('sync:msg', (_e, m) => { if (syncCb) syncCb(m); });
contextBridge.exposeInMainWorld('hmiHost', {
  isElectron: true,
  launch: () => ipcRenderer.invoke('launch'),
  openFile: (name, ext) => ipcRenderer.invoke('file:open', { name, ext }),
  readFile: (p) => ipcRenderer.invoke('file:read', p),
  saveFile: (path, text, suggested, name, ext) => ipcRenderer.invoke('file:save', { path, text, suggested, name, ext }),
  fullscreen: (on) => ipcRenderer.invoke('fullscreen', on),
  tcpOpen: (id, host, port) => ipcRenderer.invoke('tcp:open', { id, host, port }),
  tcpWrite: (id, data) => ipcRenderer.invoke('tcp:write', id, data),
  tcpClose: (id) => ipcRenderer.invoke('tcp:close', id),
  onTcpData: (id, cb) => { dataCbs.set(id, cb); },
  onTcpClosed: (id, cb) => { closeCbs.set(id, cb); },
  discover: () => ipcRenderer.invoke('udp:discover'),
  dataRoot: () => ipcRenderer.invoke('data:root'),
  dataAppend: (rel, text) => ipcRenderer.invoke('data:append', rel, text),
  dataWrite: (rel, text) => ipcRenderer.invoke('data:write', rel, text),
  dataRead: (rel) => ipcRenderer.invoke('data:read', rel),
  dataList: (rel) => ipcRenderer.invoke('data:list', rel),
  dataRemove: (rel) => ipcRenderer.invoke('data:remove', rel),
  dataOpen: () => ipcRenderer.invoke('data:open'),
  station: () => ipcRenderer.invoke('station'),
  opcuaStart: (opts, model) => ipcRenderer.invoke('opcua:start', opts, model),
  opcuaStop: () => ipcRenderer.invoke('opcua:stop'),
  opcuaStatus: () => ipcRenderer.invoke('opcua:status'),
  opcuaUpdate: (values) => ipcRenderer.send('opcua:update', values),
  onOpcuaWrite: (cb) => { opcWriteCb = cb; },
  syncStart: (opts) => ipcRenderer.invoke('sync:start', opts),
  syncStop: () => ipcRenderer.invoke('sync:stop'),
  syncStatus: () => ipcRenderer.invoke('sync:status'),
  syncSend: (m) => ipcRenderer.send('sync:send', m),
  onSync: (cb) => { syncCb = cb; },
});

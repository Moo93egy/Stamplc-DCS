const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('splcHost', {
  isElectron: true,
  openFile: () => ipcRenderer.invoke('file:open'),
  saveFile: (path, text, suggested) => ipcRenderer.invoke('file:save', { path, text, suggested }),
  exportFile: (data, suggested, ext) => ipcRenderer.invoke('file:export', { data, suggested, ext }),
  onSerialPorts: (cb) => ipcRenderer.on('serial:ports', (_e, ports) => cb(ports)),
  chooseSerial: (portId) => ipcRenderer.invoke('serial:choose', portId),
  tcpOpen: (host, port) => ipcRenderer.invoke('tcp:open', { host, port }),
  tcpWrite: (data) => ipcRenderer.invoke('tcp:write', data),
  tcpClose: () => ipcRenderer.invoke('tcp:close'),
  onTcpData: (cb) => ipcRenderer.on('tcp:data', (_e, d) => cb(d)),
  onTcpClosed: (cb) => ipcRenderer.on('tcp:closed', (_e, why) => cb(why)),
  discover: () => ipcRenderer.invoke('udp:discover'),
  printPdf: (html, suggested) => ipcRenderer.invoke('doc:pdf', { html, suggested }),
});

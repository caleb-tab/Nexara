
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('shell', {
  platform: process.platform,
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  onFocusUrl: cb => ipcRenderer.on('focus-url', () => cb()),
  newTab: () => ipcRenderer.send('tab:new'),
  activate: id => ipcRenderer.send('tab:activate', id),
  close: id => ipcRenderer.send('tab:close', id),
  go: text => ipcRenderer.send('nav:go', text),
  back: () => ipcRenderer.send('nav:back'),
  forward: () => ipcRenderer.send('nav:forward'),
  reload: () => ipcRenderer.send('nav:reload'),
  home: () => ipcRenderer.send('nav:home'),
  setLayout: layout => ipcRenderer.send('layout:set', layout),
  openSection: section => ipcRenderer.send('section:open', section),
  openMenu: () => ipcRenderer.send('menu:open')
});
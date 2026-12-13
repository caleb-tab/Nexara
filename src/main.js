
const {
  app, BrowserWindow, WebContentsView, Menu, ipcMain, session,
  protocol, net, shell, clipboard
} = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const HOME_URL = 'infinity://home/';
const SEARCH_URL = 'https://duckduckgo.com/?q=';
const CHROME_H = 104; // Nexara tab strip + navigation toolbar
const PARTITION = 'persist:infinity';

// Must be registered before app is ready so localStorage / fetch work on the home page.
protocol.registerSchemesAsPrivileged([{
  scheme: 'infinity',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

const windows = new Map(); // BrowserWindow.id -> BrowserShell

/* ---------- address bar parsing ---------- */
function toURL(raw) {
  const s = (raw || '').trim();
  if (!s) return HOME_URL;
  if (/^(infinity|https?|file|about|data|blob):/i.test(s)) return s;
  if (/^localhost(:\d+)?(\/|$)/i.test(s) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(s)) return 'http://' + s;
  if (!/\s/.test(s) && /^[^\s/]+\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(s)) return 'https://' + s;
  return SEARCH_URL + encodeURIComponent(s);
}

/* ---------- one browser window with many tabs ---------- */
class BrowserShell {
  constructor() {
    this.sidebarExpanded = true;
    this.aiOpen = false;
    this.tabs = [];
    this.activeId = null;
    this.nextId = 1;
    this.pushTimer = null;

    this.win = new BrowserWindow({
      width: 1280, height: 820, minWidth: 640, minHeight: 420,
      icon: path.join(__dirname, 'assets', 'nexara-icon.png'),
      backgroundColor: '#0b0814',
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 14 } } : {}),
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'chrome', 'preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false
      }
    });
    windows.set(this.win.id, this);
    this.win.loadFile(path.join(__dirname, 'chrome', 'index.html'));
    this.win.once('ready-to-show', () => this.win.show());
    this.win.on('resize', () => this.layout());
    this.win.on('enter-full-screen', () => this.layout());
    this.win.on('leave-full-screen', () => this.layout());
    this.win.on('closed', () => { windows.delete(this.win.id); });
    this.win.webContents.on('did-finish-load', () => this.push());
  }

  get active() { return this.tabs.find(t => t.id === this.activeId); }

  setLayout({ sidebarExpanded, aiOpen }) {
    this.sidebarExpanded = !!sidebarExpanded;
    this.aiOpen = !!aiOpen;
    this.layout();
  }

  openSection(section) {
    const allowed = new Set(['home','work','music','art','models','gallery','ai','themes']);
    if (!allowed.has(section)) section = 'home';
    const tab = this.active;
    if (!tab) return;
    const wc = tab.view.webContents;
    if (wc.getURL().startsWith(HOME_URL)) {
      wc.executeJavaScript(`window.postMessage({type:'nexara:section',section:${JSON.stringify(section)}}, '*')`).catch(() => {});
    } else {
      wc.loadURL(HOME_URL + '#' + section);
    }
  }

  layout() {
    if (this.win.isDestroyed()) return;
    const [w, h] = this.win.getContentSize();
    const side = this.sidebarExpanded ? 224 : 76;
    const panel = this.aiOpen ? 360 : 0;
    for (const t of this.tabs) {
      if (t.id !== this.activeId) continue;
      t.view.setBounds(t.htmlFullscreen
        ? { x: 0, y: 0, width: w, height: h }
        : { x: side, y: CHROME_H, width: Math.max(0, w - side - panel), height: Math.max(0, h - CHROME_H) });
    }
  }

  newTab(rawUrl, { activate = true } = {}) {
    const view = new WebContentsView({
      webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    view.setBackgroundColor('#0b0814');
    const tab = { id: this.nextId++, view, title: 'New Tab', favicon: '', loading: false, htmlFullscreen: false };
    this.tabs.push(tab);
    this.win.contentView.addChildView(view);
    this.wire(tab);
    view.webContents.loadURL(toURL(rawUrl));
    if (activate) this.activate(tab.id); else { view.setVisible(false); this.push(); }
    return tab;
  }

  wire(tab) {
    const wc = tab.view.webContents;
    const touch = () => this.push();
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:|^infinity:/i.test(url)) this.newTab(url);
      else if (/^mailto:|^tel:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('page-title-updated', (_e, title) => { tab.title = title; touch(); });
    wc.on('page-favicon-updated', (_e, icons) => { tab.favicon = icons[0] || ''; touch(); });
    wc.on('did-start-loading', () => { tab.loading = true; touch(); });
    wc.on('did-stop-loading', () => { tab.loading = false; touch(); });
    wc.on('did-navigate', () => { tab.favicon = ''; touch(); });
    wc.on('did-navigate-in-page', touch);
    wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (!isMain || code === -3) return; // -3 = aborted by a new navigation
      tab.title = 'Can’t open page';
      wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errorPage(desc, url)));
    });
    wc.on('enter-html-full-screen', () => { tab.htmlFullscreen = true; this.win.setFullScreen(true); this.layout(); });
    wc.on('leave-html-full-screen', () => { tab.htmlFullscreen = false; this.win.setFullScreen(false); this.layout(); });
    wc.on('context-menu', (_e, p) => this.contextMenu(tab, p));
    // Keep Cmd+L / Cmd+R etc. working while a web page has focus: handled by the app menu.
  }

  openMenu() {
    const menu = Menu.buildFromTemplate([
      { label: 'New Tab', click: () => this.newTab(HOME_URL) },
      { label: 'Reload', click: () => this.active?.view.webContents.reload() },
      { label: 'Start Page', click: () => this.openSection('home') },
      { type: 'separator' },
      { label: 'Developer Tools', click: () => this.active?.view.webContents.toggleDevTools() }
    ]);
    menu.popup({ window: this.win });
  }

  contextMenu(tab, p) {
    const wc = tab.view.webContents;
    const items = [];
    if (p.linkURL) items.push(
      { label: 'Open Link in New Tab', click: () => this.newTab(p.linkURL, { activate: false }) },
      { label: 'Copy Link Address', click: () => clipboard.writeText(p.linkURL) },
      { type: 'separator' });
    if (p.mediaType === 'image') items.push(
      { label: 'Save Image As…', click: () => wc.downloadURL(p.srcURL) },
      { label: 'Copy Image', click: () => wc.copyImageAt(p.x, p.y) },
      { type: 'separator' });
    if (p.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    else if (p.selectionText) items.push({ role: 'copy' },
      { label: 'Search the Web for “' + p.selectionText.slice(0, 24).trim() + '”',
        click: () => this.newTab(SEARCH_URL + encodeURIComponent(p.selectionText)) });
    else items.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Reload', click: () => wc.reload() });
    items.push({ type: 'separator' }, { label: 'Inspect Element', click: () => wc.inspectElement(p.x, p.y) });
    Menu.buildFromTemplate(items).popup({ window: this.win });
  }

  activate(id) {
    const tab = this.tabs.find(t => t.id === id);
    if (!tab) return;
    this.activeId = id;
    for (const t of this.tabs) t.view.setVisible(t.id === id);
    this.layout();
    this.push();
    tab.view.webContents.focus();
  }

  close(id) {
    const i = this.tabs.findIndex(t => t.id === id);
    if (i < 0) return;
    const [tab] = this.tabs.splice(i, 1);
    this.win.contentView.removeChildView(tab.view);
    tab.view.webContents.close();
    if (!this.tabs.length) { this.win.close(); return; }
    if (this.activeId === id) this.activate(this.tabs[Math.min(i, this.tabs.length - 1)].id);
    else this.push();
  }

  step(delta) {
    if (this.tabs.length < 2) return;
    const i = this.tabs.findIndex(t => t.id === this.activeId);
    this.activate(this.tabs[(i + delta + this.tabs.length) % this.tabs.length].id);
  }

  nth(n) {
    const t = n === 9 ? this.tabs[this.tabs.length - 1] : this.tabs[n - 1];
    if (t) this.activate(t.id);
  }

  go(raw) {
    const t = this.active;
    if (t) { t.view.webContents.loadURL(toURL(raw)); t.view.webContents.focus(); }
  }

  push() {
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      if (this.win.isDestroyed() || this.win.webContents.isDestroyed()) return;
      this.win.webContents.send('state', {
        activeId: this.activeId,
        tabs: this.tabs.map(t => {
          const wc = t.view.webContents;
          const url = wc.isDestroyed() ? '' : wc.getURL();
          return {
            id: t.id, title: t.title || url || 'New Tab', favicon: t.favicon, loading: t.loading,
            url: url === HOME_URL || url.startsWith('data:text/html') ? '' : url,
            isHome: url === HOME_URL,
            canBack: !wc.isDestroyed() && wc.navigationHistory.canGoBack(),
            canForward: !wc.isDestroyed() && wc.navigationHistory.canGoForward()
          };
        })
      });
    }, 16);
  }
}

function errorPage(desc, url) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><meta charset=utf-8><title>Can’t open page</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#05060f;color:#e8eaff;font:15px -apple-system,system-ui,sans-serif}
main{max-width:460px;padding:24px}h1{font-size:26px;margin:0 0 10px}p{color:#8a90b8;line-height:1.55;margin:0 0 8px}code{color:#22d3ee;word-break:break-all}
button{margin-top:14px;background:linear-gradient(135deg,#8b5cf6,#3b82f6);color:#fff;border:0;border-radius:12px;padding:10px 18px;font:600 14px inherit;cursor:pointer}</style>
<main><h1>Can’t open this page</h1><p>${esc(desc.replace(/^ERR_/, '').replace(/_/g, ' ').toLowerCase())}</p><p><code>${esc(url)}</code></p>
<p>Check the address, then check your connection.</p><button id=r>Try again</button></main>
<script>r.onclick=()=>{location.href=${JSON.stringify(url).replace(/</g, '\\u003c')}}</script>`;
}

/* ---------- helpers used by menu + IPC ---------- */
const focusedShell = () => {
  const w = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  return w && windows.get(w.id);
};
const activeWC = () => focusedShell()?.active?.view.webContents;

function buildMenu() {
  const tabAcc = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({
    label: n === 9 ? 'Last Tab' : 'Tab ' + n, accelerator: 'CmdOrCtrl+' + n, click: () => focusedShell()?.nth(n)
  }));
  const template = [
    { label: app.name, submenu: [
      { role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' }, { role: 'quit' }] },
    { label: 'File', submenu: [
      { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => (focusedShell() || new BrowserShell()).newTab(HOME_URL) },
      { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => new BrowserShell().newTab(HOME_URL) },
      { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => { const s = focusedShell(); s && s.close(s.activeId); } },
      { label: 'Open Location…', accelerator: 'CmdOrCtrl+L', click: () => {
          const s = focusedShell(); if (s) { s.win.webContents.focus(); s.win.webContents.send('focus-url'); } } }] },
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' },
      { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => activeWC()?.reload() },
      { label: 'Hard Reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => activeWC()?.reloadIgnoringCache() },
      { type: 'separator' },
      { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => activeWC()?.setZoomLevel(0) },
      { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => { const w = activeWC(); w && w.setZoomLevel(w.getZoomLevel() + 0.5); } },
      { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => { const w = activeWC(); w && w.setZoomLevel(w.getZoomLevel() - 0.5); } },
      { type: 'separator' }, { role: 'togglefullscreen' },
      { label: 'Developer Tools', accelerator: 'Alt+CmdOrCtrl+I', click: () => activeWC()?.toggleDevTools() }] },
    { label: 'History', submenu: [
      { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => { const w = activeWC(); w?.navigationHistory.canGoBack() && w.navigationHistory.goBack(); } },
      { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => { const w = activeWC(); w?.navigationHistory.canGoForward() && w.navigationHistory.goForward(); } },
      { label: 'Home', accelerator: 'CmdOrCtrl+Shift+H', click: () => focusedShell()?.go(HOME_URL) }] },
    { label: 'Tab', submenu: [
      { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: () => focusedShell()?.step(1) },
      { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: () => focusedShell()?.step(-1) },
      { label: 'Next Tab', accelerator: 'CmdOrCtrl+Shift+]', click: () => focusedShell()?.step(1), visible: false },
      { label: 'Previous Tab', accelerator: 'CmdOrCtrl+Shift+[', click: () => focusedShell()?.step(-1), visible: false },
      { type: 'separator' }, ...tabAcc] },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------- downloads ---------- */
function setupDownloads(ses) {
  ses.on('will-download', (_e, item) => {
    const dir = app.getPath('downloads');
    const { name, ext } = path.parse(item.getFilename() || 'download');
    let target = path.join(dir, name + ext), n = 1;
    while (fs.existsSync(target)) target = path.join(dir, `${name} (${n++})${ext}`);
    item.setSavePath(target);
    item.once('done', (_ev, state) => {
      if (state === 'completed') { app.dock?.downloadFinished(target); shell.showItemInFolder(target); }
    });
  });
}

/* ---------- boot ---------- */
app.setName('Nexara');
app.whenReady().then(() => {
  const ses = session.fromPartition(PARTITION);
  // Serve the bundled start page at infinity://home/ so its saved data has a stable origin.
  // Handlers are per-session, so register on the tabs' session (not just the default one).
  ses.protocol.handle('infinity', req => {
    const u = new URL(req.url);
    const root = path.join(__dirname, 'home');
    const rel = u.pathname === '/' || u.pathname === '' ? 'index.html' : decodeURIComponent(u.pathname).replace(/^\/+/, '');
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  setupDownloads(ses);
  ses.setPermissionRequestHandler((_wc, permission, cb) =>
    cb(['fullscreen', 'clipboard-sanitized-write', 'clipboard-read', 'pointerLock'].includes(permission)));

  buildMenu();
  new BrowserShell().newTab(HOME_URL);

  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) new BrowserShell().newTab(HOME_URL); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// Open links from other apps
app.on('open-url', (e, url) => { e.preventDefault(); (focusedShell() || new BrowserShell()).newTab(url); });

/* ---------- IPC from the toolbar UI ---------- */
const shellFor = e => { const w = BrowserWindow.fromWebContents(e.sender); return w && windows.get(w.id); };
ipcMain.on('tab:new', e => shellFor(e)?.newTab(HOME_URL));
ipcMain.on('layout:set', (e, layout) => shellFor(e)?.setLayout(layout || {}));
ipcMain.on('section:open', (e, section) => shellFor(e)?.openSection(section));
ipcMain.on('menu:open', e => shellFor(e)?.openMenu());
ipcMain.on('tab:activate', (e, id) => shellFor(e)?.activate(id));
ipcMain.on('tab:close', (e, id) => shellFor(e)?.close(id));
ipcMain.on('nav:go', (e, text) => shellFor(e)?.go(text));
ipcMain.on('nav:back', e => { const w = shellFor(e)?.active?.view.webContents; w?.navigationHistory.canGoBack() && w.navigationHistory.goBack(); });
ipcMain.on('nav:forward', e => { const w = shellFor(e)?.active?.view.webContents; w?.navigationHistory.canGoForward() && w.navigationHistory.goForward(); });
ipcMain.on('nav:reload', e => {
  const t = shellFor(e)?.active; if (!t) return;
  t.loading ? t.view.webContents.stop() : t.view.webContents.reload();
});
ipcMain.on('nav:home', e => shellFor(e)?.go(HOME_URL));
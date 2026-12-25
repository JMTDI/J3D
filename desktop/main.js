// J3D as a desktop app: its own window on this computer's J3D, or on one running on another computer.
import { app, BrowserWindow, dialog, ipcMain, Menu, net, session, shell, utilityProcess } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORT, addresses, discover, hello, normalize } from './discover.js';
import { REPOSITORY, fetchInstaller, newer, pick, published } from './updates.js';

const here = name => fileURLToPath(new URL(name, import.meta.url));
const settingsFile = () => join(app.getPath('userData'), 'desktop.json');
const settings = { share: false, remote: '' };
let win, picker, child, localUrl, external = false, shown = '', quitting = false, busy = Promise.resolve();

const load = () => { try { Object.assign(settings, JSON.parse(readFileSync(settingsFile(), 'utf8'))); } catch { /* first start */ } };
const save = () => writeFileSync(settingsFile(), JSON.stringify(settings));
const originOf = url => { try { return new URL(url).origin; } catch { return ''; } };

// ---- the local server ----
async function startServer() {
  // the J3D that was already running here may have been closed since
  if (external && !await hello(localUrl)) external = false;
  if (child || external) return localUrl;
  // J3D already running here (a service, or `npm run lan`) is used as it is: two servers must not share the data.
  // Both are asked at once, and briefly: Windows takes seconds to say that nothing is there.
  const running = (await Promise.all(['127.0.0.1', '[::1]'].map(host => hello(`http://${host}:${PORT}`, 700)))).find(Boolean);
  if (running) { external = true; return (localUrl = running.url); }
  // OrcaSlicer, FreeCAD and the printer profiles travel inside the app (scripts/fetch-tools.mjs)
  const tools = app.isPackaged ? join(process.resourcesPath, 'tools') : here(`../vendor-tools/${{ win32: 'win', darwin: 'mac' }[process.platform] || 'linux'}-${process.arch}`);
  const proc = utilityProcess.fork(here('server-process.js'), [], { env: { J3D_TOOLS: tools, ...process.env, J3D_LAN: settings.share ? '1' : '' }, serviceName: 'J3D server' });
  const port = await new Promise((ok, no) => {
    proc.once('message', m => (m.port ? ok(m.port) : no(new Error(m.error))));
    proc.once('exit', code => no(new Error(`the server stopped (${code})`)));
  }).catch(e => { proc.kill(); throw e; });
  child = proc;
  proc.once('exit', () => {
    if (child !== proc) return;
    child = null;
    if (!quitting) dialog.showErrorBox('J3D', 'The J3D server stopped unexpectedly. Restart J3D.');
  });
  return (localUrl = `http://127.0.0.1:${port}`);
}

function stopServer() {
  const proc = child;
  child = null; external = false;
  if (!proc) return Promise.resolve();
  return new Promise(done => {
    const force = setTimeout(() => proc.kill(), 10000);
    proc.once('exit', () => { clearTimeout(force); done(); });
    proc.postMessage('stop');
  });
}

// ---- the window ----
function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 420, minHeight: 500, backgroundColor: '#12111b', title: 'J3D', icon: here('../build/icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.on('closed', () => { win = null; });
  win.on('page-title-updated', (e, title) => { if (settings.remote && shown === originOf(settings.remote)) { e.preventDefault(); win.setTitle(`${title} — on ${new URL(settings.remote).hostname}`); } });
  const web = url => /^https?:\/\//i.test(url);
  win.webContents.setWindowOpenHandler(({ url }) => {
    // the assembly guide prints from an empty window of its own
    if (url === '' || url === 'about:blank') return { action: 'allow' };
    if (web(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (originOf(url) === shown) return;
    e.preventDefault();
    if (web(url)) shell.openExternal(url);
  });
}

// shows whichever J3D is chosen, starting or stopping the local server to suit
function open() {
  return (busy = busy.then(show, show).catch(e => dialog.showErrorBox('J3D could not start', e.message)));
}

async function show() {
  if (!win) createWindow();
  // something to look at while the server starts
  if (!win.webContents.getURL()) {
    buildMenu();
    win.loadFile(here('loading.html')).catch(() => {});
  }
  let remote = settings.remote;
  if (remote && !await hello(remote, 4000)) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', message: `J3D at ${remote} isn't answering`, detail: 'Check that the other computer is on, J3D is running there and sharing is turned on.',
      buttons: ['Try again', 'Use this computer', 'Choose another…'], cancelId: 1,
    });
    if (response === 0) return show();
    if (response === 1) { settings.remote = ''; save(); }
    else choose();
    // this computer's J3D meanwhile
    remote = '';
  }
  let url = remote;
  if (!url || settings.share) {
    const local = await startServer();
    url ||= local;
  } else await stopServer();
  shown = originOf(url);
  buildMenu();
  if (win) await win.loadURL(url).catch(e => { if (e.code !== 'ERR_ABORTED') throw e; });
}

// ---- network ----
async function setShare(on) {
  try {
    await busy;
    if (on) {
      if (!win) await open();
      // queued with the other server changes, so a click during one can't start a second server
      const starting = busy.then(startServer, startServer);
      busy = starting.catch(() => {});
      const local = await starting;
      const password = await (await net.fetch(local + '/api/password')).json();
      if (!password.on) {
        await dialog.showMessageBox(win, {
          message: 'Set a password first',
          detail: 'J3D can run programs on this computer, so other devices need a password. Set one in Settings → Password for other devices, then turn sharing on again.',
        });
        if (shown === originOf(local)) await win.webContents.executeJavaScript(`document.getElementById('settings').click()`);
        else await stopServer();
        return buildMenu();
      }
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', message: 'Share J3D with your home network?',
        detail: 'Other computers, tablets and phones on this network will be able to use J3D here, including your printers, after signing in with your password.',
        buttons: ['Share', 'Cancel'], cancelId: 1,
      });
      if (response !== 0) return buildMenu();
    }
    settings.share = on;
    save();
    await stopServer();
    await open();
    if (on) await showAddresses();
  } catch (e) {
    dialog.showErrorBox('Sharing was not changed', e.message);
    buildMenu();
  }
}

async function showAddresses() {
  const port = new URL(localUrl).port;
  let list = addresses().map(a => `http://${a}:${port}`);
  // a J3D this app didn't start may not be listening on the network at all
  if (external) list = (await Promise.all(list.map(url => hello(url)))).filter(Boolean).map(f => f.url);
  dialog.showMessageBox(win, {
    message: list.length ? 'Open J3D from another device' : external ? 'The J3D running on this computer is not shared' : 'This computer has no home-network address',
    detail: list.length ? `In J3D on another computer choose Network → Use J3D on another computer, or open one of these in a browser:\n\n${list.join('\n')}\n\nIf it doesn't connect, allow J3D through this computer's firewall (port ${port}).`
      : external ? 'Start it with `npm run lan` (or J3D_LAN=1), or close it and reopen this app.' : 'Connect it to your Wi-Fi or router first.',
  });
}

function choose() {
  if (picker) return picker.focus();
  picker = new BrowserWindow({
    width: 460, height: 520, parent: win || undefined, backgroundColor: '#12111b', title: 'Use J3D on another computer', autoHideMenuBar: true, minimizable: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: here('connect-preload.cjs') },
  });
  picker.removeMenu();
  picker.on('closed', () => { picker = null; });
  picker.loadFile(here('connect.html'));
}

// only the picker's own page may ask these
const fromPicker = e => picker && e.sender === picker.webContents && e.senderFrame.url.startsWith('file:');
ipcMain.handle('discover', e => (fromPicker(e) ? discover() : []));
ipcMain.handle('connect', async (e, address) => {
  if (!fromPicker(e)) return 'not allowed';
  const url = normalize(address);
  if (!url) return 'That is not an address. Try something like 192.168.1.20';
  if (!await hello(url, 5000)) return `No J3D answers at ${url}. Check that sharing is turned on there.`;
  settings.remote = url;
  save();
  picker.close();
  open();
  return '';
});

// ---- updates ----
// A newer installer among the project's GitHub releases, or on this computer's J3D or the one in use. Only installers
// signed when they were built are offered (updates.js), wherever they come from. Fetched with the window's sign-in,
// for a J3D that has a password.
let downloading = false;

async function checkForUpdate(asked) {
  if (downloading) return;
  let best = null;
  const computer = { platform: process.platform, arch: process.arch, current: app.getVersion(), appImage: !!process.env.APPIMAGE };
  const request = url => net.fetch(url, { signal: AbortSignal.timeout(10000) });
  const offer = (files, from) => {
    const found = pick(files, computer);
    if (found && (!best || newer(found.version, best.version))) best = { ...found, ...from(found) };
  };
  try {
    const files = await published(request, computer);
    offer(files, found => ({ download: files.find(f => f.name === found.name).download }));
  } catch { /* offline */ }
  // only where J3D is being used now: an address from an earlier network is never asked again
  for (const url of new Set([settings.remote, localUrl].filter(Boolean))) {
    try {
      const r = await net.fetch(url + '/api/installers', { signal: AbortSignal.timeout(5000) });
      if (!r.ok) continue;
      offer((await r.json()).files, () => ({ url }));
    } catch { /* that computer is off, or too old to say */ }
  }
  if (!win || (!asked && (!best || settings.skipped === best.version))) return;
  if (!best) {
    return dialog.showMessageBox(win, { message: `No newer version found`, detail: `This is J3D ${app.getVersion()}. Updates are looked for on GitHub, on this computer and on the one chosen under Network → Use J3D on another computer.` });
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'info', message: `J3D ${best.version} is available`,
    detail: `You have ${app.getVersion()}. The installer (${Math.round(best.size / 1e6)} MB) is on ${best.download ? 'GitHub' : new URL(best.url).hostname}. After it downloads, quit J3D and open it.`,
    buttons: ['Download', 'Later', 'Skip this version'], cancelId: 1,
  });
  if (response === 2) { settings.skipped = best.version; save(); }
  if (response === 0) await download(best);
}

async function download(found) {
  downloading = true;
  try {
    const path = await fetchInstaller(url => net.fetch(url), found.url, found, app.getPath('downloads'), done => win?.setProgressBar(done));
    // shown in its folder, ready to open
    shell.showItemInFolder(path);
  } catch (e) {
    dialog.showErrorBox('The update was not downloaded', e.message);
  } finally {
    downloading = false;
    win?.setProgressBar(-1);
  }
}

function buildMenu() {
  const useHere = () => { settings.remote = ''; save(); open(); };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : [{ label: 'File', submenu: [{ role: 'quit' }] }]),
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { label: 'Network', submenu: [
      external
        ? { label: 'Sharing is set by the J3D already running on this computer', enabled: false }
        : { label: 'Share with other computers on this network', type: 'checkbox', checked: settings.share, click: item => setShare(item.checked) },
      { label: 'Addresses for other devices…', enabled: !!localUrl && (settings.share || external), click: showAddresses },
      { type: 'separator' },
      { label: 'Use J3D on another computer…', click: choose },
      { label: 'Use J3D on this computer', enabled: !!settings.remote, click: useHere },
    ] },
    { label: 'Help', submenu: [
      { label: 'Check for updates…', click: () => checkForUpdate(true) },
      { label: 'Source code (AGPL-3.0)', click: () => shell.openExternal(`https://github.com/${REPOSITORY}`) },
      { label: `Version ${app.getVersion()}`, enabled: false },
    ] },
  ]));
}

// ---- app ----
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (!win) return open(); if (win.isMinimized()) win.restore(); win.focus(); });
  app.whenReady().then(() => {
    load();
    const allowed = new Set(['notifications', 'clipboard-sanitized-write', 'fullscreen']);
    session.defaultSession.setPermissionRequestHandler((wc, permission, done) => done(allowed.has(permission) && originOf(wc.getURL()) === shown));
    open();
    app.on('activate', () => { if (!win) open(); });
    const check = () => busy.then(() => checkForUpdate(false)).catch(e => console.warn('[updates]', e.message));
    setTimeout(check, 10000);
    setInterval(check, 6 * 3600e3);
  });
  // macOS apps stay in the dock (and keep sharing) with their window closed
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', e => {
    quitting = true;
    if (!child) return;
    e.preventDefault();
    stopServer().then(() => app.quit());
  });
}

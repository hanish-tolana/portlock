// Portlock desktop app: the window, the tray icon and the unlock prompt.
// It never enforces anything itself; it talks to the background service
// (service/index.cjs, running as SYSTEM or root) over a local pipe.
//
//   Portlock.exe                 open the window
//   Portlock.exe --tray          start in the tray only (used at sign-in)
//   Portlock.exe --uninstall-check   ask for the password; exit code 0 lets the uninstaller continue
//   Portlock.exe --fake-service  for trying the app without admin rights (starts a pretend service)
'use strict';

const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, net, protocol, session, shell, screen } = require('electron');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ipc = require('../service/ipc.cjs');
const identity = require('../service/identity.cjs');
const pkg = require('../package.json');

const APP_DIR = path.join(__dirname, '..', 'app');
const SCHEME = 'app';
const ORIGIN = `${SCHEME}://local`;
const cfg = pkg.desktop || {};
const argv = process.argv.slice(1);
const TRAY_ONLY = argv.includes('--tray');
const UNINSTALL_CHECK = argv.includes('--uninstall-check');
const FAKE = argv.includes('--fake-service');
const IS_MAC = process.platform === 'darwin';

protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
if (process.platform === 'win32' && pkg.build?.appId) app.setAppUserModelId(pkg.build.appId);

let win = null;
let promptWin = null;
let tray = null;
let client = null;
let connected = false;
let impostor = false; // something that is not the Portlock service answered on its channel
let reconnectTimer = null;
let fakeService = null;
let lastStatus = null;
let quitting = false;
const promptQueue = []; // devices waiting for the unlock prompt

// ---- single instance -------------------------------------------------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock && !UNINSTALL_CHECK) app.quit();
app.on('second-instance', () => showWindow());

// ---- service connection ----------------------------------------------------

function pipePath() {
  if (FAKE) return process.platform === 'win32' ? '\\\\.\\pipe\\portlock-fake' : path.join(app.getPath('userData'), 'portlock-fake.sock');
  return ipc.endpoint();
}

function fakeDir() {
  return process.env.PORTLOCK_FAKE_DIR || (app.isPackaged ? path.join(app.getPath('userData'), 'fake-service') : path.join(__dirname, '..', '.portlock-dev'));
}

// Where the service publishes the key that proves its identity (Windows, and the pretend service).
function serviceKeyDir() {
  if (FAKE) return fakeDir();
  if (process.platform === 'win32') return path.join(process.env.ProgramData || 'C:\\ProgramData', 'Portlock');
  return null;
}

// True when the program on the other end is the real service. Without a published key there is
// nothing to check against (the service has never run here), and the connection is used as it is.
async function isRealService(c) {
  const dir = serviceKeyDir();
  const key = dir && identity.readPublicKey(dir);
  if (!key) return true;
  const nonce = identity.newNonce();
  try {
    const answer = await Promise.race([c.call('hello', { nonce }), new Promise((_r, reject) => setTimeout(() => reject(new Error('no answer')), 4000))]);
    return identity.check(key, nonce, answer?.signature);
  } catch {
    return false;
  }
}

function startFakeService() {
  const dir = fakeDir();
  const args = [path.join(__dirname, '..', 'service', 'index.cjs'), '--driver', 'fake', '--dir', dir, '--pipe', pipePath()];
  fakeService = spawn(process.execPath, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' });
  fakeService.on('exit', () => (fakeService = null));
}

function connect() {
  if (client) return;
  const c = ipc.connect(pipePath());
  client = c;
  c.socket.once('connect', async () => {
    const real = await isRealService(c);
    if (client !== c) return;
    if (!real) {
      // Never talk to it: the next thing the app would send is the password.
      impostor = true;
      broadcast('connection', { connected: false, impostor: true });
      c.close();
      return;
    }
    impostor = false;
    connected = true;
    clearTimeout(reconnectTimer);
    broadcast('connection', { connected: true });
    await refreshStatus();
  });
  c.onEvent((event, data) => {
    if (event === 'device.blocked') queuePrompt(data);
    if (event === 'state' || event === 'devices') refreshStatus();
    broadcast('service-event', { event, data });
  });
  const lost = () => {
    if (client !== c) return;
    client = null;
    if (connected) broadcast('connection', { connected: false, impostor });
    connected = false;
    updateTray();
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 2000);
  };
  c.socket.on('error', lost);
  c.socket.on('close', lost);
}

async function call(method, params) {
  if (!client || !connected) throw new Error('Portlock service is not running');
  return client.call(method, params);
}

async function refreshStatus() {
  try {
    lastStatus = await call('status');
    broadcast('status', lastStatus);
    updateTray();
  } catch {
    /* the connection handler reports the loss */
  }
}

function broadcast(channel, data) {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, data);
}

// ---- windows ---------------------------------------------------------------

function isSafeExternal(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function baseWindowOptions(extra = {}) {
  return {
    title: 'Portlock',
    backgroundColor: cfg.background || '#06070b',
    autoHideMenuBar: true,
    show: false,
    icon: path.join(APP_DIR, 'icons', 'icon-256.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
    ...extra,
  };
}

function wireWindow(w) {
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternal(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(ORIGIN + '/')) return;
    event.preventDefault();
    if (isSafeExternal(url)) shell.openExternal(url);
  });
  if (!IS_MAC) {
    w.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return;
      const wc = w.webContents;
      const level = wc.getZoomLevel();
      if (input.key === '=' || input.key === '+') wc.setZoomLevel(Math.min(level + 0.5, 4));
      else if (input.key === '-' || input.key === '_') wc.setZoomLevel(Math.max(level - 0.5, -3));
      else if (input.key === '0') wc.setZoomLevel(0);
      else return;
      event.preventDefault();
    });
  }
}

function showWindow() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return win;
  }
  win = new BrowserWindow(baseWindowOptions({ width: cfg.width || 1180, height: cfg.height || 820, minWidth: 720, minHeight: 560 }));
  wireWindow(win);
  win.once('ready-to-show', () => win.show());
  win.on('close', (e) => {
    // Closing the window keeps Portlock in the tray; Quit in the tray menu exits.
    if (!quitting && tray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => (win = null));
  win.loadURL(`${ORIGIN}/index.html`);
  if (IS_MAC) app.dock?.show();
  return win;
}

function queuePrompt(device) {
  if (!device?.id) return;
  if (promptQueue.some((d) => d.id === device.id)) return;
  promptQueue.push(device);
  showPrompt();
}

function showPrompt() {
  if (promptWin && !promptWin.isDestroyed()) {
    promptWin.webContents.send('prompt-queue', promptQueue);
    promptWin.show();
    promptWin.focus();
    return;
  }
  const { workArea } = screen.getPrimaryDisplay();
  const width = 440;
  const height = 600;
  promptWin = new BrowserWindow(
    baseWindowOptions({
      width,
      height,
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: Math.round(workArea.y + (workArea.height - height) / 2),
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: false,
      title: 'Portlock: device blocked',
    }),
  );
  wireWindow(promptWin);
  promptWin.once('ready-to-show', () => {
    promptWin.show();
    promptWin.focus();
    promptWin.webContents.send('prompt-queue', promptQueue);
  });
  promptWin.on('closed', () => {
    promptWin = null;
    promptQueue.length = 0;
    // The uninstaller is waiting for an answer: closing the password window means "no".
    if (UNINSTALL_CHECK) app.exit(1);
  });
  promptWin.loadURL(`${ORIGIN}/prompt.html`);
}

// ---- tray --------------------------------------------------------------------

function trayIcon(locked) {
  const file = path.join(APP_DIR, 'icons', IS_MAC ? 'trayTemplate.png' : locked ? 'tray-locked.png' : 'tray-open.png');
  const img = nativeImage.createFromPath(file);
  if (IS_MAC) img.setTemplateImage(true);
  return img.isEmpty() ? nativeImage.createFromPath(path.join(APP_DIR, 'icons', 'icon-32.png')) : img;
}

function trayLine() {
  if (!connected) return 'Protection service not running';
  if (!lastStatus) return 'Connecting…';
  if (!lastStatus.hasPassword) return 'Set a password to start';
  const e = lastStatus.effective;
  if (e.reason === 'paused') return `Paused until ${new Date(e.pauseUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  if (e.reason === 'schedule') return 'Locked by schedule';
  const locked = Object.entries(e.channels).filter(([, v]) => v === 'locked').map(([k]) => LABELS[k]);
  return locked.length ? `Locked: ${locked.join(', ')}` : 'Nothing locked';
}

const LABELS = { usb: 'USB', wifi: 'Wi-Fi', lan: 'Ethernet', bluetooth: 'Bluetooth', sharing: IS_MAC ? 'AirDrop' : 'Nearby Sharing' };

function updateTray() {
  if (!tray) return;
  const locked = connected && lastStatus?.effective?.channels?.usb === 'locked';
  tray.setImage(trayIcon(locked));
  tray.setToolTip(`Portlock: ${trayLine()}`);
  const menu = Menu.buildFromTemplate([
    { label: trayLine(), enabled: false },
    { type: 'separator' },
    { label: 'Open Portlock', click: () => showWindow() },
    ...(lastStatus?.effective?.paused ? [{ label: 'Resume protection now', click: () => call('resume').catch(() => {}) }] : []),
    { type: 'separator' },
    { label: 'Quit Portlock (protection stays on)', click: () => quit() },
  ]);
  tray.setContextMenu(menu);
}

function makeTray() {
  tray = new Tray(trayIcon(true));
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  updateTray();
}

function quit() {
  quitting = true;
  app.quit();
}

// ---- renderer bridge ---------------------------------------------------------

ipcMain.handle('portlock:call', async (_e, method, params) => {
  if (typeof method !== 'string' || !/^[a-zA-Z]+$/.test(method)) throw new Error('Bad request');
  try {
    return { ok: true, result: await call(method, params) };
  } catch (err) {
    return { ok: false, error: String(err?.message || err), code: err?.code, retryIn: err?.retryIn };
  }
});

ipcMain.handle('portlock:info', () => ({
  platform: process.platform,
  version: pkg.version,
  connected,
  impostor,
  fake: FAKE,
  appPath: IS_MAC ? path.resolve(app.getAppPath(), '..', '..', '..') : app.getAppPath(),
}));

ipcMain.handle('portlock:save-file', async (e, { name, content }) => {
  const owner = BrowserWindow.fromWebContents(e.sender);
  const safe = String(name || 'portlock.csv').replace(/[^\w.-]+/g, '-');
  const { canceled, filePath } = await dialog.showSaveDialog(owner, { defaultPath: path.join(app.getPath('downloads'), safe), filters: [{ name: 'Spreadsheet', extensions: ['csv'] }] });
  if (canceled || !filePath) return { saved: false };
  await fs.promises.writeFile(filePath, String(content));
  return { saved: true, path: filePath };
});

ipcMain.handle('portlock:prompt-done', (_e, id) => {
  const i = promptQueue.findIndex((d) => d.id === id);
  if (i >= 0) promptQueue.splice(i, 1);
  if (promptQueue.length === 0 && promptWin) promptWin.close();
  else if (promptWin) promptWin.webContents.send('prompt-queue', promptQueue);
});

ipcMain.handle('portlock:prompt-queue', () => promptQueue);

ipcMain.handle('portlock:open-main', () => {
  showWindow();
});

// macOS: install or remove the background service (asks for the admin password through the system dialog).
ipcMain.handle('portlock:mac-service', async (_e, action) => {
  if (!IS_MAC) return { ok: false, error: 'Only on macOS' };
  const appPath = path.resolve(app.getAppPath(), '..', '..', '..');
  const script = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'mac', action === 'remove' ? 'uninstall.sh' : 'install.sh');
  if (!fs.existsSync(script)) return { ok: false, error: 'Install script not found inside the app' };
  // The service starts from the app's own path at every boot. A disk image, or the temporary copy
  // macOS runs a freshly downloaded app from, is gone after a restart.
  if (action !== 'remove' && !isPermanentAppPath(appPath)) {
    return { ok: false, error: 'Move Portlock to the Applications folder first, then open it from there and install the service.' };
  }
  const shellLine = `/bin/bash ${quoteForShell(script)} ${quoteForShell(appPath)}`;
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-e', `do shell script ${JSON.stringify(shellLine)} with administrator privileges`], { timeout: 120000 }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, error: /User canceled/i.test(String(stderr)) ? 'Cancelled' : String(stderr || err.message).trim() });
      else resolve({ ok: true, output: String(stdout).trim() });
    });
  });
});

ipcMain.handle('portlock:win-restart-service', async () => {
  if (process.platform !== 'win32') return { ok: false };
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', 'Start-Process schtasks -ArgumentList "/run /tn Portlock" -Verb RunAs -WindowStyle Hidden'], { windowsHide: true }, (err) => resolve({ ok: !err, error: err?.message }));
  });
});

function isPermanentAppPath(appPath) {
  let real = appPath;
  try {
    real = fs.realpathSync(appPath);
  } catch {
    /* keep the path as given */
  }
  return !/^\/Volumes\/|\/AppTranslocation\/|^\/(private\/)?var\/folders\/|^\/(private\/)?tmp\//.test(real);
}

function quoteForShell(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// ---- uninstall check (Windows) ---------------------------------------------------

async function uninstallCheck() {
  connect();
  const ready = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 4000);
    const tick = () => (connected ? (clearTimeout(t), resolve(true)) : setTimeout(tick, 100));
    tick();
  });
  if (!ready) {
    // No service to ask: the uninstaller may continue (an administrator is running it anyway).
    app.exit(0);
    return;
  }
  const status = await call('status').catch(() => null);
  if (!status?.hasPassword) {
    app.exit(0);
    return;
  }
  promptQueue.push({ id: '__uninstall__', name: 'Uninstall Portlock', uninstall: true });
  showPrompt();
}

ipcMain.handle('portlock:uninstall-result', (_e, ok) => {
  app.exit(ok ? 0 : 1);
});

// ---- app lifecycle ---------------------------------------------------------------

app.whenReady().then(async () => {
  if (!gotLock && !UNINSTALL_CHECK) return;
  protocol.handle(SCHEME, async (request) => {
    const { host, pathname } = new URL(request.url);
    if (host !== 'local') return new Response('Not found', { status: 404 });
    let rel;
    try {
      rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    } catch {
      return new Response('Not found', { status: 404 });
    }
    const filePath = path.normalize(path.join(APP_DIR, rel));
    if (!filePath.startsWith(APP_DIR + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(filePath).toString()).catch(() => new Response('Not found', { status: 404 }));
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  if (!IS_MAC) Menu.setApplicationMenu(null);

  if (UNINSTALL_CHECK) {
    await uninstallCheck();
    return;
  }
  if (FAKE) startFakeService();
  makeTray();
  connect();
  if (!TRAY_ONLY) showWindow();
  else if (IS_MAC) app.dock?.hide();
  app.on('activate', () => showWindow());
});

app.on('window-all-closed', () => {
  // Stay alive in the tray.
});

app.on('before-quit', () => {
  quitting = true;
  fakeService?.kill();
  client?.close();
});

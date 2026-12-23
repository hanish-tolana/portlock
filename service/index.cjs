// Service entry point. Runs as SYSTEM (Windows scheduled task) or root (macOS LaunchDaemon).
//   node service/index.cjs                 start with the real driver for this OS
//   node service/index.cjs --driver fake   pretend computer, for trying the app without admin rights
//   node service/index.cjs --cleanup       undo every rule (used by the uninstaller)
//   --dir <folder>                         where config.json and events.jsonl live
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Core } = require('./core.cjs');
const ipc = require('./ipc.cjs');
const identity = require('./identity.cjs');
const pkg = require('../package.json');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

function defaultDir() {
  if (process.platform === 'win32') return path.join(process.env.ProgramData || 'C:\\ProgramData', 'Drawgate');
  if (process.platform === 'darwin') return '/Library/Application Support/Drawgate';
  return path.join(process.env.HOME || '/tmp', '.drawgate');
}

// Only administrators (and the service) may read the config folder.
function protectDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (process.platform === 'win32') {
      execFileSync('icacls.exe', [dir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      fs.chmodSync(dir, 0o700);
    }
  } catch {
    /* an unprotected folder still works; the password is only a hash */
  }
}

function makeDriver(kind, dir) {
  if (kind === 'fake') {
    const { FakeDriver } = require('./drivers/fake.cjs');
    return new FakeDriver({ devices: [{ id: 'demo-1', name: 'SanDisk Ultra 64 GB', blocked: true }], commandFile: path.join(dir, 'plug.json') });
  }
  if (process.platform === 'win32') return new (require('./drivers/win.cjs').WinDriver)();
  if (process.platform === 'darwin') return new (require('./drivers/mac.cjs').MacDriver)();
  throw new Error('Drawgate supports Windows and macOS.');
}

async function main() {
  const dir = arg('--dir', defaultDir());
  const driverKind = arg('--driver', 'real');
  const driver = makeDriver(driverKind, dir);

  if (process.argv.includes('--cleanup')) {
    if (driver.cleanup) await driver.cleanup();
    return;
  }

  if (driverKind === 'fake') fs.mkdirSync(dir, { recursive: true });
  else protectDir(dir);
  const core = new Core({ dir, driver, version: pkg.version });
  const pipe = arg('--pipe', driverKind === 'fake' && process.platform !== 'win32' ? path.join(dir, 'drawgate.sock') : ipc.endpoint());
  // The key that proves to the app that it is talking to this service (see identity.cjs).
  let id = null;
  if (process.platform === 'win32' || driverKind === 'fake') {
    try {
      id = identity.load(dir, { protect: driverKind !== 'fake' });
    } catch (err) {
      core.log.add('enforce.error', { error: 'Service key: ' + err.message });
    }
  }
  const server = ipc.serve(core, { path: pipe, identity: id, onReady: () => console.log(`Drawgate service ${pkg.version} listening on ${pipe}`) });
  await core.start();

  const quit = async () => {
    server.close();
    await core.stop().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  process.on('uncaughtException', (err) => core.log.add('enforce.error', { error: 'Crash: ' + err.message }));
  process.on('unhandledRejection', (err) => core.log.add('enforce.error', { error: 'Crash: ' + (err?.message || err) }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

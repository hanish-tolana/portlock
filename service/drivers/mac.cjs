// macOS driver. A small root helper (mac/portlock-helper, Swift) sits on Disk Arbitration
// and approves or refuses every mount of an external disk; this file keeps it running,
// turns the plan into helper commands, and handles Wi-Fi, Ethernet, Bluetooth and AirDrop
// with networksetup and defaults. Must run as root (LaunchDaemon).
'use strict';

const { execFile, spawn: nodeSpawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const RESTART_MS = 2000;
const REAPPLY_MS = 20000;
const CACHE_MS = 60000;
const REPLY_TIMEOUT_MS = 5000;
const START_TIMEOUT_MS = 3000;
const DEFAULT_HELPER = path.join(__dirname, '..', '..', 'mac', 'portlock-helper');
const DEFAULT_STATE_FILE = '/Library/Application Support/Portlock/mac-driver-state.json';
const AIRDROP_DOMAIN = 'com.apple.NetworkBrowser';

function run(file, args, { timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || '').trim() || err.message));
      resolve(String(stdout));
    });
  });
}

// "Hardware Port: Wi-Fi\nDevice: en0\n..." blocks -> [{ name, device }]
function parseHardwarePorts(text) {
  const out = [];
  for (const block of String(text).split(/\r?\n\s*\r?\n/)) {
    const name = /^Hardware Port:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const device = /^Device:\s*(\S+)/m.exec(block)?.[1];
    if (name && device) out.push({ name, device });
  }
  return out;
}

// "(1) Wi-Fi\n(Hardware Port: Wi-Fi, Device: en0)" pairs -> Map(device -> { service, enabled })
// A service that is switched off is printed as "(*) Ethernet", with no number.
function parseServiceOrder(text) {
  const map = new Map();
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    const head = /^\((\*?)\d*\)\s+(.+?)\s*$/.exec(lines[i]);
    if (!head) continue;
    const detail = /\(Hardware Port:\s*(.*?),\s*Device:\s*(\S*)\)/.exec(lines[i + 1]);
    if (!detail || !detail[2]) continue;
    map.set(detail[2], { service: head[2], enabled: head[1] !== '*' });
  }
  return map;
}

// "dscl . -list /Users UniqueID" -> names of real people (uid 500 and up, no service accounts)
function parseUsers(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(\S+)\s+(\d+)\s*$/.exec(line.trim());
    if (!m) continue;
    const name = m[1];
    const uid = Number(m[2]);
    if (uid >= 500 && !name.startsWith('_') && name !== 'nobody') out.push(name);
  }
  return out;
}

function portKind(name) {
  if (/\bWi-?Fi\b|\bAirPort\b/i.test(name)) return 'wifi';
  if (/Ethernet|\bLAN\b/i.test(name)) return 'lan';
  return null;
}

function policyCommand(plan) {
  return { cmd: 'policy', block: Boolean(plan.usb.block), readOnly: Boolean(plan.usb.readOnly), allow: (plan.usb.allow || []).map((a) => ({ id: a.id, readOnly: Boolean(a.readOnly) })) };
}

class MacDriver {
  constructor({
    spawn = nodeSpawn,
    exec = run,
    helper = process.env.PORTLOCK_HELPER || DEFAULT_HELPER,
    stateFile = DEFAULT_STATE_FILE,
    homeExists = (user) => fs.existsSync(path.join('/Users', user)),
    restartMs = RESTART_MS,
    replyTimeout = REPLY_TIMEOUT_MS,
    startTimeout = START_TIMEOUT_MS,
  } = {}) {
    this.spawn = spawn;
    this.exec = exec;
    this.helper = helper;
    this.stateFile = stateFile;
    this.homeExists = homeExists;
    this.restartMs = restartMs;
    this.replyTimeout = replyTimeout;
    this.startTimeout = startTimeout;
    this.handlers = null;
    this.child = null;
    this.buffer = '';
    this.waiters = [];
    this.disks = new Map(); // bsd -> { bsd, id, name, volume, whole, mountable, mounted, readOnly }
    this.devices = new Map(); // id -> { id, name }
    this.lastPlan = null;
    this.ready = false;
    this.stopping = false;
    this.restartTimer = null;
    this.reapply = null;
    this.cache = {};
    // Radios and services we switched off ourselves, so we never switch on one the user had off.
    this.turnedOff = new Set(this.loadState().turnedOff || []);
  }

  // ---- lifecycle ---------------------------------------------------------

  async start(handlers) {
    this.handlers = handlers;
    this.stopping = false;
    this.startHelper();
    // Let the helper replay the disks that are already present before anyone asks for the list.
    await this.request({ cmd: 'list' }, 'list', this.startTimeout).catch(() => {});
    this.ready = true;
    this.reapply = setInterval(() => {
      if (this.lastPlan) this.apply(this.lastPlan, { changed: false }).catch((e) => this.handlers?.onError?.(e));
    }, REAPPLY_MS);
    if (this.reapply.unref) this.reapply.unref();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.reapply);
    clearTimeout(this.restartTimer);
    this.failWaiters(new Error('driver stopped'));
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin?.end?.();
        child.kill?.();
      } catch {
        /* already gone */
      }
    }
  }

  report(err) {
    this.handlers?.onError?.(err instanceof Error ? err : new Error(String(err)));
  }

  // ---- helper process ----------------------------------------------------

  startHelper() {
    if (this.stopping || this.child) return;
    let child;
    try {
      child = this.spawn(this.helper, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      this.report(err);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.buffer = '';
    child.stdout?.on('data', (chunk) => this.onData(String(chunk)));
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.report(new Error('helper: ' + text));
    });
    child.stdin?.on?.('error', () => {});
    const gone = (why) => {
      if (this.child !== child) return;
      this.child = null;
      this.failWaiters(new Error('helper exited'));
      if (this.stopping) return;
      this.report(new Error(`helper ${why}; restarting`));
      this.scheduleRestart();
    };
    // A missing or unrunnable binary reports "error" and never "exit".
    child.on('error', (err) => gone(`failed (${err?.message || err})`));
    child.on('exit', (code, signal) => gone(`exited (${code ?? signal})`));
    if (this.lastPlan) this.trySend(policyCommand(this.lastPlan));
    if (this.ready) this.trySend({ cmd: 'list' });
  }

  scheduleRestart() {
    if (this.stopping || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.startHelper();
    }, this.restartMs);
    if (this.restartTimer.unref) this.restartTimer.unref();
  }

  send(cmd) {
    if (!this.child || !this.child.stdin) throw new Error('helper is not running');
    this.child.stdin.write(JSON.stringify(cmd) + '\n');
  }

  trySend(cmd) {
    try {
      this.send(cmd);
    } catch (err) {
      this.report(err);
    }
  }

  // Sends a command and resolves with the first event of the given name.
  request(cmd, event, timeout = this.replyTimeout) {
    return new Promise((resolve, reject) => {
      const waiter = { event, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`helper did not answer "${cmd.cmd}" in time`));
      }, timeout);
      if (waiter.timer.unref) waiter.timer.unref();
      this.waiters.push(waiter);
      try {
        this.send(cmd);
      } catch (err) {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(err);
      }
    });
  }

  failWaiters(err) {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  onData(text) {
    this.buffer += text;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        this.report(new Error('helper said: ' + line.slice(0, 200)));
        continue;
      }
      try {
        this.handleEvent(evt);
      } catch (err) {
        this.report(err);
      }
    }
  }

  handleEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    const matching = this.waiters.filter((w) => w.event === evt.event);
    if (matching.length) {
      this.waiters = this.waiters.filter((w) => !matching.includes(w));
      for (const w of matching) {
        clearTimeout(w.timer);
        w.resolve(evt);
      }
    }
    switch (evt.event) {
      case 'disk':
        if (evt.type === 'disappeared') this.removeDisk(evt);
        else if (evt.type === 'appeared' || evt.type === 'changed' || evt.type === 'blocked') this.upsertDisk(evt);
        break;
      case 'list':
        this.reconcile(Array.isArray(evt.disks) ? evt.disks : []);
        break;
      case 'error':
        this.report(new Error('helper: ' + (evt.message || 'unknown error')));
        break;
      default:
        break;
    }
  }

  // ---- disk table --------------------------------------------------------

  toDisk(evt) {
    return {
      bsd: String(evt.bsd),
      id: String(evt.id),
      name: String(evt.name || ''),
      volume: Boolean(evt.volume),
      whole: Boolean(evt.whole),
      mountable: Boolean(evt.mountable),
      mounted: Boolean(evt.mounted),
      readOnly: Boolean(evt.readOnly),
    };
  }

  upsertDisk(evt) {
    if (!evt.bsd || !evt.id || evt.external === false) return;
    const disk = this.toDisk(evt);
    if (evt.type === 'blocked') disk.mounted = false;
    this.disks.set(disk.bsd, disk);
    const name = this.deviceName(disk.id);
    const dev = this.devices.get(disk.id);
    if (!dev) {
      this.devices.set(disk.id, { id: disk.id, name });
      this.emitDevice({ type: 'arrived', id: disk.id, name, blocked: evt.type === 'blocked' ? true : this.isBlocked(disk.id), kind: 'usb' });
    } else if (dev.name !== name) {
      dev.name = name;
      this.emitDevice({ type: 'changed', id: disk.id, name });
    }
  }

  removeDisk(evt) {
    const disk = this.disks.get(evt.bsd);
    if (!disk) return;
    this.disks.delete(evt.bsd);
    this.dropEmptyDevice(disk.id);
  }

  dropEmptyDevice(id) {
    if ([...this.disks.values()].some((d) => d.id === id)) return;
    const dev = this.devices.get(id);
    if (!dev) return;
    this.devices.delete(id);
    this.emitDevice({ type: 'removed', id, name: dev.name });
  }

  // A fresh full list from the helper: forget disks it no longer knows.
  reconcile(list) {
    const seen = new Set();
    for (const evt of list) {
      if (!evt.bsd || !evt.id || evt.external === false) continue;
      seen.add(String(evt.bsd));
      this.upsertDisk({ ...evt, type: 'appeared' });
    }
    for (const [bsd, disk] of [...this.disks]) {
      if (seen.has(bsd)) continue;
      this.disks.delete(bsd);
      this.dropEmptyDevice(disk.id);
    }
  }

  emitDevice(evt) {
    if (!this.ready) return;
    Promise.resolve()
      .then(() => this.handlers?.onDevice?.(evt))
      .catch((err) => this.report(err));
  }

  volumesOf(id) {
    return [...this.disks.values()].filter((d) => d.id === id && d.mountable);
  }

  deviceName(id) {
    const mine = [...this.disks.values()].filter((d) => d.id === id);
    const labels = [...new Set(mine.filter((d) => d.volume && d.name).map((d) => d.name))];
    const whole = mine.find((d) => d.whole && d.name);
    const model = (whole?.name || mine.find((d) => d.name)?.name || '').replace(/\s+Media$/i, '').trim();
    if (labels.length && model && !labels.includes(model)) return `${labels.join(', ')} (${model})`;
    return labels.join(', ') || model || id;
  }

  isBlocked(id) {
    const mounted = [...this.disks.values()].some((d) => d.id === id && d.mounted);
    const plan = this.lastPlan;
    if (!plan) return !mounted;
    const allowed = !plan.usb.block || plan.usb.allow.some((a) => a.id === id);
    return !mounted && plan.usb.block && !allowed;
  }

  async listDevices() {
    return [...this.devices.keys()].map((id) => ({ id, name: this.deviceName(id), blocked: this.isBlocked(id), kind: 'usb' }));
  }

  // ---- enforcement -------------------------------------------------------

  async apply(plan, { changed = true } = {}) {
    this.lastPlan = plan;
    const failures = [];
    const step = async (name, fn) => {
      try {
        await fn();
      } catch (err) {
        failures.push(`${name}: ${err?.message || err}`);
      }
    };
    await step('policy', () => this.send(policyCommand(plan)));
    await step('disks', () => this.applyDisks(plan, changed));
    await step('wifi', () => this.applyWifi(Boolean(plan.wifi)));
    await step('lan', () => this.applyLan(Boolean(plan.lan)));
    await step('bluetooth', () => this.applyBluetooth(Boolean(plan.bluetooth)));
    await step('sharing', () => this.applySharing(Boolean(plan.sharing)));
    if (failures.length) throw new Error(failures.join('; '));
    return { ok: true };
  }

  applyDisks(plan, changed) {
    for (const id of this.devices.keys()) {
      const vols = this.volumesOf(id);
      const entry = plan.usb.allow.find((a) => a.id === id);
      const allowed = !plan.usb.block || Boolean(entry);
      if (!allowed) {
        if (vols.some((v) => v.mounted)) this.send({ cmd: 'unmount', id });
      } else if (changed) {
        const readOnly = plan.usb.block ? Boolean(entry.readOnly) : Boolean(plan.usb.readOnly);
        if (vols.some((v) => !v.mounted || v.readOnly !== readOnly)) this.send({ cmd: 'mount', id, readOnly });
      }
    }
  }

  async cached(key, fn) {
    const hit = this.cache[key];
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await fn();
    this.cache[key] = { at: Date.now(), value };
    return value;
  }

  hardwarePorts() {
    return this.cached('ports', async () => parseHardwarePorts(await this.exec('networksetup', ['-listallhardwareports'])));
  }

  serviceOrder() {
    return this.cached('services', async () => parseServiceOrder(await this.exec('networksetup', ['-listnetworkserviceorder'])));
  }

  users() {
    return this.cached('users', async () => parseUsers(await this.exec('dscl', ['.', '-list', '/Users', 'UniqueID'])).filter((u) => this.homeExists(u)));
  }

  markOff(key) {
    if (this.turnedOff.has(key)) return;
    this.turnedOff.add(key);
    this.saveState();
  }

  markOn(key) {
    if (!this.turnedOff.has(key)) return;
    this.turnedOff.delete(key);
    this.saveState();
  }

  async applyWifi(block) {
    const errors = [];
    for (const port of (await this.hardwarePorts()).filter((p) => portKind(p.name) === 'wifi')) {
      const key = 'wifi:' + port.device;
      try {
        const out = await this.exec('networksetup', ['-getairportpower', port.device]);
        const on = /:\s*On\b/i.test(out);
        if (block && on) {
          await this.exec('networksetup', ['-setairportpower', port.device, 'off']);
          this.markOff(key);
        } else if (!block && !on && this.turnedOff.has(key)) {
          await this.exec('networksetup', ['-setairportpower', port.device, 'on']);
          this.markOn(key);
        } else if (!block && on) {
          this.markOn(key);
        }
      } catch (err) {
        errors.push(`${port.device}: ${err.message}`);
      }
    }
    if (errors.length) throw new Error(errors.join('; '));
  }

  async applyLan(block) {
    const errors = [];
    const ports = (await this.hardwarePorts()).filter((p) => portKind(p.name) === 'lan');
    if (!ports.length) return;
    const services = await this.serviceOrder();
    for (const port of ports) {
      const svc = services.get(port.device);
      if (!svc) continue; // a port without a network service carries no traffic
      const key = 'lan:' + svc.service;
      try {
        const out = await this.exec('networksetup', ['-getnetworkserviceenabled', svc.service]);
        const enabled = /^\s*Enabled/i.test(out);
        if (block && enabled) {
          await this.exec('networksetup', ['-setnetworkserviceenabled', svc.service, 'off']);
          this.markOff(key);
        } else if (!block && !enabled && this.turnedOff.has(key)) {
          await this.exec('networksetup', ['-setnetworkserviceenabled', svc.service, 'on']);
          this.markOn(key);
        } else if (!block && enabled) {
          this.markOn(key);
        }
      } catch (err) {
        errors.push(`${svc.service}: ${err.message}`);
      }
    }
    if (errors.length) throw new Error(errors.join('; '));
  }

  async applyBluetooth(block) {
    const key = 'bluetooth';
    const state = await this.request({ cmd: 'bluetooth' }, 'bluetooth');
    if (block && state.on) {
      const after = await this.request({ cmd: 'bluetooth', on: false }, 'bluetooth');
      if (after.on) throw new Error('Bluetooth stayed on');
      this.markOff(key);
    } else if (!block && !state.on && this.turnedOff.has(key)) {
      await this.request({ cmd: 'bluetooth', on: true }, 'bluetooth');
      this.markOn(key);
    } else if (!block && state.on) {
      this.markOn(key);
    }
  }

  // AirDrop is a per-user Finder setting; it is written for every person on the computer.
  async applySharing(block) {
    const errors = [];
    for (const user of await this.users()) {
      try {
        let current = false;
        try {
          const out = await this.exec('sudo', ['-u', user, 'defaults', 'read', AIRDROP_DOMAIN, 'DisableAirDrop']);
          current = /^\s*(1|true|yes)\s*$/i.test(out);
        } catch {
          current = false; // the key does not exist yet, so AirDrop is allowed
        }
        if (current === block) continue;
        await this.exec('sudo', ['-u', user, 'defaults', 'write', AIRDROP_DOMAIN, 'DisableAirDrop', '-bool', block ? 'true' : 'false']);
        try {
          await this.exec('sudo', ['-u', user, 'killall', 'Finder']);
        } catch {
          /* Finder is not running for this person */
        }
      } catch (err) {
        errors.push(`${user}: ${err.message}`);
      }
    }
    if (errors.length) throw new Error(errors.join('; '));
  }

  // ---- uninstall ---------------------------------------------------------

  // Opens everything again: disks mounted, radios and services we switched off back on, AirDrop allowed.
  async cleanup() {
    const failures = [];
    const step = async (name, fn) => {
      try {
        await fn();
      } catch (err) {
        failures.push(`${name}: ${err?.message || err}`);
      }
    };
    this.stopping = false;
    this.ready = false;
    if (!this.child) this.startHelper();
    const open = { usb: { block: false, readOnly: false, allow: [] }, wifi: false, lan: false, bluetooth: false, sharing: false };
    this.lastPlan = open;
    await step('disks', async () => {
      await this.request({ cmd: 'list' }, 'list', this.startTimeout);
      this.send(policyCommand(open));
      for (const id of this.devices.keys()) {
        if (this.volumesOf(id).some((v) => !v.mounted || v.readOnly)) this.send({ cmd: 'mount', id, readOnly: false });
      }
      await new Promise((r) => setTimeout(r, 1500));
    });
    await step('wifi', async () => {
      for (const key of [...this.turnedOff].filter((k) => k.startsWith('wifi:'))) {
        await this.exec('networksetup', ['-setairportpower', key.slice(5), 'on']);
        this.markOn(key);
      }
    });
    await step('lan', async () => {
      for (const key of [...this.turnedOff].filter((k) => k.startsWith('lan:'))) {
        await this.exec('networksetup', ['-setnetworkserviceenabled', key.slice(4), 'on']);
        this.markOn(key);
      }
    });
    await step('bluetooth', async () => {
      if (!this.turnedOff.has('bluetooth')) return;
      await this.request({ cmd: 'bluetooth', on: true }, 'bluetooth');
      this.markOn('bluetooth');
    });
    await step('sharing', () => this.applySharing(false));
    await this.stop();
    if (this.stateFile) {
      try {
        fs.unlinkSync(this.stateFile);
      } catch {
        /* nothing saved */
      }
    }
    if (failures.length) throw new Error(failures.join('; '));
    return { ok: true };
  }

  // ---- remembered state --------------------------------------------------

  loadState() {
    if (!this.stateFile) return {};
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  saveState() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify({ turnedOff: [...this.turnedOff] }));
    } catch (err) {
      this.report(err);
    }
  }
}

module.exports = { MacDriver, parseHardwarePorts, parseServiceOrder, parseUsers, portKind, policyCommand };

// Windows driver. Lists USB storage devices with win-devices.ps1 and enforces the plan
// with win-enforce.ps1 (device-installation policies, adapter state, Bluetooth radio,
// Nearby Sharing). Must run with administrator or SYSTEM rights.
//
// Nothing here reads translated text: devices are recognised by class GUID, hardware ID and
// error code, so it behaves the same on every Windows display language.
'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');

const POLL_MS = 2000;
const REAPPLY_MS = 20000;
const FULL_LIST_EVERY = 15; // polls; a full listing at least every 30 s even if nothing seemed to change
const SCRIPT = path.join(__dirname, 'win-enforce.ps1');
const LIST_SCRIPT = path.join(__dirname, 'win-devices.ps1');
const CLASS = {
  wpd: '{eec5ad98-8080-425f-922a-dabf3de3f69a}',
  disk: '{4d36e967-e325-11ce-bfc1-08002be10318}',
  cdrom: '{4d36e965-e325-11ce-bfc1-08002be10318}',
  usb: '{36fc9e60-c465-11cf-8056-444553540000}',
  scsiAdapter: '{4d36e97b-e325-11ce-bfc1-08002be10318}',
};
const isClass = (guid, name) => String(guid || '').toLowerCase() === CLASS[name];

function run(file, args, { input, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(new Error(stderr?.trim() || err.message));
      resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// Turns the output of win-devices.ps1 into the devices the app shows, each with a readable name.
function describeDevices(list) {
  const out = [];
  for (const d of Array.isArray(list) ? list : []) {
    if (!d || typeof d.id !== 'string' || !/^USB\\/i.test(d.id)) continue;
    const tree = Array.isArray(d.tree) ? d.tree.filter((c) => c && typeof c.id === 'string') : [];
    const ids = Array.isArray(d.ids) ? d.ids.map(String) : [];
    let model = '';
    const labels = [];
    for (const c of tree) {
      const name = String(c.name || '').trim();
      if ((isClass(c.classGuid, 'disk') || isClass(c.classGuid, 'cdrom')) && !model) model = name.replace(/\s*(USB|SCSI) Disk Device$/i, '').replace(/\s*USB Device$/i, '');
      if (isClass(c.classGuid, 'wpd') && name && !/^\w:\\$/.test(name) && !labels.includes(name)) labels.push(name);
    }
    // The USB-level entry of a drive only has a general name ("USB Mass Storage Device", in the display language).
    const generic = isClass(d.classGuid, 'usb') || isClass(d.classGuid, 'scsiAdapter') || !String(d.name || '').trim();
    let name = labels.join(', ');
    if (model) name = name ? `${name} (${model})` : model;
    if (!name) name = generic ? `USB storage ${/VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(d.id)?.slice(1).join(':') || ''}`.trim() : String(d.name).trim();
    const phone = isClass(d.classGuid, 'wpd') || ids.some((x) => /^USB\\(Class_06(&|$)|MS_COMP_MTP)/i.test(x));
    out.push({ id: d.id, name, blocked: !d.started, kind: phone ? 'phone' : 'usb', below: tree.map((c) => c.id) });
  }
  return out;
}

class WinDriver {
  constructor({ exec = run, powershell = 'powershell.exe' } = {}) {
    this.exec = exec;
    this.powershell = powershell;
    this.known = new Map();
    this.handlers = null;
    this.lastPlan = null;
    this.busy = false;
  }

  async start(handlers) {
    this.handlers = handlers;
    const first = await this.listDevices().catch(() => []);
    for (const d of first) this.known.set(d.id, d);
    this.poll = setInterval(() => this.pollOnce().catch((e) => handlers.onError?.(e)), POLL_MS);
    this.reapply = setInterval(() => {
      if (this.lastPlan) this.apply(this.lastPlan, { changed: false }).catch((e) => handlers.onError?.(e));
    }, REAPPLY_MS);
  }

  async stop() {
    clearInterval(this.poll);
    clearInterval(this.reapply);
  }

  async listDevices() {
    const out = await this.exec(this.powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', LIST_SCRIPT]);
    const data = safeJson(out);
    if (!data || data.error) throw new Error('Could not list devices: ' + (data?.error || 'no answer from PowerShell'));
    return describeDevices(data.devices);
  }

  // A cheap check that runs every poll: has anything in the list of connected devices changed?
  // The text is only compared with the previous one, never read, so its language does not matter.
  async somethingChanged() {
    this.polls = (this.polls || 0) + 1;
    if (this.polls % FULL_LIST_EVERY === 0) return true;
    try {
      const text = await this.exec('pnputil.exe', ['/enum-devices', '/connected']);
      if (text === this.lastText) return false;
      this.lastText = text;
      return true;
    } catch {
      return true; // no quick check available: do the full listing
    }
  }

  async pollOnce() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (!(await this.somethingChanged())) return;
      const now = await this.listDevices();
      const seen = new Set();
      for (const d of now) {
        seen.add(d.id);
        if (!this.known.has(d.id)) {
          this.known.set(d.id, d);
          await this.handlers?.onDevice({ type: 'arrived', id: d.id, name: d.name, blocked: d.blocked, kind: d.kind });
        } else {
          const prev = this.known.get(d.id);
          if (prev.name !== d.name && d.name) {
            this.known.set(d.id, d);
            await this.handlers?.onDevice({ type: 'changed', id: d.id, name: d.name });
          }
        }
      }
      for (const id of [...this.known.keys()]) {
        if (!seen.has(id)) {
          const prev = this.known.get(id);
          this.known.delete(id);
          await this.handlers?.onDevice({ type: 'removed', id, name: prev?.name });
        }
      }
    } finally {
      this.busy = false;
    }
  }

  async apply(plan, { changed = true } = {}) {
    // Allowed drives are restarted only when the USB rules changed, never because of a Wi-Fi switch or a schedule tick:
    // a restart interrupts a copy in progress.
    const usbChanged = JSON.stringify(this.lastPlan?.usb) !== JSON.stringify(plan.usb);
    this.lastPlan = plan;
    const input = JSON.stringify({ ...plan, restartAllowed: changed && usbChanged });
    const out = await this.exec(this.powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], { input });
    const result = safeJson(out);
    if (result?.errors?.length) throw new Error(result.errors.join('; '));
    return result;
  }

  // Removes every policy and re-enables everything, for uninstall.
  async cleanup() {
    const out = await this.exec(this.powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], { input: JSON.stringify({ cleanup: true }) });
    return safeJson(out);
  }
}

function safeJson(text) {
  const m = /\{[\s\S]*\}\s*$/.exec(String(text || ''));
  try {
    return m ? JSON.parse(m[0]) : null;
  } catch {
    return null;
  }
}

module.exports = { WinDriver, describeDevices };

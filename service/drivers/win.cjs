// Windows driver. Watches USB storage devices with pnputil and enforces the plan
// with win-enforce.ps1 (device-installation policies, adapter state, Bluetooth radio,
// Nearby Sharing). Must run with administrator or SYSTEM rights.
'use strict';

const { execFile, spawn } = require('node:child_process');
const path = require('node:path');

const POLL_MS = 2000;
const REAPPLY_MS = 20000;
const SCRIPT = path.join(__dirname, 'win-enforce.ps1');
const STORAGE_RE = /USB\\Class_08(?:&|\s|$)|USB\\Class_06(?:&|\s|$)|USB\\MS_COMP_MTP|Class Name:\s*WPD/i;

function run(file, args, { input, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(new Error(stderr?.trim() || err.message));
      resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// Turns pnputil's "Key: value" blocks into objects.
function parsePnputil(text) {
  const blocks = String(text)
    .split(/\r?\n\s*\r?\n/)
    .filter((b) => /Instance ID/.test(b));
  return blocks.map((b) => {
    const get = (k) => (new RegExp(k + ':\\s*(.+)').exec(b)?.[1] || '').trim();
    const ids = [...b.matchAll(/^\s{10,}(\S.*)$/gm)].map((m) => m[1].trim());
    return {
      id: get('Instance ID'),
      name: get('Device Description'),
      className: get('Class Name'),
      status: get('Status'),
      parent: get('Parent'),
      children: [...b.matchAll(/^Children:\s*(.+)$/gm)].map((m) => m[1].trim()),
      raw: b,
      ids,
    };
  });
}

// Picks the USB-level device for every storage device and gives it a readable name.
function storageDevices(all) {
  const byId = new Map(all.map((d) => [d.id, d]));
  const byParent = new Map();
  for (const d of all) if (d.parent) byParent.set(d.parent, [...(byParent.get(d.parent) || []), d]);
  const out = [];
  for (const d of all) {
    if (!/^USB\\/i.test(d.id)) continue;
    if (!STORAGE_RE.test(d.raw)) continue;
    const labels = [];
    let model = '';
    const walk = (node, depth) => {
      if (depth > 3) return;
      for (const c of byParent.get(node.id) || []) {
        if (/^(DiskDrive|CDROM)$/i.test(c.className) && !model) model = c.name.replace(/\s*(USB|SCSI) Disk Device$/i, '').replace(/\s*USB Device$/i, '');
        if (/^WPD$/i.test(c.className) && c.name && !/^\w:\\$/.test(c.name)) labels.push(c.name);
        walk(c, depth + 1);
      }
    };
    walk(d, 0);
    const generic = /Mass Storage|Composite|Attached SCSI/i.test(d.name);
    let name = labels.length ? labels.join(', ') : '';
    if (model) name = name ? `${name} (${model})` : model;
    if (!name) name = generic ? `USB storage ${/VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(d.id)?.slice(1).join(':') || ''}`.trim() : d.name;
    const phone = /^WPD$/i.test(d.className) || d.ids.some((x) => /^USB\\(Class_06(&|$)|MS_COMP_MTP)/i.test(x));
    out.push({ id: d.id, name, blocked: !/^Started/i.test(d.status), kind: phone ? 'phone' : 'usb', status: d.status });
  }
  void byId;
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

  async enumerate() {
    const text = await this.exec('pnputil.exe', ['/enum-devices', '/connected', '/ids', '/relations']);
    return parsePnputil(text);
  }

  async listDevices() {
    return storageDevices(await this.enumerate());
  }

  async pollOnce() {
    if (this.busy) return;
    this.busy = true;
    try {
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

module.exports = { WinDriver, parsePnputil, storageDevices, STORAGE_RE };
void spawn;

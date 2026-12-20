// A pretend computer for tests and for trying the app without admin rights.
// It records every plan it is asked to apply and lets tests plug devices in.
'use strict';

const fs = require('node:fs');

class FakeDriver {
  // commandFile: a JSON file ({"plug":"id","name":"..."} or {"unplug":"id"}) that is read and
  // deleted every half second, so a demo or a test can "plug in" a device from outside.
  constructor({ devices = [], commandFile = null } = {}) {
    this.devices = new Map(devices.map((d) => [d.id, { ...d, present: true }]));
    this.applied = [];
    this.handlers = null;
    this.failApply = null;
    this.commandFile = commandFile;
  }

  async start(handlers) {
    this.handlers = handlers;
    if (this.commandFile) {
      this.timer = setInterval(() => this.readCommands().catch(() => {}), 500);
      if (this.timer.unref) this.timer.unref();
    }
  }

  async stop() {
    clearInterval(this.timer);
  }

  async readCommands() {
    let text;
    try {
      text = fs.readFileSync(this.commandFile, 'utf8');
      fs.unlinkSync(this.commandFile);
    } catch {
      return;
    }
    for (const line of text.split('\n').filter((l) => l.trim())) {
      const cmd = JSON.parse(line);
      if (cmd.plug) await this.plug(cmd.plug, cmd.name || cmd.plug, cmd.kind || 'usb');
      else if (cmd.unplug) await this.unplug(cmd.unplug);
    }
  }

  async listDevices() {
    return [...this.devices.values()].filter((d) => d.present).map((d) => ({ id: d.id, name: d.name, blocked: Boolean(d.blocked), kind: d.kind || 'usb' }));
  }

  async apply(plan) {
    if (this.failApply) throw new Error(this.failApply);
    this.applied.push(JSON.parse(JSON.stringify(plan)));
    for (const d of this.devices.values()) {
      const allowed = !plan.usb.block || plan.usb.allow.some((a) => a.id === d.id);
      d.blocked = !allowed;
    }
  }

  get last() {
    return this.applied[this.applied.length - 1];
  }

  // Test helpers
  async plug(id, name = id, kind = 'usb') {
    this.devices.set(id, { id, name, present: true, blocked: true, kind });
    await this.handlers?.onDevice({ type: 'arrived', id, name, blocked: true, kind });
  }

  async unplug(id) {
    const d = this.devices.get(id);
    if (d) d.present = false;
    await this.handlers?.onDevice({ type: 'removed', id, name: d?.name });
  }
}

module.exports = { FakeDriver };

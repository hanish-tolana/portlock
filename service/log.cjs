// Event log: one JSON object per line, newest last. Kept to a sensible size.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_LINES = 20000;
const MAX_BYTES = 8 * 1024 * 1024;

class EventLog {
  constructor(file) {
    this.file = file;
    this.listeners = new Set();
    this.recent = [];
    this.load();
  }

  load() {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      this.recent = text
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .slice(-MAX_LINES);
    } catch {
      this.recent = [];
    }
  }

  add(type, detail = {}) {
    const e = { t: new Date().toISOString(), type, ...detail };
    this.recent.push(e);
    if (this.recent.length > MAX_LINES) this.recent.splice(0, this.recent.length - MAX_LINES);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, JSON.stringify(e) + '\n');
      const size = fs.statSync(this.file).size;
      if (size > MAX_BYTES) fs.writeFileSync(this.file, this.recent.map((x) => JSON.stringify(x)).join('\n') + '\n');
    } catch {
      /* a log that cannot be written must never stop the protection */
    }
    for (const fn of this.listeners) fn(e);
    return e;
  }

  list(limit = 500) {
    return this.recent.slice(-limit).reverse();
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

// Spreadsheet export. Cells are quoted and leading =+-@ are neutralized so
// a crafted device name can never run as a formula when the file is opened.
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const LABELS = {
  'service.start': 'Protection started',
  'service.stop': 'Protection stopped',
  'device.arrived': 'Device connected',
  'device.blocked': 'Device blocked',
  'device.unlocked': 'Device unlocked',
  'device.locked': 'Device locked again',
  'device.removed': 'Device removed',
  'device.trusted': 'Device trusted',
  'device.untrusted': 'Device no longer trusted',
  'password.set': 'Password created',
  'password.changed': 'Password changed',
  'password.failed': 'Wrong password',
  'password.lockout': 'Too many wrong passwords',
  'channels.changed': 'Settings changed',
  'schedule.changed': 'Schedule changed',
  'schedule.locked': 'Locked by schedule',
  'schedule.open': 'Schedule hours began',
  'protection.paused': 'Protection paused',
  'protection.resumed': 'Protection resumed',
  'enforce.error': 'Could not apply a rule',
};

function toCsv(events) {
  const head = ['Time', 'Event', 'Device', 'Details', 'Mode', 'Minutes'];
  const rows = events.map((e) => [
    e.t,
    LABELS[e.type] || e.type,
    e.name || e.id || '',
    e.detail || e.error || '',
    e.mode || '',
    e.minutes ?? '',
  ]);
  return '\uFEFF' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

module.exports = { EventLog, toCsv, csvCell, LABELS };

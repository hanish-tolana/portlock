// The heart of Portlock: settings, the password, device sessions, the schedule
// and the event log. It decides what should be locked right now and asks the
// platform driver to make it so. It knows nothing about Windows or macOS.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const password = require('./password.cjs');
const schedule = require('./schedule.cjs');
const { EventLog, toCsv } = require('./log.cjs');

const CHANNELS = ['usb', 'wifi', 'lan', 'bluetooth', 'sharing'];
const USB_MODES = ['locked', 'readonly', 'open'];
const TOKEN_TTL = 5 * 60 * 1000;
const MAX_PAUSE_MIN = 24 * 60;
const MAX_UNLOCK_MIN = 7 * 24 * 60;

const DEFAULT_CONFIG = {
  version: 1,
  password: null,
  channels: { usb: 'locked', wifi: 'open', lan: 'open', bluetooth: 'open', sharing: 'locked' },
  trusted: [],
  schedule: schedule.DEFAULT,
  unlockMinutes: 30,
};

class AuthError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.code = 'auth';
    Object.assign(this, extra);
  }
}

function normalizeChannels(input, base) {
  const out = { ...base };
  for (const c of CHANNELS) {
    const v = input?.[c];
    if (c === 'usb') {
      if (USB_MODES.includes(v)) out.usb = v;
    } else if (v === 'locked' || v === 'open') out[c] = v;
  }
  return out;
}

function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  cfg.channels = normalizeChannels(cfg.channels, DEFAULT_CONFIG.channels);
  cfg.schedule = schedule.normalize(cfg.schedule);
  cfg.trusted = (Array.isArray(cfg.trusted) ? cfg.trusted : [])
    .filter((t) => t && typeof t.id === 'string' && t.id)
    .map((t) => ({ id: t.id, name: String(t.name || t.id).slice(0, 200), mode: t.mode === 'readonly' ? 'readonly' : 'full', added: t.added || new Date().toISOString() }));
  cfg.unlockMinutes = Math.min(MAX_UNLOCK_MIN, Math.max(1, Number(cfg.unlockMinutes) || 30));
  if (cfg.password && !(cfg.password.salt && cfg.password.hash)) cfg.password = null;
  return cfg;
}

class Core {
  constructor({ dir, driver, platform = process.platform, version = '0.0.0', now = () => Date.now() }) {
    this.dir = dir;
    this.driver = driver;
    this.platform = platform;
    this.version = version;
    this.now = now;
    this.configFile = path.join(dir, 'config.json');
    this.log = new EventLog(path.join(dir, 'events.jsonl'));
    this.config = this.loadConfig();
    this.devices = new Map(); // id -> { id, name, present, blocked, since }
    this.sessions = new Map(); // id -> { until|null, mode }
    this.tokens = new Map(); // token -> expiry
    this.failures = 0;
    this.nextTryAt = 0;
    this.pause = null; // { until }
    this.scheduleOpen = schedule.isOpen(this.config.schedule, new Date(this.now()));
    this.listeners = new Set();
    this.lastPlan = null;
    this.timer = null;
  }

  // ---- persistence -------------------------------------------------------

  loadConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      const cfg = normalizeConfig(raw);
      // A schedule saved by an older version has no time zone yet: pin it to today's, once.
      if (raw?.schedule && raw.schedule.zone !== cfg.schedule.zone) {
        try {
          fs.writeFileSync(this.configFile, JSON.stringify(cfg, null, 2));
        } catch {
          /* it is pinned again at the next start */
        }
      }
      return cfg;
    } catch {
      return normalizeConfig(null);
    }
  }

  saveConfig() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.configFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2));
    fs.renameSync(tmp, this.configFile);
  }

  // ---- lifecycle ---------------------------------------------------------

  async start() {
    this.log.add('service.start', { detail: `Portlock ${this.version}` });
    await this.driver.start({
      onDevice: (evt) => this.onDeviceEvent(evt),
      onError: (err) => this.log.add('enforce.error', { error: String(err?.message || err) }),
    });
    await this.refreshDevices();
    await this.enforce(true);
    this.timer = setInterval(() => this.tick().catch(() => {}), 5000);
    if (this.timer.unref) this.timer.unref();
  }

  async stop() {
    clearInterval(this.timer);
    this.log.add('service.stop');
    await this.driver.stop?.();
  }

  async tick() {
    const now = this.now();
    let changed = false;
    for (const [id, s] of this.sessions) {
      if (s.until && s.until <= now) {
        this.sessions.delete(id);
        this.log.add('device.locked', { id, name: this.devices.get(id)?.name, detail: 'Time ran out' });
        changed = true;
      }
    }
    if (this.pause && this.pause.until <= now) {
      this.pause = null;
      this.log.add('protection.resumed', { detail: 'Pause ended' });
      changed = true;
    }
    for (const [t, exp] of this.tokens) if (exp <= now) this.tokens.delete(t);
    const open = schedule.isOpen(this.config.schedule, new Date(now));
    if (open !== this.scheduleOpen) {
      this.scheduleOpen = open;
      this.log.add(open ? 'schedule.open' : 'schedule.locked');
      changed = true;
    }
    await this.enforce(changed);
  }

  // ---- what should be true right now ------------------------------------

  effective() {
    const now = this.now();
    const paused = Boolean(this.pause && this.pause.until > now);
    const byClock = this.config.schedule.enabled && !this.scheduleOpen;
    const ch = { ...this.config.channels };
    let reason = 'settings';
    if (paused) {
      for (const c of CHANNELS) ch[c] = 'open';
      reason = 'paused';
    } else if (byClock) {
      for (const c of CHANNELS) ch[c] = 'locked';
      reason = 'schedule';
    }
    return { channels: ch, reason, paused, pauseUntil: paused ? this.pause.until : null, byClock };
  }

  deviceAccess(id) {
    const eff = this.effective();
    if (eff.channels.usb === 'open') return { allowed: true, mode: 'full', why: 'usb open' };
    if (eff.channels.usb === 'readonly') return { allowed: true, mode: 'readonly', why: 'usb read-only' };
    const t = this.config.trusted.find((x) => x.id === id);
    if (t) return { allowed: true, mode: t.mode, why: 'trusted' };
    const s = this.sessions.get(id);
    if (s && (!s.until || s.until > this.now())) return { allowed: true, mode: s.mode, why: 'unlocked', until: s.until };
    return { allowed: false, mode: null, why: 'locked' };
  }

  plan() {
    const eff = this.effective();
    const allow = [];
    for (const d of this.devices.values()) {
      const a = this.deviceAccess(d.id);
      if (a.allowed && a.why !== 'usb open' && a.why !== 'usb read-only') allow.push({ id: d.id, readOnly: a.mode === 'readonly' });
    }
    // Read-only is one switch for every drive on Windows, so it is decided by the devices that are
    // connected and allowed right now. Trusted devices that are not plugged in must not switch it off.
    const anyReadOnly = allow.some((a) => a.readOnly);
    for (const t of this.config.trusted) if (!allow.some((a) => a.id === t.id)) allow.push({ id: t.id, readOnly: t.mode === 'readonly' });
    return {
      usb: {
        block: eff.channels.usb === 'locked',
        readOnly: eff.channels.usb === 'readonly' || (eff.channels.usb === 'locked' && anyReadOnly),
        allow,
      },
      wifi: eff.channels.wifi === 'locked',
      lan: eff.channels.lan === 'locked',
      bluetooth: eff.channels.bluetooth === 'locked',
      sharing: eff.channels.sharing === 'locked',
    };
  }

  async enforce(force = false) {
    const plan = this.plan();
    const key = JSON.stringify(plan);
    const changed = key !== this.lastPlan;
    if (!changed && !force && !this.driver.alwaysApply) return;
    this.lastPlan = key;
    try {
      await this.driver.apply(plan, { changed });
    } catch (err) {
      this.log.add('enforce.error', { error: String(err?.message || err) });
    }
    if (changed) this.emit('state');
  }

  // ---- devices -----------------------------------------------------------

  async refreshDevices() {
    let list = [];
    try {
      list = (await this.driver.listDevices()) || [];
    } catch (err) {
      this.log.add('enforce.error', { error: String(err?.message || err) });
    }
    const seen = new Set();
    for (const d of list) {
      seen.add(d.id);
      const prev = this.devices.get(d.id);
      this.devices.set(d.id, { id: d.id, name: d.name || d.id, present: true, blocked: Boolean(d.blocked), since: prev?.since || this.now(), kind: d.kind || 'usb' });
    }
    for (const [id, d] of this.devices) if (!seen.has(id)) d.present = false;
    this.emit('devices');
  }

  async onDeviceEvent(evt) {
    if (!evt || !evt.id) return;
    if (evt.type === 'arrived') {
      const prev = this.devices.get(evt.id);
      this.devices.set(evt.id, { id: evt.id, name: evt.name || evt.id, present: true, blocked: Boolean(evt.blocked), since: this.now(), kind: evt.kind || 'usb' });
      const access = this.deviceAccess(evt.id);
      this.log.add('device.arrived', { id: evt.id, name: evt.name, detail: access.allowed ? `Allowed (${access.why})` : 'Blocked, password needed' });
      if (!access.allowed) {
        this.log.add('device.blocked', { id: evt.id, name: evt.name });
        this.emit('device.blocked', { id: evt.id, name: evt.name || evt.id });
      } else if (!prev || !prev.present) this.emit('devices');
      await this.enforce(true);
    } else if (evt.type === 'removed') {
      const d = this.devices.get(evt.id);
      if (d) d.present = false;
      // An unlock is for the device while it stays plugged in; plugging it in again asks again.
      this.sessions.delete(evt.id);
      this.log.add('device.removed', { id: evt.id, name: d?.name || evt.name });
      this.emit('devices');
      await this.enforce(true);
    } else if (evt.type === 'changed') {
      await this.refreshDevices();
      await this.enforce(true);
    }
  }

  // ---- password & tokens -------------------------------------------------

  hasPassword() {
    return Boolean(this.config.password);
  }

  setup(pw) {
    if (this.hasPassword()) throw new AuthError('A password already exists. Use the current one to change it.');
    const problem = password.validate(pw);
    if (problem) throw new AuthError(problem);
    this.config.password = password.hash(pw);
    this.saveConfig();
    this.log.add('password.set');
    this.emit('state');
    return { token: this.issueToken() };
  }

  verify(pw) {
    if (!this.hasPassword()) throw new AuthError('No password has been set yet.');
    const now = this.now();
    if (now < this.nextTryAt) {
      throw new AuthError(`Too many wrong passwords. Try again in ${Math.ceil((this.nextTryAt - now) / 1000)} s.`, { retryIn: this.nextTryAt - now });
    }
    if (!password.check(pw, this.config.password)) {
      this.failures += 1;
      const delay = password.delayAfter(this.failures);
      this.nextTryAt = now + delay;
      this.log.add(delay ? 'password.lockout' : 'password.failed', { detail: delay ? `Wait ${delay / 1000} s` : undefined });
      throw new AuthError(delay ? `Wrong password. Try again in ${delay / 1000} s.` : 'Wrong password.', { retryIn: delay });
    }
    this.failures = 0;
    this.nextTryAt = 0;
    return { token: this.issueToken() };
  }

  issueToken() {
    const t = crypto.randomBytes(24).toString('base64url');
    this.tokens.set(t, this.now() + TOKEN_TTL);
    return t;
  }

  // Accepts either a live token or the password itself.
  authorize({ token, password: pw } = {}) {
    if (token && this.tokens.get(token) > this.now()) return token;
    if (typeof pw === 'string') return this.verify(pw).token;
    throw new AuthError('Password needed.');
  }

  changePassword(auth, newPw) {
    this.authorize(auth);
    const problem = password.validate(newPw);
    if (problem) throw new AuthError(problem);
    this.config.password = password.hash(newPw);
    this.saveConfig();
    this.tokens.clear();
    this.log.add('password.changed');
    return { token: this.issueToken() };
  }

  // ---- actions (all need the password) -----------------------------------

  async unlockDevice(auth, id, { mode = 'full', minutes = null, untilRemoved = false } = {}) {
    const token = this.authorize(auth);
    if (typeof id !== 'string' || !id) throw new Error('Which device?');
    const m = mode === 'readonly' ? 'readonly' : 'full';
    const mins = minutes === null || minutes === undefined ? this.config.unlockMinutes : Math.min(MAX_UNLOCK_MIN, Math.max(1, Number(minutes) || 1));
    const until = untilRemoved ? null : this.now() + mins * 60000;
    this.sessions.set(id, { until, mode: m });
    const d = this.devices.get(id);
    this.log.add('device.unlocked', { id, name: d?.name, mode: m, minutes: untilRemoved ? undefined : mins, detail: untilRemoved ? 'Until removed' : undefined });
    await this.enforce(true);
    this.emit('devices');
    return { token, until, mode: m };
  }

  async lockDevice(id) {
    if (!this.sessions.has(id)) return { ok: true };
    this.sessions.delete(id);
    this.log.add('device.locked', { id, name: this.devices.get(id)?.name, detail: 'Locked by hand' });
    await this.enforce(true);
    this.emit('devices');
    return { ok: true };
  }

  async setChannels(auth, channels) {
    const token = this.authorize(auth);
    const next = normalizeChannels(channels, this.config.channels);
    const diff = CHANNELS.filter((c) => next[c] !== this.config.channels[c]).map((c) => `${c}: ${next[c]}`);
    this.config.channels = next;
    this.saveConfig();
    if (diff.length) this.log.add('channels.changed', { detail: diff.join(', ') });
    await this.enforce(true);
    this.emit('state');
    return { token, channels: next };
  }

  async setSchedule(auth, sched) {
    const token = this.authorize(auth);
    // Saving always pins the schedule to the computer's time zone of this moment; the app cannot choose another.
    this.config.schedule = schedule.normalize({ ...(sched || {}), zone: schedule.systemZone() });
    this.saveConfig();
    this.scheduleOpen = schedule.isOpen(this.config.schedule, new Date(this.now()));
    const s = this.config.schedule;
    this.log.add('schedule.changed', { detail: s.enabled ? `${s.start}–${s.end} on days ${s.days.join(',')} (${s.zone})` : 'Off' });
    await this.enforce(true);
    this.emit('state');
    return { token, schedule: s };
  }

  async setUnlockMinutes(auth, minutes) {
    const token = this.authorize(auth);
    this.config.unlockMinutes = Math.min(MAX_UNLOCK_MIN, Math.max(1, Number(minutes) || 30));
    this.saveConfig();
    this.emit('state');
    return { token, unlockMinutes: this.config.unlockMinutes };
  }

  async trust(auth, id, { name, mode = 'full' } = {}) {
    const token = this.authorize(auth);
    if (typeof id !== 'string' || !id) throw new Error('Which device?');
    const d = this.devices.get(id);
    const entry = { id, name: String(name || d?.name || id).slice(0, 200), mode: mode === 'readonly' ? 'readonly' : 'full', added: new Date(this.now()).toISOString() };
    this.config.trusted = [...this.config.trusted.filter((t) => t.id !== id), entry];
    this.saveConfig();
    this.sessions.delete(id);
    this.log.add('device.trusted', { id, name: entry.name, mode: entry.mode });
    await this.enforce(true);
    this.emit('state');
    return { token, trusted: this.config.trusted };
  }

  async untrust(auth, id) {
    const token = this.authorize(auth);
    const t = this.config.trusted.find((x) => x.id === id);
    this.config.trusted = this.config.trusted.filter((x) => x.id !== id);
    this.saveConfig();
    if (t) this.log.add('device.untrusted', { id, name: t.name });
    await this.enforce(true);
    this.emit('state');
    return { token, trusted: this.config.trusted };
  }

  async pauseProtection(auth, minutes) {
    const token = this.authorize(auth);
    const mins = Math.min(MAX_PAUSE_MIN, Math.max(1, Number(minutes) || 15));
    this.pause = { until: this.now() + mins * 60000 };
    this.log.add('protection.paused', { minutes: mins });
    await this.enforce(true);
    this.emit('state');
    return { token, until: this.pause.until };
  }

  async resumeProtection() {
    if (!this.pause) return { ok: true };
    this.pause = null;
    this.log.add('protection.resumed', { detail: 'Resumed by hand' });
    await this.enforce(true);
    this.emit('state');
    return { ok: true };
  }

  // ---- reporting ---------------------------------------------------------

  status() {
    const eff = this.effective();
    const now = this.now();
    const devices = [...this.devices.values()]
      .filter((d) => d.present)
      .map((d) => ({ ...d, access: this.deviceAccess(d.id), trusted: this.config.trusted.some((t) => t.id === d.id) }));
    return {
      version: this.version,
      platform: this.platform,
      hasPassword: this.hasPassword(),
      channels: this.config.channels,
      effective: eff,
      schedule: this.config.schedule,
      scheduleOpen: this.scheduleOpen,
      trusted: this.config.trusted,
      unlockMinutes: this.config.unlockMinutes,
      devices,
      retryIn: Math.max(0, this.nextTryAt - now),
      now,
    };
  }

  events(limit) {
    return this.log.list(limit);
  }

  exportCsv() {
    return toCsv(this.log.list(MAX_EXPORT));
  }

  // ---- change notifications ----------------------------------------------

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event, data = {}) {
    for (const fn of this.listeners) {
      try {
        fn(event, data);
      } catch {
        /* a listener must never break the service */
      }
    }
  }
}

const MAX_EXPORT = 20000;

module.exports = { Core, AuthError, CHANNELS, USB_MODES, DEFAULT_CONFIG, normalizeConfig, normalizeChannels };

// Drawgate window. Everything here is display and intent; the service decides and enforces.
import { initFx, initSegmented, capsule, haptic, viewTransition } from './fx.js';
import { initSuite } from './suite.js';

document.documentElement.classList.remove('no-js');
initFx({ aurora: true });

const $ = (id) => document.getElementById(id);
const bridge = window.drawgate;

const ICONS = {
  usb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v14"/><path d="M12 3l2.5 2.5M12 3L9.5 5.5"/><circle cx="12" cy="19" r="2"/><path d="M12 11l-4-2V6.5"/><path d="M12 14l4-2V9"/><rect x="6.5" y="4.5" width="3" height="2" rx=".5"/><circle cx="16" cy="7.5" r="1.5"/></svg>',
  wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 9a15 15 0 0 1 19 0"/><path d="M5.8 12.5a10 10 0 0 1 12.4 0"/><path d="M9 16a5 5 0 0 1 6 0"/><path d="M12 19.5h.01"/></svg>',
  lan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="9" width="16" height="9" rx="2"/><path d="M8 13v2M12 13v2M16 13v2M9 9V6h6v3"/></svg>',
  bluetooth: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7.5l10 9-5 4.5V3l5 4.5-10 9"/></svg>',
  sharing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2.5"/><path d="M7.5 7.5a6.4 6.4 0 0 0 0 9M16.5 7.5a6.4 6.4 0 0 1 0 9"/><path d="M4.5 4.5a10.6 10.6 0 0 0 0 15M19.5 4.5a10.6 10.6 0 0 1 0 15"/></svg>',
  phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 17.5h2"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3"/></svg>',
};

const state = {
  info: null,
  status: null,
  connected: false,
  token: null,
  tokenAt: 0,
  view: 'overview',
  events: [],
};

const isMac = () => state.info?.platform === 'darwin';
const sharingLabel = () => (isMac() ? 'AirDrop' : 'Nearby Sharing');

const CHANNEL_META = () => ({
  usb: { title: 'USB storage', text: 'Drives, card readers, external disks and phones' },
  wifi: { title: 'Wi-Fi', text: 'The wireless network adapter' },
  lan: { title: 'Ethernet', text: 'The wired network port' },
  bluetooth: { title: 'Bluetooth', text: 'File transfers, tethering and accessories' },
  sharing: { title: sharingLabel(), text: isMac() ? 'Receiving and sending files with AirDrop' : 'Nearby Sharing and other cross-device features' },
});

// ---- service calls -------------------------------------------------------------

async function call(method, params = {}) {
  const r = await bridge.call(method, params);
  if (!r.ok) {
    const err = new Error(r.error || 'Something went wrong');
    err.code = r.code;
    err.retryIn = r.retryIn;
    throw err;
  }
  return r.result;
}

function freshToken() {
  return state.token && Date.now() - state.tokenAt < 4.5 * 60000 ? state.token : null;
}

function keepToken(token) {
  if (!token) return;
  state.token = token;
  state.tokenAt = Date.now();
}

// Runs `fn(auth)`; asks for the password first unless a recent one is cached.
async function withPassword(text, fn) {
  const token = freshToken();
  if (token) {
    try {
      const r = await fn({ token });
      keepToken(r?.token);
      return r;
    } catch (err) {
      if (!/Password needed/.test(err.message)) throw err;
      state.token = null;
    }
  }
  return askPassword(text, fn);
}

function askPassword(text, fn) {
  return new Promise((resolve, reject) => {
    const sheet = $('pw-sheet');
    const form = $('pw-sheet-form');
    const input = $('pw-sheet-input');
    const error = $('pw-sheet-error');
    $('pw-sheet-text').textContent = text;
    error.textContent = '';
    input.value = '';
    sheet.hidden = false;
    setTimeout(() => input.focus(), 30);
    let busy = false;
    const cleanup = () => {
      sheet.hidden = true;
      form.onsubmit = null;
      $('pw-sheet-cancel').onclick = null;
      sheet.onkeydown = null;
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      $('pw-sheet-ok').disabled = true;
      try {
        const r = await fn({ password: input.value });
        keepToken(r?.token);
        cleanup();
        resolve(r);
      } catch (err) {
        error.textContent = err.message;
        input.select();
      } finally {
        busy = false;
        $('pw-sheet-ok').disabled = false;
      }
    };
    $('pw-sheet-cancel').onclick = () => {
      cleanup();
      reject(new Error('cancelled'));
    };
    sheet.onkeydown = (e) => {
      if (e.key === 'Escape') $('pw-sheet-cancel').click();
    };
  });
}

const quiet = (err) => {
  if (err?.message !== 'cancelled') capsule.show(err?.message || 'Something went wrong', { tone: 'danger' });
};

// ---- rendering -----------------------------------------------------------------

function fmtTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function fmtUntil(ms) {
  if (!ms) return 'until removed';
  const mins = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (mins >= 90) return `${Math.round(mins / 60)} h left`;
  return `${mins} min left`;
}

function setChip() {
  const chip = $('state-chip');
  chip.classList.remove('on', 'off', 'paused');
  if (!state.connected) {
    chip.textContent = 'Service not running';
    chip.classList.add('off');
    return;
  }
  const s = state.status;
  if (!s) {
    chip.textContent = 'Connecting…';
    return;
  }
  if (!s.hasPassword) {
    chip.textContent = 'Not set up';
    chip.classList.add('off');
    return;
  }
  if (s.effective.paused) {
    chip.textContent = `Paused until ${fmtTime(s.effective.pauseUntil)}`;
    chip.classList.add('paused');
  } else if (s.effective.reason === 'schedule') {
    chip.textContent = 'Locked by schedule';
    chip.classList.add('on');
  } else {
    chip.textContent = 'Protected';
    chip.classList.add('on');
  }
}

function screen() {
  const s = state.status;
  const show = (id) => {
    for (const el of document.querySelectorAll('.screen')) el.hidden = el.id !== id;
  };
  if (!state.connected) {
    renderOffline();
    show('screen-offline');
    $('tabs').hidden = true;
    return;
  }
  if (!s) return;
  if (!s.hasPassword) {
    show('screen-setup');
    $('tabs').hidden = true;
    setTimeout(() => $('setup-pw').focus(), 50);
    return;
  }
  $('tabs').hidden = false;
  show(`view-${state.view}`);
}

function renderOffline() {
  const actions = $('offline-actions');
  actions.replaceChildren();
  if (isMac()) {
    $('offline-text').textContent = 'Drawgate enforces its rules from a background service with administrator rights. Install it once; macOS will ask for your Mac password.';
    const b = button('Install the protection service', 'btn primary', async () => {
      b.disabled = true;
      const r = await bridge.macService('install');
      b.disabled = false;
      if (r.ok) capsule.show('Service installed. Connecting…', { tone: 'ok' });
      else if (r.error !== 'Cancelled') capsule.show(r.error, { tone: 'danger', duration: 6000 });
    });
    actions.append(b);
  } else if (state.info?.platform === 'win32') {
    $('offline-text').textContent = 'Drawgate enforces its rules from a background task that runs as SYSTEM. It starts with Windows; if it has stopped, start it again here (Windows will ask for permission).';
    actions.append(
      button('Start the protection service', 'btn primary', async () => {
        const r = await bridge.winRestartService();
        if (!r.ok) capsule.show('Could not start it: ' + (r.error || 'unknown error'), { tone: 'danger' });
        else capsule.show('Starting…', { tone: 'info' });
      }),
    );
  }
  if (state.info?.fake) $('offline-text').textContent = 'Starting the pretend service…';
  if (state.impostor) {
    $('offline-text').textContent =
      'Another program is answering in place of the Drawgate service, so the app has sent it nothing. Restart the computer. If this message comes back, a program on this computer is imitating Drawgate: do not type the Drawgate password until an administrator has looked at it.';
  }
}

function button(text, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

function renderHero() {
  const s = state.status;
  if (!s?.hasPassword) return;
  const eff = s.effective;
  const eyebrow = $('hero-eyebrow');
  eyebrow.className = 'eyebrow';
  const lockedList = Object.entries(eff.channels)
    .filter(([, v]) => v !== 'open')
    .map(([k]) => CHANNEL_META()[k].title);
  if (eff.paused) {
    eyebrow.textContent = `Paused until ${fmtTime(eff.pauseUntil)}`;
    eyebrow.classList.add('paused');
    $('hero-title').innerHTML = 'Protection is<br />paused.';
    $('hero-sub').textContent = 'Everything is open until the pause ends. Resume any time.';
  } else if (eff.reason === 'schedule') {
    eyebrow.textContent = 'Locked by schedule';
    eyebrow.classList.add('locked');
    $('hero-title').innerHTML = 'Outside hours:<br />everything is locked.';
    $('hero-sub').textContent = 'Your usual settings return when the next scheduled window opens.';
  } else {
    eyebrow.textContent = lockedList.length ? 'Protection on' : 'Nothing locked';
    $('hero-title').innerHTML = lockedList.length ? 'Nothing leaves<br />this computer.' : 'Everything is<br />open right now.';
    $('hero-sub').textContent = lockedList.length ? `Locked: ${lockedList.join(', ')}. The password opens them.` : 'Lock a channel below to start protecting this computer.';
  }
  const actions = $('hero-actions');
  actions.replaceChildren();
  if (eff.paused) {
    actions.append(button('Resume protection', 'btn primary', () => call('resume').then(() => capsule.show('Protection resumed', { tone: 'ok' })).catch(quiet)));
  } else {
    actions.append(
      button('Pause for 15 min', 'btn', () => pause(15)),
      button('Pause for 1 hour', 'btn plain', () => pause(60)),
    );
  }
}

function pause(minutes) {
  withPassword(`Pause every lock for ${minutes >= 60 ? `${minutes / 60} hour` : `${minutes} minutes`}? Protection comes back by itself.`, (auth) => call('pause', { auth, minutes }))
    .then(() => {
      haptic();
      capsule.show(`Paused for ${minutes} min`, { tone: 'warn' });
    })
    .catch(quiet);
}

function renderChannels() {
  const s = state.status;
  if (!s?.hasPassword) return;
  const host = $('channels');
  host.replaceChildren();
  const meta = CHANNEL_META();
  const forced = s.effective.paused ? 'Paused' : s.effective.reason === 'schedule' ? 'Locked by schedule' : null;
  for (const key of ['usb', 'wifi', 'lan', 'bluetooth', 'sharing']) {
    const value = s.channels[key];
    const card = document.createElement('div');
    card.className = `glass channel ${key} is-${value}`;
    card.innerHTML = `<div class="channel-top"><div class="channel-icon">${ICONS[key]}</div></div><div class="channel-text"><h3></h3><p class="muted"></p></div>`;
    card.querySelector('h3').textContent = meta[key].title;
    card.querySelector('p').textContent = meta[key].text;
    if (forced) {
      card.classList.add('forced');
      const note = document.createElement('div');
      note.className = 'forced-note';
      note.textContent = forced;
      card.append(note);
    }
    const top = card.querySelector('.channel-top');
    if (key === 'usb') card.prepend(card.querySelector('.channel-icon'));
    if (key === 'usb') {
      const seg = document.createElement('div');
      seg.className = 'segmented liquid';
      seg.setAttribute('role', 'radiogroup');
      seg.setAttribute('aria-label', 'USB storage');
      for (const [v, label] of [
        ['locked', 'Locked'],
        ['readonly', 'Read-only'],
        ['open', 'Open'],
      ]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.dataset.value = v;
        b.setAttribute('aria-checked', String(v === value));
        b.textContent = label;
        seg.append(b);
      }
      top.append(seg);
      initSegmented(seg, (v) => {
        if (v === value) return;
        setChannel('usb', v).catch((err) => {
          seg._seg.select(value);
          quiet(err);
        });
      });
    } else {
      const label = document.createElement('label');
      label.className = 'switch';
      label.setAttribute('aria-label', `Lock ${meta[key].title}`);
      label.innerHTML = '<input type="checkbox" /><span class="switch-ui"></span><span class="small muted"></span>';
      const input = label.querySelector('input');
      input.checked = value === 'locked';
      label.querySelector('span.small').textContent = value === 'locked' ? 'Locked' : 'Open';
      input.addEventListener('change', () => {
        const next = input.checked ? 'locked' : 'open';
        setChannel(key, next).catch((err) => {
          input.checked = !input.checked;
          quiet(err);
        });
      });
      top.append(label);
    }
    host.append(card);
  }
}

async function setChannel(key, value) {
  const meta = CHANNEL_META();
  const verb = value === 'open' ? 'Open' : value === 'readonly' ? 'Make read-only' : 'Lock';
  const warnNet = key === 'wifi' || key === 'lan' ? ' This switches the adapter off until you open it again.' : '';
  await withPassword(`${verb} ${meta[key].title}?${value !== 'open' ? warnNet : ''}`, (auth) => call('setChannels', { auth, channels: { [key]: value } }));
  haptic();
  capsule.show(`${meta[key].title}: ${value === 'readonly' ? 'read-only' : value}`, { tone: value === 'open' ? 'ok' : 'info' });
}

function deviceRow(d, { trustedView = false } = {}) {
  const row = document.createElement('div');
  const access = d.access || { allowed: false };
  row.className = `glass device ${trustedView ? 'allowed' : access.allowed ? 'allowed' : 'blocked'}`;
  row.innerHTML = `<div class="device-icon">${ICONS[d.kind === 'phone' ? 'phone' : 'usb']}</div><div><strong></strong><span class="muted"></span></div><div class="row"></div>`;
  row.querySelector('strong').textContent = d.name || d.id;
  let line;
  if (trustedView) line = `Trusted · ${d.mode === 'readonly' ? 'read-only' : 'full access'} · added ${new Date(d.added).toLocaleDateString()}`;
  else if (!access.allowed) line = 'Blocked · needs the password';
  else if (access.why === 'trusted') line = `Trusted · ${access.mode === 'readonly' ? 'read-only' : 'full access'}`;
  else if (access.why === 'unlocked') line = `Unlocked · ${access.mode === 'readonly' ? 'read-only' : 'full access'} · ${fmtUntil(access.until)}`;
  else line = `Open · ${access.why.replace('usb ', 'USB is ')}`;
  row.querySelector('span.muted').textContent = line;
  const actions = row.querySelector('.row');
  if (trustedView) {
    actions.append(button('Remove', 'btn sm plain', () => withPassword(`Stop trusting ${d.name}?`, (auth) => call('untrust', { auth, id: d.id })).then(() => capsule.show('No longer trusted', { tone: 'info' })).catch(quiet)));
  } else {
    if (!access.allowed) actions.append(button('Unlock…', 'btn sm primary', () => unlockSheet(d)));
    if (access.why === 'unlocked') actions.append(button('Lock now', 'btn sm', () => call('lockDevice', { id: d.id }).then(() => capsule.show('Locked', { tone: 'info' })).catch(quiet)));
    if (!d.trusted) actions.append(button('Trust…', 'btn sm plain', () => trustSheet(d)));
  }
  return row;
}

function renderDevices() {
  const s = state.status;
  if (!s?.hasPassword) return;
  for (const id of ['overview-device-list', 'device-list']) {
    const host = $(id);
    host.replaceChildren();
    if (!s.devices.length) {
      const e = document.createElement('div');
      e.className = 'glass empty';
      e.textContent = 'No USB storage or phones connected.';
      host.append(e);
    } else for (const d of s.devices) host.append(deviceRow(d));
  }
  const t = $('trusted-list');
  t.replaceChildren();
  if (!s.trusted.length) {
    const e = document.createElement('div');
    e.className = 'glass empty';
    e.textContent = 'No trusted devices yet. Use "Trust…" on a connected device.';
    t.append(e);
  } else for (const d of s.trusted) t.append(deviceRow(d, { trustedView: true }));
}

function unlockSheet(d) {
  const sheet = $('unlock-sheet');
  const form = $('unlock-form');
  $('unlock-text').textContent = `${d.name}. It locks again when removed or when the time runs out.`;
  $('unlock-error').textContent = '';
  $('unlock-pw').value = '';
  $('unlock-trust').checked = false;
  const modeSeg = initSegmented($('unlock-mode'));
  const timeSeg = initSegmented($('unlock-time'));
  modeSeg.select('full');
  const def = state.status?.unlockMinutes || 30;
  timeSeg.select(String([15, 60, 240].includes(def) ? def : 60));
  sheet.hidden = false;
  setTimeout(() => $('unlock-pw').focus(), 30);
  const close = () => {
    sheet.hidden = true;
    form.onsubmit = null;
  };
  $('unlock-cancel').onclick = close;
  sheet.onkeydown = (e) => {
    if (e.key === 'Escape') close();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const mode = $('unlock-mode').querySelector('[aria-checked="true"]')?.dataset.value || 'full';
    const t = $('unlock-time').querySelector('[aria-checked="true"]')?.dataset.value || '60';
    const options = { mode, minutes: t === 'removed' ? null : Number(t), untilRemoved: t === 'removed' };
    try {
      const r = await call('unlockDevice', { auth: { password: $('unlock-pw').value }, id: d.id, options });
      keepToken(r.token);
      if ($('unlock-trust').checked) await call('trust', { auth: { token: r.token }, id: d.id, options: { mode } });
      haptic(10);
      close();
      capsule.show(`${d.name} unlocked`, { tone: 'ok' });
    } catch (err) {
      $('unlock-error').textContent = err.message;
      $('unlock-pw').select();
    }
  };
}

function trustSheet(d) {
  withPassword(`Trust ${d.name}? It will never ask for the password again (full access). You can remove it under Devices.`, (auth) => call('trust', { auth, id: d.id, options: { mode: 'full' } }))
    .then(() => {
      haptic();
      capsule.show(`${d.name} is trusted`, { tone: 'ok' });
    })
    .catch(quiet);
}

// True while the schedule form holds changes that are not saved yet. The service sends a fresh
// status every few seconds; without this, each one would wipe what is being typed.
let scheduleEdited = false;

function renderSchedule() {
  const s = state.status?.schedule;
  if (!s || scheduleEdited) return;
  $('sch-enabled').checked = s.enabled;
  for (const b of document.querySelectorAll('#sch-days .day')) b.setAttribute('aria-pressed', String(s.days.includes(Number(b.dataset.day))));
  $('sch-start').value = s.start.padStart(5, '0');
  $('sch-end').value = s.end.padStart(5, '0');
  scheduleSummary();
}

function readSchedule() {
  return {
    enabled: $('sch-enabled').checked,
    days: [...document.querySelectorAll('#sch-days .day[aria-pressed="true"]')].map((b) => Number(b.dataset.day)),
    start: $('sch-start').value || '09:00',
    end: $('sch-end').value || '18:00',
  };
}

// The schedule keeps the time zone it was saved in, so changing the computer's time zone does not move it.
function scheduleZoneNote() {
  const zone = state.status?.schedule?.zone;
  if (!zone) return '';
  let here = '';
  try {
    here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    /* unknown */
  }
  return zone === here ? '' : ` (${zone} time; save again to use this computer's time zone)`;
}

function scheduleSummary() {
  const s = readSchedule();
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  $('sch-summary').textContent = !s.enabled
    ? 'Off: your settings apply around the clock'
    : s.days.length
      ? `Your settings apply ${s.days.map((d) => names[d]).join(', ')} ${s.start}–${s.end}${scheduleZoneNote()}; everything is locked the rest of the time`
      : 'No days chosen: everything would be locked all the time';
}

function renderActivity() {
  const host = $('activity-list');
  host.replaceChildren();
  if (!state.events.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.textContent = 'Nothing yet.';
    host.append(e);
    return;
  }
  const LABEL = {
    'service.start': 'Protection started',
    'service.stop': 'Protection stopped',
    'device.arrived': 'Device connected',
    'device.blocked': 'Device blocked',
    'device.unlocked': 'Device unlocked',
    'device.locked': 'Device locked again',
    'device.removed': 'Device removed',
    'device.trusted': 'Device trusted',
    'device.untrusted': 'No longer trusted',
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
  const tone = (t) => (/unlocked|resumed|open|trusted$/.test(t) ? 'ok' : /blocked|locked|paused|failed/.test(t) ? 'warn' : /error|lockout/.test(t) ? 'danger' : '');
  for (const e of state.events) {
    const row = document.createElement('div');
    row.className = `event ${tone(e.type)}`;
    const when = new Date(e.t);
    row.innerHTML = '<time></time><span class="dot"></span><div><span class="what"></span><span class="muted"></span></div>';
    row.querySelector('time').textContent = when.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    row.querySelector('time').dateTime = e.t;
    row.querySelector('.what').textContent = LABEL[e.type] || e.type;
    const bits = [e.name, e.detail, e.error, e.mode ? (e.mode === 'readonly' ? 'read-only' : 'full access') : null, e.minutes ? `${e.minutes} min` : null].filter(Boolean);
    row.querySelector('.muted').textContent = bits.join(' · ');
    host.append(row);
  }
}

function renderSettings() {
  const s = state.status;
  if (!s) return;
  // Wired once: this function runs on every status update, and a second listener would ask for the password twice.
  const minutes = $('unlock-minutes');
  const seg = initSegmented(minutes, minutes._wired ? undefined : (v) => {
    const current = state.status?.unlockMinutes;
    if (Number(v) === current) return;
    withPassword('Change the default unlock time?', (auth) => call('setUnlockMinutes', { auth, minutes: Number(v) }))
      .then(() => capsule.show(`Default unlock: ${v} min`, { tone: 'ok' }))
      .catch((err) => {
        seg.select(String(state.status?.unlockMinutes ?? current));
        quiet(err);
      });
  });
  minutes._wired = true;
  seg.select(String(s.unlockMinutes));
  const facts = $('service-facts');
  facts.replaceChildren();
  const add = (k, v) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    facts.append(dt, dd);
  };
  add('Status', state.connected ? 'Running' : 'Not running');
  add('Version', `${s.version} (service) · ${state.info?.version || ''} (app)`);
  add('Platform', isMac() ? 'macOS' : 'Windows');
  add('Trusted devices', String(s.trusted.length));
  const actions = $('service-actions');
  actions.replaceChildren();
  if (isMac()) {
    actions.append(
      button('Reinstall service', 'btn sm', async () => {
        const r = await bridge.macService('install');
        capsule.show(r.ok ? 'Service reinstalled' : r.error, { tone: r.ok ? 'ok' : 'danger' });
      }),
      button('Remove service and every lock…', 'btn sm danger', () =>
        withPassword('Remove the protection service? Every lock is undone and macOS will ask for your Mac password.', async (auth) => {
          // A recent password entry is remembered as a token; only check a password that was really typed.
          const r = auth.token && !auth.password ? { token: auth.token } : await call('check', { password: auth.password ?? '' });
          const res = await bridge.macService('remove');
          if (!res.ok) throw new Error(res.error);
          return r;
        })
          .then(() => capsule.show('Service removed', { tone: 'warn' }))
          .catch(quiet),
      ),
    );
  }
}

function render() {
  setChip();
  screen();
  if (!state.connected || !state.status?.hasPassword) return;
  renderHero();
  renderChannels();
  renderDevices();
  renderSchedule();
  renderSettings();
}

// ---- wiring --------------------------------------------------------------------

initSegmented($('tabs'), (v) => {
  state.view = v;
  scheduleEdited = false; // leaving the page drops edits that were not saved
  viewTransition(() => screen());
  if (v === 'activity') loadActivity();
});

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const a = $('setup-pw').value;
  const b = $('setup-pw2').value;
  $('setup-error').textContent = '';
  if (a !== b) {
    $('setup-error').textContent = 'The two passwords differ.';
    return;
  }
  try {
    const r = await call('setup', { password: a });
    keepToken(r.token);
    haptic(12);
    capsule.show('Drawgate is protecting this computer', { tone: 'ok' });
    await refresh();
  } catch (err) {
    $('setup-error').textContent = err.message;
  }
});

$('pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('pw-error').textContent = '';
  if ($('pw-new').value !== $('pw-new2').value) {
    $('pw-error').textContent = 'The two new passwords differ.';
    return;
  }
  try {
    const r = await call('changePassword', { auth: { password: $('pw-old').value }, newPassword: $('pw-new').value });
    keepToken(r.token);
    $('pw-form').reset();
    capsule.show('Password changed', { tone: 'ok' });
  } catch (err) {
    $('pw-error').textContent = err.message;
  }
});

$('sch-days').addEventListener('click', (e) => {
  const b = e.target.closest('.day');
  if (!b) return;
  b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
  scheduleEdited = true;
  scheduleSummary();
});
for (const id of ['sch-enabled', 'sch-start', 'sch-end']) {
  $(id).addEventListener('input', () => {
    scheduleEdited = true;
    scheduleSummary();
  });
}

$('schedule-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const s = readSchedule();
  withPassword(s.enabled ? 'Save this schedule? Outside the hours everything will be locked.' : 'Turn the schedule off?', (auth) => call('setSchedule', { auth, schedule: s }))
    .then(() => {
      scheduleEdited = false;
      capsule.show('Schedule saved', { tone: 'ok' });
      return refresh();
    })
    .catch(quiet);
});

$('refresh-devices').addEventListener('click', () => call('refresh').then(() => capsule.show('Refreshed', { tone: 'info', duration: 1200 })).catch(quiet));
$('activity-refresh').addEventListener('click', loadActivity);
$('activity-export').addEventListener('click', async () => {
  try {
    const csv = await call('exportCsv');
    const r = await bridge.saveFile(`drawgate-activity-${new Date().toISOString().slice(0, 10)}.csv`, csv);
    if (r.saved) capsule.show('Spreadsheet saved', { tone: 'ok' });
  } catch (err) {
    quiet(err);
  }
});

async function loadActivity() {
  try {
    state.events = await call('events', { limit: 500 });
    renderActivity();
  } catch (err) {
    quiet(err);
  }
}

async function refresh() {
  try {
    state.status = await call('status');
    state.connected = true;
  } catch {
    state.connected = false;
  }
  render();
}

bridge.on('status', (s) => {
  state.status = s;
  state.connected = true;
  render();
  if (state.view === 'activity') loadActivity();
});
bridge.on('connection', ({ connected, impostor }) => {
  state.connected = connected;
  state.impostor = Boolean(impostor) && !connected;
  if (!connected) state.status = null;
  render();
});
bridge.on('service-event', ({ event, data }) => {
  if (event === 'device.blocked') capsule.show(`${data.name} is blocked`, { tone: 'warn' });
});

// Tick the "x min left" labels.
setInterval(() => {
  if (state.view === 'overview' || state.view === 'devices') renderDevices();
}, 30000);

(async () => {
  state.info = await bridge.info();
  state.connected = state.info.connected;
  state.impostor = Boolean(state.info.impostor) && !state.connected;
  render();
  await refresh();
})();

// ---- quick actions -------------------------------------------------------------

const ready = () => state.connected && Boolean(state.status?.hasPassword);
const tab = (v) => () => $('tabs').querySelector(`[data-value="${v}"]`).click();
initSuite({
  id: 'drawgate',
  offlineNote: false,
  commands: () => {
    if (!ready()) return [];
    const unlocked = (state.status.devices || []).filter((d) => d.access?.why === 'unlocked');
    return [
      { label: 'Lock every unlocked device now', hint: `${unlocked.length} open`, words: 'block close usb', when: () => unlocked.length > 0, run: () => Promise.all(unlocked.map((d) => call('lockDevice', { id: d.id }))).then(() => { capsule.show('Everything is locked again', { tone: 'ok' }); return refresh(); }).catch(quiet) },
      { label: 'Look for devices again', words: 'refresh scan usb', run: () => $('refresh-devices').click() },
      ...[['overview', 'Overview', 'USB, Wi-Fi, Bluetooth and sharing'], ['devices', 'Devices', 'Connected and trusted drives'], ['schedule', 'Schedule', 'Lock outside working hours'], ['activity', 'Activity', 'What was plugged in and when'], ['settings', 'Settings', 'Password, unlock length']].map(([v, label, hint]) => ({ group: 'Go to', label, hint, words: 'open page', run: tab(v) })),
    ];
  },
});

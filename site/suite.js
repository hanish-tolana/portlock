// Conveniences every app shares: the quick-actions menu (Ctrl+K / Cmd+K), light and dark, install, share,
// "new version ready" and "you are offline" messages, and links to the other apps.
//   initSuite({ id: 'photonym', commands: [{ label, hint, keys, words, run, when }] })

import { capsule, initSegmented } from './fx.js';

const OWNER = 'hanish-tolana';
const SITE = `https://${OWNER}.github.io/`;
const CODE = `https://github.com/${OWNER}/`;

export const APPS = [
  { id: 'photonym', repo: 'photo-metadata-remover', name: 'Photonym', does: 'EXIF remover and image resizer' },
  { id: 'cadentia', repo: 'subscription-tracker', name: 'Cadentia', does: 'Subscription and renewal tracker' },
  { id: 'heliogram', repo: 'qr-file-transfer', name: 'Heliogram', does: 'Offline QR file transfer and QR codes' },
  { id: 'covenara', repo: 'grc-compliance-tracker', name: 'Covenara', does: 'GRC compliance tracker' },
  { id: 'drawgate', repo: 'usb-port-blocker', name: 'Drawgate', does: 'USB port blocker for Windows and Mac' },
  { id: 'hushpoint', repo: 'env-secret-scanner', name: 'Hushpoint', does: '.env checker, secret scanner and text tools' },
];

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const isDesktopApp = location.protocol === 'app:' || location.protocol === 'file:';
const fold = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** Commands that match every word typed, best first (a label that starts with the text wins). Pure, so it can be tested. */
export function rankCommands(commands, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return commands.slice();
  const whole = words.join(' ');
  return commands
    .map((c, i) => {
      const label = fold(c.label);
      const all = `${label} ${fold(c.hint || '')} ${fold(c.words || '')} ${fold(c.group || '')}`;
      if (!words.every((w) => all.includes(w))) return null;
      const score = label.startsWith(whole) ? 0 : words.every((w) => label.includes(w)) ? 1 : 2;
      return { c, i, score };
    })
    .filter(Boolean)
    .sort((a, b) => a.score - b.score || a.i - b.i)
    .map((x) => x.c);
}

const typing = (t) => t instanceof Element && Boolean(t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));

const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (v !== undefined && v !== null) el.setAttribute(k, v);
  }
  el.append(...kids.filter((x) => x !== null && x !== undefined));
  return el;
};

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h10M4 17h7"/><path d="M18 13.5l.9 2.3 2.3.9-2.3.9-.9 2.3-.9-2.3-2.3-.9 2.3-.9z"/></svg>';

let installPrompt = null;
if (typeof addEventListener === 'function') {
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
  });
  addEventListener('appinstalled', () => {
    installPrompt = null;
    capsule.show('Installed. Open it from your apps any time.', { tone: 'ok' });
  });
}

/** Files that arrived through the phone's Share menu (see the service worker), once. */
export async function takeSharedFiles(id) {
  if (!('caches' in globalThis) || !new URLSearchParams(location.search).has('shared')) return [];
  history.replaceState(null, '', location.pathname + location.hash);
  const inbox = `${id}-vinbox`;
  if (!(await caches.has(inbox))) return [];
  const cache = await caches.open(inbox);
  const files = [];
  for (const key of await cache.keys()) {
    const res = await cache.match(key);
    const blob = await res.blob();
    files.push(new File([blob], decodeURIComponent(res.headers.get('x-name') || 'shared'), { type: res.headers.get('content-type') || blob.type }));
  }
  await caches.delete(inbox);
  return files;
}

export function initSuite({ id, commands = [], mount = '.nav-actions', offlineNote = true } = {}) {
  const me = APPS.find((a) => a.id === id);
  const page = `${SITE}${me.repo}/`;
  const go = (url) => window.open(url, '_blank', 'noopener');

  async function share() {
    const data = { title: `${me.name}: ${me.does}`, text: `${me.name}: ${me.does}. Free, private and open source.`, url: page };
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      try {
        await navigator.share(data);
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(page);
      capsule.show('Link copied', { tone: 'ok' });
    } catch {
      go(page);
    }
  }

  const common = [
    { group: 'This app', label: 'Install as an app', hint: 'Opens in its own window, works offline', words: 'download pwa home screen', when: () => Boolean(installPrompt), run: async () => { const p = installPrompt; installPrompt = null; await p.prompt(); } },
    { group: 'This app', label: 'Share this app', hint: 'Copy or send the link', words: 'link copy recommend friend', run: share },
    { group: 'This app', label: 'What is new', hint: 'Release notes and downloads', words: 'version changelog update windows mac download', run: () => go(`${CODE}${me.repo}/releases`) },
    { group: 'This app', label: 'Report a problem or an idea', hint: 'Opens GitHub', words: 'bug issue feedback help request feature', run: () => go(`${CODE}${me.repo}/issues/new`) },
    ...APPS.filter((a) => a.id !== id).map((a) => ({ group: 'More free apps', label: a.name, hint: a.does, words: 'other apps', run: () => go(`${SITE}${a.repo}/`) })),
  ];
  const all = () => [...(typeof commands === 'function' ? commands() : commands).map((c) => ({ group: 'Actions', ...c })), ...common].filter((c) => !c.when || c.when());

  // ---- the sheet
  const input = h('input', { type: 'search', class: 'suite-search', placeholder: 'Search actions', 'aria-label': 'Search actions', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'suite-list', 'aria-autocomplete': 'list', autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'suite-list', id: 'suite-list', role: 'listbox', 'aria-label': 'Actions' });
  const close = h('button', { type: 'button', class: 'btn plain sm' }, 'Close');
  const theme = h('div', { class: 'segmented suite-theme', role: 'radiogroup', 'aria-label': 'Colours' });
  for (const [value, label] of [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']]) {
    theme.append(h('button', { type: 'button', role: 'radio', 'data-value': value, 'aria-checked': String(value === (window.appTheme?.get() || 'auto')) }, label));
  }
  const sheet = h('dialog', { class: 'sheet suite-sheet', 'aria-label': 'Quick actions' },
    h('div', { class: 'suite-head' }, input, close),
    list,
    h('div', { class: 'suite-foot' }, h('span', { class: 'suite-label' }, 'Colours'), theme),
  );
  document.body.append(sheet);

  let shown = [];
  let at = 0;
  const mark = () => {
    const rows = [...list.querySelectorAll('.suite-row')];
    rows.forEach((r, i) => r.setAttribute('aria-selected', String(i === at)));
    if (rows[at]) {
      input.setAttribute('aria-activedescendant', rows[at].id);
      rows[at].scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  };
  const run = (c) => {
    sheet.close();
    // After the sheet has closed, so an action can open its own dialog or move the focus.
    setTimeout(() => c.run(), 0);
  };
  const draw = () => {
    shown = rankCommands(all(), input.value);
    at = 0;
    list.replaceChildren();
    let group = null;
    shown.forEach((c, i) => {
      if (!input.value.trim() && c.group !== group) {
        group = c.group;
        list.append(h('p', { class: 'suite-group', role: 'presentation' }, group));
      }
      const row = h('div', { class: 'suite-row', role: 'option', id: `suite-${i}`, 'aria-selected': 'false' },
        h('span', { class: 'suite-text' }, h('b', {}, c.label), c.hint ? h('small', {}, c.hint) : null),
        c.keys ? h('kbd', {}, c.keys) : null,
      );
      row.addEventListener('click', () => run(c));
      row.addEventListener('pointermove', () => {
        if (at === i) return;
        at = i;
        list.querySelectorAll('.suite-row').forEach((r, j) => r.setAttribute('aria-selected', String(j === at)));
        input.setAttribute('aria-activedescendant', row.id);
      });
      list.append(row);
    });
    if (!shown.length) list.append(h('p', { class: 'suite-none' }, 'Nothing matches. Try another word.'));
    mark();
    list.scrollTop = 0;
  };
  input.addEventListener('input', draw);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (shown.length) at = (at + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
      mark();
    } else if (e.key === 'Enter') {
      if (shown[at]) run(shown[at]);
    } else return;
    e.preventDefault();
  });
  close.addEventListener('click', () => sheet.close());
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) sheet.close(); // a click outside
  });
  let segmented = null;
  const open = () => {
    if (sheet.open) return sheet.close();
    if (document.querySelector('dialog[open]')) return undefined; // another dialog has the screen
    input.value = '';
    sheet.showModal();
    segmented ??= initSegmented(theme, (value) => window.appTheme?.set(value));
    draw();
    // On a phone the keyboard would cover the list, so it waits until the search box is tapped.
    if (matchMedia('(pointer: coarse)').matches) close.focus();
    else input.focus();
    return undefined;
  };

  // ---- the button and the keys
  const keys = isMac ? '⌘K' : 'Ctrl K';
  const button = h('button', { type: 'button', class: 'btn icon sm liquid suite-open', 'aria-label': 'Quick actions', title: `Quick actions (${keys})`, 'aria-keyshortcuts': 'Control+K Meta+K', 'aria-haspopup': 'dialog' });
  button.innerHTML = ICON;
  button.addEventListener('click', open);
  document.querySelector(mount)?.append(button);
  addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      open();
    } else if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e.target)) {
      e.preventDefault();
      open();
    }
  });

  // ---- messages
  if (offlineNote && !isDesktopApp) {
    addEventListener('offline', () => capsule.show('You are offline. Everything here keeps working.', { tone: 'info', duration: 4000 }));
  }
  if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      capsule.show('A new version is ready', { tone: 'ok', duration: 12000, action: { label: 'Reload', onClick: () => location.reload() } });
    }, { once: true });
  }
  // A link such as ./?do=statement runs the action with that id (app shortcuts and the guides use it).
  const wanted = new URLSearchParams(location.search).get('do');
  if (wanted) {
    history.replaceState(null, '', location.pathname + location.hash);
    const c = all().find((x) => x.id === wanted);
    if (c) setTimeout(() => c.run(), 0);
  }
  return { open };
}

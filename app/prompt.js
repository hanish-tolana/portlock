// The small always-on-top window that appears when a blocked device is plugged in.
import { initFx, initSegmented, haptic } from './fx.js';

document.documentElement.classList.remove('no-js');
initFx({ aurora: true });

const $ = (id) => document.getElementById(id);
const form = $('prompt-form');
const modeSeg = initSegmented($('p-mode'));
const timeSeg = initSegmented($('p-time'));
let queue = [];
let current = null;
let busy = false;

function show(queueIn) {
  queue = queueIn || [];
  current = queue[0] || null;
  if (!current) return;
  const uninstall = Boolean(current.uninstall);
  $('p-eyebrow').textContent = uninstall ? 'Portlock' : current.kind === 'phone' ? 'Phone blocked' : 'Device blocked';
  $('p-title').textContent = uninstall ? 'Uninstall Portlock?' : current.name || 'USB device';
  $('p-text').textContent = uninstall ? 'Type the Portlock password to allow the uninstall. Every lock will be removed.' : 'Type the Portlock password to use this device. It locks again when removed or when the time runs out.';
  $('p-mode-field').hidden = uninstall;
  $('p-time-field').hidden = uninstall;
  $('p-trust-field').hidden = uninstall;
  $('p-ok').textContent = uninstall ? 'Continue' : 'Unlock';
  $('p-cancel').textContent = uninstall ? 'Cancel' : 'Keep blocked';
  $('p-count').hidden = queue.length < 2;
  $('p-count').textContent = queue.length >= 2 ? `1 of ${queue.length}` : '';
  $('p-error').textContent = '';
  $('p-pw').value = '';
  $('p-pw').focus();
}

async function status() {
  const r = await window.portlock.call('status', {});
  return r.ok ? r.result : null;
}

status().then((s) => {
  if (s?.unlockMinutes) timeSeg.select(String([15, 60, 240].includes(s.unlockMinutes) ? s.unlockMinutes : 60));
  else timeSeg.select('60');
});

window.portlock.on('prompt-queue', show);
window.portlock.promptQueue().then(show);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy || !current) return;
  busy = true;
  $('p-ok').disabled = true;
  const password = $('p-pw').value;
  try {
    if (current.uninstall) {
      const r = await window.portlock.call('check', { password });
      if (!r.ok) throw new Error(r.error);
      await window.portlock.uninstallResult(true);
      return;
    }
    const mode = $('p-mode').querySelector('[aria-selected="true"]')?.dataset.value || 'full';
    const t = $('p-time').querySelector('[aria-selected="true"]')?.dataset.value || '60';
    const options = { mode, minutes: t === 'removed' ? null : Number(t), untilRemoved: t === 'removed' };
    const r = await window.portlock.call('unlockDevice', { auth: { password }, id: current.id, options });
    if (!r.ok) throw new Error(r.error);
    if ($('p-trust').checked) await window.portlock.call('trust', { auth: { token: r.result.token }, id: current.id, options: { mode } });
    haptic(10);
    await window.portlock.promptDone(current.id);
  } catch (err) {
    $('p-error').textContent = err.message || 'Something went wrong.';
    $('p-pw').select();
  } finally {
    busy = false;
    $('p-ok').disabled = false;
  }
});

$('p-cancel').addEventListener('click', async () => {
  if (!current) return;
  if (current.uninstall) await window.portlock.uninstallResult(false);
  else await window.portlock.promptDone(current.id);
});

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('p-cancel').click();
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Core } = require('../service/core.cjs');
const { FakeDriver } = require('../service/drivers/fake.cjs');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'portlock-'));
}

async function boot(opts = {}) {
  let now = Date.parse('2026-03-04T10:00:00'); // a Wednesday, 10:00 local
  const clock = { now: () => now, advance: (ms) => (now += ms) };
  const driver = new FakeDriver({ devices: opts.devices || [] });
  const dir = tmp();
  const core = new Core({ dir, driver, platform: 'test', version: '9.9.9', now: clock.now });
  const events = [];
  core.onEvent((e, d) => events.push({ e, d }));
  await core.start();
  if (opts.password !== null) core.setup(opts.password || 'correct horse');
  return { core, driver, dir, clock, events };
}

test('starts locked for USB, applies a plan, and reports status', async () => {
  const { core, driver } = await boot();
  const s = core.status();
  assert.equal(s.hasPassword, true);
  assert.equal(s.channels.usb, 'locked');
  assert.equal(driver.last.usb.block, true);
  assert.equal(driver.last.wifi, false);
  assert.deepEqual(driver.last.usb.allow, []);
});

test('password rules: minimum length, setup only once, wrong tries slow down', async () => {
  const { core, clock } = await boot({ password: null });
  assert.throws(() => core.setup('short'), /at least 8/);
  core.setup('long enough');
  assert.throws(() => core.setup('another one'), /already exists/);
  assert.ok(core.verify('long enough').token);
  for (let i = 0; i < 3; i++) assert.throws(() => core.verify('nope nope'), /Wrong password/);
  // the third failure starts the wait
  assert.throws(() => core.verify('long enough'), /Try again in/);
  clock.advance(3000);
  assert.ok(core.verify('long enough').token);
});

test('a plugged-in device is blocked and announced; unlocking allows it for a while', async () => {
  const { core, driver, clock, events } = await boot();
  await driver.plug('usb:1', 'Kingston DataTraveler');
  assert.ok(events.some((x) => x.e === 'device.blocked' && x.d.id === 'usb:1'));
  assert.equal(core.deviceAccess('usb:1').allowed, false);
  await assert.rejects(core.unlockDevice({ password: 'wrong wrong' }, 'usb:1'), /Wrong password/);
  const r = await core.unlockDevice({ password: 'correct horse' }, 'usb:1', { minutes: 10 });
  assert.ok(r.token);
  assert.equal(core.deviceAccess('usb:1').allowed, true);
  assert.deepEqual(driver.last.usb.allow, [{ id: 'usb:1', readOnly: false }]);
  clock.advance(11 * 60000);
  await core.tick();
  assert.equal(core.deviceAccess('usb:1').allowed, false);
  assert.deepEqual(driver.last.usb.allow, []);
});

test('read-only unlock sets the read-only flag; removing the device ends the session', async () => {
  const { core, driver } = await boot();
  await driver.plug('usb:2', 'Card reader');
  await core.unlockDevice({ password: 'correct horse' }, 'usb:2', { mode: 'readonly' });
  assert.equal(driver.last.usb.readOnly, true);
  assert.deepEqual(driver.last.usb.allow, [{ id: 'usb:2', readOnly: true }]);
  await driver.unplug('usb:2');
  await driver.plug('usb:2', 'Card reader');
  assert.equal(core.deviceAccess('usb:2').allowed, false, 'asks again after a re-plug');
});

test('a read-only unlock stays read-only when a full-access trusted device is not plugged in', async () => {
  const { core, driver } = await boot();
  await driver.plug('usb:9', 'Office disk');
  await core.trust({ password: 'correct horse' }, 'usb:9', { mode: 'full' });
  await driver.unplug('usb:9');
  await driver.plug('usb:2', 'Card reader');
  await core.unlockDevice({ password: 'correct horse' }, 'usb:2', { mode: 'readonly' });
  assert.equal(driver.last.usb.readOnly, true, 'the absent trusted disk must not make the card reader writable');
});

test('trusted devices never need the password and survive a restart', async () => {
  const { core, driver, dir } = await boot();
  await driver.plug('usb:3', 'My backup disk');
  const { token } = await core.trust({ password: 'correct horse' }, 'usb:3', { mode: 'readonly' });
  assert.ok(token);
  assert.equal(core.deviceAccess('usb:3').why, 'trusted');
  assert.deepEqual(driver.last.usb.allow, [{ id: 'usb:3', readOnly: true }]);
  // a second service with the same folder remembers it
  const core2 = new Core({ dir, driver: new FakeDriver(), version: '1' });
  assert.equal(core2.config.trusted.length, 1);
  assert.equal(core2.hasPassword(), true);
  await core.untrust({ token }, 'usb:3');
  assert.equal(core.deviceAccess('usb:3').allowed, false);
});

test('tokens work for five minutes, then the password is needed again', async () => {
  const { core, clock } = await boot();
  const { token } = core.verify('correct horse');
  await core.setChannels({ token }, { wifi: 'locked' });
  clock.advance(6 * 60000);
  await core.tick();
  await assert.rejects(core.setChannels({ token }, { wifi: 'open' }), /Password needed/);
});

test('channels: wifi, lan, bluetooth, sharing and usb modes reach the driver', async () => {
  const { core, driver } = await boot();
  await core.setChannels({ password: 'correct horse' }, { wifi: 'locked', lan: 'locked', bluetooth: 'locked', sharing: 'open', usb: 'readonly' });
  assert.equal(driver.last.wifi, true);
  assert.equal(driver.last.lan, true);
  assert.equal(driver.last.bluetooth, true);
  assert.equal(driver.last.sharing, false);
  assert.equal(driver.last.usb.block, false);
  assert.equal(driver.last.usb.readOnly, true);
  await core.setChannels({ password: 'correct horse' }, { usb: 'nonsense' });
  assert.equal(core.config.channels.usb, 'readonly', 'unknown values are ignored');
});

test('pause opens everything for a while, then protection comes back by itself', async () => {
  const { core, driver, clock } = await boot();
  await core.setChannels({ password: 'correct horse' }, { wifi: 'locked' });
  await core.pauseProtection({ password: 'correct horse' }, 15);
  assert.equal(core.effective().reason, 'paused');
  assert.equal(driver.last.wifi, false);
  assert.equal(driver.last.usb.block, false);
  clock.advance(16 * 60000);
  await core.tick();
  assert.equal(core.effective().reason, 'settings');
  assert.equal(driver.last.wifi, true);
  assert.equal(driver.last.usb.block, true);
});

test('schedule: outside the hours everything is locked, inside the settings apply', async () => {
  const { core, driver, clock } = await boot();
  await core.setSchedule({ password: 'correct horse' }, { enabled: true, days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' });
  assert.equal(core.effective().reason, 'settings', '10:00 on a Wednesday is inside');
  assert.equal(driver.last.wifi, false);
  clock.advance(9 * 3600000); // 19:00
  await core.tick();
  assert.equal(core.effective().reason, 'schedule');
  assert.equal(driver.last.wifi, true);
  assert.equal(driver.last.usb.block, true);
  assert.ok(core.events(10).some((e) => e.type === 'schedule.locked'));
});

test('a driver failure is logged, never thrown', async () => {
  const { core, driver } = await boot();
  driver.failApply = 'adapter busy';
  await core.setChannels({ password: 'correct horse' }, { lan: 'locked' });
  assert.ok(core.events(5).some((e) => e.type === 'enforce.error' && /adapter busy/.test(e.error)));
});

test('event export is a spreadsheet with safe cells', async () => {
  const { core, driver } = await boot();
  await driver.plug('usb:9', '=HYPERLINK("http://x")');
  const csv = core.exportCsv();
  assert.ok(csv.startsWith('\uFEFFTime,Event,Device'));
  assert.ok(csv.includes("'=HYPERLINK"), 'formula is neutralized');
  assert.ok(csv.includes('Device blocked'));
});

test('a damaged config file falls back to defaults without losing the service', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'config.json'), '{not json');
  const core = new Core({ dir, driver: new FakeDriver(), version: '1' });
  assert.equal(core.hasPassword(), false);
  assert.equal(core.config.channels.usb, 'locked');
});

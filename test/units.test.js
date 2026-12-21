'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const password = require('../service/password.cjs');
const schedule = require('../service/schedule.cjs');
const { csvCell, toCsv } = require('../service/log.cjs');
const { describeDevices, WinDriver } = require('../service/drivers/win.cjs');
const identity = require('../service/identity.cjs');
const ipc = require('../service/ipc.cjs');
const { Core } = require('../service/core.cjs');
const { FakeDriver } = require('../service/drivers/fake.cjs');

test('password hashing: different salts, same answer, constant-time check', () => {
  const a = password.hash('pass word 1');
  const b = password.hash('pass word 1');
  assert.notEqual(a.hash, b.hash);
  assert.ok(password.check('pass word 1', a));
  assert.ok(password.check('pass word 1', b));
  assert.ok(!password.check('pass word 2', a));
  assert.ok(!password.check('pass word 1', null));
  assert.ok(password.check('pass word 1'.normalize('NFKD'), a), 'unicode forms match');
});

test('password delays grow after three failures and cap at five minutes', () => {
  assert.equal(password.delayAfter(0), 0);
  assert.equal(password.delayAfter(2), 0);
  assert.equal(password.delayAfter(3), 2000);
  assert.equal(password.delayAfter(4), 4000);
  assert.equal(password.delayAfter(20), 300000);
});

test('schedule: weekdays, overnight windows and bad input', () => {
  const s = { enabled: true, days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
  assert.equal(schedule.isOpen(s, new Date(2026, 2, 4, 9, 0)), true); // Wed 09:00
  assert.equal(schedule.isOpen(s, new Date(2026, 2, 4, 18, 0)), false);
  assert.equal(schedule.isOpen(s, new Date(2026, 2, 7, 12, 0)), false); // Saturday
  const night = { enabled: true, days: [5], start: '22:00', end: '06:00' }; // Friday night
  assert.equal(schedule.isOpen(night, new Date(2026, 2, 6, 23, 0)), true); // Fri 23:00
  assert.equal(schedule.isOpen(night, new Date(2026, 2, 7, 5, 0)), true); // Sat 05:00 belongs to Friday's window
  assert.equal(schedule.isOpen(night, new Date(2026, 2, 7, 7, 0)), false);
  assert.equal(schedule.isOpen({ enabled: false }, new Date()), true);
  const n = schedule.normalize({ enabled: true, days: [9, 'x', 2, 2], start: '25:00', end: '7:30' });
  assert.deepEqual(n, { enabled: true, days: [2], start: '09:00', end: '7:30', zone: schedule.systemZone() });
});

test('csv cells are quoted and formulas neutralized', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell(null), '');
  const csv = toCsv([{ t: '2026-01-01T00:00:00Z', type: 'device.unlocked', name: 'Stick', mode: 'full', minutes: 30 }]);
  assert.ok(csv.includes('Device unlocked,Stick,,full,30'));
});

test('schedule keeps the time zone it was saved in', () => {
  const s = { enabled: true, days: [3], start: '09:00', end: '18:00', zone: 'Asia/Kolkata' };
  // Wednesday 4 March 2026, 03:30 UTC is 09:00 in India.
  assert.equal(schedule.isOpen(s, new Date('2026-03-04T03:30:00Z')), true);
  assert.equal(schedule.isOpen(s, new Date('2026-03-04T03:29:00Z')), false);
  // The same moment read in New York is Tuesday night: a different zone gives a different answer.
  assert.equal(schedule.isOpen({ ...s, zone: 'America/New_York' }, new Date('2026-03-04T03:30:00Z')), false);
  assert.equal(schedule.normalize({ zone: 'Not/AZone' }).zone, schedule.systemZone());
  assert.deepEqual(schedule.clockIn('UTC', new Date('2026-03-08T00:00:00Z')), { day: 0, minutes: 0 });
});

const GUID = { usb: '{36FC9E60-C465-11CF-8056-444553540000}', scsi: '{4d36e97b-e325-11ce-bfc1-08002be10318}', disk: '{4d36e967-e325-11ce-bfc1-08002be10318}', wpd: '{eec5ad98-8080-425f-922a-dabf3de3f69a}' };
// What win-devices.ps1 prints, here from a Windows set to German: every name is translated, the IDs are not.
const LISTED = [
  {
    id: 'USB\\VID_0634&PID_5602\\MSFT302329E48CAE36',
    name: 'Per USB angeschlossenes SCSI (UAS)-Massenspeichergerät',
    classGuid: GUID.scsi,
    started: true,
    ids: ['USB\\VID_0634&PID_5602', 'USB\\Class_08&SubClass_06&Prot_62', 'USB\\Class_08'],
    tree: [
      { id: 'SCSI\\DISK&VEN_MICRON&PROD_CT1000X6SSD9\\6&1A7624D5&1&000000', name: 'Micron CT1000X6SSD9 SCSI Disk Device', classGuid: GUID.disk, started: true },
      { id: 'SWD\\WPDBUSENUM\\{165a2524}#0000000008100000', name: 'HANISH', classGuid: GUID.wpd, started: true },
    ],
  },
  { id: 'USB\\VID_05AC&PID_12A8&MI_00\\6&11C88F2D&1&0000', name: 'Apple iPhone', classGuid: GUID.wpd, started: false, ids: ['USB\\Class_06&SubClass_01&Prot_01', 'USB\\Class_06'], tree: [] },
  { id: 'USB\\VID_0781&PID_5567\\4C530001', name: 'USB-Massenspeichergerät', classGuid: GUID.usb, started: false, ids: ['USB\\Class_08'], tree: [] },
  { id: 'PCI\\VEN_8086', name: 'not a USB device', classGuid: GUID.disk, started: true, ids: [], tree: [] },
];

test('Windows devices are named and sorted by their IDs, whatever the display language', () => {
  const devs = describeDevices(LISTED);
  assert.deepEqual(
    devs.map((d) => [d.id, d.name, d.blocked, d.kind]),
    [
      ['USB\\VID_0634&PID_5602\\MSFT302329E48CAE36', 'HANISH (Micron CT1000X6SSD9)', false, 'usb'],
      ['USB\\VID_05AC&PID_12A8&MI_00\\6&11C88F2D&1&0000', 'Apple iPhone', true, 'phone'],
      ['USB\\VID_0781&PID_5567\\4C530001', 'USB storage 0781:5567', true, 'usb'],
    ],
  );
  assert.deepEqual(devs[0].below, ['SCSI\\DISK&VEN_MICRON&PROD_CT1000X6SSD9\\6&1A7624D5&1&000000', 'SWD\\WPDBUSENUM\\{165a2524}#0000000008100000']);
  assert.deepEqual(describeDevices(null), []);
});

test('Windows driver: a full listing only when the quick check sees a change', async () => {
  let listings = 0;
  let text = 'one';
  const exec = async (file, args) => {
    if (/pnputil/i.test(file)) return text;
    if (args.some((a) => /win-devices\.ps1$/.test(a))) {
      listings += 1;
      return JSON.stringify({ devices: text === 'one' ? [] : [LISTED[2]] });
    }
    return '{"done":[],"errors":[]}';
  };
  const driver = new WinDriver({ exec });
  const seen = [];
  driver.handlers = { onDevice: async (e) => seen.push(e) };
  await driver.pollOnce();
  await driver.pollOnce();
  assert.equal(listings, 1, 'nothing changed, so no second listing');
  text = 'two';
  await driver.pollOnce();
  assert.equal(listings, 2);
  assert.deepEqual(seen.map((e) => [e.type, e.id, e.blocked]), [['arrived', 'USB\\VID_0781&PID_5567\\4C530001', true]]);
  // A listing that fails is an error for the caller, not an empty computer.
  const broken = new WinDriver({ exec: async () => '{"error":"WMI is not answering"}' });
  await assert.rejects(broken.listDevices(), /WMI is not answering/);
});

test('service identity: only the holder of the key can answer the challenge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portlock-id-'));
  const id = identity.load(dir);
  const key = identity.readPublicKey(dir);
  assert.ok(key);
  const nonce = identity.newNonce();
  assert.equal(identity.check(key, nonce, id.sign(nonce).signature), true);
  assert.equal(identity.check(key, identity.newNonce(), id.sign(nonce).signature), false, 'an answer to another challenge is refused');
  assert.equal(identity.check(key, nonce, 'AAAA'), false);
  assert.equal(identity.check(key, nonce, null), false);
  assert.throws(() => id.sign('short'));
  // The same key is used again after a restart; another folder has another key.
  assert.equal(identity.check(key, nonce, identity.load(dir).sign(nonce).signature), true);
  const other = identity.load(fs.mkdtempSync(path.join(os.tmpdir(), 'portlock-id-')));
  assert.equal(identity.check(key, nonce, other.sign(nonce).signature), false);
  assert.equal(identity.readPublicKey(path.join(dir, 'nothing-here')), null);

  // Over the wire: "hello" is answered with the signature, and a service without a key says so.
  const core = new Core({ dir, driver: new FakeDriver(), version: '1' });
  const good = await ipc.handle(core, { id: 1, method: 'hello', params: { nonce } }, id);
  assert.equal(identity.check(key, nonce, good.result.signature), true);
  const none = await ipc.handle(core, { id: 2, method: 'hello', params: { nonce } });
  assert.equal(none.result.signature, null);
  assert.equal(identity.check(key, nonce, none.result.signature), false);
});

test('ipc: requests, errors and pushed events over a real socket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portlock-ipc-'));
  const driver = new FakeDriver();
  const core = new Core({ dir, driver, version: '1' });
  await core.start();
  const sockPath = process.platform === 'win32' ? '\\\\.\\pipe\\portlock-test-' + process.pid : path.join(dir, 's.sock');
  const server = ipc.serve(core, { path: sockPath });
  await new Promise((r) => server.server.once('listening', r));
  const client = ipc.connect(sockPath);
  const pushed = [];
  client.onEvent((e, d) => pushed.push({ e, d }));
  const s = await client.call('status');
  assert.equal(s.hasPassword, false);
  await assert.rejects(client.call('verify', { password: 'x' }), /No password/);
  const { token } = await client.call('setup', { password: 'a fine password' });
  assert.ok(token);
  await client.call('setChannels', { auth: { token }, channels: { wifi: 'locked' } });
  await driver.plug('usb:7', 'Stick');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(pushed.some((p) => p.e === 'device.blocked' && p.d.id === 'usb:7'));
  await assert.rejects(client.call('nothing'), /Unknown request/);
  const ev = await client.call('events', { limit: 3 });
  assert.equal(ev.length, 3);
  client.close();
  server.close();
  await core.stop();
});

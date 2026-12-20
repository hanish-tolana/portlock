'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const password = require('../service/password.cjs');
const schedule = require('../service/schedule.cjs');
const { csvCell, toCsv } = require('../service/log.cjs');
const { parsePnputil, storageDevices } = require('../service/drivers/win.cjs');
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
  assert.deepEqual(n, { enabled: true, days: [2], start: '09:00', end: '7:30' });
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

const SAMPLE = `
Instance ID:                USB\\VID_0634&PID_5602\\MSFT302329E48CAE36
Device Description:         USB Attached SCSI (UAS) Mass Storage Device
Class Name:                 SCSIAdapter
Class GUID:                 {4d36e97b-e325-11ce-bfc1-08002be10318}
Status:                     Started
Parent:                     USB\\ROOT_HUB30\\5&22FDA8D0&0&0
Children:                   SCSI\\DISK&VEN_MICRON&PROD_CT1000X6SSD9\\6&1A7624D5&1&000000
Hardware IDs:               USB\\VID_0634&PID_5602&REV_0110
                            USB\\VID_0634&PID_5602
Compatible IDs:             USB\\Class_08&SubClass_06&Prot_62
                            USB\\Class_08&SubClass_06
                            USB\\Class_08

Instance ID:                SCSI\\DISK&VEN_MICRON&PROD_CT1000X6SSD9\\6&1A7624D5&1&000000
Device Description:         Micron CT1000X6SSD9 SCSI Disk Device
Class Name:                 DiskDrive
Status:                     Started
Parent:                     USB\\VID_0634&PID_5602\\MSFT302329E48CAE36
Children:                   SWD\\WPDBUSENUM\\{165a2524-80d8-11ef-8003-b6f2f17019f6}#0000000008100000

Instance ID:                SWD\\WPDBUSENUM\\{165a2524-80d8-11ef-8003-b6f2f17019f6}#0000000008100000
Device Description:         HANISH
Class Name:                 WPD
Status:                     Started
Parent:                     SCSI\\DISK&VEN_MICRON&PROD_CT1000X6SSD9\\6&1A7624D5&1&000000

Instance ID:                USB\\VID_8087&PID_0033\\5&22fda8d0&0&10
Device Description:         Intel(R) Wireless Bluetooth(R)
Class Name:                 Bluetooth
Status:                     Started
Compatible IDs:             USB\\Class_E0&SubClass_01&Prot_01
                            USB\\Class_E0

Instance ID:                USB\\VID_05AC&PID_12A8&MI_00\\6&11C88F2D&1&0000
Device Description:         Apple iPhone
Class Name:                 WPD
Status:                     Stopped
Compatible IDs:             USB\\Class_06&SubClass_01&Prot_01
                            USB\\Class_06

Instance ID:                USB\\VID_0781&PID_5567\\4C530001
Device Description:         USB Mass Storage Device
Class Name:                 USB
Status:                     Disabled
Compatible IDs:             USB\\Class_08&SubClass_06&Prot_50
                            USB\\Class_08
`;

test('pnputil parsing finds storage devices, names them and skips the Bluetooth radio', () => {
  const all = parsePnputil(SAMPLE);
  assert.equal(all.length, 6);
  const devs = storageDevices(all);
  assert.deepEqual(
    devs.map((d) => [d.id, d.name, d.blocked, d.kind]),
    [
      ['USB\\VID_0634&PID_5602\\MSFT302329E48CAE36', 'HANISH (Micron CT1000X6SSD9)', false, 'usb'],
      ['USB\\VID_05AC&PID_12A8&MI_00\\6&11C88F2D&1&0000', 'Apple iPhone', true, 'phone'],
      ['USB\\VID_0781&PID_5567\\4C530001', 'USB storage 0781:5567', true, 'usb'],
    ],
  );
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

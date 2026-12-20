// Tests for the macOS driver with the Swift helper and every system command replaced by fakes.
// Nothing here touches the real computer.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { MacDriver, parseHardwarePorts, parseServiceOrder, parseUsers, portKind } = require('../service/drivers/mac.cjs');

const PORTS = `
Hardware Port: Wi-Fi
Device: en0
Ethernet Address: aa:bb:cc:dd:ee:01

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: aa:bb:cc:dd:ee:02

Hardware Port: USB 10/100/1000 LAN
Device: en7
Ethernet Address: aa:bb:cc:dd:ee:03

VLAN Configurations
===================
`;

const ORDER = `An asterisk (*) denotes that a network service is disabled.
(1) Wi-Fi
(Hardware Port: Wi-Fi, Device: en0)

(2) Thunderbolt Bridge
(Hardware Port: Thunderbolt Bridge, Device: bridge0)

(3) USB 10/100/1000 LAN
(Hardware Port: USB 10/100/1000 LAN, Device: en7)
`;

const USERS = `
_mbsetupuser  248
daemon        1
nobody        -2
root          0
alice         501
bob           502
`;

const STICK_WHOLE = { bsd: 'disk4', id: 'usb:SanDisk:Ultra:ABC123', name: 'SanDisk Ultra Media', whole: true, mountable: false, mounted: false, readOnly: false, volume: false, external: true };
const STICK_VOL = { bsd: 'disk4s1', id: 'usb:SanDisk:Ultra:ABC123', name: 'WORK', whole: false, mountable: true, mounted: false, readOnly: false, volume: true, external: true };

// A stand-in for the Swift helper: records commands and answers like the real one would.
function fakeHelper(state) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.commands = [];
  child.killed = false;
  child.say = (obj) => child.stdout.emit('data', Buffer.from(JSON.stringify(obj) + '\n'));
  child.stdin = {
    on() {},
    end() {},
    write(text) {
      for (const line of String(text).split('\n').filter(Boolean)) {
        const cmd = JSON.parse(line);
        child.commands.push(cmd);
        if (cmd.cmd === 'list') child.say({ event: 'list', disks: state.disks });
        if (cmd.cmd === 'ping') child.say({ event: 'pong' });
        if (cmd.cmd === 'bluetooth') {
          if (typeof cmd.on === 'boolean') state.bluetooth = cmd.on;
          child.say({ event: 'bluetooth', on: state.bluetooth });
        }
      }
      return true;
    },
  };
  child.kill = () => {
    child.killed = true;
    child.emit('exit', null, 'SIGTERM');
  };
  return child;
}

// A stand-in for execFile: scripted replies keyed by the command line, every call recorded.
function fakeExec(replies) {
  const calls = [];
  const exec = async (file, args) => {
    const line = [file, ...args].join(' ');
    calls.push(line);
    for (const [pattern, reply] of replies) {
      if (pattern.test(line)) {
        if (reply instanceof Error) throw reply;
        return typeof reply === 'function' ? reply(line) : reply;
      }
    }
    return '';
  };
  exec.calls = calls;
  return exec;
}

function setup({ disks = [], bluetooth = true, replies = [] } = {}) {
  const state = { disks: disks.map((d) => ({ ...d })), bluetooth };
  const helpers = [];
  const spawn = () => {
    const h = fakeHelper(state);
    helpers.push(h);
    return h;
  };
  const exec = fakeExec([
    [/^networksetup -listallhardwareports$/, PORTS],
    [/^networksetup -listnetworkserviceorder$/, ORDER],
    [/^dscl \. -list \/Users UniqueID$/, USERS],
    ...replies,
  ]);
  const events = [];
  const errors = [];
  const driver = new MacDriver({ spawn, exec, stateFile: null, homeExists: () => true, restartMs: 10, replyTimeout: 200, startTimeout: 200 });
  const handlers = { onDevice: (e) => events.push(e), onError: (e) => errors.push(e) };
  return { driver, helpers, exec, events, errors, state, handlers, get helper() { return helpers[helpers.length - 1]; } };
}

const PLAN_LOCKED = { usb: { block: true, readOnly: false, allow: [] }, wifi: false, lan: false, bluetooth: false, sharing: false };

function settle() {
  return new Promise((r) => setTimeout(r, 5));
}

test('parsers read networksetup and dscl output', () => {
  const ports = parseHardwarePorts(PORTS);
  assert.deepStrictEqual(ports.map((p) => [p.name, p.device, portKind(p.name)]), [
    ['Wi-Fi', 'en0', 'wifi'],
    ['Thunderbolt Bridge', 'bridge0', null],
    ['USB 10/100/1000 LAN', 'en7', 'lan'],
  ]);
  const order = parseServiceOrder(ORDER);
  assert.deepStrictEqual(order.get('en7'), { service: 'USB 10/100/1000 LAN', enabled: true });
  assert.deepStrictEqual(parseServiceOrder('(*2) Ethernet\n(Hardware Port: Ethernet, Device: en5)\n').get('en5'), { service: 'Ethernet', enabled: false });
  // macOS prints a switched-off service with a bare star, no number.
  assert.deepStrictEqual(parseServiceOrder('(*) Ethernet\n(Hardware Port: Ethernet, Device: en5)\n').get('en5'), { service: 'Ethernet', enabled: false });
  assert.deepStrictEqual(parseUsers(USERS), ['alice', 'bob']);
  assert.strictEqual(portKind('Thunderbolt Ethernet'), 'lan');
  assert.strictEqual(portKind('Bluetooth PAN'), null);
});

test('start lists the disks the helper already knows and sends the policy on apply', async () => {
  const t = setup({ disks: [STICK_WHOLE, STICK_VOL] });
  await t.driver.start(t.handlers);
  assert.deepStrictEqual(await t.driver.listDevices(), [{ id: STICK_VOL.id, name: 'WORK (SanDisk Ultra)', blocked: true, kind: 'usb' }]);
  assert.strictEqual(t.events.length, 0, 'disks present at start are not announced as new');

  const plan = { ...PLAN_LOCKED, usb: { block: true, readOnly: false, allow: [{ id: 'usb:Kingston:DT:999', readOnly: true }] } };
  await t.driver.apply(plan, { changed: true });
  const policy = t.helper.commands.find((c) => c.cmd === 'policy');
  assert.deepStrictEqual(policy, { cmd: 'policy', block: true, readOnly: false, allow: [{ id: 'usb:Kingston:DT:999', readOnly: true }] });
  await t.driver.stop();
});

test('a mounted disk that is not allowed is unmounted', async () => {
  const t = setup({ disks: [STICK_WHOLE, { ...STICK_VOL, mounted: true }] });
  await t.driver.start(t.handlers);
  await t.driver.apply(PLAN_LOCKED, { changed: true });
  assert.deepStrictEqual(t.helper.commands.filter((c) => c.cmd === 'unmount'), [{ cmd: 'unmount', id: STICK_VOL.id }]);
  assert.ok(!t.helper.commands.some((c) => c.cmd === 'mount'));
  await t.driver.stop();
});

test('an allowed read-only disk is mounted read-only, but only when the plan changed', async () => {
  const t = setup({ disks: [STICK_WHOLE, STICK_VOL] });
  await t.driver.start(t.handlers);
  const plan = { ...PLAN_LOCKED, usb: { block: true, readOnly: true, allow: [{ id: STICK_VOL.id, readOnly: true }] } };
  await t.driver.apply(plan, { changed: false });
  assert.ok(!t.helper.commands.some((c) => c.cmd === 'mount'), 'no mount while nothing changed');
  await t.driver.apply(plan, { changed: true });
  assert.deepStrictEqual(t.helper.commands.filter((c) => c.cmd === 'mount'), [{ cmd: 'mount', id: STICK_VOL.id, readOnly: true }]);
  assert.ok(!t.helper.commands.some((c) => c.cmd === 'unmount'));
  await t.driver.stop();
});

test('an allowed disk mounted the wrong way is remounted', async () => {
  const t = setup({ disks: [STICK_WHOLE, { ...STICK_VOL, mounted: true, readOnly: false }] });
  await t.driver.start(t.handlers);
  const plan = { ...PLAN_LOCKED, usb: { block: true, readOnly: true, allow: [{ id: STICK_VOL.id, readOnly: true }] } };
  await t.driver.apply(plan, { changed: true });
  assert.deepStrictEqual(t.helper.commands.filter((c) => c.cmd === 'mount'), [{ cmd: 'mount', id: STICK_VOL.id, readOnly: true }]);
  await t.driver.stop();
});

test('Wi-Fi is turned off when blocked and back on only because we turned it off', async () => {
  let power = 'On';
  const t = setup({
    replies: [
      [/^networksetup -getairportpower en0$/, () => `Wi-Fi Power (en0): ${power}`],
      [/^networksetup -setairportpower en0 (on|off)$/, (line) => { power = line.endsWith('off') ? 'Off' : 'On'; return ''; }],
    ],
  });
  await t.driver.start(t.handlers);
  await t.driver.apply({ ...PLAN_LOCKED, wifi: true }, { changed: true });
  assert.ok(t.exec.calls.includes('networksetup -setairportpower en0 off'));
  assert.strictEqual(power, 'Off');
  await t.driver.apply({ ...PLAN_LOCKED, wifi: false }, { changed: true });
  assert.ok(t.exec.calls.includes('networksetup -setairportpower en0 on'));
  assert.strictEqual(power, 'On');
  await t.driver.stop();
});

test('Wi-Fi the user had off stays off when the block is lifted', async () => {
  const t = setup({ replies: [[/^networksetup -getairportpower en0$/, 'Wi-Fi Power (en0): Off']] });
  await t.driver.start(t.handlers);
  await t.driver.apply({ ...PLAN_LOCKED, wifi: true }, { changed: true });
  await t.driver.apply({ ...PLAN_LOCKED, wifi: false }, { changed: true });
  assert.ok(!t.exec.calls.some((c) => c.startsWith('networksetup -setairportpower')), 'never touched');
  await t.driver.stop();
});

test('Ethernet services are disabled and enabled by their service name', async () => {
  let enabled = 'Enabled';
  const t = setup({
    replies: [
      [/^networksetup -getnetworkserviceenabled USB 10\/100\/1000 LAN$/, () => enabled],
      [/^networksetup -setnetworkserviceenabled USB 10\/100\/1000 LAN (on|off)$/, (line) => { enabled = line.endsWith('off') ? 'Disabled' : 'Enabled'; return ''; }],
    ],
  });
  await t.driver.start(t.handlers);
  await t.driver.apply({ ...PLAN_LOCKED, lan: true }, { changed: true });
  assert.ok(t.exec.calls.includes('networksetup -setnetworkserviceenabled USB 10/100/1000 LAN off'));
  assert.ok(!t.exec.calls.some((c) => /setnetworkserviceenabled (Wi-Fi|Thunderbolt Bridge)/.test(c)), 'only Ethernet ports');
  await t.driver.apply({ ...PLAN_LOCKED, lan: false }, { changed: true });
  assert.ok(t.exec.calls.includes('networksetup -setnetworkserviceenabled USB 10/100/1000 LAN on'));
  await t.driver.stop();
});

test('Bluetooth goes through the helper and AirDrop through defaults for every person', async () => {
  // Each person's AirDrop preference, as "defaults" would keep it.
  const prefs = {};
  const t = setup({
    bluetooth: true,
    replies: [
      [/^sudo -u (\S+) defaults read /, (line) => {
        const user = /-u (\S+)/.exec(line)[1];
        if (!(user in prefs)) throw new Error('The domain/default pair does not exist');
        return prefs[user];
      }],
      [/^sudo -u (\S+) defaults write .* -bool (true|false)$/, (line) => { prefs[/-u (\S+)/.exec(line)[1]] = line.endsWith('true') ? '1' : '0'; return ''; }],
    ],
  });
  await t.driver.start(t.handlers);
  await t.driver.apply({ ...PLAN_LOCKED, bluetooth: true, sharing: true }, { changed: true });
  assert.deepStrictEqual(t.helper.commands.filter((c) => c.cmd === 'bluetooth'), [{ cmd: 'bluetooth' }, { cmd: 'bluetooth', on: false }]);
  assert.strictEqual(t.state.bluetooth, false);
  for (const user of ['alice', 'bob']) {
    assert.ok(t.exec.calls.includes(`sudo -u ${user} defaults write com.apple.NetworkBrowser DisableAirDrop -bool true`));
    assert.ok(t.exec.calls.includes(`sudo -u ${user} killall Finder`));
  }
  assert.ok(!t.exec.calls.some((c) => /sudo -u (root|nobody|_mbsetupuser)/.test(c)));
  await t.driver.apply({ ...PLAN_LOCKED, bluetooth: false, sharing: false }, { changed: true });
  assert.strictEqual(t.state.bluetooth, true, 'turned back on because we turned it off');
  assert.ok(t.exec.calls.includes('sudo -u alice defaults write com.apple.NetworkBrowser DisableAirDrop -bool false'));
  await t.driver.stop();
});

test('helper events become arrived and removed device events', async () => {
  const t = setup();
  await t.driver.start(t.handlers);
  await t.driver.apply(PLAN_LOCKED, { changed: true });
  t.helper.say({ event: 'disk', type: 'appeared', ...STICK_WHOLE });
  await settle();
  assert.deepStrictEqual(t.events, [{ type: 'arrived', id: STICK_WHOLE.id, name: 'SanDisk Ultra', blocked: true, kind: 'usb' }]);
  t.helper.say({ event: 'disk', type: 'blocked', ...STICK_VOL });
  await settle();
  assert.deepStrictEqual(t.events[1], { type: 'changed', id: STICK_VOL.id, name: 'WORK (SanDisk Ultra)' });
  assert.deepStrictEqual(await t.driver.listDevices(), [{ id: STICK_VOL.id, name: 'WORK (SanDisk Ultra)', blocked: true, kind: 'usb' }]);

  t.helper.say({ event: 'disk', type: 'disappeared', ...STICK_VOL });
  await settle();
  assert.strictEqual(t.events.length, 2, 'the device stays while one of its disks remains');
  t.helper.say({ event: 'disk', type: 'disappeared', ...STICK_WHOLE });
  await settle();
  assert.deepStrictEqual(t.events[2], { type: 'removed', id: STICK_WHOLE.id, name: 'WORK (SanDisk Ultra)' });
  assert.deepStrictEqual(await t.driver.listDevices(), []);
  await t.driver.stop();
});

test('internal disks and disks mounted while allowed are reported correctly', async () => {
  const t = setup();
  await t.driver.start(t.handlers);
  t.helper.say({ event: 'disk', type: 'appeared', ...STICK_VOL, external: false });
  await settle();
  assert.deepStrictEqual(t.events, []);
  await t.driver.apply({ ...PLAN_LOCKED, usb: { block: false, readOnly: false, allow: [] } }, { changed: true });
  t.helper.say({ event: 'disk', type: 'appeared', ...STICK_VOL, mounted: true });
  await settle();
  assert.deepStrictEqual(t.events, [{ type: 'arrived', id: STICK_VOL.id, name: 'WORK', blocked: false, kind: 'usb' }]);
  await t.driver.stop();
});

test('the helper is started again after it exits, and gets the policy back', async () => {
  const t = setup({ disks: [STICK_WHOLE, STICK_VOL] });
  await t.driver.start(t.handlers);
  await t.driver.apply(PLAN_LOCKED, { changed: true });
  const first = t.helper;
  first.emit('exit', 1, null);
  assert.ok(t.errors.some((e) => /helper exited/.test(e.message)));
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(t.helpers.length, 2, 'spawned again');
  assert.notStrictEqual(t.helper, first);
  assert.deepStrictEqual(t.helper.commands[0], { cmd: 'policy', block: true, readOnly: false, allow: [] });
  assert.deepStrictEqual(t.helper.commands[1], { cmd: 'list' });
  assert.strictEqual((await t.driver.listDevices()).length, 1);
  await t.driver.stop();
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(t.helpers.length, 2, 'no restart after stop');
});

test('apply reports failures as one rejection and still does the other steps', async () => {
  const t = setup({ replies: [[/^networksetup -getairportpower en0$/, new Error('Wi-Fi is broken')]] });
  await t.driver.start(t.handlers);
  await assert.rejects(t.driver.apply({ ...PLAN_LOCKED, wifi: true, bluetooth: true }, { changed: true }), /wifi: en0: Wi-Fi is broken/);
  assert.strictEqual(t.state.bluetooth, false, 'Bluetooth was still handled');
  await t.driver.stop();
});

test('cleanup opens everything we closed and stops the helper', async () => {
  let power = 'On';
  const t = setup({
    disks: [STICK_WHOLE, STICK_VOL],
    replies: [
      [/^networksetup -getairportpower en0$/, () => `Wi-Fi Power (en0): ${power}`],
      [/^networksetup -setairportpower en0 (on|off)$/, (line) => { power = line.endsWith('off') ? 'Off' : 'On'; return ''; }],
      [/defaults read com.apple.NetworkBrowser DisableAirDrop$/, '1'],
    ],
  });
  await t.driver.start(t.handlers);
  await t.driver.apply({ ...PLAN_LOCKED, wifi: true, bluetooth: true, sharing: true }, { changed: true });
  const helper = t.helper;
  helper.commands.length = 0;
  const before = Date.now();
  await t.driver.cleanup();
  assert.ok(Date.now() - before >= 1000, 'waits for the mounts to finish');
  assert.strictEqual(power, 'On');
  assert.strictEqual(t.state.bluetooth, true);
  assert.ok(helper.commands.some((c) => c.cmd === 'policy' && c.block === false));
  assert.ok(helper.commands.some((c) => c.cmd === 'mount' && c.id === STICK_VOL.id && c.readOnly === false));
  assert.ok(t.exec.calls.includes('sudo -u alice defaults write com.apple.NetworkBrowser DisableAirDrop -bool false'));
  assert.ok(helper.killed);
});

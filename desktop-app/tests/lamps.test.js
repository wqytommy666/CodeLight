'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ScanRound, LampWorkers, advertisedAddress, matchLamp } = require('../shared/lamps');
const { normalizeSettings } = require('../shared/settings');
const { MacPairing } = require('../electron/lamp-manager');

const a = 'A0000000-1111-2222-3333-444444444444';
const b = 'B0000000-1111-2222-3333-444444444444';
const c = 'C0000000-1111-2222-3333-444444444444';
const hw = 'FF2406111234';
const manufacturer = 'FF FF FF 24 06 11 12 34 66 FF 03 04 00';
const device = { id: a, hardwareId: hw, port: 48733, name: '桌面灯', enabled: true, sources: ['codex'] };

test('scan starts empty, includes late reports and expires old sightings without injecting saved lamps', () => {
  const scan = new ScanRound();
  assert.deepEqual(scan.list([device]), []);
  scan.observe({ id: b, manufacturer, rssi: -67 }, 23000);
  scan.observe({ id: b, rssi: 127 }, 24000);
  const [row] = scan.list([device], 30000);
  assert.equal(row.hardwareId, hw);
  assert.equal(row.configuredId, a);
  assert.equal(row.rssi, -67);
  assert.equal(row.lastSeen, 24000);
  assert.deepEqual(scan.list([device], 85000), []);
  assert.deepEqual(new ScanRound().list([device]), []);
});

test('only a known full manufacturer layout matches, never a suffix, name or invalid address', () => {
  assert.equal(advertisedAddress(manufacturer), hw);
  for (const invalid of ['', '1234', manufacturer + '01', 'FFFF00000000000066FF030400']) assert.equal(advertisedAddress(invalid), '');
  const scan = new ScanRound();
  scan.observe({ id: a, manufacturer });
  scan.observe({ id: b, manufacturer });
  scan.observe({ id: c, manufacturer: manufacturer.replace('24', '25') });
  assert.deepEqual(scan.list([]).map(d => d.id), [b, c]);
  assert.throws(() => matchLamp([device], { id: a, hardwareId: 'FF2406115678' }), /冲突/);
});

test('UUID case and repeated hardware IDs collapse, opaque IDs retain case and an empty fleet stays empty', () => {
  const devices = normalizeSettings({ devices: [device, { ...device, id: a.toLowerCase() }, { ...device, id: b },
    { id: 'Ab' }, { id: 'ab' }] }).devices;
  assert.deepEqual(devices.map(d => d.id), [a, 'Ab', 'ab']);
  assert.deepEqual(normalizeSettings({ devices: [] }, a).devices, []);
  assert.equal(normalizeSettings({}, a).devices[0].id, a);
});

test('removing the first lamp never renumbers live ports, even when adding another', () => {
  const saved = normalizeSettings({ devices: [{ id: b, port: 48734 }, { id: c, port: 48734 }] });
  assert.deepEqual(saved.devices.map(d => d.port), [48734, 48733]);
});

function harness(answers = ['yes']) {
  const state = { devices: [device], saved: [], commands: [], ready: true, result: 'ok' };
  const workers = new LampWorkers(() => {
    const child = new EventEmitter();
    child.kill = () => { child.killed = true; };
    return child;
  });
  const pairing = new MacPairing({
    workers, devices: () => state.devices, delay: async () => {},
    sync() {
      workers.sync([...state.devices, ...(pairing.active?.preview ? [pairing.active] : [])]);
    },
    command: async verb => {
      state.commands.push(verb);
      if (verb !== 'status') return 'OK';
      return 'OK ble=' + (state.ready ? 'ready' : 'connecting') + ' device_id=' + pairing.active.id + ' identify=' + state.result + ' active=';
    },
    confirm: async () => answers.shift(),
    save(ticket) {
      state.saved.push(ticket);
      state.devices = [...state.devices.filter(d => d.id !== ticket.previousId), { ...ticket, preview: false }];
      return ticket;
    },
  });
  pairing.sync();
  return { state, workers, pairing };
}

test('cancel, timeout, failed writes and loss during confirmation do not persist a trial or restart A', async () => {
  for (const reason of ['cancel', 'timeout', 'write', 'lost', 'wrong-port']) {
    const { state, workers, pairing } = harness(['cancel']);
    const original = workers.live.get(a);
    if (reason === 'timeout') state.ready = false;
    if (reason === 'write') state.result = 'failed';
    if (reason === 'lost') pairing.confirm = async () => { state.ready = false; return 'yes'; };
    if (reason === 'wrong-port') pairing.command = async () => 'OK ble=ready device_id=' + a + ' identify=ok ';
    const attempt = pairing.identify({ id: b }, true);
    if (reason === 'cancel') assert.equal((await attempt).cancelled, true);
    else await assert.rejects(attempt);
    assert.deepEqual(state.saved, []);
    assert.equal(workers.live.size, 1);
    assert.equal(workers.live.get(a), original);
    assert.equal(original.child.killed, undefined);
    assert.equal([...workers.retiring][0].child.killed, true);
  }
});

test('repeat identification then explicit approval adopts the same child and leaves other links intact', async () => {
  const { state, workers, pairing } = harness(['repeat', 'yes']);
  const original = workers.live.get(a);
  const attempt = pairing.identify({ id: b }, true);
  const trial = workers.live.get(b);
  await assert.rejects(pairing.identify({ id: c }, true), /先完成/);
  await attempt;
  assert.equal(state.saved.length, 1);
  assert.equal(state.commands.filter(v => v === 'identify').length, 2);
  assert.equal(state.commands.at(-1), 'adopt');
  assert.equal(workers.live.get(a), original);
  assert.equal(workers.live.get(b), trial);
  assert.equal(workers.retiring.size, 0);
});

test('changed UUID offers restoration only after confirmation, same UUID identifies without creating a record', async () => {
  const { state, workers, pairing } = harness();
  await pairing.identify({ id: a }, true);
  assert.equal(state.saved.length, 0);
  const ticket = await pairing.identify({ id: b, hardwareId: hw }, true);
  assert.equal(ticket.previousId, a);
  assert.notEqual(ticket.port, device.port);
  assert.equal(workers.live.size, 1);
  assert.equal(workers.live.has(b), true);
});

test('closing the picker mid-confirmation invalidates the pending save', async () => {
  const { pairing, state } = harness();
  pairing.confirm = async () => { pairing.cancel(); return 'yes'; };
  await pairing.identify({ id: b }, true);
  assert.deepEqual(state.saved, []);
});

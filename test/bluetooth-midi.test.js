import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BluetoothMidi, MIDI_SERVICE, isBluetoothPort, parseBusctl, withoutCableTwins } from '../bluetooth-midi.js';
import { bluetoothHint, deviceState } from '../frontend/js/bluetooth.js';
import { MIDIRouterWorker } from '../worker-midi.js';

const PATH = '/org/bluez/hci0/dev_AA';
// Properties as `busctl call` prints them.
const print = value => (typeof value === 'boolean' ? `b ${value}` : Array.isArray(value) ? `as ${value.length}${value.map(v => ` "${v}"`).join('')}` : `s "${value}"`);
const values = object => `${Object.keys(object).length} ${Object.entries(object).map(([key, value]) => `"${key}" ${print(value)}`).join(' ')}`;

// A stand-in for BlueZ: one adapter, one instrument, one pair of headphones.
function fake({ adapter = {}, device = {}, fail = {} } = {}) {
    const calls = [];
    const state = { Address: 'AA', Alias: 'Test Synth', Paired: false, Connected: false, UUIDs: [MIDI_SERVICE.toUpperCase()], ...device };
    const call = async args => {
        const method = args.at(-1) === 'GetManagedObjects' ? 'list' : args[0] === 'set-property' ? `set ${args[4]}` : args[4];
        if (method === 'list') {
            return `a{oa{sa{sv}}} 3 "/org/bluez/hci0" 1 "org.bluez.Adapter1" ${values({ Powered: true, PowerState: 'on', ...adapter })} `
                + `"${PATH}" 1 "org.bluez.Device1" ${values(state)} `
                + `"/org/bluez/hci0/dev_BB" 1 "org.bluez.Device1" ${values({ Address: 'BB', Alias: 'Headphones', Name: 'Headphones', Paired: true, Connected: true, UUIDs: [] })}\n`;
        }
        calls.push(method);
        if (fail[method]) throw new Error(fail[method]);
        if (method === 'Pair') state.Paired = true;
        if (method === 'Connect') state.Connected = true;
        return '';
    };
    const searches = [];
    const search = () => { const s = new EventEmitter(); s.kill = () => { calls.push('stop search'); s.emit('exit'); }; searches.push(s); return s; };
    let changes = 0;
    return { calls, searches, changes: () => changes, bluetooth: new BluetoothMidi({ call, search, changed: () => changes++ }) };
}

test('an answer of busctl with bytes, numbers as keys and special characters is read', () => {
    const text = 'a{oa{sa{sv}}} 1 "/dev" 2 "Empty" 0 "Device1" 5 "Alias" s "55\\" Caf\\303\\251" "ManufacturerData" a{qv} 2 76 ay 3 16 5 11 301 ay 0 "UUIDs" as 1 "x" "RSSI" n -70 "Paired" b false\n';
    assert.deepEqual(parseBusctl(text), { '/dev': { Empty: {}, Device1: { Alias: '55" Café', ManufacturerData: { 76: [16, 5, 11], 301: [] }, UUIDs: ['x'], RSSI: -70, Paired: false } } });
    assert.throws(() => parseBusctl('a{sv} 2 "Paired" b true'));
});

test('a device that has a name but no MIDI service yet is told apart, paired headphones are not listed', async () => {
    const { devices } = await fake({ device: { Name: 'Test Synth', UUIDs: [] } }).bluetooth.status();
    assert.deepEqual(devices.map(d => [d.name, d.midi]), [['Test Synth', false]]);
});

test('only MIDI instruments are listed', async () => {
    const { devices, available, blocked } = await fake().bluetooth.status();
    assert.deepEqual(devices.map(d => d.name), ['Test Synth']);
    assert.equal(available, true);
    assert.equal(blocked, false);
});

test('connecting a new instrument ends the search, connects it without pairing and remembers it', async () => {
    const f = fake();
    await f.bluetooth.startScan();
    assert.equal((await f.bluetooth.status()).scanning, true);
    await f.bluetooth.connect('AA');
    assert.deepEqual(f.calls, ['stop search', 'Connect', 'set Trusted']);
    const status = await f.bluetooth.status(['Test Synth:Test Synth Bluetooth 128:0']);
    assert.equal(status.busy, null);
    assert.equal(status.scanning, false);
    assert.equal(status.devices[0].inUse, true);
    assert.ok(f.changes() > 0);
});

test('a paired instrument is not paired again; disconnect and forget reach BlueZ', async () => {
    const f = fake({ device: { Paired: true } });
    await f.bluetooth.connect('AA');
    await f.bluetooth.disconnect('AA');
    await f.bluetooth.forget('AA');
    assert.deepEqual(f.calls, ['Connect', 'set Trusted', 'Disconnect', 'RemoveDevice']);
});

test('a refused pairing is told, and the instrument is free for another try', async () => {
    const f = fake({ fail: { Connect: 'Call failed: le-connection-abort-by-local', Pair: 'Call failed: Authentication Failed' } });
    await f.bluetooth.connect('AA');
    assert.deepEqual(f.calls, ['Connect', 'Pair']);
    const status = await f.bluetooth.status();
    assert.match(status.error, /refused the pairing/);
    assert.equal(status.busy, null);
    await f.bluetooth.connect('ZZ');
    assert.match((await f.bluetooth.status()).error, /out of sight/);
});

test('a search switches Bluetooth on, but a blocked one is left to the user', async () => {
    const off = fake({ adapter: { Powered: false, PowerState: 'off' } });
    await off.bluetooth.startScan();
    assert.deepEqual(off.calls, ['set Powered']);
    assert.equal(off.searches.length, 1);
    off.searches[0].emit('exit');
    assert.equal((await off.bluetooth.status()).scanning, false);
    const blocked = fake({ adapter: { Powered: false, PowerState: 'off-blocked' } });
    await blocked.bluetooth.startScan();
    assert.equal(blocked.searches.length, 0);
    assert.equal((await blocked.bluetooth.status()).blocked, true);
});

test('without BlueZ there is nothing to show', async () => {
    const bluetooth = new BluetoothMidi({ call: async () => { throw new Error('spawn busctl ENOENT'); } });
    assert.equal((await bluetooth.status()).available, false);
    await bluetooth.startScan();
    assert.equal(bluetooth.scan, null);
});

test('an instrument on the cable and on Bluetooth is one instrument: the cable is used', () => {
    const cable = { name: 'Test Synth:Test Synth MIDI 1 24:0', index: 1 };
    const air = { name: 'Test Synth:Test Synth Bluetooth 128:0', index: 2 };
    const other = { name: 'Other:Other Bluetooth 129:0', index: 3 };
    assert.equal(isBluetoothPort(air.name), true);
    assert.equal(isBluetoothPort(cable.name), false);
    assert.deepEqual(withoutCableTwins([cable, air, other]), [cable, other]);
    assert.deepEqual(withoutCableTwins([air, other]), [air, other]);
});

test('the MIDI worker leaves the Bluetooth twin out, and takes it when the cable is gone', () => {
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker._ignoreDevices = ['Midi Through'];
    const device = names => ({ getPortCount: () => names.length, getPortName: i => names[i] });
    const air = 'Test Synth:Test Synth Bluetooth 128:0';
    assert.deepEqual(worker._filterPorts(device(['Test Synth:Test Synth MIDI 1 24:0', air])).map(p => p.index), [0]);
    assert.deepEqual(worker._filterPorts(device(['Midi Through:Midi Through Port-0 14:0', air])).map(p => p.index), [1]);
});

test('the page tells what each instrument is doing', async () => {
    const f = fake({ device: { Paired: true, Connected: true } });
    const waiting = await f.bluetooth.status(['Test Synth:Test Synth MIDI 1 24:0']);
    assert.match(deviceState(waiting.devices[0], null), /cable is used/);
    assert.equal(deviceState({ id: 'AA', known: true }, null), 'Known, not connected');
    assert.equal(deviceState({ id: 'AA' }, 'AA'), 'Working…');
    assert.match(bluetoothHint({ scanning: true, devices: [] }), /Searching/);
});

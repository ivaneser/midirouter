import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BluetoothMidi, MIDI_SERVICE, isBluetoothPort, parseBusctl, withoutCableTwins } from '../bluetooth-midi.js';
import { bluetoothHint, deviceState } from '../frontend/js/bluetooth.js';
import { MIDIRouterWorker } from '../worker-midi.js';

const PATH = '/org/bluez/hci0/dev_AA';
// Properties as `busctl call` prints them.
const print = value => (typeof value === 'boolean' ? `b ${value}` : Array.isArray(value) ? `as ${value.length}${value.map(v => ` "${v}"`).join('')}` : `s "${value}"`);
const values = object => `${Object.keys(object).length} ${Object.entries(object).map(([key, value]) => `"${key}" ${print(value)}`).join(' ')}`;

// A stand-in for BlueZ: one adapter, one instrument, one pair of headphones.
function fake({ adapter = {}, device = {}, known = [], answer = 'connected 247' } = {}) {
    const calls = [];
    const state = { Address: 'AA', Alias: 'Test Synth', AddressType: 'public', Paired: false, Connected: false, UUIDs: [MIDI_SERVICE.toUpperCase()], ...device };
    const call = async args => {
        const method = args.at(-1) === 'GetManagedObjects' ? 'list' : args[0] === 'set-property' ? `set ${args[4]}` : args[4];
        if (method === 'list') {
            return `a{oa{sa{sv}}} 3 "/org/bluez/hci0" 1 "org.bluez.Adapter1" ${values({ Powered: true, PowerState: 'on', ...adapter })} `
                + `"${PATH}" 1 "org.bluez.Device1" ${values(state)} `
                + `"/org/bluez/hci0/dev_BB" 1 "org.bluez.Device1" ${values({ Address: 'BB', Alias: 'Headphones', Name: 'Headphones', Paired: true, Connected: true, UUIDs: [] })}\n`;
        }
        calls.push(method);
        return '';
    };
    const searches = [];
    const search = () => { const s = new EventEmitter(); s.kill = () => { calls.push('stop search'); s.emit('exit'); }; searches.push(s); return s; };
    let changes = 0;
    const saved = [];
    const store = { read: () => structuredClone(known), write: list => saved.push(structuredClone(list)) };
    const programs = [];
    const open = async asked => {
        const program = Object.assign(new EventEmitter(), { asked, stdout: new PassThrough(), say: line => program.stdout.write(`${line}\n`),
            kill: () => { calls.push('end program'); program.emit('exit'); } });
        programs.push(program);
        calls.push('start program');
        if (answer) setImmediate(() => { program.say('connecting'); program.say(answer); });
        return program;
    };
    return { calls, searches, programs, saved, changes: () => changes, bluetooth: new BluetoothMidi({ call, search, open, known: store, changed: () => changes++, connectMs: 300 }) };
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

const turn = () => new Promise(resolve => setTimeout(resolve, 20));

test('connecting a new instrument ends the search, takes it from BlueZ and remembers it', async () => {
    const f = fake();
    await f.bluetooth.startScan();
    assert.equal((await f.bluetooth.status()).scanning, true);
    await f.bluetooth.connect('AA');
    assert.deepEqual(f.calls, ['stop search', 'RemoveDevice', 'start program']);
    assert.deepEqual(f.programs[0].asked, { id: 'AA', type: 'public', name: 'Test Synth' });
    assert.deepEqual(f.saved.at(-1), [{ id: 'AA', type: 'public', name: 'Test Synth', on: true }]);
    const { devices, busy, error } = await f.bluetooth.status(['Test Synth:Test Synth Bluetooth 128:0']);
    assert.equal(busy, null);
    assert.equal(error, null);
    assert.deepEqual([devices[0].known, devices[0].connected, devices[0].inUse], [true, true, true]);
    f.programs[0].say('disconnected');
    await turn();
    const lost = (await f.bluetooth.status()).devices[0];
    assert.deepEqual([lost.connected, lost.looking], [false, true]);
    assert.match(deviceState(lost, null), /Looking/);
    f.programs[0].say('connected 247');
    await turn();
    assert.equal((await f.bluetooth.status()).devices[0].connected, true, 'it came back by itself');
});

test('known instruments are looked for from the start, except after Disconnect; Forget ends it', async () => {
    const f = fake({ known: [{ id: 'AA', type: 'random', name: 'Test Synth', on: true }, { id: 'CC', type: 'public', name: 'Other', on: false }] });
    f.bluetooth.start();
    await turn();
    assert.deepEqual(f.programs.map(p => p.asked.id), ['AA']);
    await f.bluetooth.disconnect('AA');
    assert.equal(f.saved.at(-1)[0].on, false);
    assert.equal((await f.bluetooth.status()).devices.find(d => d.id === 'AA').connected, false);
    await f.bluetooth.connect('CC');   // known, though BlueZ does not see it now
    assert.equal(f.saved.at(-1)[1].on, true);
    await f.bluetooth.forget('CC');
    assert.deepEqual(f.saved.at(-1).map(k => k.id), ['AA']);
    assert.equal(f.calls.filter(c => c === 'end program').length, 2);
});

test('a refused or unanswered connection is told, and a new instrument is not remembered', async () => {
    const f = fake({ answer: 'error it refused the connection' });
    await f.bluetooth.connect('AA');
    const status = await f.bluetooth.status();
    assert.match(status.error, /refused the connection/);
    assert.equal(status.busy, null);
    assert.equal(status.devices[0].known, false);
    assert.deepEqual(f.calls.slice(-1), ['end program']);
    await f.bluetooth.connect('ZZ');
    assert.match((await f.bluetooth.status()).error, /out of sight/);
    const silent = fake({ answer: null });
    await silent.bluetooth.connect('AA');
    assert.match((await silent.bluetooth.status()).error, /did not answer/);
});

const compiler = spawnSync('cc', ['--version']).status === 0;
test('Bluetooth packets: every message has its time stamp and status, whatever comes in one moment', { skip: !compiler && 'no C compiler' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'midirouter-ble-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const program = join(dir, 'codec');
    execFileSync('cc', ['-Wall', '-Werror', '-DCODEC_TEST', '-o', program, join(import.meta.dirname, '..', 'bluetooth', 'ble-midi.c')]);
    const run = (...args) => execFileSync(program, args.map(String), { encoding: 'utf8' }).trim().split('\n');
    // Notes of the same type on several channels, where BlueZ left the time stamp out.
    assert.deepEqual(run('p', 100, 1000, '915144', '933244', '804a00', '834a00', 'f8'), ['87e8915144e8933244e8804a00e8834a00e8f8']);
    // The low time is never 0: 0x80 is taken for a note-off.
    assert.deepEqual(run('p', 100, 1024, '915144'), ['8881915144']);
    // Whatever the size of the packets, unpacking gives back the same MIDI, System Exclusive messages across packets too.
    const messages = ['915144', 'f8', '824a00', '824b00', 'f04310', '7f1c0c011015000102030405060708', '090a0bf7', '933244', 'b01740'];
    for (const cap of [20, 21, 23, 25, 60, 244]) {
        for (const ms of [0, 127, 128, 5000, 8191, 8192]) {
            const packets = run('p', cap, ms, ...messages);
            assert.ok(packets.every(p => p.length / 2 <= cap), `a packet fits in ${cap} bytes`);
            assert.equal(packets.map(p => run('u', p)[0]).join(''), messages.join(''), `${cap} bytes at ${ms} ms`);
        }
    }
    assert.deepEqual(run('u', '878083390084904a40'), ['833900904a40'], 'a low time of 0 from the instrument is a time');
    assert.deepEqual(run('u', '8790904a404b40'), ['904a404b40'], 'running status from the instrument');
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
    const f = fake({ known: [{ id: 'AA', type: 'public', name: 'Test Synth', on: true }] });
    f.bluetooth.start();
    await turn();
    const waiting = await f.bluetooth.status(['Test Synth:Test Synth MIDI 1 24:0']);
    assert.match(deviceState(waiting.devices[0], null), /cable is used/);
    assert.equal(deviceState({ id: 'AA', known: true }, null), 'Known, not connected');
    assert.equal(deviceState({ id: 'AA' }, 'AA'), 'Working…');
    assert.match(bluetoothHint({ scanning: true, devices: [] }), /Searching/);
});

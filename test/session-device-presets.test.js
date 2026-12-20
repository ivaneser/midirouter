import '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIDIRouterWorker } from '../worker-midi.js';
import { DAWEngine } from '../daw.js';

test('sessions save and restore device programs on their channels after port renumbering', t => {
    const directory = mkdtempSync(join(tmpdir(), 'session-presets-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker.daw = new DAWEngine();
    worker._sessionsDir = () => directory;
    worker._listSessions = () => {};
    worker._rememberDeviceProgram('Test synth:Midi 20:0', 7, 42);
    worker._saveSession('test');
    const saved = JSON.parse(readFileSync(join(directory, 'test.json'), 'utf8'));
    assert.deepEqual(saved.devicePresets, [{ target: 'Test synth:Midi 20:0', channel: 7, preset: 43 }]);
    const sent = [];
    worker.outputs = new Map([['Test synth:Midi 40:0', { sendMessage: bytes => sent.push([...bytes]) }]]);
    for (const method of ['_stopAllClipPlayback', '_clearStaleRecordingFeedback', '_refreshPadLeds', '_syncPadClock', '_broadcastState']) worker[method] = () => {};
    worker._loadSession('test');
    assert.deepEqual(sent, [[0xC6, 42]]);
    assert.equal([...worker._devicePrograms.values()][0].target, 'Test synth:Midi 40:0');
    worker._restoreDevicePrograms([{ target: 'Missing', channel: 1, program: 2 }, { target: 'Test synth:Midi 40:0', channel: 17, program: 3 }]);
    assert.equal(sent.length, 1, 'missing devices and invalid channels do not send');
    worker._restoreDevicePrograms(undefined);
    assert.equal(worker._devicePrograms.size, 0, 'old sessions load without preset data');
});

test('instrument control values are saved with the session and re-sent on load', async () => {
    const { MIDIRouterWorker } = await import('../worker-midi.js');
    const w = Object.create(MIDIRouterWorker.prototype);
    const sent = [];
    w.outputs = new Map([['Synth:Synth 20:0', { sendMessage: b => sent.push([...b]) }]]);
    w._rememberDeviceControl('Synth:Synth 20:0', 2, 34, 99);
    const saved = [...w._deviceControls.values()];
    assert.deepEqual(saved, [{ target: 'Synth:Synth 20:0', channel: 2, cc: 34, value: 99 }]);
    w.outputs = new Map([['Synth:Synth 24:0', { sendMessage: b => sent.push([...b]) }]]);
    w._restoreDeviceControls([...saved, { target: 'x', channel: 99, cc: 1, value: 1 }]);
    assert.deepEqual(sent, [[0xB1, 34, 99]]);
    assert.equal(w._deviceControls.size, 1, 'invalid entries are dropped');
});

test('preset names are saved with the session and restored without asking the device', t => {
    const directory = mkdtempSync(join(tmpdir(), 'session-presets-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker.daw = new DAWEngine();
    worker._sessionsDir = () => directory;
    worker._listSessions = () => {};
    const synth = 'Arturia MicroFreak:MicroFreak MIDI 1 20:0';
    worker._rememberDeviceProgram(synth, 3, 300);
    worker._noteDevicePresetName({ target: synth, channel: 3, program: 299, name: 'Wrong' });
    assert.equal([...worker._devicePrograms.values()][0].name, undefined, 'a name for another preset is ignored');
    worker._noteDevicePresetName({ target: synth, channel: 3, program: 300, name: 'Warm Pad' });
    worker._rememberDeviceProgram(synth, 3, 300);
    assert.equal([...worker._devicePrograms.values()][0].name, 'Warm Pad', 'reselecting the same preset keeps its name');
    worker._saveSession('named');
    const saved = JSON.parse(readFileSync(join(directory, 'named.json'), 'utf8'));
    assert.deepEqual(saved.devicePresets, [{ target: synth, channel: 3, preset: 301, presetName: 'Warm Pad' }]);

    const sent = [];
    worker.outputs = new Map([['Arturia MicroFreak:MicroFreak MIDI 1 40:0', { sendMessage: bytes => sent.push([...bytes]) }]]);
    for (const method of ['_stopAllClipPlayback', '_clearStaleRecordingFeedback', '_refreshPadLeds', '_syncPadClock', '_broadcastState']) worker[method] = () => {};
    worker._loadSession('named');
    assert.deepEqual(sent, [[0xB2, 0, 2], [0xC2, 44]], 'only Bank Select and Program Change go out, no SysEx name request');
    assert.equal([...worker._devicePrograms.values()][0].name, 'Warm Pad');
    worker._rememberDeviceProgram('Arturia MicroFreak:MicroFreak MIDI 1 40:0', 3, 301);
    assert.equal([...worker._devicePrograms.values()][0].name, undefined, 'a new preset drops the old name');
});

test('a name request missed while the synth loads the sound is repeated until it answers', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const worker = Object.create(MIDIRouterWorker.prototype);
    const target = 'Blofeld:Blofeld 32:0';
    const sent = [];
    worker.outputs = new Map([[target, { sendMessage: bytes => sent.push([...bytes]) }]]);
    worker._broadcastState = () => {};
    worker._sendPreset(target, 13, 17);
    const requests = () => sent.filter(bytes => bytes[0] === 0xF0).length;
    assert.equal(requests(), 1);
    t.mock.timers.tick(250);
    assert.equal(requests(), 2, 'asked again after the synth had time to load');
    worker._presetNames.pending.delete(Object.keys(Object.fromEntries(worker._presetNames.pending))[0] ?? '');
    for (const key of [...worker._presetNames.pending.keys()]) worker._presetNames.pending.delete(key);
    t.mock.timers.tick(5000);
    assert.equal(requests(), 2, 'no more requests once the name has arrived');
});

test('Blofeld parts, their channels, sounds and controls are saved with the session and restored', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const directory = mkdtempSync(join(tmpdir(), 'session-parts-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const synth = 'Waldorf Blofeld:Blofeld MIDI 1 24:0';
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker.daw = new DAWEngine();
    worker._sessionsDir = () => directory;
    worker._listSessions = () => {};
    worker._deviceChannels = { 'waldorf blofeld#1': 1, 'waldorf blofeld#2': 5, 'waldorf blofeld': 3, 'other synth': 2 };
    worker._rememberDeviceProgram(synth, 1, 12, 'Part one');
    worker._rememberDeviceProgram(synth, 5, 300, 'Part two');       // bank 2, program 44
    worker._rememberDeviceControl(synth, 5, 69, 99);
    worker._saveSession('multi');
    const saved = JSON.parse(readFileSync(join(directory, 'multi.json'), 'utf8'));
    assert.deepEqual(saved.deviceParts, { 'waldorf blofeld#1': 1, 'waldorf blofeld#2': 5 }, 'only parts, not plain channels');

    const sent = [];
    const posted = [];
    worker.outputs = new Map([['Waldorf Blofeld:Blofeld MIDI 1 28:0', { sendMessage: bytes => sent.push([...bytes]) }]]);
    for (const method of ['_stopAllClipPlayback', '_clearStaleRecordingFeedback', '_refreshPadLeds', '_syncPadClock', '_broadcastState']) worker[method] = () => {};
    worker._loadSession('multi');
    assert.deepEqual(sent.filter(bytes => bytes[0] === 0xC0), [[0xC0, 12]], 'part 1 restores its program');
    assert.equal(sent.some(bytes => bytes[0] === 0xC4), false, 'part 2 waits for part 1 to load');
    t.mock.timers.tick(300);
    assert.equal(sent.some(bytes => bytes[0] === 0xB4 && bytes[1] === 69), false, 'knobs wait until the last sound has loaded');
    t.mock.timers.tick(300);
    assert.ok(sent.some(bytes => bytes[0] === 0xC4 && bytes[1] === 44), 'part 2 restores its program on channel 5');
    assert.ok(sent.some(bytes => bytes[0] === 0xB4 && bytes[1] === 69 && bytes[2] === 99), 'part 2 control comes back');
    assert.equal([...worker._devicePrograms.values()].find(p => p.channel === 5).name, 'Part two');
});

test('selecting or reloading a sound drops the remembered knob values of that channel only', () => {
    const worker = Object.create(MIDIRouterWorker.prototype);
    const synth = 'Waldorf Blofeld:Blofeld MIDI 1 24:0';
    worker.outputs = new Map([[synth, { sendMessage() {} }]]);
    worker._rememberDeviceControl(synth, 1, 71, 99);
    worker._rememberDeviceControl(synth, 2, 71, 50);
    worker._rememberDeviceControl(synth, 1, 7, 60);
    worker._sendPreset(synth, 1, 7, 'Name');
    assert.deepEqual([...worker._deviceControls.values()].map(c => [c.channel, c.cc, c.value]), [[2, 71, 50], [1, 7, 60]], "the part's volume is not part of its sound");
    worker._deviceControls.delete([...worker._deviceControls.keys()].at(-1));
    worker._rememberDeviceControl(synth, 2, 72, 10);
    worker._forgetDeviceControls(synth, 2);
    assert.equal(worker._deviceControls.size, 0);
});

test('NRPN values are saved with the session, re-sent after the sounds load and dropped on a new preset', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const directory = mkdtempSync(join(tmpdir(), 'session-nrpn-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker.daw = new DAWEngine();
    worker._sessionsDir = () => directory;
    worker._listSessions = () => {};
    const sent = [];
    worker.outputs = new Map([['PreenFM mk2:PreenFM mk2 MIDI 1 36:0', { sendMessage: bytes => sent.push([...bytes]) }]]);
    worker._rememberDeviceProgram('PreenFM mk2:PreenFM mk2 MIDI 1 36:0', 1, 5);
    worker._sendNrpn('PreenFM mk2:PreenFM mk2 MIDI 1 36:0', 1, 196, 250);
    assert.deepEqual(sent, [[0xB0, 99, 1], [0xB0, 98, 68], [0xB0, 6, 1], [0xB0, 38, 122]]);
    assert.equal(worker._deviceControls, undefined, 'the four CCs of an NRPN are not knob values');
    worker._saveSession('fm');
    const saved = JSON.parse(readFileSync(join(directory, 'fm.json'), 'utf8'));
    assert.deepEqual(saved.deviceNrpns, [{ target: 'PreenFM mk2:PreenFM mk2 MIDI 1 36:0', channel: 1, nrpn: 196, raw: 250 }]);

    sent.length = 0;
    worker.outputs = new Map([['PreenFM mk2:PreenFM mk2 MIDI 1 40:0', { sendMessage: bytes => sent.push([...bytes]) }]]);
    for (const method of ['_stopAllClipPlayback', '_clearStaleRecordingFeedback', '_refreshPadLeds', '_syncPadClock', '_broadcastState']) worker[method] = () => {};
    worker._loadSession('fm');
    assert.ok(sent.every(bytes => (bytes[0] & 0xF0) !== 0xB0 || bytes[1] === 0 || bytes[1] === 32), 'no NRPN before the sound has loaded');
    t.mock.timers.tick(5000);
    assert.deepEqual(sent.slice(-4), [[0xB0, 99, 1], [0xB0, 98, 68], [0xB0, 6, 1], [0xB0, 38, 122]]);
    assert.equal([...worker._deviceNrpns.values()][0].target, 'PreenFM mk2:PreenFM mk2 MIDI 1 40:0');

    worker._restoreDeviceNrpns([{ target: 'PreenFM mk2:PreenFM mk2 MIDI 1 40:0', channel: 1, nrpn: 20000, raw: 1 }]);
    assert.equal(worker._deviceNrpns.size, 0, 'invalid entries are dropped');
    worker._sendNrpn('PreenFM mk2:PreenFM mk2 MIDI 1 40:0', 1, 44, 1);
    worker._forgetDeviceControls('PreenFM mk2:PreenFM mk2 MIDI 1 40:0', 1);
    assert.equal(worker._deviceNrpns.size, 0, 'a new preset forgets the NRPN edits');
});

test('a patch read asks for the dump, collects its NRPNs until the synth is quiet and does not route them on', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const worker = Object.create(MIDIRouterWorker.prototype);
    const sent = [];
    const target = 'PreenFM mk2:PreenFM mk2 MIDI 1 36:0';
    worker.outputs = new Map([[target, { sendMessage: bytes => sent.push([...bytes]) }]]);
    const posted = [];
    const original = MIDIRouterWorker.prototype._finishNrpnRead;
    worker._finishNrpnRead = function (key) {
        const read = this._nrpnReads?.get(key);
        if (read) posted.push({ id: read.id, values: [...read.values] });
        return original.call(this, key);
    };
    worker._startNrpnRead('r1', target, 2);
    assert.deepEqual(sent, [[0xB1, 99, 127], [0xB1, 98, 127], [0xB1, 6, 0], [0xB1, 38, 0]]);
    const dump = [[0xB1, 99, 1], [0xB1, 98, 68], [0xB1, 6, 1], [0xB1, 38, 122], [0xB1, 99, 0], [0xB1, 98, 0], [0xB1, 6, 0], [0xB1, 38, 13]];
    for (const bytes of dump) assert.equal(worker._takeNrpnReadMessage(target, bytes), true);
    assert.equal(worker._takeNrpnReadMessage(target, [0xB0, 99, 1]), false, 'another channel is routed as usual');
    assert.equal(worker._takeNrpnReadMessage(target, [0xB1, 7, 100]), false, 'other CCs are routed as usual');
    assert.equal(posted.length, 0);
    t.mock.timers.tick(400);
    assert.deepEqual(posted, [{ id: 'r1', values: [[196, 250], [0, 13]] }]);
    assert.equal(worker._takeNrpnReadMessage(target, [0xB1, 99, 1]), false, 'nothing is consumed once the read is over');
});

test('NRPN writes go out paced and in order, and a patch read waits behind them', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const worker = Object.create(MIDIRouterWorker.prototype);
    const sent = [];
    const target = 'PreenFM mk2:PreenFM mk2 MIDI 1 36:0';
    worker.outputs = new Map([[target, { sendMessage: bytes => sent.push([...bytes]) }]]);
    for (let n = 0; n < 40; n++) worker._sendNrpn(target, 1, n, n);
    worker._startNrpnRead('r', target, 1);
    assert.equal(sent.length, 4, 'the first write goes out at once, the rest wait');
    t.mock.timers.tick(10);
    assert.equal(sent.length, 17 * 4, 'then a burst every gap');
    t.mock.timers.tick(10);
    assert.equal(sent.length, 33 * 4);
    t.mock.timers.tick(10);
    assert.equal(sent.length, 40 * 4 + 4, 'the rest, then the dump request');
    assert.deepEqual(sent.slice(-4), [[0xB0, 99, 127], [0xB0, 98, 127], [0xB0, 6, 0], [0xB0, 38, 0]]);
    assert.deepEqual(sent.filter(b => b[1] === 98).slice(0, 40).map(b => b[2]), Array.from({ length: 40 }, (_, n) => n), 'in order');
    assert.equal(worker._deviceNrpns.size, 40, 'remembered at once');
    t.mock.timers.tick(10);
    t.mock.timers.tick(10);
    worker._sendNrpn(target, 1, 1, 1);
    assert.equal(sent.length, 40 * 4 + 8, 'an idle queue sends straight away');
    worker._finishNrpnRead([...worker._nrpnReads.keys()][0]);
});

test('a preset another program selects is tracked with its bank, as the same number everywhere', () => {
    const worker = Object.create(MIDIRouterWorker.prototype);
    const synth = 'Blofeld:Blofeld 20:0';
    worker._noteBankSelect(synth, 1, 0, 4);
    assert.equal(worker._presetIndex(synth, 1, 48), 560);
    worker._rememberDeviceProgram(synth, 1, 560);
    worker._bankSelects.clear();
    assert.equal(worker._presetIndex(synth, 1, 49), 561, 'a bare Program Change stays in the bank');
    assert.equal(worker._presetIndex(synth, 2, 49), 49, 'channels are separate');

    const preen = 'PreenFM2:PreenFM2 24:0';
    worker._noteBankSelect(preen, 1, 0, 2);       // bank type, not the bank number
    worker._noteBankSelect(preen, 1, 32, 9);
    assert.equal(worker._presetIndex(preen, 1, 12), 300);
    assert.equal(worker._presetIndex('Craft Synth 2.0', 1, 12), 12);
});

test('a session saved with the 0-based program still loads, and is saved again with the preset from 1', () => {
    const worker = Object.create(MIDIRouterWorker.prototype);
    const sent = [];
    worker.outputs = new Map([['Blofeld:Blofeld MIDI 1 20:0', { sendMessage: bytes => sent.push([...bytes]) }]]);
    worker._restoreDevicePrograms([{ target: 'Blofeld:Blofeld MIDI 1 20:0', channel: 1, program: 394, name: 'Dark Quiet Pad   HS' }]);
    assert.deepEqual(sent, [[0xB0, 0, 3], [0xC0, 10]]);
    assert.deepEqual(worker._exportDevicePresets(),
        [{ target: 'Blofeld:Blofeld MIDI 1 20:0', channel: 1, preset: 395, presetName: 'Dark Quiet Pad' }]);
});

test('a session restores presets above 1024 (the SEQTRAK has 2032)', () => {
    const worker = Object.create(MIDIRouterWorker.prototype), sent = [];
    worker.outputs = new Map([['SEQTRAK:SEQTRAK MIDI 1 40:0', { sendMessage: bytes => sent.push([...bytes]) }]]);
    worker._restoreDevicePrograms([{ target: 'SEQTRAK:SEQTRAK MIDI 1 36:0', channel: 10, preset: 1936 }]);
    assert.deepEqual(sent, [[0xB9, 0, 63], [0xB9, 32, 15], [0xC9, 15]]);
    assert.equal([...worker._devicePrograms.values()][0].program, 1935);
});

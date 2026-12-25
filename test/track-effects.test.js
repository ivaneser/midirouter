import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceSequencers } from '../device-sequencers.js';
import { effectWrite } from '../device-sequencer.js';
import { VirtualSeqtrak } from '../testing/virtual-seqtrak.js';
import { DAWEngine } from '../daw.js';
import { MIDIRouterWorker } from '../worker-midi.js';

function hub() {
    let seq;
    const sounds = [], moved = [];
    const h = new DeviceSequencers({
        daw: new DAWEngine(), folder: '/nonexistent', protocolOf: () => 'patterns-7f1c0c',
        send: (port, bytes) => seq.receive(bytes), link: { replyMs: 30, gapMs: 0 },
        onSound: (port, part) => sounds.push([port, part]), onControl: (...control) => moved.push(control),
    });
    seq = new VirtualSeqtrak(bytes => h.receive('SEQTRAK', bytes));
    return { h, seq, sounds, moved };
}

test('the settings of tracks are read as the values of their controls, with their effects and presets', async () => {
    const { h, seq } = hub();
    seq.mem.set(`49 ${0x22} 0`, [0, 0]);   // track 3: No Effect on A
    seq.receive([0xb2, 91, 33]);
    seq.receive([0xb2, 23, 127]);
    seq.mem.set(`49 ${0x52} 20`, [1, 72]);   // gate 200 %
    const result = await h.run('SEQTRAK', 'track_state', { parts: [1, 3] });
    assert.deepEqual(result.values, { 1: { 0: 130, 128: 1711 }, 3: { 0: 0, 128: 1711 } });
    assert.deepEqual(result.sounds, { 1: 762, 3: 764 });
    const { 7: volume, 91: reverb, 23: mute, 28: gate, 107: fx1, 102: master } = result.controls[3];
    assert.deepEqual({ volume, reverb, mute, gate, fx1, master }, { volume: 100, reverb: 33, mute: 127, gate: 127, fx1: 12, master: undefined });
    const { 102: m1, 105: m2, 110: r1, 113: d1 } = result.controls[1];
    assert.deepEqual([m1, m2, r1, d1], [20, 20, 80, 80], 'the effects of the project belong to channel 1');
    assert.deepEqual((await h.run('SEQTRAK', 'track_state', { parts: [1], keepSounds: true })).sounds, {});
});

test('the decay is that of the kind of sound a track has', async () => {
    const { h, seq } = hub();
    seq.mem.set('49 16 45', [30]); seq.mem.set('49 16 0', [90]);
    assert.equal((await h.run('SEQTRAK', 'track_state', { parts: [1] })).controls[1][75], 30);
    seq.mem.set('1 16 60', [2]);
    assert.equal((await h.run('SEQTRAK', 'track_state', { parts: [1] })).controls[1][75], 90);
});

test('a setting without an answer is left out, an instrument that does not answer at all is an error', async () => {
    const { h, seq } = hub();
    seq.mem.delete('49 16 25');
    const { controls } = await h.run('SEQTRAK', 'track_state', { parts: [1] });
    assert.equal(controls[1][91], undefined);
    assert.equal(controls[1][94], 0);
    seq.replies = false;
    await assert.rejects(h.run('SEQTRAK', 'track_state', { parts: [1] }), /does not answer/);
});

test('mutes and the project are asked for; another request waits for a reading instead of failing', async () => {
    const { h, seq } = hub();
    seq.receive([0xb4, 23, 127]);
    const [quiet, status] = await Promise.all([h.run('SEQTRAK', 'quiet_state', { parts: [4, 5] }), h.run('SEQTRAK', 'status')]);
    assert.deepEqual(quiet, { project: 0, freeSounds: 2048, controls: { 4: { 23: 0 }, 5: { 23: 127 } }, chokes: { 4: false, 5: false }, chokePairs: [[4, 5], [6, 7]] });
    assert.equal(status.project, 1);
});

test('hats 1 and 2, and percs 1 and 2, cut each other off when they are switched to; no other tracks can', async () => {
    const { h, seq } = hub(), group = t => seq.mem.get(`48 ${0x4f + t} 8`)[0], chokes = async () => (await h.run('SEQTRAK', 'quiet_state', { parts: [1, 2, 3, 4, 5, 6, 7, 8] })).chokes;
    assert.deepEqual(await h.run('SEQTRAK', 'track_choke', { part: 5, on: true }), { chokes: { 4: true, 5: true } });
    assert.ok(group(4) && group(4) === group(5));
    assert.deepEqual(await chokes(), { 4: true, 5: true, 6: false, 7: false });
    await h.run('SEQTRAK', 'track_choke', { part: 6, on: true });
    assert.notEqual(group(6), group(4), 'the hats do not cut off the percs');
    await h.run('SEQTRAK', 'track_choke', { part: 4, on: false });
    assert.deepEqual([4, 5].map(group), [0, 0]);
    seq.mem.set(`48 ${0x50 | 6} 8`, [9]);   // made on the instrument: in two different groups
    assert.deepEqual(await chokes(), { 4: false, 5: false, 6: false, 7: false });
    seq.mem.set('1 20 60', [2]);   // hat 2 is a synth track now
    await assert.rejects(h.run('SEQTRAK', 'track_choke', { part: 4, on: true }), /tracks 4 and 5 are of different types/);
    assert.deepEqual([4, 5].map(group), [0, 0]);
    assert.deepEqual(await h.run('SEQTRAK', 'track_choke', { part: 4, on: false }), { chokes: { 4: false, 5: false } });
    await assert.rejects(h.run('SEQTRAK', 'track_choke', { part: 3, on: true }), /track 3 has no choke.*4 and 5, 6 and 7/);
});

test('a setting changed on the instrument is told as the value of its control', () => {
    const { h, sounds, moved } = hub();
    const tell = (...bytes) => h.receive('SEQTRAK', [0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, ...bytes, 0xf7]);
    tell(0x31, 0x17, 0x19, 50);
    tell(0x30, 0x52, 0x29, 0x7d);
    tell(0x31, 0x12, 0x2b, 1);   // not a control
    assert.deepEqual(moved, [['SEQTRAK', 8, 91, 50], ['SEQTRAK', 3, 23, 127]]);
    tell(0x31, 0x23, 0, 1, 2);   // another effect: its amounts are read again
    tell(0x30, 0x41, 0, 1, 1);
    assert.deepEqual(sounds, [['SEQTRAK', 4], ['SEQTRAK', 1]]);
});

test('a Parameter Change that sets an effect type is recognised; other messages are not', () => {
    assert.deepEqual(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x31, 0x34, 0, 13, 47, 0xf7]), { track: 4, sndp: 128, value: 1711 });
    assert.deepEqual(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x31, 0x20, 0, 1, 2, 0xf7]), { track: 0, sndp: 0, value: 130 });
    assert.equal(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x31, 0x20, 1, 1, 2, 0xf7]), null, 'another parameter of insertion A');
    assert.equal(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x30, 0x50, 0x0f, 1, 0xf7]), null);
    assert.equal(effectWrite([0xb0, 107, 64]), null);
});

test('a track that gets another sound on the instrument is reported', () => {
    const { h, sounds } = hub();
    assert.equal(h.receive('SEQTRAK', [0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 1, 0x17, 0x33, 0, 5, 0xf7]), false);
    assert.deepEqual(sounds, [['SEQTRAK', 8]]);
});

test('what was read replaces the remembered values and presets, but not a knob moved meanwhile', () => {
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker._catalog = { forPort: () => ({ presets: { presets: { 100: { name: 'Bell' } } } }), mapFor: () => ({ controls: [] }) };
    worker._rememberDeviceControl('SEQTRAK', 8, 91, 10);
    worker._rememberDeviceControl('SEQTRAK', 9, 91, 10);
    const asked = performance.now() + 1;
    while (performance.now() <= asked);
    worker._rememberDeviceControl('SEQTRAK', 9, 91, 99);
    const controls = { 8: { 91: 50, 94: 7 }, 9: { 91: 50, 94: 7 } };
    worker._deviceStateRead('SEQTRAK', { controls }, asked);
    assert.deepEqual([...worker._deviceControls.values()].map(c => [c.channel, c.cc, c.value]), [[8, 91, 50], [9, 91, 99]], 'values nobody moved are not remembered');
    assert.deepEqual(controls[9], { 94: 7 }, 'the page keeps the newer value too');
    const loaded = { 8: { 91: 48, 94: 7 } };
    worker._deviceStateRead('SEQTRAK', { controls: loaded }, performance.now() + 1, true);
    assert.deepEqual([loaded, [...worker._deviceControls.values()][0].value], [{ 8: { 94: 7 } }, 50], 'what a session has just sent stays as it is in the session');
    worker._deviceStateRead('SEQTRAK', { controls: {}, sounds: { 8: 100 } }, asked);
    assert.deepEqual(worker._exportDevicePresets(), [{ target: 'SEQTRAK', channel: 8, preset: 100, presetName: 'Bell' }]);
    assert.equal(worker._deviceControls.size, 1, 'another sound has knob values of its own');
});

test('what the instrument tells of its settings is shown, but not kept for the session', async () => {
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker._catalog = { mapFor: () => ({ controls: [{ cc: 73 }, { cc: 91 }] }) };
    worker._rememberDeviceControl('SEQTRAK', 1, 91, 10);
    worker._deviceMoved('SEQTRAK', 1, 73, 0);
    worker._deviceMoved('SEQTRAK', 1, 91, 50);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual([...worker._deviceControls.values()].map(c => [c.cc, c.value]), [[91, 50]], 'one set from the DAW keeps up');
});

test('the slider that most effects keep upside down is read as its controller has it', async () => {
    const { h, seq } = hub(), read = async type => {
        seq.mem.set(`49 ${0x21} 0`, [type >> 7, type & 127]);
        for (const [l, v] of [[0x5c, 20], [0x5d, 107], [0x5e, 30]]) seq.mem.set(`1 17 ${l}`, [v]);
        const c = (await h.run('SEQTRAK', 'track_state', { parts: [2] })).controls[2];
        return [c[107], c[108], c[109]];
    };
    assert.deepEqual(await read(912), [20, 20, 30], 'AMP SIMULATOR 2');
    assert.deepEqual(await read(1072), [20, 107, 30], 'UNI COMP DOWN');
    assert.deepEqual(await read(1456), [107, 107, 30], 'BIT CRUSHER: its first one');
    assert.deepEqual(await read(1660), [20, 20, 97], 'BEAT REPEAT: its third one too');
});

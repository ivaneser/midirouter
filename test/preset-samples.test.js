import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpServer } from '../mcp-server.js';
import { DEVICES } from '../testing/devices.js';
import { DeviceCatalog } from '../device-catalog.js';
import { wavOf } from '../audio-record.js';
import { SampleStore, sendToPads, sendAsSound } from '../samples.js';
import { driverFor } from '../sequencer-drivers.js';

const RATE = 44100, SEQTRAK = 'SEQTRAK:SEQTRAK MIDI 1 24:0', BLOFELD = 'Blofeld:Blofeld Port 28:0';
const tone = seconds => Int16Array.from({ length: Math.round(seconds * RATE) }, (_, i) => 8000 * Math.sin(i / 20));

function setup(t, { playing = false, sequencerPlaying = false, soundFails = false, silent = false } = {}) {
    const folder = mkdtempSync(join(tmpdir(), 'preset-samples-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const store = new SampleStore(folder), log = [], asked = [], state = { seconds: 2 };
    const sequencer = async (target, op, args) => {
        asked.push([op, args]);
        if (op === 'status') return { ok: true, playing: sequencerPlaying };
        if (op === 'sound_send') return soundFails ? { ok: false, error: 'no room' } : { ok: true, name: args.name, soundType: args.type, category: args.category, note: args.note };
        return { ok: true, pads: [{ pad: args.pad, name: args.name, start: 0, end: args.pcm.length - 1, loopLength: 0, length: args.pcm.length }], replaced: null };
    };
    const daw = { tracks: [], playing, devicePresets: [{ target: BLOFELD, channel: 1, preset: 5 }], deviceControls: [] };
    const server = createMcpServer({
        catalog: new DeviceCatalog(DEVICES), getOutputs: () => [SEQTRAK, BLOFELD].map(id => ({ id, name: id })), getChannel: () => 1, getParts: () => [], getDawState: () => daw, presetName: () => null,
        samples: store, samplesChanged: () => {}, sequencer, later: (_, fn) => setImmediate(fn), daw: () => {},
        sendMidi: (target, bytes) => log.push(['midi', ...bytes]), noteControl: () => {}, sendPerformance: (_, bytes) => log.push(['note', ...bytes]),
        selectPreset: (_, channel, index) => log.push(['preset', index + 1]), waitPresetName: async () => null,
        sendToPads: (target, what) => sendToPads({ store, sequencer }, target, driverFor('patterns-7f1c0c').sampler, what), sendAsSound: (target, what) => sendAsSound({ store, sequencer }, target, driverFor('patterns-7f1c0c').sounds, what),
        recordSample: async (name, options) => { log.push(['listen']); options.listening(); if (silent) throw new Error('nothing was heard'); return store.save(name, tone(1), options); },
        upstream: { has: () => false, listTools: async () => [], callTool: async (name, args) => {
            asked.push([name, args]);
            if (args.preset === 99) return { isError: true, content: [{ type: 'text', text: 'unknown preset' }] };
            return { content: [{ type: 'text', text: JSON.stringify({ name: 'With/Love', instrument: args.instrument, preset: 1 }) }, { type: 'audio', mimeType: 'audio/wav', data: wavOf(Buffer.from(tone(state.seconds).buffer), RATE, 1).toString('base64') }] };
        } },
    });
    const call = async args => {
        const { result } = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'device_sampler', arguments: args } })).body;
        return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    return { call, store, log, asked, state, daw };
}

test('the recording of a preset goes on a pad, or is kept as an own sample', async t => {
    const { call, store, asked, state } = setup(t);
    const sent = await call({ device: 'SEQTRAK', action: 'preset_sample', source: 'Blofeld', preset: 1, pad: 3 });
    assert.deepEqual([sent.presetName, sent.seconds, sent.to, sent.pads[0].pad, sent.pads[0].name], ['With/Love', 2, 2, 3, 'With/Love']);
    assert.deepEqual(asked[0], ['get_patch_sample', { instrument: 'blofeld', preset: 1 }]);
    assert.deepEqual(store.list(), []);
    state.seconds = 20;   // longer than a pad holds
    const long = await call({ device: 'SEQTRAK', action: 'preset_sample', source: 'blofeld', preset: 'With Love', pad: 1, from: 0.3, name: 'Kept' });
    assert.deepEqual([long.from, long.to, long.kept], [0.3, 16.3, 'Kept']);
    assert.equal((await call({ action: 'preset_sample', source: 'blofeld', preset: 1 })).kept, 'blofeld With Love');
    assert.match(await call({ action: 'preset_sample', source: 'blofeld', preset: 99 }), /no recording of preset "99".*unknown preset/);
    assert.match(await call({ device: 'SEQTRAK', action: 'preset_sample', source: 'blofeld', preset: 1, pad: 8 }), /pad must be 1-7/);
});

test('one note of a preset is recorded, becomes a sound, and the synth gets its preset back', async t => {
    const { call, store, log, asked } = setup(t);
    const made = await call({ device: 'SEQTRAK', action: 'preset_note', source: 'blofeld', preset: 7, note: 48, name: 'Bass', type: 'synth', category: 'bass' });
    assert.deepEqual([made.sample, made.note, made.category, made.synthNow], ['Bass', 48, 'bass', 'preset 5 again']);
    assert.deepEqual(store.list(), [{ name: 'Bass', seconds: 1 }]);
    const at = kind => log.findIndex(e => e[0] === kind);
    assert.deepEqual(log[0], ['preset', 7]);
    assert.deepEqual(log.at(-1)[0] === 'preset' ? log.at(-1) : log.findLast(e => e[0] === 'preset'), ['preset', 5]);
    assert.ok(log.some(e => e[0] === 'midi' && e[2] !== 123), 'the arpeggiator is turned off');
    assert.ok(at('listen') < log.findIndex(e => e[1] === 0x90) && log.some(e => e[1] === 0x80 && e[2] === 48));
    assert.equal(asked.find(a => a[0] === 'sound_send')[1].note, 48);
    assert.match(await call({ action: 'preset_note', source: 'blofeld', name: 'Bass' }), /already/);
});

test('nothing is played when it cannot work, and the preset comes back after a failure', async t => {
    const refused = async (options, args, expected) => {
        const { call, log } = setup(t, options);
        assert.match(await call({ device: 'SEQTRAK', action: 'preset_note', source: 'blofeld', preset: 7, name: 'X', ...args }), expected);
        assert.deepEqual(log, []);
    };
    await refused({ playing: true }, {}, /stop the DAW/);
    await refused({ sequencerPlaying: true }, { type: 'synth' }, /stop the sequencer/);
    await refused({}, { type: 'synth', category: 'kick' }, /category of a synth sound/);
    await refused({}, { source: 'SEQTRAK', preset: 9 }, /part of the project/);
    const silent = setup(t, { silent: true });
    assert.match(await silent.call({ action: 'preset_note', source: 'blofeld', preset: 7 }), /nothing was heard/);
    assert.deepEqual(silent.log.findLast(e => e[0] === 'preset'), ['preset', 5]);
    const full = setup(t, { soundFails: true });
    assert.match(await full.call({ device: 'SEQTRAK', action: 'preset_note', source: 'blofeld', name: 'Pad', type: 'synth' }), /kept as the sample "Pad".*no room/);
    assert.equal(full.store.list().length, 1);
});

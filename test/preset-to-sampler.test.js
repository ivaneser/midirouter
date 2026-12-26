import { catalog } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpServer } from '../mcp-server.js';
import { DAWEngine } from '../daw.js';
import { DeviceSequencers } from '../device-sequencers.js';
import { readDeviceConfig } from '../device-config.js';
import { soundContent } from '../device-sound.js';
import { wavOf } from '../audio-record.js';
import { SampleStore, readWav, sendAsSound, sendToPads } from '../samples.js';
import { DRIVERS, SEQUENCERS, samplerDriverFor } from '../sequencer-drivers.js';
import { audioOf } from '../frontend/js/own-samples.js';
import { phrase } from '../testing/phrase.js';
import { VirtualSeqtrak } from '../testing/virtual-seqtrak.js';

const RATE = 44100, SEQTRAK = 'SEQTRAK:SEQTRAK MIDI 1 24:0', BLOFELD = 'Blofeld:Blofeld Port 28:0', TAPE = 'Tapebox:Tapebox MIDI 1 32:0';
const near = (value, wanted, about = 0.12) => assert.ok(Math.abs(value - wanted) < about, `${value} is not near ${wanted}`);

// Another sampler, with other limits and no sequencer: 16 pads, 4 s, 48000 Hz, one kind of sound without categories, names in capitals.
function tapebox(got) {
    const pads = Array.from({ length: 16 }, (_, i) => ({ pad: i + 1, note: 36 + i, name: '', wave: 0, empty: true, start: 0, end: 0, loopLength: 0 }));
    const limits = { maxSeconds: 4, sampleRate: 48000 };
    return {
        link: () => ({ receive: () => false }),
        sampler: { ...limits, pads: 16, channel: 10, firstNote: 36, status: async () => ({}), read: async (_, which) => (which ?? pads.map((_, i) => i)).map(i => pads[i]),
            send: async (_, pcm) => { got.push(['wave', pcm]); return { wave: got.length, length: pcm.length }; },
            put: async (_, i, { wave, length, name }) => (pads[i] = { ...pads[i], name: name.slice(0, 6), wave, empty: false, end: length - 1, loopLength: length - 1 }) },
        sounds: { ...limits, types: { tape: [] }, nameLength: 6, cleanName: text => text.toUpperCase().replace(/[^A-ZА-Я]/g, '').slice(0, 6),
            problem: ({ name }) => (name.length > 6 ? 'a name has 6 letters' : null), send: async (_, pcm, wanted) => { got.push(['sound', pcm, wanted]); return {}; } },
    };
}
const guide = readFileSync(new URL('../DEVICE-CONFIG.md', import.meta.url), 'utf8');
const tapeFile = () => { const { map, ...file } = JSON.parse(/```json\n([\s\S]*?)```/.exec(guide)[1]); return { ...file, id: 'tapebox', name: 'Tapebox', match: ['tapebox'], map: { ...map, sampler: 'tape-test' } }; };

function setup(t, { outputs = [SEQTRAK, BLOFELD], change = driver => driver } = {}) {
    const folder = mkdtempSync(join(tmpdir(), 'preset-to-sampler-')), got = [], asked = [], synth = new VirtualSeqtrak(), daw = new DAWEngine();
    DRIVERS['tape-test'] = change(tapebox(got));
    if (outputs.includes(TAPE)) catalog.importDevice(JSON.stringify(tapeFile()), { ports: outputs, replace: true });
    t.after(() => { delete DRIVERS['tape-test']; rmSync(folder, { recursive: true, force: true }); });
    const hub = new DeviceSequencers({ daw, folder, protocolOf: port => catalog.mapFor(port)?.sequencer, samplerOf: port => catalog.mapFor(port)?.sampler, samplesOf: port => catalog.mapFor(port)?.samples ?? [],
        send: (_, bytes) => synth.receive(Array.from(bytes)), link: { replyMs: 5, gapMs: 0, settleMs: 0 } });
    synth.reply = bytes => setImmediate(() => hub.receive(SEQTRAK, bytes));
    const sequencer = (target, op, args) => { asked.push([op, args]); return hub.run(target, op, args).then(result => ({ ok: true, ...result }), error => ({ ok: false, error: error.message })); };
    const store = new SampleStore(join(folder, 'samples')), state = { pcm: phrase(), name: 'Bläser Ж and a very long name indeed' };
    const server = createMcpServer({
        catalog, getOutputs: () => outputs.map(id => ({ id, name: id })), getChannel: () => 1, getParts: () => [{ part: 1, channel: 1 }], getDawState: () => ({ tracks: [] }), presetName: () => null, sequencer,
        samples: store, samplesChanged: () => {}, sampleUrl: name => `http://router/samples?name=${name}`,
        sendToPads: (target, what) => sendToPads({ store, sequencer }, target, samplerDriverFor(catalog.mapFor(target))?.sampler, what),
        sendAsSound: (target, what) => sendAsSound({ store, sequencer }, target, samplerDriverFor(catalog.mapFor(target))?.sounds, what),
        upstream: { has: () => false, listTools: async () => [], callTool: async (name, args) => {
            asked.push([name, args]);
            return { content: [{ type: 'text', text: JSON.stringify({ name: state.name, instrument: args.instrument, preset: 1 }) }, { type: 'audio', mimeType: 'audio/wav', data: wavOf(Buffer.from(state.pcm.buffer), RATE, 1).toString('base64') }] };
        } },
    });
    const tool = async (name, args) => {
        const { result } = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body;
        return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    return { call: args => tool('preset_to_sampler', { source: 'blofeld', preset: 1, ...args }), tool, store, asked, state, synth, got, daw, sentAs: op => asked.findLast(a => a[0] === op)[1] };
}

test('note 60 or the whole phrase of a preset goes on a pad, becomes a sound, or is kept', async t => {
    const { call, store, sentAs, state, synth } = setup(t);
    for (const [part, from, length] of [['note', 1.83, 1.5], ['chord', 0, 3.33]]) {
        const onPad = await call({ part, pad: 2 });
        near(onPad.from, from); near(onPad.seconds, length); near(onPad.to - onPad.from, length);
        assert.deepEqual([onPad.device, onPad.part, onPad.end, onPad.start, onPad.rootNote], [SEQTRAK, part, 'natural', part === 'note' ? 'detected' : undefined, 60]);
        assert.equal(onPad.pads[0].pad, 2);
        near(onPad.pads[0].length, length);
        const sound = await call({ part, type: 'synth', category: 'brass' });
        assert.deepEqual([sound.soundType, sound.category, sound.note, sound.name, sound.playNote], ['synth', 'brass', 60, 'Blaser and a very long name', 60]);
        near(sentAs('sound_send').pcm.length / RATE, length);
        assert.match(sound.notes, part === 'note' ? /60 alone/ : /one after another, not together/);
        assert.deepEqual(store.list(), [], 'nothing is left among the own samples');
        const kept = await call({ part, name: `My ${part}` });
        assert.deepEqual([kept.kept, kept.download], [`My ${part}`, `http://router/samples?name=My ${part}`]);
        near(store.list()[0].seconds, length);
        store.remove(kept.kept);
    }
    const drum = await call({ type: 'drum', title: 'Hit', name: 'Both' });
    assert.deepEqual([drum.part, drum.note, drum.category, drum.name, drum.kept, drum.otherCategories[0]], ['note', 60, 'kick', 'Hit', 'Both', 'snare']);
    assert.deepEqual(Array.from(synth.sounds.at(-1).content), Array.from(soundContent({ type: 'drum', category: 'kick', name: 'Hit', note: 60 })), 'the instrument has the sound as it was made before');
    state.pcm = phrase({ seconds: 25, tail: 40 });   // sounds longer than the instrument holds
    const long = await call({ part: 'chord', type: 'synth' });
    assert.deepEqual([long.seconds, long.to], [16, 16]);
    assert.match(long.end, /limit/);
});

test('what cannot be made is refused before anything is asked or sent, and says what can', async t => {
    const { call, asked, store, daw } = setup(t);
    for (const [args, expected] of [
        [{ type: 'synth', pad: 1 }, /pad or type/], [{ part: 'all' }, /part must be note or chord/], [{ category: 'kick' }, /goes with type/], [{ pad: 8 }, /pad must be 1-7/],
        [{ type: 'synth', category: 'kick' }, /category of a synth sound/], [{ type: 'synth', title: 'Ж' }, /Latin/], [{ type: 'pad' }, /takes the types drum \(category: kick, .*synth \(category: bass, /], [{ source: '' }, /source .* needed/],
        [{ device: 'Blofeld', pad: 1 }, /"Blofeld.*no sampler the router knows.*WAV/],
    ]) assert.match(await call(args), expected);
    assert.deepEqual([asked, store.list()], [[], []]);
    daw.playing = true;
    assert.match(await call({ type: 'synth' }), /^Stop the DAW first/);
    assert.match(await call({ pad: 1, name: 'Kept' }), /kept as the sample "Kept", but was not sent: Stop the DAW/);
    assert.match(await call({ name: 'Kept' }), /already/);
    assert.equal((await call({ name: 'Kept', replace: true })).kept, 'Kept');
});

test('another sampler, with its own limits and without a sequencer, takes notes in the same way', async t => {
    const { call, tool, got, state } = setup(t, { outputs: [BLOFELD, TAPE] });
    const { map } = catalog.forPort(TAPE);
    assert.deepEqual([map.sequencer, map.sampler], [undefined, 'tape-test']);
    const devices = await tool('list_devices', {}), shown = (devices.devices ?? devices).find(d => d.name === TAPE);
    assert.deepEqual([shown.sampler, shown.sequencer], [{ pads: 16, channel: 10, firstNote: 36, maxSeconds: 4, sounds: ['tape'] }, undefined]);

    const onPad = await call({ pad: 16 });
    assert.deepEqual([onPad.device, onPad.pads[0].pad, onPad.pads[0].note, onPad.pads[0].name], [TAPE, 16, 51, 'Bläser']);
    near(got[0][1].length, onPad.seconds * 48000, 30);   // the rate of this one
    near(onPad.pads[0].length, onPad.seconds, 0.002);
    // The pitch is still that of note 60: 261.6 Hz.
    const pcm = got[0][1], at = hz => { let re = 0, im = 0; for (let i = 0; i < 24000; i++) { const a = 2 * Math.PI * hz * i / 48000; re += pcm[i + 4000] * Math.cos(a); im += pcm[i + 4000] * Math.sin(a); } return Math.hypot(re, im); };
    assert.ok(at(261.6) > 20 * at(261.6 * 48000 / RATE));

    const sound = await call({ type: 'tape' });
    assert.deepEqual([sound.name, sound.playNote, sound.otherCategories, sound.soundType], ['BLSERЖ', 60, undefined, 'tape']);
    assert.deepEqual([got[1][2].note, got[1][2].category], [60, undefined]);
    assert.doesNotMatch(sound.hint, /list_presets/, 'its sounds cannot be listed');
    assert.match(await call({ type: 'drum' }), /takes the types tape$/);
    assert.match(await call({ pad: 17 }), /pad must be 1-16/);
    assert.match(await call({ type: 'tape', title: 'Too long' }), /6 letters/);
    state.pcm = phrase({ seconds: 25, tail: 40 });
    const long = await call({ pad: 1, part: 'chord' });
    assert.deepEqual([long.seconds, got.at(-1)[1].length], [4, 4 * 48000]);
    // The other tool knows it too.
    const whole = await tool('device_sampler', { device: 'Tapebox', action: 'preset_sample', source: 'blofeld', preset: 1, pad: 2 });
    assert.deepEqual([whole.to, whole.pads[0].length], [4, 4]);
});

test('a sampler with pads only or sounds only says what it can do', async t => {
    const pads = setup(t, { outputs: [TAPE], change: ({ sounds, ...driver }) => driver });
    assert.match(await pads.call({ type: 'tape' }), /takes no sounds: give pad, 1-16/);
    assert.equal((await pads.call({ pad: 3 })).pads[0].pad, 3);
    const sounds = setup(t, { outputs: [TAPE], change: ({ sampler, ...driver }) => driver });
    assert.match(await sounds.call({ pad: 1 }), /has no pads: give type, tape/);
    assert.equal((await sounds.call({ type: 'tape', title: 'KEYS' })).name, 'KEYS');
});

test('without device the only sampler is taken; several must be named; none still gives the file', async t => {
    const both = setup(t, { outputs: [SEQTRAK, BLOFELD, TAPE] });
    const refused = await both.call({ pad: 1 });
    assert.ok(/several samplers/.test(refused) && refused.includes(SEQTRAK) && refused.includes(TAPE) && !refused.includes(BLOFELD), refused);
    assert.deepEqual(both.asked, []);
    assert.equal((await both.call({ device: 'Tapebox', pad: 1 })).device, TAPE);
    assert.equal((await both.call({ device: 'SEQTRAK', pad: 1 })).device, SEQTRAK);
    const none = setup(t, { outputs: [BLOFELD] });
    assert.match(await none.call({ pad: 1 }), /no sampler the router knows is connected.*WAV/);
    const file = await none.call({});
    assert.equal(file.kept, 'blofeld Bläser Ж and a very long name in');
    assert.match(file.hint, /Nothing was sent/);
    assert.ok(!none.asked.some(([op]) => /send/.test(op)));
});

test('a kept note has its root note in the file, and everything that reads the file skips it', async t => {
    const { call, store } = setup(t);
    const { seconds } = await call({ name: 'Root' }), file = store.file('Root'), audio = file.readUInt32LE(40), at = 44 + audio;
    assert.equal(file.readUInt32LE(4), file.length - 8);
    assert.deepEqual([file.toString('latin1', at, at + 4), file.readUInt32LE(at + 4), file.length - at], ['smpl', 36, 44]);
    assert.deepEqual([file.readUInt32LE(at + 16), file.readUInt32LE(at + 20), file.readUInt32LE(at + 36)], [22676, 60, 0], 'nanoseconds of a sample, the note, no loops');
    const pcm = store.read('Root');
    assert.deepEqual([pcm.length * 2, readWav(file).frames, store.list()[0].seconds], [audio, pcm.length, seconds]);
    assert.deepEqual(audioOf(new Uint8Array(file).buffer), pcm, 'the page');
    store.save('Plain', pcm);
    assert.equal(store.file('Plain').length, 44 + audio, 'an unknown note is not written');
});

test('a device file may name the protocol of its sampler', t => {
    setup(t);
    const file = tapeFile(), withMap = map => ({ ...file, map: { ...file.map, ...map } });
    assert.equal(readDeviceConfig(file).map.sampler, 'tape-test');
    assert.ok(readDeviceConfig(withMap({ samples: [{ name: 'a' }] })));
    assert.throws(() => readDeviceConfig(withMap({ sampler: 'tape' })), /sampler must be one of: patterns-7f1c0c, tape-test/);
    assert.ok(!SEQUENCERS.includes('tape-test'));
    assert.throws(() => readDeviceConfig(withMap({ sampler: undefined, sequencer: 'tape-test' })), /sequencer must be one of/);
    assert.equal(samplerDriverFor({ sequencer: 'patterns-7f1c0c' }), DRIVERS['patterns-7f1c0c']);
    assert.equal(samplerDriverFor({ sequencer: 'patterns-7f1c0c', sampler: 'tape-test' }), DRIVERS['tape-test']);
    assert.equal(samplerDriverFor({}), null);
});

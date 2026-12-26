import { DEVICES } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAWEngine } from '../daw.js';
import { DeviceCatalog } from '../device-catalog.js';
import { SequencerError } from '../device-sequencer.js';
import { DeviceSequencers } from '../device-sequencers.js';
import { readDeviceConfig } from '../device-config.js';
import { createMcpServer } from '../mcp-server.js';
import { wavOf } from '../audio-record.js';
import { SampleStore, handleSamplesRequest, readWav, recordSample, sendAsSound, sendToPads } from '../samples.js';
import { RATE, analyze, commonGain, cutPiece, findHits, sliceAudio } from '../frontend/js/sample-slice.js';
import { soundName, moveEnd, slicesWithin } from '../frontend/js/own-samples.js';
import { SOUND_TYPES, soundContent } from '../device-sound.js';
import { driverFor } from '../sequencer-drivers.js';
import { COLUMNS, peaksOf } from '../sample-peaks.js';
import { pcmRange, peaksRange, playPlace } from '../frontend/js/wave-canvas.js';
import { heardOf, otherSamples, movePoint, mutesAfterSolo, samplesByGroup, solo } from '../frontend/js/sampler.js';
import { PadAudio, keptIn } from '../kept-pads.js';
import { MIDIRouterWorker } from '../worker-midi.js';
import { VirtualSeqtrak } from '../testing/virtual-seqtrak.js';

const PORT = 'SEQTRAK:SEQTRAK MIDI 1 40:0';
const catalog = new DeviceCatalog(DEVICES);
const samples = catalog.exportDevice('yamaha_seqtrak').map.samples;
const folderFor = t => { const folder = mkdtempSync(join(tmpdir(), 'sampler-')); t.after(() => rmSync(folder, { recursive: true, force: true })); return folder; };
const tone = (seconds, hz = 440, loud = 8000) => Int16Array.from({ length: Math.round(seconds * RATE) }, (_, i) => loud * Math.sin(2 * Math.PI * hz * i / RATE));
const hitsAt = (times, seconds, loud = () => 20000) => {
    const pcm = new Int16Array(Math.round(seconds * RATE));
    times.forEach((at, n) => { const from = Math.round(at * RATE); for (let i = 0; i < 6000 && from + i < pcm.length; i++) pcm[from + i] = loud(n) * Math.exp(-i / 1200) * Math.sin(i * 0.3 + 1.5); });
    return pcm;
};

function setup(t) {
    const folder = folderFor(t), synth = new VirtualSeqtrak(), daw = new DAWEngine();
    const padAudio = new PadAudio(join(folder, 'pads'));
    const make = () => new DeviceSequencers({ daw, folder, padAudio, wavesOf: () => [[16000, 'gH8=']], protocolOf: () => 'patterns-7f1c0c', samplesOf: () => samples, send: (_, bytes) => synth.receive(Array.from(bytes)), link: { replyMs: 5, gapMs: 0, settleMs: 0 } });
    const sequencers = make();
    synth.reply = bytes => setImmediate(() => sequencers.receive(PORT, bytes));
    return { synth, daw, folder, padAudio, sequencers, run: (op, args = {}) => sequencers.run(PORT, op, args) };
}

test('the pads are read, also when a dump is lost, and get the samples and values they are given', async t => {
    const { synth, run } = setup(t);
    synth.lose = 5;
    const { pads, channel, memoryMb, freeSamples } = await run('sampler_read');
    assert.deepEqual([pads.length, channel, memoryMb, freeSamples], [7, 11, 510, 1648]);
    assert.deepEqual([pads[2].name, pads[2].sample, pads[2].note, pads[2].start, pads[2].length, pads[2].oneShot], ['Sample 21', 21, 62, 0, 16320, false]);

    const { pads: [loaded], replaced } = await run('sampler_load', { pad: 3, sample: 373 });
    assert.deepEqual([loaded.sample, loaded.canUndo, replaced], [373, true, 'Sample 21']);
    const values = { level: 90, pan: -20, pitch: -12, eqLow: 6, start: 1000, end: 9000, loop: true, oneShot: true, muted: true };
    const { pads: [set] } = await run('sampler_set', { pad: 3, values });
    assert.deepEqual(Object.fromEntries(Object.keys(values).map(k => [k, set[k]])), { ...values, start: 992, end: 9007 }, 'points stand on blocks of 16');
    assert.equal(set.length, loaded.length, 'the sample is as long as before');
    // The same values once more change nothing: the instrument would move an end it has already.
    assert.deepEqual((await run('sampler_set', { pad: 3, values })).pads[0], set);
    const { pads: [moved] } = await run('sampler_set', { pad: 3, values: { start: 12000, end: 15000 } });
    assert.deepEqual([moved.start, moved.end], [12000, 15007]);

    assert.equal((await run('sampler_set', { pad: 3, values: { choke: 2 } })).pads[0].choke, 2);
    const { pads: [other] } = await run('sampler_load', { pad: 3, sample: 5 });
    assert.deepEqual([other.sample, other.choke], [5, 2], 'the choke group belongs to the pad, not to its sample');
    assert.deepEqual((await run('sampler_undo', { pad: 3 })).pads.map(p => [p.sample, p.choke]), [[373, 2]]);
    await run('sampler_set', { pad: 3, values: { choke: 0 } });
    await assert.rejects(run('sampler_set', { pad: 3, values: { choke: 128 } }), /choke must be 0 to 127/);
    await assert.rejects(run('sampler_set', { pad: 3, values: { level: 200 } }), /level must be 0 to 127/);
    await assert.rejects(run('sampler_set', { pad: 3, values: { volume: 1 } }), /a pad has no "volume"/);
    await assert.rejects(run('sampler_set', { pad: 8, values: {} }), /the pads are 1-7/);
    await assert.rejects(run('sampler_load', { pad: 1, sample: 393 }), /the samples are 1-392/);
    await run('sampler_load', { pad: 3, sample: 21 });
    const { pads: [back] } = await run('sampler_undo', { pad: 3 });
    assert.deepEqual([back.sample, back.pan, back.muted, back.canUndo], [373, -20, true, false]);
});

test('own audio arrives as it was sent, described so that the instrument can play it', async t => {
    const { synth, daw, run } = setup(t), pcm = tone(0.5001);
    const { pads: [pad], freeSamples } = await run('sampler_send', { pad: 7, name: 'Мой звук', pcm });
    const wave = synth.waves.get(392);
    assert.ok(wave.playable, 'the values without which a SEQTRAK hangs are there');
    assert.deepEqual([wave.rate, wave.length % 64, wave.audio.length], [RATE, 0, wave.length * 2]);
    assert.ok(pcm.every((v, i) => wave.audio.readInt16LE(i * 2) === v));
    assert.deepEqual([pad.name, pad.sample, pad.length, pad.oneShot, pad.canUndo, freeSamples], ['Мой звук', null, wave.length, true, true, 1647]);
    assert.deepEqual(synth.mem.get('1 16 1'), [0], 'content mode is off again');

    // An own sample can be put back too, as long as it is in the instrument.
    await run('sampler_load', { pad: 7, sample: 5 });
    assert.equal((await run('sampler_undo', { pad: 7 })).pads[0].name, 'Мой звук');
    await run('sampler_load', { pad: 7, sample: 5 });
    synth.mem.set('1 16 13', [12, 112]);   // it was switched off
    await assert.rejects(run('sampler_undo', { pad: 7 }), /not in the instrument any more/);
    assert.equal((await run('sampler_read', { pad: 7 })).pads[0].sample, 5);

    synth.refuseContent = true;
    await assert.rejects(run('sampler_send', { pad: 1, name: 'x', pcm }), /refused the sample \(code 7\)/);
    assert.deepEqual(synth.mem.get('1 16 1'), [0]);
    assert.equal((await run('sampler_read', { pad: 1 })).pads[0].sample, 1, 'the pad keeps what it had');
    synth.refuseContent = false;
    await assert.rejects(run('sampler_send', { pad: 1, name: 'x', pcm: new Int16Array(17 * RATE) }), /up to 16 seconds/);
    daw.playing = true;
    await assert.rejects(run('sampler_send', { pad: 1, name: 'x', pcm }), /Stop the DAW/);
});

test('a pad shows what its sample looks like: an own one is read from the instrument, a factory one comes from the file', async t => {
    const { synth, daw, run } = setup(t), pcm = Int16Array.from({ length: 6400 }, (_, i) => (i < 3200 ? 0 : i % 2 ? 16000 : -8000));
    assert.deepEqual(await run('sampler_wave', { pad: 1 }), { pad: 1, wave: { length: 16000, peaks: 'gH8=' } });
    assert.deepEqual(await run('sampler_wave', { pad: 2 }), { pad: 2, wave: null }, 'not in the file');
    assert.equal(synth.gave, undefined, 'a factory sample is not asked for');
    // One the router did not send itself, as after its restart.
    await run('sampler_send', { pad: 3, name: 'Mine', pcm });
    const looks = { pad: 3, wave: { length: 6400, peaks: peaksOf(pcm) } }, sent = await run('sampler_wave', { pad: 3 });
    assert.deepEqual([sent, synth.gave], [looks, undefined], 'what was just sent need not be read');
    const again = new DeviceSequencers({ daw, folder: folderFor(t), protocolOf: () => 'patterns-7f1c0c', samplesOf: () => samples, send: (_, bytes) => synth.receive(Array.from(bytes)), link: { replyMs: 5, gapMs: 0, settleMs: 0 } });
    synth.reply = bytes => setImmediate(() => again.receive(PORT, bytes));
    daw.playing = true;
    await assert.rejects(again.run(PORT, 'sampler_wave', { pad: 3 }), /Stop the DAW/);
    daw.playing = false;
    synth.dropPart = 1;
    await assert.rejects(again.run(PORT, 'sampler_wave', { pad: 3 }), /part missing/);
    assert.deepEqual(synth.mem.get('1 16 1'), [0], 'content mode is off again');
    synth.dropPart = undefined;
    assert.deepEqual(await again.run(PORT, 'sampler_wave', { pad: 3 }), looks);
    assert.deepEqual(await again.run(PORT, 'sampler_wave', { pad: 3 }), looks);
    assert.equal(synth.gave, 2, 'read once');
    assert.deepEqual(synth.mem.get('1 16 1'), [0]);
    // Drawn by the page: silence, then sound twice as high as low.
    const range = peaksRange(looks.wave);
    assert.deepEqual([range(0, 1000), range(4000, 5000).map(v => Math.round(v * 10) / 10)], [[0, 0], [-0.5, 1]]);
    assert.deepEqual(pcmRange(pcm)(0, 3200), [0, 0]);
    assert.equal(Buffer.from(peaksOf(new Int16Array(44100)), 'base64').length, COLUMNS * 2);
});

test('Solo silences the others at once, and gives back what was heard before', async t => {
    const { run } = setup(t), silent = pads => pads.filter(p => p.muted).map(p => p.pad), press = async (pads, number, before) => (await run('sampler_mute', { pads: mutesAfterSolo(pads, number, before) })).pads;
    let { pads } = await run('sampler_mute', { pads: [2, 5] });
    assert.deepEqual([silent(pads), solo(pads)], [[2, 5], null]);
    pads = await press(pads, 3, null);
    assert.deepEqual([silent(pads), solo(pads)], [[1, 2, 4, 5, 6, 7], 3]);
    pads = await press(pads, 6, [2, 5]);
    assert.deepEqual([silent(pads), solo(pads)], [[1, 2, 3, 4, 5, 7], 6], 'another one instead');
    pads = await press(pads, 6, [2, 5]);
    assert.deepEqual([silent(pads), solo(pads)], [[2, 5], null]);
    assert.deepEqual(silent(await press(await press(pads, 1, null), 1, null)), [], 'after the page was loaded again nobody knows: all are heard');
    await assert.rejects(run('sampler_mute', { pads: [8] }), /the pads are 1-7/);
});

test('own audio becomes a sound in the list of the instrument', async t => {
    const { synth, daw, run } = setup(t), pcm = tone(0.3), wanted = { type: 'synth', category: 'pad', name: 'Juno Pad', note: 57 };
    const { pcm: _, ...result } = await run('sound_send', { ...wanted, pcm });
    // No `type` and no `id`: they belong to the message that carries the answer (worker-midi.js, server.js).
    assert.deepEqual(result, { soundType: 'synth', category: 'pad', name: 'Juno Pad', note: 57, sound: 4096, freeSounds: 2047 });
    const [{ content, wave }] = synth.sounds, { audio, root, playable } = synth.waves.get(wave);
    assert.deepEqual([content.length, content[0x6d], content[0x6e], root, playable], [1792, 1, 5, 57, true]);
    assert.equal(content.subarray(8, 24).toString('latin1'), '\0Juno Pa\0d\0\0\0\0\0\0');
    assert.ok(pcm.every((v, i) => audio.readInt16LE(i * 2) === v));
    assert.ok(synth.pads.every((pad, p) => (pad[0x41][3] << 7 | pad[0x41][4]) === p * 10), 'no pad changes');
    assert.deepEqual(synth.mem.get('1 16 1'), [0], 'content mode is off again');
    assert.deepEqual((await run('sampler_read')).soundTypes, SOUND_TYPES);

    synth.refuseContent = true;
    await assert.rejects(run('sound_send', { ...wanted, pcm }), /refused the sample \(code 7\)/);
    synth.refuseContent = false;
    await assert.rejects(run('sound_send', { ...wanted, category: 'kick', pcm }), /category of a synth sound/);
    await assert.rejects(run('sound_send', { ...wanted, name: 'Звук', pcm }), /Latin letters/);
    await assert.rejects(run('sound_send', { ...wanted, note: 128, pcm }), /0 to 127/);
    synth.mem.set('1 16 9', [0, 0]);
    await assert.rejects(run('sound_send', { ...wanted, pcm }), /no room for more sounds/);
    daw.playing = true;
    await assert.rejects(run('sound_send', { ...wanted, pcm }), /Stop the DAW/);
    assert.equal(synth.sounds.length, 1);
    assert.equal(soundName('Юно Pad é №1', 28), 'Pad e 1');
    assert.equal(soundName('Звук', 28), 'Sound');
});

test('the own sounds are read as presets, over several pages and when answers are lost', async t => {
    const { synth, run } = setup(t), add = wanted => synth.sounds.push({ content: soundContent(wanted) });
    assert.deepEqual((await run('own_sounds')).sounds, []);
    add({ type: 'synth', category: 'pad', name: 'ccpage' });
    add({ type: 'drum', category: 'closed hi-hat', name: 'A hat with a long name' });
    synth.lose = 7;
    assert.deepEqual((await run('own_sounds')).sounds, [
        { preset: 4097, name: 'ccpage', type: 'synth', group: 'Pad', range: [856, 1932] },
        { preset: 4098, name: 'A hat with a long name', type: 'drum', group: 'Closed HiHat', range: [1, 855] },
    ]);
    synth.lose = 0;
    for (let i = 0; i < 40; i++) add({ type: 'synth', category: 'pad', name: `Pad ${i}` });
    const { sounds } = await run('own_sounds');
    assert.deepEqual([sounds.length, sounds.at(-1).name, sounds.at(-1).preset], [42, 'Pad 39', 4138]);
    assert.equal((await run('quiet_state', { parts: [1] })).freeSounds, 2048);
    // The groups are those of the factory presets, in the order of the categories.
    const { presets } = catalog.exportDevice('yamaha_seqtrak');
    for (const { range, group } of sounds) assert.ok(Object.entries(presets.presets ?? presets).some(([n, p]) => n >= range[0] && n <= range[1] && p.group === group));
});

test('an own sound is deleted only when it is the one that was meant and no track plays it', async t => {
    const { synth, daw, run } = setup(t);
    for (const name of ['one', 'two', 'three', 'four']) synth.sounds.push({ content: soundContent({ type: 'synth', category: 'pad', name }) });
    const names = async () => (await run('own_sounds')).sounds.map(s => `${s.preset} ${s.name}`);
    assert.deepEqual(await run('sound_delete', { preset: 4098, name: 'two' }), { preset: 4098, name: 'two', freeSounds: 2049 });
    assert.deepEqual(await names(), ['4097 one', '4099 three', '4100 four'], 'the others keep their numbers');
    assert.deepEqual(synth.mem.get('1 16 1'), [0], 'content mode is off again');
    await assert.rejects(run('sound_delete', { preset: 4098, name: 'two' }), /no sound "two"/);
    await assert.rejects(run('sound_delete', { preset: 4097, name: 'three' }), /no sound "three" of its own with the number 4097/);
    await assert.rejects(run('sound_delete', { preset: 5, name: 'Kick' }), /no sound "Kick"/);
    synth.mem.set('1 24 51', [32, 0]);   // Synth 2 plays the first own sound
    await assert.rejects(run('sound_delete', { preset: 4097, name: 'one' }), /Track 9 plays "one"/);
    daw.playing = true;
    await assert.rejects(run('sound_delete', { preset: 4099, name: 'three' }), /Stop the DAW/);
    daw.playing = false;
    synth.refuseContent = true;
    await assert.rejects(run('sound_delete', { preset: 4099, name: 'three' }), /did not delete "three" \(code 7\)/);
    synth.refuseContent = false;
    assert.equal((await names()).length, 3);
    synth.losesToo = 3;
    await assert.rejects(run('sound_delete', { preset: 4099, name: 'three' }), /"four" is not in its place/);
});

test('a sound whose answer is lost is sent once more, but never twice', async t => {
    const { synth, sequencers, run } = setup(t), pcm = tone(0.1), wanted = { type: 'drum', category: 'snare', name: 'S', note: 60 };
    await run('sampler_read');
    const link = [...sequencers.links.values()][0], transfer = link.transfer.bind(link);
    // The answers of the real one are waited for 10 s; here the loss is told at once.
    let lose = 0x0a, after = false;
    link.transfer = async (address, data) => {
        if (address[0] !== lose) return transfer(address, data);
        lose = null;
        if (after) await transfer(address, data);
        throw Object.assign(new SequencerError('lost'), { unanswered: true });
    };
    assert.equal((await run('sound_send', { ...wanted, pcm })).sound, 4096);
    assert.equal(synth.sounds.length, 1);
    lose = 7; after = true;
    await assert.rejects(run('sound_send', { ...wanted, pcm }), /has a new sound, but did not confirm/);
    assert.equal(synth.sounds.length, 2);
});

test('hits are found where they are, and the pieces follow the method', () => {
    const times = [0.25, 0.75, 1.0, 1.5, 1.625], pcm = hitsAt(times, 2.2, n => (n === 2 ? 2500 : 20000));
    const found = findHits(pcm);
    assert.equal(found.length, 5);
    found.forEach((hit, i) => assert.ok(Math.abs(hit.at / RATE - times[i]) < 0.004, `${hit.at / RATE} for ${times[i]}`));
    assert.deepEqual(analyze(pcm).hits.length, 5);
    const strongest = sliceAudio(pcm, { method: 'hits', count: 4 });
    assert.equal(strongest.length, 4);
    assert.ok(strongest[1].to > 1.4 * RATE, 'the quiet hit stays inside the piece before it');
    assert.deepEqual(sliceAudio(pcm, { method: 'equal', count: 4 }).map(s => s.from), [0, 24255, 48510, 72765]);
    const beats = sliceAudio(pcm, { method: 'beats', bpm: 120, beats: 1 });
    assert.ok(beats.every((s, i) => Math.abs(s.from / RATE - 0.25 - i * 0.5) < 0.006));
    assert.deepEqual(sliceAudio(pcm, { method: 'at', at: [[0.5, 0.9], [1, 1.2]] }), [{ from: 22050, to: 39690 }, { from: 44100, to: 52920 }]);
    assert.throws(() => sliceAudio(pcm, { method: 'at', at: [5] }), /at must be 0 to/);
    assert.throws(() => sliceAudio(pcm, { method: 'beats' }), /bpm/);
    assert.deepEqual(findHits(new Int16Array(RATE)), []);
    // Pieces stay as loud to each other as they were, and do not click where they were cut.
    const gain = commonGain(pcm, strongest), [first] = strongest.map(s => cutPiece(pcm, s, { gain }));
    assert.equal(Math.abs(first.at(-1)), 0);
    assert.ok(Math.max(...first.map(Math.abs)) <= 29204);
});

test('the ends of a sample never cross, and only what is between them is cut', () => {
    const pcm = hitsAt([0.25, 0.75, 1.0, 1.5], 2, () => 20000), all = { from: 0, to: pcm.length };
    assert.deepEqual(moveEnd(all, 'from', -50, pcm.length), all);
    assert.deepEqual(moveEnd(all, 'to', pcm.length + 50, pcm.length), all);
    assert.deepEqual(moveEnd({ from: 0, to: 20000 }, 'from', 30000, pcm.length), { from: 20000 - RATE / 50, to: 20000 });
    assert.deepEqual(moveEnd({ from: 10000, to: 20000 }, 'to', 0, pcm.length), { from: 10000, to: 10000 + RATE / 50 });
    const trim = { from: Math.round(0.6 * RATE), to: Math.round(1.3 * RATE) };
    assert.deepEqual(slicesWithin(pcm, trim, { method: 'whole' }), [trim]);
    const hits = slicesWithin(pcm, trim, { method: 'hits', count: 16 });
    assert.equal(hits.length, 2);
    assert.ok(Math.abs(hits[0].from / RATE - 0.75) < 0.004 && hits[1].to <= trim.to);
});

test('WAV files of all kinds become mono, 44100; the store keeps them under their names', async t => {
    const store = new SampleStore(join(folderFor(t), 'samples'));
    assert.deepEqual(store.list(), []);
    const stereo = Int16Array.from({ length: 48000 * 2 }, (_, i) => (i % 2 ? 0 : 16000 * Math.sin(2 * Math.PI * 1000 * (i >> 1) / 48000)));
    const kept = await store.import('Тон 1.wav', wavOf(Buffer.from(stereo.buffer), 48000, 2));
    assert.deepEqual(kept, { name: 'Тон 1', seconds: 1 });
    const pcm = store.read('Тон 1');
    let crossings = 0, worst = 0;
    for (let i = 1; i < pcm.length; i++) if (pcm[i - 1] < 0 && pcm[i] >= 0) crossings++;
    for (let i = 100; i < pcm.length - 100; i++) worst = Math.max(worst, Math.abs(pcm[i] - 8000 * Math.sin(2 * Math.PI * 1000 * i / RATE)));
    assert.ok(Math.abs(crossings - 1000) <= 1 && worst < 80, `${crossings} ${worst}`);
    assert.deepEqual(store.list(), [{ name: 'Тон 1', seconds: 1 }]);
    await assert.rejects(store.import('Тон 1', wavOf(Buffer.alloc(200), RATE, 1)), /already/);
    for (const name of ['../x', '', '.hidden', 'a/b', 'x'.repeat(41), undefined]) assert.throws(() => store.file(name), /needs a name/);
    assert.throws(() => readWav(Buffer.from('ID3 not a wav file at all, but long enough to be looked at')), /not a WAV/);
    const float = Buffer.concat([wavOf(Buffer.alloc(0), RATE, 1), Buffer.from(Float32Array.of(0.5, -0.25).buffer)]);
    float.writeUInt16LE(3, 20); float.writeUInt16LE(32, 34); float.writeUInt32LE(8, 40);
    const read = readWav(float);
    assert.deepEqual([read.frames, read.at(0), read.at(1)], [2, 0.5, -0.25]);
    store.remove('Тон 1');
    assert.throws(() => store.read('Тон 1'), /there is no sample/);
});

test('what the router hears becomes a sample, without the silence around it', async t => {
    const store = new SampleStore(folderFor(t)), capture = Object.assign(new EventEmitter(), { sampleRate: RATE, channels: 2, frameBytes: 4, onDemand: true, snapshot: () => Buffer.alloc(0), ready: async () => ({ state: 'live' }), held: 0, hold() { this.held++; return () => { this.held--; }; } });
    const play = seconds => { const mono = tone(seconds); capture.emit('chunk', Buffer.from(Int16Array.from({ length: mono.length * 2 }, (_, i) => mono[i >> 1]).buffer)); };
    const recording = recordSample(store, capture, 'Take 1', { maxSeconds: 5, quietFor: 0.2 });
    await new Promise(resolve => setTimeout(resolve, 10));
    capture.emit('chunk', Buffer.alloc(RATE)); play(0.5); capture.emit('chunk', Buffer.alloc(RATE * 2));
    const { seconds } = await recording;
    assert.ok(seconds >= 0.5 && seconds < 0.6, String(seconds));
    assert.equal(capture.held, 0);
    await assert.rejects(recordSample(store, capture, 'Take 1'), /already/);
    capture.ready = async () => ({ state: 'error', error: 'no card' });
    await assert.rejects(recordSample(store, capture, 'Take 2'), /no card/);
    assert.equal(capture.held, 0);
});

test('samples over HTTP: list, keep, fetch, delete; not from another page', async t => {
    const store = new SampleStore(folderFor(t));
    let told = 0;
    const server = createServer((req, res) => handleSamplesRequest(req, res, { store, changed: () => told++ }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const at = `http://127.0.0.1:${server.address().port}/samples`, wav = wavOf(Buffer.from(tone(0.1).buffer), RATE, 1);
    const put = (query, options) => fetch(`${at}?${query}`, { method: 'POST', body: wav, ...options });
    assert.equal((await put('name=Kick', { headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.deepEqual(await (await put('name=Kick')).json(), { ok: true, name: 'Kick', seconds: 0.1 });
    assert.equal((await put('name=Kick')).status, 400);
    assert.equal((await put('name=Kick&replace=1')).status, 200);
    assert.deepEqual(await (await fetch(at)).json(), { samples: [{ name: 'Kick', seconds: 0.1 }] });
    assert.deepEqual(Buffer.from(await (await fetch(`${at}?name=Kick`)).arrayBuffer()), wav);
    assert.equal((await fetch(`${at}?name=Kick`, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(`${at}?name=Kick`)).status, 400);
    assert.equal(told, 3);
});

test('an LLM finds, sets, cuts and sends samples', async t => {
    const { synth, run } = setup(t), store = new SampleStore(join(folderFor(t), 'samples')), told = [];
    let own = [];
    const sequencer = (_, op, args) => run(op, args).then(result => ({ ok: true, ...result }), error => ({ ok: false, error: error.message }));
    const chosen = [];
    const server = createMcpServer({
        ownSounds: () => own, deleteOwnSound: (target, what) => sequencer(target, 'sound_delete', what), selectPreset: (_, channel, index) => chosen.push([channel, index]), waitPresetName: async () => null,
        catalog, getOutputs: () => [{ id: PORT, name: PORT }], getChannel: (name, part) => part || 1, getParts: () => [], getDawState: () => ({ tracks: [] }), presetName: () => null, sequencer,
        samples: store, samplesChanged: () => told.push('samples'), padsChanged: (...args) => told.push(args[1]), sendToPads: (target, what) => sendToPads({ store, sequencer }, target, driverFor('patterns-7f1c0c').sampler, what),
        sendAsSound: (target, what) => sendAsSound({ store, sequencer }, target, driverFor('patterns-7f1c0c').sounds, what),
    });
    const call = async (args, name = 'device_sampler') => {
        const { result } = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body;
        return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    const device = 'SEQTRAK';
    assert.equal((await call({ device, action: 'read' })).pads.length, 7);
    const { samples: found } = await call({ device, action: 'find', query: 'shaker' });
    assert.ok(found.length > 3 && found.every(s => /shaker/i.test(`${s.name} ${s.group}`)));
    assert.equal((await call({ device, action: 'load', pad: 2, sample: found[0].sample })).pads[0].sample, found[0].sample);
    const { pads: [half] } = await call({ device, action: 'set', pad: 2, values: { end: 0.1 } });
    assert.ok(Math.abs(half.end - 0.1) < 0.001);
    assert.match(await call({ device, action: 'load', pad: 9, sample: 1 }), /pad must be 1-7/);

    const wav_base64 = wavOf(Buffer.from(hitsAt([0.1, 0.6, 1.1], 1.6).buffer), RATE, 1).toString('base64');
    assert.deepEqual(await call({ action: 'import', name: 'Loop', wav_base64 }), { name: 'Loop', seconds: 1.6 });
    assert.equal((await call({ action: 'analyze', name: 'Loop' })).hits.length, 3);
    assert.equal((await call({ action: 'slice', name: 'Loop', method: 'hits' })).pieces.length, 3);
    assert.match(await call({ device, action: 'slice', name: 'Loop', method: 'hits', pad: 6 }), /3 pieces do not fit/);
    const sent = await call({ device, action: 'slice', name: 'Loop', method: 'hits', pad: 5, values: { oneShot: false } });
    assert.deepEqual(sent.pads.map(p => [p.pad, p.name, p.own, p.oneShot]), [[5, 'Loop 1', true, false], [6, 'Loop 2', true, false], [7, 'Loop 3', true, false]]);
    assert.equal(synth.waves.size, 395);
    const one = await call({ device, action: 'send', name: 'Loop', pad: 1, from: 0.6, to: 0.8, title: 'Hit' });
    assert.deepEqual([one.pads[0].name, Math.round(one.pads[0].length * 100)], ['Hit', 20]);
    const sound = await call({ device, action: 'sound', name: 'Loop', from: 0.6, to: 0.8, type: 'drum', category: 'snare', title: 'Crack' });
    assert.deepEqual([sound.name, sound.soundType, sound.category, sound.note, sound.sound], ['Crack', 'drum', 'snare', 60, 4096]);
    // It is a preset like the others now, on the tracks that play its type.
    own = (await run('own_sounds')).sounds;
    const { presets, total } = await call({ device, query: 'crack', group: 'Snare', limit: 200 }, 'list_presets');
    assert.deepEqual(presets.at(-1), { preset: 4097, name: 'Crack', group: 'Snare', type: 'drum', own: true });
    assert.equal(presets.length, total);
    assert.equal((await call({ device, preset: 'Crack', channel: 2 }, 'select_preset')).preset, 4097);
    assert.equal((await call({ device, preset: 4097, channel: 2 }, 'select_preset')).name, 'Crack');
    assert.deepEqual(chosen, [[2, 4096], [2, 4096]]);
    assert.match(await call({ device, action: 'delete_sound', sound: 'Snap' }), /no own sound "Snap"/);
    assert.deepEqual(await call({ device, action: 'delete_sound', sound: 'Crack' }), { device: PORT, deleted: 'Crack', preset: 4097, freeSounds: 2048 });
    assert.match(await call({ device, preset: 4097, channel: 9 }, 'select_preset'), /does not play drum sounds/);
    assert.match(await call({ device, preset: 4098, channel: 2 }, 'select_preset'), /must be 1-2032 or one of its own/);
    assert.match(await call({ device, action: 'sound', name: 'Loop', type: 'synth', category: 'violin' }), /must be one of: bass/);
    assert.match(await call({ device, action: 'sound', name: 'Loop' }), /type must be drum or synth/);
    assert.match(await call({ device, action: 'send', name: 'Loop', pad: 1, from: 2 }), /inside the sample/);
    assert.deepEqual(await call({ action: 'delete', name: 'Loop' }), { deleted: 'Loop' });
    assert.deepEqual(await call({ action: 'list' }), { samples: [] });
    assert.deepEqual(told, ['sampler_load', 'sampler_set', 'samples', 'samples']);
});

test('the file of an instrument may list its samples; the page groups them and keeps the points apart', () => {
    assert.equal(samples.length, 392);
    const file = catalog.exportDevice('yamaha_seqtrak');
    assert.throws(() => readDeviceConfig({ ...file, map: { ...file.map, samples: [{ group: 'x' }] } }), /samples must be a list/);
    assert.deepEqual(samplesByGroup([{ name: 'a', group: 'G' }, { name: 'b' }, { name: 'c', group: 'G' }]), [['G', [[1, 'a'], [3, 'c']]], ['Samples', [[2, 'b']]]]);
    const pad = { start: 160, end: 1599, length: 3200 };
    assert.deepEqual(movePoint(pad, 'start', 5000), { start: 1584 });
    assert.deepEqual(movePoint(pad, 'end', 0), { end: 175 });
    assert.deepEqual(movePoint(pad, 'end', 9999), { end: 3199 });
});

test('the line over the picture of a sample goes where the sound is', () => {
    const pad = { start: 44100, end: 132299, pitch: 0, fine: 0, loop: false, loopLength: 176399 }, place = (seconds, p) => { const at = playPlace(seconds, heardOf({ ...pad, ...p })); return at === null ? null : Math.round(at); };
    assert.deepEqual([place(0), place(1), place(1.999), place(2)], [44100, 88200, 132256, null], 'from its start to its end');
    assert.equal(place(0.5, { pitch: 12 }), 88200, 'an octave higher it runs twice as fast');
    assert.equal(place(1, { pitch: -12 }), 66150);
    assert.equal(place(2.5, { loop: true }), 66150, 'a loop begins again, never before the start');
    assert.equal(place(2.25, { loop: true, loopLength: 22049 }), 121275, 'or where its loop begins');
});

test('the pads are kept for a session and put back after the project on the instrument was deleted', async t => {
    const { synth, daw, folder, padAudio, sequencers, run } = setup(t), pcm = tone(0.5), values = { level: 90, choke: 1, start: 1600, loop: true };
    const wipe = () => synth.pads.forEach((pad, p) => { synth._factory(p, p * 10); pad[0x41][0x2e] = 100; });
    await run('sampler_send', { pad: 1, name: 'sax 1', pcm, values });
    await run('sampler_send', { pad: 2, name: 'sax 2', pcm: tone(0.4) });
    await run('sampler_load', { pad: 3, sample: 200 });
    const before = (await run('sampler_read')).pads.map(({ canUndo, ...p }) => p), { kept, missing } = await run('sampler_keep', {});
    assert.deepEqual([kept.length, missing, kept[2].sample, kept[0].values.choke, kept[0].name], [7, [], 200, 1, 'sax 1']);
    assert.ok(kept[0].audio && kept[0].audio !== kept[1].audio);
    assert.equal(synth.gave, undefined, 'what the router sent need not be read');
    assert.deepEqual((await run('sampler_keep', { was: kept, look: true })).different, 0);

    // One pad changed on the instrument itself is a change; all of them are another project.
    synth._factory(4, 77);
    assert.equal((await run('sampler_keep', { was: kept })).kept[4].sample, 78);
    synth._factory(4, 40);
    wipe();
    for (const p of [3, 4, 5, 6]) synth._factory(p, 300 + p);
    assert.deepEqual((({ kept, different }) => [kept, different])(await run('sampler_keep', { was: kept })), [null, 7]);
    assert.equal((await run('sampler_keep', { was: kept, force: true })).kept[0].sample, 1);

    daw.playing = true;
    await assert.rejects(run('sampler_restore', { pads: kept }), /Stop the DAW/);
    daw.playing = false;
    const waves = synth.waves.size, back = await run('sampler_restore', { pads: kept });
    assert.deepEqual([back.restored, back.failed, synth.waves.size], [7, [], waves + 2]);
    assert.deepEqual(back.pads.map(({ canUndo, ...p }) => p), before, 'samples and settings are as they were');
    await run('sampler_restore', { pads: kept });
    assert.equal(synth.waves.size, waves + 2, 'what is there is not sent again');

    // Pads changed through the router are the user's own choice, however many.
    for (let pad = 1; pad <= 7; pad++) await run('sampler_load', { pad, sample: 50 + pad });
    assert.equal((await run('sampler_keep', { was: kept })).kept[6].sample, 57);

    // Its audio was deleted: the others come back.
    rmSync(join(folder, 'pads', `${kept[1].audio}.wav`));
    const rest = await run('sampler_restore', { pads: kept });
    assert.deepEqual([rest.restored, rest.failed, rest.pads[1].sample], [6, [{ pad: 2, name: 'sax 2' }], 52]);
    assert.equal(padAudio.read('../../etc/passwd'), null);

    // Not from this router (recorded on the instrument): read from it, but not while the DAW plays.
    const other = new PadAudio(join(folder, 'other'));
    sequencers.padAudio = other;
    daw.playing = true;
    assert.deepEqual((await run('sampler_keep', {})).missing, [1]);
    daw.playing = false;
    const read = await run('sampler_keep', {});
    assert.deepEqual([read.missing, synth.gave > 0], [[], true]);
    assert.deepEqual([...other.read(read.kept[0].audio).subarray(0, pcm.length)], [...pcm]);
});

test('a session file has the samples of the pads; loading it tells when the pads have others', async t => {
    const { synth, daw, folder, sequencers, run } = setup(t), worker = Object.create(MIDIRouterWorker.prototype), told = [];
    Object.assign(worker, { daw, outputs: new Map([[PORT, { sendMessage() {} }]]), _sequencers: sequencers, _sessionsDir: () => folder, _samplerPorts: () => [PORT], _tellKeptPads: news => { if (news?.event) told.push(news); } });
    for (const method of ['_listSessions', '_stopAllClipPlayback', '_clearStaleRecordingFeedback', '_refreshPadLeds', '_syncPadClock', '_broadcastState', '_endScene']) worker[method] = () => {};
    const news = async event => { for (let i = 0; i < 400 && told.at(-1)?.event !== event; i++) await new Promise(r => setTimeout(r, 5)); const last = told.pop(); assert.equal(last?.event, event); return last; };
    const file = name => JSON.parse(readFileSync(join(folder, `${name}.json`), 'utf8'));
    await assert.rejects(worker._keepPadsOf(PORT, { force: true }), /Save the session first/);
    await run('sampler_send', { pad: 1, name: 'sax 1', pcm: tone(0.2) });
    assert.equal(worker._saveSession('jazz').ok, true);
    await news('kept');
    assert.deepEqual([file('jazz').samplerPads[0].device, file('jazz').samplerPads[0].pads[0].name], ['SEQTRAK', 'sax 1']);

    synth.pads.forEach((_, p) => synth._factory(p, 100 + p));   // the project is gone
    worker._saveSession('jazz');
    assert.equal((await news('left')).different, 7);
    assert.equal(file('jazz').samplerPads[0].pads[0].name, 'sax 1', 'a save does not lose them');
    worker._loadSession('jazz');
    assert.equal((await news('loaded')).different, 7);
    await run('sampler_restore', { pads: worker._padsToRestore(PORT) });
    worker._loadSession('jazz');
    assert.equal((await news('loaded')).different, 0);
    // With the whole session the samples go too, but not over what was put on a pad and not saved yet.
    synth.pads.forEach((_, p) => synth._factory(p, 100 + p));
    await run('sampler_load', { pad: 2, sample: 9 });
    assert.deepEqual(await worker._sendKeptPads(PORT), { samples: 6 });
    assert.deepEqual((await run('sampler_read')).pads.slice(0, 3).map(p => p.name), ['sax 1', 'Sample 9', 'Sample 21']);
    daw.playing = true;
    synth._factory(0, 5);
    assert.match((await worker._sendKeptPads(PORT)).samplesError, /Stop the DAW/);
    daw.playing = false;
    worker._setKeptPads([]);
    assert.throws(() => worker._padsToRestore(PORT), /no samples kept/);
    assert.ok(!readdirSync(folder).some(name => name.endsWith('.tmp')) && existsSync(join(folder, 'pads', 'names.json')));
    assert.deepEqual(keptIn([{ device: 'x', pads: [{ pad: 1 }, null, { pad: 2, sample: 3 }] }, 5]), [{ device: 'x', pads: [{ pad: 2, sample: 3 }] }]);
    assert.deepEqual(otherSamples([{ pad: 1, name: 'a', length: 5 }, { pad: 2, sample: 3, name: 'b' }, { pad: 3, empty: true }], [{ pad: 1, name: 'a', length: 5, sample: null }, { pad: 2, sample: 4 }, { pad: 3, sample: 1 }]).map(k => k.pad), [2]);
});

test('a whole session goes to an instrument in song mode: it is left before all writing and entered again at the end', async t => {
    const { synth, daw, sequencers, run } = setup(t), worker = Object.create(MIDIRouterWorker.prototype), seen = [], left = [];
    Object.assign(worker, { daw, _sequencers: sequencers, _broadcastState() {} });
    sequencers.onSongModeLeft = () => left.push(1);
    const receive = synth.receive.bind(synth), inMode = () => synth.mem.get('1 16 23')?.[0];
    synth.receive = bytes => {
        const mode = bytes[0] === 0xf0 && bytes[2] === 0x10 && bytes[6] === 1 && bytes[7] === 0x10 && bytes[8] === 0x17;
        if (bytes[0] === 0xf0 && bytes[2] !== 0x30) seen.push(mode ? (bytes[9] ? 'enter' : 'leave') : inMode() ? 'write in song mode' : 'write');
        receive(bytes);
        if (mode) sequencers.receive(PORT, bytes);   // the instrument tells it, too
    };
    const { kept } = await run('sampler_keep', {});
    await run('sampler_load', { pad: 1, sample: 99 });
    sequencers.padsChanged.clear();
    worker._keptPads = new Map([['SEQTRAK', kept]]);
    daw.setClipNotes(0, 0, [{ note: 60, start: 0, dur: 1, velocity: 100 }], 8);
    daw.setScenes([{ clips: [0] }]);
    synth.mem.set('1 16 23', [2]);
    sequencers.songMode.add(PORT);
    seen.length = 0;
    const send = () => worker._outsideSongMode(PORT, () => worker._runSequencer({ target: PORT, op: 'replace_project', args: { tracks: [0] } }));
    const result = await send();
    assert.deepEqual([result.scenes, result.scenesError, result.samples, result.songModeLeft], [1, undefined, 7, false]);
    assert.deepEqual([seen[0], seen.at(-1), seen.includes('write in song mode'), seen.includes('write')], ['leave', 'enter', false, true]);
    assert.deepEqual([inMode(), sequencers.songMode.has(PORT), left.length], [2, true, 0], 'nobody takes it for the doing of the user');
    assert.equal((await run('sampler_read')).pads[0].sample, kept[0].sample);

    await assert.rejects(worker._outsideSongMode(PORT, async () => { throw new Error('no'); }), /no/);
    assert.equal(inMode(), 2, 'after a failure too');
    synth.mem.set('1 16 32', [1]);
    seen.length = 0;
    await assert.rejects(send(), /running/);
    assert.deepEqual([inMode(), seen], [2, []], 'a song that plays is not stopped');
    synth.mem.set('1 16 32', [0]);
    synth.mem.set('1 16 23', [0]);
    assert.equal((await send()).songModeLeft, undefined);
    assert.equal(inMode(), 0, 'outside song mode it stays outside');
});

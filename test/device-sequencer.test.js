import { DEVICES } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAWEngine } from '../daw.js';
import { DeviceCatalog } from '../device-catalog.js';
import { DeviceSequencers } from '../device-sequencers.js';
import { SequencerLink, eventsOf, notesOf } from '../device-sequencer.js';
import { readDeviceConfig } from '../device-config.js';
import { createMcpServer } from '../mcp-server.js';
import { VirtualSeqtrak } from '../testing/virtual-seqtrak.js';

const PORT = 'SEQTRAK:SEQTRAK MIDI 1 40:0';
const note = (n, start, dur = 0.5, velocity = 90) => ({ note: n, start, dur, velocity });

function setup(t) {
    const folder = mkdtempSync(join(tmpdir(), 'patterns-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const synth = new VirtualSeqtrak(), daw = new DAWEngine();
    const sequencers = new DeviceSequencers({ daw, folder, protocolOf: target => (target === PORT ? 'patterns-7f1c0c' : undefined), send: (target, bytes) => synth.receive(bytes), link: { replyMs: 5, gapMs: 0 } });
    synth.reply = bytes => setImmediate(() => sequencers.receive(PORT, bytes));
    return { synth, daw, sequencers, folder, run: (op, args = {}) => sequencers.run(PORT, op, args) };
}

test('clip notes become events on the grid (drum steps: at their middle), and back', () => {
    const { events } = eventsOf([note(60, 0), note(64, 1.25, 0.25), note(67, 1.27)], 16, false);
    assert.deepEqual(events.map(e => e.tick), [0, 600, 610]);
    events.forEach(e => { e.raw = [0, 0, 0, 0, 0, 0, 0, 0]; });   // as read from the instrument
    assert.deepEqual(notesOf(events).map(n => [n.note, n.start, n.dur]), [[60, 0, 0.5], [64, 1.25, 0.25], [67, 1.271, 0.5]]);
    // A drum track has one note in a step; a note just before the end stays inside the pattern.
    const drum = eventsOf([note(60, 0), note(62, 0.01), note(60, 3.99)], 16, true);
    assert.equal(drum.dropped, 1);
    assert.deepEqual(drum.events.map(e => e.tick), [60, 1919]);
});

test('DAW tracks are written, read back, and from then on the instrument plays them', async t => {
    const { synth, daw, run } = setup(t);
    synth.lose = 7;   // a request now and then gets no answer
    daw.setClipNotes(0, 0, [note(60, 0), note(60, 1), note(60, 2.1)], 1);
    daw.setClipNotes(1, 0, [note(48, 0, 1), note(52, 0, 1), note(55, 0, 1)], 8);
    daw.setClipNotes(1, 1, [note(50, 4, 2)], 8, 2);
    const result = await run('send_tracks', { tracks: [0, 1], tempo: true });
    assert.deepEqual(result.written, [{ track: 1, pattern: 1, steps: 16, notes: 3 }, { track: 8, pattern: 1, steps: 16, notes: 3 }, { track: 8, pattern: 2, steps: 32, notes: 1 }]);
    assert.equal(result.tempo, Math.round(daw.tempo));
    assert.deepEqual(synth.patterns[0][0].map(e => e[0] << 7 | e[1]), [60, 540, 1068]);
    assert.equal(synth.patterns[7][0].length, 3, 'a chord stays a chord');
    assert.equal(synth.selected(7), 0, 'the first pattern is the one that plays');
    const read = await run('read', { track: 8, patterns: [1, 2] });
    assert.deepEqual(read.patterns[1], { pattern: 2, beats: 8, notes: [{ note: 50, velocity: 90, start: 4, dur: 2 }] });

    assert.deepEqual(daw.getState().tracks.slice(0, 3).map(x => x.onDevice), ['current', 'current', null]);
    const other = new DAWEngine();
    other.loadData(JSON.parse(JSON.stringify(daw.toData())));
    assert.equal(other.getState().tracks[1].onDevice, 'current', 'a session remembers it');
    daw.setClipNotes(1, 1, [note(51, 4, 2)], 8, 2);
    assert.equal(daw.getState().tracks[1].onDevice, 'changed');
    daw.setTrackChannel(1, 9);
    assert.equal(daw.getState().tracks[1].onDevice, null);
});

test('what was there is kept first and can be put back, with length, selection and foreign events', async t => {
    const { synth, daw, run, folder } = setup(t);
    synth.patterns[7][0] = [[0, 60, 0, 40, 100, 0, 1, 0], [0, 90, 1, 74, 20, 0, 0, 0]];   // a note and a controller
    synth.patterns[0][0] = [Object.assign([0, 70, 0, 60, 80, 0, 0, 120], { retrigger: 2 })];
    synth._write(0x30, 0x57, 0x16, [0, 12]);
    synth._write(0x30, 0x57, 0x0f, [2]);
    const before = structuredClone(synth.patterns), memory = JSON.stringify([...synth.mem]);
    daw.setClipNotes(0, 0, [note(60, 0)], 1);
    daw.setClipNotes(1, 0, [note(48, 0)], 8);
    const { backup } = await run('send_tracks', { tracks: [0, 1] });
    assert.deepEqual(readdirSync(join(folder, 'SEQTRAK')), [`${backup}.json`]);
    assert.notDeepEqual(synth.patterns[7], before[7]);
    assert.equal((await run('restore')).restored, backup);
    assert.deepEqual(structuredClone(synth.patterns), before);
    assert.equal(synth.patterns[0][0][0].retrigger, 2);
    assert.equal(JSON.stringify([...synth.mem]), memory);
    assert.equal(daw.getState().tracks[0].onDevice, null, 'the router plays the track again');
});

test('a write that reads back wrong is undone and reported', async t => {
    const { synth, daw, run } = setup(t);
    synth.patterns[7][0] = [[0, 60, 0, 40, 1, 0, 1, 0]];
    synth.corrupt = true;
    daw.setClipNotes(0, 0, [note(60, 0)], 8);
    await assert.rejects(run('send_tracks', { tracks: [0] }), /reads back differently.*The old patterns were put back/);
    assert.deepEqual(synth.patterns[7][0], [[0, 60, 0, 40, 1, 0, 1, 0]]);
    assert.equal(daw.getState().tracks[0].onDevice, null);
});

test('nothing is written when it would go wrong', async t => {
    const { synth, daw, run, sequencers } = setup(t);
    daw.setClipNotes(0, 0, [note(60, 0)], 1);
    daw.setClipNotes(1, 0, [note(60, 0)], 1);
    daw.setClipNotes(2, 0, [note(60, 33)], 3);
    daw.setClipNotes(3, 0, [note(60, 0)], 12);
    const fails = async (tracks, why) => assert.rejects(run('send_tracks', { tracks }), why);
    await fails([0, 1], /both play on channel 1/);
    await fails([2], /too long/);
    await fails([3], /tracks 1-11/);
    await fails([4], /no clip with notes/);
    synth.mem.set('1 16 32', [1]);
    await fails([0], /is running: stop it first/);
    synth.mem.set('1 16 32', [0]);
    await assert.rejects(sequencers.run('Blofeld', 'status', {}), /has no sequencer/);
    synth.replies = false;
    await fails([0], /does not answer.*Transmit System Exclusive/);
    assert.equal(synth.writes, 0);
    const first = run('enable_replies');
    await assert.rejects(run('status'), /still busy/);
    assert.deepEqual(await first, { enabled: true });
    assert.equal((await run('status')).project, 1);
});

test('patterns 4-6 are reached, although the instrument hides them in its normal mode', async t => {
    const { synth, run } = setup(t);
    synth.patterns[8][2] = [[0, 60, 0, 40, 100, 0, 1, 0]];
    await run('write', { track: 9, pattern: 5, beats: 4, notes: [{ note: 70, start: 1, dur: 1, velocity: 100 }] });
    assert.equal(synth.patterns[8][4][0][3], 70);
    assert.equal(synth.patterns[8][2][0][3], 40, 'pattern 3 is not overwritten instead');
});

test('a drum track turned into a synth takes chords', async t => {
    const { synth, run } = setup(t);
    synth.mem.set('1 22 60', [2]);
    await run('write', { track: 7, pattern: 1, beats: 4, notes: [60, 64, 67].map(n => ({ note: n, start: 0, dur: 1, velocity: 100 })) });
    assert.equal(synth.patterns[6][0].length, 3);
});

test('only answers to the request are taken from the stream', async () => {
    const link = new SequencerLink(() => {}, { replyMs: 5 });
    assert.equal(link.receive([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 1, 16, 32, 1, 0xf7]), false);
    await assert.rejects(link.read([1, 16, 32]), /does not answer/);
});

test('a device file names a known sequencer; MCP checks what it is given', async () => {
    const catalog = new DeviceCatalog(DEVICES);
    const file = catalog.exportDevice('yamaha_seqtrak');
    assert.equal(file.map.sequencer, 'patterns-7f1c0c');
    assert.throws(() => readDeviceConfig({ ...file, map: { ...file.map, sequencer: 'other' } }), /sequencer must be one of/);
    const asked = [];
    const server = createMcpServer({
        catalog, getOutputs: () => [{ id: PORT, name: PORT }], getChannel: (name, part) => part || 1, getParts: () => [{ part: 8, channel: 8, track: 'Synth 1' }],
        getDawState: () => ({ tracks: [{}, {}] }), presetName: () => null, daw: message => asked.push(message), sequencer: async (...args) => { asked.push(args); return { ok: true, done: 1 }; },
    });
    const call = async args => {
        const { result } = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'device_sequencer', arguments: { device: 'SEQTRAK', ...args } } })).body;
        return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    assert.match(await call({ action: 'write', track: 12, pattern: 1, notes: [] }), /track must be 1-11/);
    assert.match(await call({ action: 'send_tracks', daw_tracks: [5] }), /existing DAW tracks/);
    assert.deepEqual(await call({ device: 'SEQTRAK part 8', action: 'write', pattern: 2, notes: [{ note: 60, start: 4, duration: 1 }] }), { device: PORT, done: 1 });
    assert.deepEqual(asked.pop(), [PORT, 'write', { track: 8, pattern: 2, beats: 8, notes: [{ note: 60, start: 4, dur: 1, velocity: 100 }] }]);
    await call({ action: 'take_back', daw_tracks: [1] });
    assert.deepEqual(asked.pop(), { type: 'daw_track_from_device', trackIdx: 1 });
});

test('a note keeps its chance through the clip, the session file and the signature', async () => {
    const { clipSignature } = await import('../daw.js');
    const daw = new DAWEngine();
    daw.setClipNotes(0, 0, [{ note: 60, start: 0, dur: 0.5, velocity: 90, chance: 40 }, { note: 62, start: 1, dur: 0.5, velocity: 90, chance: 100 }], 1);
    const clip = daw.tracks[0].clips[0];
    assert.deepEqual(clip.notes.map(n => n.chance), [40, undefined], '100 % is the default and is not kept');
    const other = new DAWEngine();
    other.loadData(JSON.parse(JSON.stringify(daw.toData())));
    assert.equal(other.tracks[0].clips[0].notes[0].chance, 40);
    const before = clipSignature(clip);
    clip.notes[0].chance = 50;
    assert.notEqual(clipSignature(clip), before);
});

test('a drum note goes to the instrument with the nearest of its eight chances; other tracks report what they leave out', async t => {
    const { synth, run } = setup(t);
    const notes = [100, 90, 70, 40, 10].map((probability, i) => ({ note: 60, start: i, dur: 0.25, velocity: 100, chance: probability }));
    await run('write', { track: 1, pattern: 1, beats: 8, notes });
    assert.deepEqual(synth.patterns[0][0].map(e => e.level || 0), [0, 1, 2, 5, 7]);
    const read = await run('read', { track: 1 });
    assert.deepEqual(read.patterns[0].notes.map(n => n.chance ?? 100), [100, 88, 75, 38, 13]);
    const synthTrack = await run('write', { track: 8, pattern: 1, beats: 4, notes: [{ note: 60, start: 0, dur: 1, velocity: 100, chance: 50 }] });
    assert.equal(synthTrack.written[0].chanceLeftOut, 1);
});

test('the signature of a clip without chances is what it was before chances existed', async () => {
    const { clipSignature } = await import('../daw.js');
    // Computed with the code of commit ab2c10e for these notes; a saved "played by the instrument" mark compares with it.
    const clip = { length: 4, notes: [{ channel: 1, note: 60, velocity: 90, start: 0, dur: 0.5 }, { channel: 1, note: 64, velocity: 100, start: 1.5, dur: 0.25 }] };
    let hash = (clip.notes.length * 31 + Math.round(clip.length * 100)) | 0;
    for (const n of clip.notes) for (const v of [n.channel, n.note, n.velocity, Math.round(n.start * 1000), Math.round(n.dur * 1000)]) hash = (Math.imul(hash, 31) + (v | 0)) | 0;
    assert.equal(clipSignature(clip), hash >>> 0);
});

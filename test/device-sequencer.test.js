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

test('two hits in one step of a drum track are kept when a step beside it is free', () => {
    const drum = (...starts) => { const { events, dropped } = eventsOf(starts.map(s => note(60, s)), 16, true); return [events.map(e => e.tick), dropped]; };
    assert.deepEqual(drum(1.67, 1.83), [[862, 960], 0], 'the later one goes to the start of the next step');
    assert.deepEqual(drum(1.67, 1.83, 2), [[839, 938, 1020], 0], 'or the earlier one to the end of the step before');
    assert.deepEqual(drum(1.5, 1.67, 1.83, 2), [[780, 862, 1020], 1], 'no room on either side');
    assert.deepEqual(drum(1, 1.01), [[540], 1], 'one hit doubled');
    assert.deepEqual(drum(1.72, 1.76), [[886], 1], 'too far from both edges');
});

test('many requests are on their way at once, fewer after a lost answer, and the answers keep their order', async () => {
    let waiting = 0, most = 0, lose = new Set();
    const link = new SequencerLink(bytes => {
        const address = bytes.slice(6, 9);
        if (lose.delete(address[2])) return;
        most = Math.max(most, ++waiting);
        // The answers come late, and not in the order of the requests.
        setTimeout(() => { waiting--; link.receive([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, ...address, ...(address[2] % 3 ? [address[2]] : []), 0xf7]); }, 1 + address[2] % 4);
    }, { replyMs: 40, gapMs: 0, window: 8 });
    const places = Array.from({ length: 100 }, (_, i) => [0x70, 0x40, i]);
    const right = answers => assert.deepEqual(answers, places.map((_, i) => (i % 3 ? [i] : [])));
    right(await link.readAll(places));
    assert.equal(most, 8);
    lose = new Set([5, 90]);
    right(await link.readAll(places));
    assert.ok(link.window < 8, 'less at once after a lost answer');
    right(await link.readAll(places));
    right(await link.readAll(places));
    assert.equal(link.window, 8, 'and more again when all goes well');
    assert.deepEqual(await link.readAll([]), []);
    const dead = new SequencerLink(() => {}, { replyMs: 2, window: 4 });
    await assert.rejects(dead.readAll(places), /does not answer/);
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

test('a pattern gets the length of its clip, also when a note begins again before it has ended', async t => {
    const { synth, daw, run } = setup(t);
    const steps = (track, pattern) => { const [h, l] = synth.get(`48 ${0x50 | track} ${0x16 + 2 * pattern}`); return h << 7 | l; };
    daw.setClipNotes(0, 0, [note(65, 0, 0.9), note(65, 0.5, 0.9), note(65, 0.5, 0.2), note(69, 0.2, 0.9), note(65, 15, 0.9)], 8);
    daw.setClipNotes(0, 1, [note(65, 0)], 8);
    const { written } = await run('send_tracks', { tracks: [0] });
    assert.deepEqual(written.map(w => [w.steps, w.dropped]), [[64, 1], [16, undefined]]);
    assert.equal(steps(7, 0), 64);
    assert.deepEqual(synth.patterns[7][0].map(e => e[6] << 7 | e[7]), [240, 432, 432, 432]);
    // Changed on the instrument meanwhile: the next export sets it again, though the notes are the same.
    synth._write(0x30, 0x57, 0x16, [0, 32]);
    await run('send_tracks', { tracks: [0] });
    assert.equal(steps(7, 0), 64);
    assert.equal((await run('send_tracks', { tracks: [0] })).written.every(w => w.unchanged), true);
});

test('a shortened pattern is put back with the notes past its end, and one that fails does not stop the others', async t => {
    const { synth, daw, run } = setup(t);
    synth.patterns[7][0] = [[0, 0, 0, 38, 100, 0, 3, 0], [60, 0, 0, 38, 100, 0, 3, 0]];   // ticks 0 and 7680, 64 steps long
    synth._write(0x30, 0x57, 0x16, [0, 64]);
    synth.patterns[8][0] = [[0, 0, 0, 50, 100, 0, 3, 0]];
    const before = structuredClone(synth.patterns), memory = JSON.stringify([...synth.mem]);
    daw.setClipNotes(0, 0, [note(60, 0)], 8);
    daw.setClipNotes(1, 0, [note(60, 0)], 9);
    await run('send_tracks', { tracks: [0, 1] });
    await run('restore');
    assert.deepEqual(synth.patterns, before);
    assert.equal(JSON.stringify([...synth.mem]), memory);
    await run('send_tracks', { tracks: [0, 1] });
    const { patterns: [content] } = await run('read', { track: 9, patterns: [1] });
    assert.equal(content.notes[0].note, 60);
    const write = synth._write.bind(synth);
    synth._write = (h, m, l, d) => { if (h === 0x72 && m >> 4 === 0 && d[3] === 38) return; write(h, m, l, d); };
    await assert.rejects(run('restore'), /reads back differently/);
    assert.deepEqual(synth.patterns[8], before[8], 'track 9 is put back all the same');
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

test('a clip can have its own length in 16th steps, kept through meter, master loop and session file', () => {
    const daw = new DAWEngine();
    daw.setClipNotes(0, 0, [note(60, 0), note(62, 3.5), note(64, 5)], 1);
    assert.equal(daw.tracks[0].clips[0].length, 8);
    assert.equal(daw.setClipSteps(0, 0, 13), true);
    assert.equal(daw.tracks[0].clips[0].length, 3.25);
    for (const bad of [0, 129, 2.5]) assert.equal(daw.setClipSteps(0, 0, bad), false);
    daw.setMetronomeBeatsPerMeasure(3);
    daw.setMasterLoopBars(2);
    assert.equal(daw.tracks[0].clips[0].length, 3.25, 'its own length stays');
    assert.equal(daw.tracks[1].clips[0].length, 6);
    // A piano roll edit keeps it; a write with bars gives whole bars back.
    daw.setClipNotes(0, 0, [note(60, 0)], 1, undefined, 3.25);
    assert.equal(daw.getState().tracks[0].clips[0].steps, 13);
    const other = new DAWEngine();
    other.loadData(JSON.parse(JSON.stringify(daw.toData())));
    assert.deepEqual([other.tracks[0].clips[0].steps, other.tracks[0].clips[0].length], [13, 3.25]);
    daw.setClipNotes(0, 0, [note(60, 0)], 1, 1);
    assert.equal(daw.tracks[0].clips[0].steps, undefined);
    daw.setClipNotes(0, 1, [note(60, 0)], 1, undefined, 0, 5);
    assert.equal(daw.tracks[0].clips[1].length, 1.25);
    assert.equal(daw.setClipSteps(0, 1, null), true);
    assert.equal(daw.tracks[0].clips[1].length, 3);
});

test('a clip of 13 steps becomes a pattern of 13 steps; notes past its end stay out', async t => {
    const { synth, daw, run } = setup(t);
    daw.setClipNotes(1, 0, [note(48, 0), note(50, 3), note(52, 3.5)], 8);
    daw.setClipSteps(1, 0, 13);
    const { written } = await run('send_tracks', { tracks: [1] });
    assert.deepEqual(written, [{ track: 8, pattern: 1, steps: 13, notes: 2, dropped: 1 }]);
    assert.deepEqual(synth.get('48 87 22'), [0, 13]);
    const read = await run('read', { track: 8 });
    assert.equal(read.patterns[0].beats, 3.25);
});

test('a drum track becomes a synth track and back: its patterns are kept first, and the DAW no longer counts on them', async t => {
    const types = [];
    const { synth, daw, sequencers, run } = setup(t);
    sequencers.onPartType = (port, part, value) => types.push([part, value]);
    daw.setClipNotes(0, 0, [note(36, 0, 0.25)], 6);
    await run('send_tracks', { tracks: [0] });
    assert.ok(daw.tracks[0].onDevice);
    assert.deepEqual(await run('part_types', { parts: [6, 7, 8] }), { types: { 6: 1, 7: 1, 8: 2 } });
    const changed = await run('set_part_type', { part: 6, value: 2 });
    assert.equal(changed.value, 2);
    assert.ok(changed.backup);
    assert.equal(synth.get('1 21 60')[0], 2);
    assert.deepEqual(synth.patterns[5][0], []);
    assert.equal(daw.tracks[0].onDevice, null);
    assert.deepEqual(types, [[6, 2]]);
    assert.deepEqual(await run('set_part_type', { part: 6, value: 2 }), { part: 6, value: 2, backup: null });   // nothing to do
    await run('set_part_type', { part: 6, value: 1 });
    assert.equal(synth.get('1 21 60')[0], 1);
    // The copy brings the drum pattern back.
    await run('restore', { backup: changed.backup });
    assert.equal(synth.patterns[5][0].length, 1);
});

test('the instrument refuses a new type while it plays; a change on its panel is heard', async t => {
    const types = [];
    const { synth, sequencers, run } = setup(t);
    sequencers.onPartType = (port, part, value) => types.push([port, part, value]);
    synth.mem.set('1 16 32', [1]);
    await assert.rejects(run('set_part_type', { part: 2, value: 2 }), /running/);
    synth.mem.set('1 16 32', [0]);
    synth.refuseType = 4;   // in mixer or song mode
    await assert.rejects(run('set_part_type', { part: 2, value: 2 }), /mixer or song mode/);
    assert.equal(synth.get('1 17 60')[0], 1);
    sequencers.receive(PORT, [0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 1, 0x13, 0x3c, 2, 0xf7]);
    assert.deepEqual(types, [[PORT, 4, 2]]);
});

test('a track that can change its type offers the presets of its type, in list_devices and select_preset', async () => {
    const { registerDevices, setPartTypes, fixedPart } = await import('../frontend/js/synth-catalog.js');
    const catalog = new DeviceCatalog(DEVICES);
    registerDevices(catalog.devices());
    const file = catalog.exportDevice('yamaha_seqtrak');
    assert.deepEqual(file.parts[0].types.map(t => [t.name, t.value]), [['Drum', 1], ['Synth', 2]]);
    assert.equal(file.parts[7].types, undefined);
    assert.throws(() => readDeviceConfig({ ...file, map: { ...file.map, sequencer: undefined } }), /track types need/);
    assert.throws(() => readDeviceConfig({ ...file, parts: [{ name: 'Kick', presets: [1, 2], types: [{ name: 'Drum', value: 1, presets: [1, 2] }] }] }), /parts must be/);
    assert.deepEqual(fixedPart(PORT, 2).presets, [1, 855]);   // type not known yet: the file's
    setPartTypes(PORT, { 2: 'Synth' });
    assert.deepEqual([fixedPart(PORT, 2).presets, fixedPart(PORT, 2).type], [[856, 1932], 'Synth']);
    const changes = [];
    const server = createMcpServer({
        catalog, getOutputs: () => [{ id: PORT, name: PORT }], getChannel: (name, part) => part || 1,
        getParts: () => [{ part: 2, channel: 2, track: 'Snare' }, { part: 8, channel: 8, track: 'Synth 1' }],
        getDawState: () => ({ tracks: [] }), presetName: () => null, selectPreset: () => {}, waitPresetName: async () => null,
        changePartType: async (...args) => { changes.push(args); return { ok: true, part: 2, type: 'Drum', backup: 'b1', preset: 1 }; },
    });
    const call = async (name, args) => {
        const { result } = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body;
        return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    const listed = await call('list_devices', {});
    const snare = listed.find(d => d.part === 2), synth1 = listed.find(d => d.part === 8);
    assert.deepEqual([snare.trackType, snare.trackTypes, snare.presetRange], ['Synth', ['Drum', 'Synth'], [856, 1932]]);
    assert.equal(synth1.trackTypes, undefined);
    assert.match(await call('select_preset', { device: 'SEQTRAK part 2', preset: 5 }), /plays presets 856-1932 only/);
    assert.match(await call('device_sequencer', { device: 'SEQTRAK part 2', action: 'set_track_type', track_type: 'Kit' }), /one of Drum, Synth/);
    assert.match(await call('device_sequencer', { device: 'SEQTRAK part 8', action: 'set_track_type', track_type: 'Drum' }), /cannot change its type/);
    assert.deepEqual(await call('device_sequencer', { device: 'SEQTRAK part 2', action: 'set_track_type', track_type: 'Drum' }), { device: PORT, track: 2, part: 2, type: 'Drum', backup: 'b1', preset: 1 });
    assert.deepEqual(changes, [[PORT, 2, 'Drum']]);
    setPartTypes(PORT, { 2: null });
});

test('a track the instrument plays starts with the transport, its first clip with notes, without sending a note', async t => {
    const { daw, run } = setup(t);
    daw.setClipNotes(0, 1, [note(36, 0, 0.25)], 1);
    daw.setClipNotes(1, 0, [note(60, 0)], 2);
    await run('send_tracks', { tracks: [0] });
    assert.deepEqual(daw.followDeviceTracks(), [0]);
    assert.equal(daw.clipState[0], 1);      // slot 1: its first clip with notes, pattern 1 on the instrument
    assert.equal(daw.clipState[1], -1);     // the router's own tracks wait to be launched
    daw.clipState[0] = -1;
    daw.setOnDevice(0, null);
    assert.deepEqual(daw.followDeviceTracks(), []);
});

test('patterns are imported back into the clips they were exported from, further ones into empty clips', async t => {
    const { daw, sequencers, run } = setup(t);
    const presets = [];
    sequencers.onPreset = (target, channel, preset) => presets.push([channel, preset]);
    while (daw.tracks[0].clips.length < 3) daw.addClip(0);
    daw.setClipNotes(0, 0, [note(48, 0)], 8);
    daw.setClipNotes(0, 2, [note(50, 0)], 8);
    await run('send_tracks', { tracks: [0] });
    // Changed on the instrument: pattern 2 has other notes and is half a bar long, pattern 3 is new.
    await run('write', { track: 8, pattern: 2, beats: 2, notes: [note(52, 0, 1), note(55, 1, 0.5)] });
    await run('write', { track: 8, pattern: 3, beats: 8, notes: [note(60, 5)] });
    const { imported } = await run('import_tracks', { tracks: [0] });
    assert.deepEqual(imported, [{ track: 1, clips: [
        { pattern: 1, clip: 1, notes: 1, beats: 4 }, { pattern: 2, clip: 3, notes: 2, beats: 2 }, { pattern: 3, clip: 2, notes: 1, beats: 8 },
    ], cleared: [], preset: 769 }]);
    assert.deepEqual(presets, [[8, 769]], 'the sound track 8 plays (CurrentSound 768) becomes the preset of channel 8');
    const clips = daw.tracks[0].clips;
    assert.deepEqual(clips[2].notes.map(n => [n.note, n.start, n.dur, n.channel]), [[52, 0, 1, 8], [55, 1, 0.5, 8]]);
    assert.equal(clips[2].length, 2, 'half a bar: its own length in steps');
    assert.equal(clips[1].length, 8, 'two bars');
    assert.equal(daw.getState().tracks[0].onDevice, null, 'the router plays the track again');
    await assert.rejects(run('import_tracks', { tracks: [40] }), /there is no track 41/);
});


test('replace_project makes the whole project anew from a session: its clips as patterns, every other pattern emptied, one copy kept', async t => {
    const { synth, daw, run, folder } = setup(t);
    synth.patterns[2][4] = [[0, 60, 0, 40, 100, 0, 1, 0]];   // what an older project had: on a track the session does not use,
    synth.patterns[7][5] = [[0, 30, 0, 50, 100, 0, 1, 0]];   // and behind the clips of one it does
    const before = structuredClone(synth.patterns);
    daw.setClipNotes(0, 0, [note(60, 0), note(60, 1)], 1);
    daw.setClipNotes(1, 0, [note(48, 0, 1)], 8);
    daw.setClipNotes(1, 1, [note(50, 4, 2)], 8, 2);
    daw.setOnDevice(2, ['old'], 'SEQTRAK');   // a track that was on the instrument before
    daw.tracks[2].channel = 3;
    const result = await run('replace_project', { tracks: [0, 1] });
    const filled = synth.patterns.map(track => track.map(p => p.length));
    assert.deepEqual(filled[0], [2, 0, 0, 0, 0, 0]);
    assert.deepEqual(filled[7], [1, 1, 0, 0, 0, 0]);
    assert.ok(filled.every((track, i) => i === 0 || i === 7 || track.every(n => n === 0)), 'every other pattern is empty');
    assert.equal(result.written.length, 11 * 6);
    assert.ok(result.written.filter(w => w.unchanged).length > 50, 'empty patterns that stay empty are not written again');
    assert.equal(result.tempo, Math.round(daw.tempo));
    assert.deepEqual(daw.getState().tracks.slice(0, 3).map(x => x.onDevice), ['current', 'current', null]);
    assert.equal(readdirSync(join(folder, 'SEQTRAK')).length, 1);
    await run('restore');
    assert.deepEqual(structuredClone(synth.patterns), before, 'the old project comes back');
});

test('import_project reads every pattern with notes of every track into the session, and nothing else stays on these channels', async t => {
    const { synth, daw, sequencers, run } = setup(t);
    const presets = [];
    sequencers.onPreset = (target, channel, preset) => presets.push([channel, preset]);
    await run('write', { track: 1, pattern: 1, beats: 4, notes: [note(60, 0), note(60, 1)] });
    await run('write', { track: 1, pattern: 2, beats: 2, notes: [note(60, 0.5)] });
    await run('write', { track: 8, pattern: 6, beats: 8, notes: [note(50, 5, 1)] });
    await run('write', { track: 11, pattern: 1, beats: 4, notes: [note(64, 0)] });
    synth._write(0x30, 0x40, 0x76, [0, 97]);
    const before = structuredClone(synth.patterns);
    daw.setClipNotes(2, 0, [note(40, 0)], 3);    // nothing of it on the instrument
    daw.setClipNotes(0, 3, [note(41, 0)], 1);    // a clip further on, in a song
    daw.tracks[0].song = { steps: [3], mode: 'play', pos: 0 };
    daw.setClipNotes(1, 0, [note(42, 0)], 12);   // another instrument's channel
    const count = daw.tracks.length;

    daw.playing = true;
    await assert.rejects(run('import_project'), /stop the DAW first/);
    daw.playing = false;
    assert.equal(daw.tracks[2].clips[0].notes.length, 1, 'nothing was changed');

    const result = await run('import_project');
    assert.deepEqual(result.imported.map(i => [i.channel, i.clips.map(c => [c.clip, c.notes, c.beats])]), [[1, [[1, 2, 4], [2, 1, 2]]], [8, [[6, 1, 8]]], [11, [[1, 1, 4]]]]);
    const filled = Object.fromEntries(daw.tracks.map(x => [x.channel, x.clips.flatMap((c, i) => (c.notes.length ? [i + 1] : []))]).filter(([, clips]) => clips.length));
    assert.deepEqual(filled, { 1: [1, 2], 8: [6], 11: [1], 12: [1] });
    assert.equal(new Set(daw.tracks.map(x => x.channel)).size >= 4 && daw.tracks.length >= count, true);
    assert.deepEqual(daw.tracks[0].song, { steps: [], mode: 'off', pos: 0 });
    assert.equal(daw.tempo, 97);
    const state = Object.fromEntries(daw.getState().tracks.map(x => [x.channel, x.onDevice]));
    assert.deepEqual([state[1], state[8], state[11]], ['current', null, 'current'], 'a clip that is not the pattern of its place in the row is played by the router');
    assert.deepEqual(presets.map(p => p[0]), [1, 8, 11], 'the sounds of the tracks that were read');
    assert.deepEqual(structuredClone(synth.patterns), before, 'the instrument is not changed');

    synth.patterns.forEach(track => track.forEach(p => { p.length = 0; }));
    await assert.rejects(run('import_project'), /no notes; the session is unchanged/);
    assert.equal(daw.tracks[0].clips[0].notes.length, 2);
});

test('import_project keeps the DAW tempo on request, and changes nothing when the session has no room for the tracks', async t => {
    const { synth, daw, run } = setup(t);
    await run('write', { track: 8, pattern: 1, beats: 4, notes: [note(50, 0)] });
    synth._write(0x30, 0x40, 0x76, [0, 97]);
    daw.setTempo(133);
    await run('import_project', { tempo: false });
    assert.equal(daw.tempo, 133);
    while (daw.addTrack() >= 0);
    daw.tracks.forEach((x, i) => daw.setTrackChannel(i, 12));
    daw.setClipNotes(0, 0, [note(40, 0)], 12);
    await assert.rejects(run('import_project'), /no room for 1 more/);
    assert.equal(daw.tracks[0].clips[0].notes.length, 1);
});

test('the scenes of the DAW go to the instrument as patterns and come back as clips; the selected patterns stay', async t => {
    const { synth, daw, run } = setup(t);
    synth.mem.set('48 88 15', [2]);   // track 9 plays pattern 3
    synth.scenes[1][25] = 5;
    synth.scenes[0][1] = 48;
    const original = structuredClone(synth.scenes);
    await assert.rejects(run('send_scenes'), /no scenes yet/);
    // Track 1 of the DAW is track 3 of the instrument, with an empty clip in between; track 2 another instrument.
    daw._setTrackCount(3);
    daw.setClipNotes(0, 0, [note(60, 0)], 3);
    while (daw.tracks[0].clips.length < 3) daw.addClip(0);
    daw.setClipNotes(0, 2, [note(60, 1)], 3);
    daw.setClipNotes(1, 0, [note(60, 0)], 14);
    daw.setClipNotes(2, 1, [note(60, 0)], 8);
    daw.setOnDevice(0, [1, 2]);
    daw.setScenes([{ clips: [2, 0, 1], elements: 3 }, { clips: [-1, -1, 0] }, { clips: [0, 0, -1] }, { clips: [0, -1, 1] }]);
    const sent = await run('send_scenes');
    assert.deepEqual([sent.scenes, sent.project, sent.notExported], [4, 1, [3]]);
    const pattern = scene => [synth.scenes[scene][2 + 2], synth.scenes[scene][14 + 2], synth.scenes[scene][2 + 7], synth.scenes[scene][14 + 7]];
    assert.deepEqual(pattern(0), [1, 0, 1, 0], 'the third clip is the second with notes: pattern 2');
    assert.deepEqual([pattern(1)[1], pattern(1)[3]], [1, 1], 'no clip, or an empty one: muted');
    assert.deepEqual([synth.scenes[0][1], synth.scenes[0][25], synth.scenes[1][2]], [0, 3, 1], 'as long as its longest pattern; elements; a track the DAW does not have keeps its pattern');
    assert.equal(synth.selected(8), 2);
    assert.equal(synth.scene, 0);
    const before = structuredClone(daw.scenes);
    const read = await run('import_scenes');
    assert.equal(read.scenes, 4);
    assert.deepEqual(daw.scenes.map(s => s.clips), [[2, 0, 1], [-1, -1, -1], [0, 0, -1], [0, -1, 1]]);
    assert.deepEqual(daw.scenes[0], before[0]);
    // A clip added after the export is no pattern yet.
    daw.addClip(0);
    daw.setClipNotes(0, 3, [note(60, 2)], 3);
    daw.setScenes([{ clips: [3, -1, -1] }]);
    const writes = synth.writes;
    await assert.rejects(run('send_scenes'), /clip 4 of track 1 is not on the instrument/);
    assert.equal(synth.writes, writes, 'nothing was written');
    await run('restore_scenes', { backup: sent.backup });
    assert.deepEqual(synth.scenes, original);
    await assert.rejects(run('restore', {}), /no copy/, 'copies of scenes are not copies of patterns');
    await run('import_scenes');
    assert.deepEqual(daw.scenes.map(s => s.clips[0]), [0, 2], 'pattern 3 has no clip here: the silent scene at the end is left out');
});

test('scenes that read back differently are put back; a running sequencer is left alone, song mode only for the writing', async t => {
    const { synth, daw, run, sequencers } = setup(t);
    const original = structuredClone(synth.scenes);
    daw.setClipNotes(0, 0, [note(60, 0)], 1);
    daw.setClipNotes(0, 1, [note(60, 0)], 1);
    while (daw.tracks[0].clips.length < 3) daw.addClip(0);
    daw.setClipNotes(0, 2, [note(60, 0)], 1);
    daw.setScenes([{ clips: [1] }, { clips: [1] }, { clips: [2] }]);
    synth.corruptScenes = true;
    await assert.rejects(run('send_scenes'), /read back differently.*were put back/);
    assert.deepEqual(synth.scenes, original);
    synth.corruptScenes = false;
    // In its song mode the instrument chooses the patterns, except on tracks with a song of the DAW.
    const mode = on => sequencers.receive(PORT, [0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 1, 0x10, 0x17, on ? 2 : 0, 0xf7]);
    const scene = () => sequencers.receive(PORT, [0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x71, 0x10, 4, 1, 0xf7]);
    let begun = 0, left = 0;
    sequencers.onScene = () => { begun++; };
    sequencers.onSongModeLeft = () => { left++; };
    mode(true);
    assert.equal(begun, 1);
    scene();
    assert.equal(begun, 2);
    assert.equal(sequencers.selectPattern(PORT, 1, 2), false);
    assert.equal(sequencers.selectPattern(PORT, 1, 2, { song: true }), true);
    assert.equal(synth.selected(0), 2);
    mode(false);
    scene();
    assert.deepEqual([begun, left], [2, 1], 'outside song mode a scene chooses nothing');
    assert.equal(sequencers.selectPattern(PORT, 1, 2), true);
    synth.mem.set('1 16 23', [2]);
    await run('part_types', { parts: [8] });   // asked when it is connected
    assert.equal(sequencers.selectPattern(PORT, 1, 1), false);
    // Song mode is left for the writing and entered again; the router takes neither for the user's doing.
    const seen = [], receive = synth.receive.bind(synth);
    synth.receive = bytes => { if (bytes[0] === 0xf0 && bytes[6] === 1 && bytes[7] === 0x10 && bytes[8] === 0x17 && bytes.length === 11) { seen.push(bytes[9]); mode(bytes[9] === 2); } receive(bytes); };
    begun = left = 0;
    assert.equal((await run('send_scenes')).scenes, 3);
    assert.deepEqual([seen, synth.mem.get('1 16 23'), begun, left, sequencers.songMode.has(PORT)], [[0, 2], [2], 0, 0, true]);
    synth.scenes = structuredClone(original);
    synth.corruptScenes = true;
    daw.setScenes([{ clips: [1] }, { clips: [1] }, { clips: [2] }]);
    await assert.rejects(run('send_scenes'), /were put back/);
    assert.deepEqual(synth.mem.get('1 16 23'), [2], 'after a failure too');
    synth.corruptScenes = false;
    synth.receive = receive;
    synth.scenes = structuredClone(original);
    synth.mem.set('1 16 23', [0]);
    synth.mem.set('1 16 32', [1]);
    await assert.rejects(run('send_scenes'), /running/);
    assert.deepEqual(synth.scenes, original);
});

test('the export and the import of the whole session take the scenes along', async t => {
    const { synth, daw, run } = setup(t);
    daw._setTrackCount(2);
    daw.setClipNotes(0, 0, [note(60, 0)], 8);
    daw.setClipNotes(0, 1, [note(62, 0)], 8);
    daw.setClipNotes(1, 0, [note(64, 0)], 9);
    const factory = structuredClone(synth.scenes);
    const none = await run('replace_project', { tracks: [0, 1] });
    assert.equal(none.scenes, undefined);
    assert.deepEqual(synth.scenes, factory, 'no scenes here: those of the instrument stay');
    daw.setScenes([{ clips: [1, 0] }, { clips: [0, -1] }]);
    const sent = await run('replace_project', { tracks: [0, 1] });
    assert.deepEqual([sent.scenes, typeof sent.scenesBackup, sent.scenesError], [2, 'string', undefined]);
    assert.deepEqual(synth.scenes.map(s => [s[2 + 7], s[14 + 7], s[14 + 8]]), [[1, 0, 0], [0, 0, 1]], 'pattern and mute of track 8, mute of track 9');
    const scenes = structuredClone(daw.scenes);
    daw.setScenes([]);
    const read = await run('import_project');
    assert.equal(read.scenes, 2);
    assert.deepEqual(daw.scenes, scenes);
    // A changed scene arrives in song mode as well.
    synth.mem.set('1 16 23', [2]);
    daw.setScenes([{ clips: [0, 0] }, { clips: [1, -1] }]);
    const again = await run('replace_project', { tracks: [0, 1] });
    assert.deepEqual([again.scenes, again.scenesError, synth.scenes.map(s => s[2 + 7]), synth.mem.get('1 16 23')], [2, undefined, [0, 1], [2]]);
    // Scenes that cannot be written do not spoil the export of the patterns.
    synth.corruptScenes = true;
    daw.setScenes([{ clips: [1, 0] }]);
    const partly = await run('replace_project', { tracks: [0, 1] });
    assert.ok(partly.written.length);
    assert.match(partly.scenesError, /read back differently/);
});

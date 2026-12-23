import test from 'node:test';
import assert from 'node:assert/strict';
import { MIDIRouterWorker } from '../worker-midi.js';
import { DAWEngine } from '../daw.js';

const note = (n, start) => ({ note: n, start, dur: 0.25, velocity: 90 });

// A worker with what a clip switch on an instrument-played track needs; the pattern selects are recorded.
function worker() {
    const w = Object.create(MIDIRouterWorker.prototype);
    w.daw = new DAWEngine();
    w.audioOffsetMs = -30;
    w.outputs = new Map([['SEQTRAK', {}], ['Other', {}]]);
    w.selects = [];
    w._sequencers = { instrument: ports => ports.find(p => p === 'SEQTRAK'), selectPattern: (target, track, pattern) => w.selects.push([target, track, pattern, Math.round(performance.now())]) };
    return w;
}

test('the clips with notes of a track the instrument plays are its patterns 1, 2, ...', () => {
    const w = worker();
    w.daw.setClipNotes(0, 1, [note(38, 0)], 3);
    assert.equal(w._devicePattern(0, 1), null, 'the router plays the track');
    w.daw.setOnDevice(0, [1]);
    assert.deepEqual([w._devicePattern(0, 0), w._devicePattern(0, 1)], [null, 0], 'an empty clip is no pattern; the first with notes is pattern 1');
    w.daw.setClipNotes(0, 0, [note(36, 0)], 3);
    assert.deepEqual([w._devicePattern(0, 0), w._devicePattern(0, 1)], [0, null], 'written before: the instrument has one pattern');
});

test('a clip switch queued at the end of the clip selects the pattern on the instrument just before it', async () => {
    const w = worker();
    w.daw.setClipNotes(0, 0, [note(36, 0)], 3);
    w.daw.setClipNotes(0, 1, [note(38, 0)], 3);
    w.daw.setOnDevice(0, [1, 2]);
    const stopAtMs = performance.now() + 120;
    w._queueDevicePattern(0, { nextClip: { slot: 1 }, stopAtMs });
    assert.equal(w.selects.length, 0);
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.deepEqual(w.selects.map(s => s.slice(0, 3)), [['SEQTRAK', 3, 1]], 'track 3 (its channel), pattern 2');
    const early = stopAtMs - w.selects[0][3];
    assert.ok(early >= 10 && early <= 40, `${early} ms before the switch`);
});

test('with Play every such track starts on the pattern of its clip', () => {
    const w = worker();
    w.daw.setClipNotes(0, 0, [note(36, 0)], 1);
    w.daw.setClipNotes(0, 1, [note(38, 0)], 1);
    w.daw.setClipNotes(1, 0, [note(60, 0)], 8);
    w.daw.setOnDevice(0, [1, 2]);
    w.daw.setOnDevice(1, [1]);
    w.daw.clipState[0] = 1;   // chosen while stopped
    w._ledBy = 'SEQTRAK';     // started with the instrument's own Play: track 2 follows with its first clip
    w._selectDevicePatternsForStart();
    assert.deepEqual(w.selects.map(s => s.slice(0, 3)), [['SEQTRAK', 1, 1], ['SEQTRAK', 8, 0]]);
});

test("the DAW's own Play starts only the clips chosen, not the other tracks written into the instrument", () => {
    const w = worker();
    w.daw.setClipNotes(0, 0, [note(36, 0)], 1);
    w.daw.setClipNotes(0, 1, [note(38, 0)], 1);
    w.daw.setClipNotes(1, 0, [note(60, 0)], 8);
    w.daw.setOnDevice(0, [1, 2]);
    w.daw.setOnDevice(1, [1]);
    w.daw.clipState[0] = 1;
    w._ledBy = null;
    w._selectDevicePatternsForStart();
    assert.deepEqual(w.selects.map(s => s.slice(0, 3)), [['SEQTRAK', 1, 1]]);
    assert.equal(w.daw.clipState[1], -1, 'track 2 stays stopped');
});

test('a song switches the instrument to the pattern of its next step at the end of the clip', async () => {
    const w = worker();
    w.audioOffsetMs = 0;
    w.daw.setClipNotes(0, 0, [note(36, 0)], 1);
    w.daw.setClipNotes(0, 1, [note(38, 0)], 1);
    w.daw.setClipNotes(0, 2, [note(40, 0)], 1);
    w.daw.setOnDevice(0, [1, 2, 3]);
    const song = w.daw.tracks[0].song;
    Object.assign(song, { steps: [2, 0, 1], mode: 'play', pos: 0 });
    w._trackPlayTimers = new Map();
    w._finishClipStop = () => {};
    w._prepareNext = () => {};
    w._broadcastStateLater = () => {};
    const playback = { slot: 2, originMs: performance.now(), audioOffsetMs: 0, loopBeats: 4, msPerBeat: 25 };   // a 100 ms clip
    w._trackPlayTimers.set(0, playback);
    w._queueSongStep(0, playback);
    assert.deepEqual(playback.nextClip, { slot: 0, song: true, songPos: 1 }, 'step 2 of the song is clip 1');
    await new Promise(resolve => setTimeout(resolve, 130));
    assert.deepEqual(w.selects.map(s => s.slice(0, 3)), [['SEQTRAK', 1, 0]], 'pattern 1 just before the clip ends');
    clearTimeout(playback.stopTimer); clearTimeout(playback.prepareTimer);
});

test('a session started on any device starts the DAW and the other devices, which play their own tracks; the Play of the DAW starts no device', () => {
    const w = worker();
    w._clockMaster = { source: { kind: 'internal' } };
    const controls = [], sent = [];
    w.handleDawControl = msg => {
        controls.push(msg.type);
        w._transportPlaying = msg.type === 'daw_start_transport';
        if (msg.type === 'daw_start_transport') { w._ledBy = w._startedByInstrument ?? null; w._sendMidiClockOutputs([0xfa]); }
        else w._sendMidiClockOutputs([0xfc]);
    };
    w._broadcastState = () => {};
    w.outputs = new Map([['SEQTRAK:SEQTRAK MIDI 1 20:0', {}], ['Drumbox:Drumbox MIDI 1 24:0', {}], ['Synth:Synth MIDI 1 28:0', {}]]);
    const maps = { SEQTRAK: { sequencer: 'patterns-7f1c0c', device: { parts: Array(11).fill({}) } }, Drumbox: {}, Synth: {} };
    w._deviceCatalog = () => ({ mapFor: port => maps[port.split(':')[0]] });
    w._deviceChannels = { 'drumbox:drumbox midi 1 port:0': 10, 'synth:synth midi 1 port:0': 12 };
    w.controllerEngine = { isAllowedClockDestination: () => true };
    const port = name => ({ name, send: bytes => sent.push([name.split(':')[0], ...bytes]) });
    w._clockMaster.candidateOutputs = [...w.outputs.keys()].map(port);
    w.daw.tracks[0].channel = 8;    // SEQTRAK Synth 1, never exported
    w.daw.tracks[1].channel = 10;   // the drum machine
    w.daw.tracks[2].channel = 12;   // a synth without patterns of its own

    w.handleDawControl({ type: 'daw_start_transport' });   // the Play of the DAW
    assert.deepEqual(sent.filter(([, b]) => b === 0xfa), [], 'no device is started: all sound what the DAW sends');
    assert.deepEqual([0, 1, 2].map(i => w._instrumentPlays(i)), [false, false, false], 'the DAW plays every track');
    w.handleDawControl({ type: 'daw_stop_transport' });
    sent.length = 0;

    w._handleExternalTransport(0xfa, performance.now(), 'Drumbox:Drumbox MIDI 1 24:0');   // Play on the drum machine
    assert.equal(controls.at(-1), 'daw_start_transport', 'the DAW starts with it');
    assert.deepEqual(sent.filter(([, b]) => b === 0xfa).map(([name]) => name), ['SEQTRAK', 'Synth'], 'Start to the others, not back to it');
    assert.deepEqual([0, 1, 2].map(i => w._instrumentPlays(i)), [true, true, false], 'the devices with patterns of their own play their tracks, exported or not; the DAW plays the synth');
    w._handleExternalTransport(0xfc, performance.now(), 'SEQTRAK:SEQTRAK MIDI 1 20:0');
    assert.equal(controls.at(-1), 'daw_stop_transport', 'Stop on any device stops the session');
    assert.equal(w._instrumentPlays(0), false);
});

test('the instrument plays its scenes: a track with Song on in the DAW gets the patterns of its song, the others are left to the scenes', () => {
    const w = worker();
    for (const trackIdx of [0, 1]) {
        for (const slot of [0, 1]) w.daw.setClipNotes(trackIdx, slot, [note(36 + slot, 0)], trackIdx + 1);
        w.daw.setOnDevice(trackIdx, [1, 2]);
        w.daw.clipState[trackIdx] = 1;
    }
    let songMode = true;
    const sent = [];
    w._sequencers.selectPattern = (target, track, pattern, { song }) => { if (songMode && !song) return false; sent.push([track, pattern]); return true; };
    w.daw.playing = true;
    Object.assign(w.daw.tracks[0].song, { steps: [1, 0], mode: 'play', pos: 0 });
    w._selectDevicePatternsForStart();
    assert.deepEqual(sent.splice(0), [[1, 1]], 'only the track with the song');
    w._sceneChanged('SEQTRAK');
    assert.deepEqual(sent.splice(0), [[1, 1]], 'a new scene: its song gets its pattern back');
    w._selectSongPattern(0, 1);
    assert.deepEqual(sent, [], 'chosen already');
    // Song pressed on the other track in the middle of a scene: from now on it follows the DAW.
    w._trackPlayTimers = new Map([[1, { slot: 1 }]]);
    w._queueSongStep = () => {};
    w.daw.tracks[1].song.steps = [1, 0];
    w._startSong(1);
    assert.deepEqual(sent.splice(0), [[2, 1]]);
    // Song off again: the next scene leads it.
    w._leaveSong(1);
    w._sceneChanged('SEQTRAK');
    assert.deepEqual(sent.splice(0), [[1, 1]]);
    // Outside the song mode of the instrument the DAW leads every track, as ever.
    songMode = false;
    w._songModeLeft('SEQTRAK');
    assert.deepEqual(sent.splice(0), [[1, 1], [2, 1]], 'at once, when it leaves song mode');
    w._selectDevicePatternsForStart();
    assert.deepEqual(sent, [[1, 1], [2, 1]]);
});

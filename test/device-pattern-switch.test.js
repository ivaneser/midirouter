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
    w._selectDevicePatternsForStart();
    assert.deepEqual(w.selects.map(s => s.slice(0, 3)), [['SEQTRAK', 1, 1], ['SEQTRAK', 8, 0]]);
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

test('who starts the session decides: Play on the instrument leaves it the tracks written there, the Play of the DAW plays them all', () => {
    const w = worker();
    w._clockMaster = { source: { kind: 'internal' } };
    const controls = [], sent = [];
    w.handleDawControl = msg => {
        controls.push(msg.type);
        w._transportPlaying = msg.type === 'daw_start_transport';
        if (msg.type === 'daw_start_transport') { w._ledBy = w._startedByInstrument ?? null; w._sendMidiClockOutputs([0xfa]); }
    };
    w._broadcastState = () => {};
    w._sequencers.driver = port => (port === 'SEQTRAK' ? {} : null);
    w.controllerEngine = { isAllowedClockDestination: () => true };
    const port = name => ({ name, send: bytes => sent.push([name, ...bytes]) });
    w._clockMaster.candidateOutputs = [port('SEQTRAK'), port('Other')];
    w.daw.setClipNotes(0, 0, [note(48, 0)], 8);
    w.daw.setOnDevice(0, [1], 'SEQTRAK');

    w.handleDawControl({ type: 'daw_start_transport' });   // the DAW's Play
    assert.equal(w._instrumentPlays(0), false, 'the DAW plays the exported track itself');
    assert.deepEqual(sent, [['Other', 0xfa]], 'the instrument gets no Start: its sequencer stays still, it only sounds the notes');
    w.handleDawControl({ type: 'daw_stop_transport' });

    w._handleExternalTransport(0xfa, performance.now(), 'Other');
    assert.deepEqual(controls, ['daw_start_transport', 'daw_stop_transport'], 'an instrument without a sequencer does not start the DAW');
    w._handleExternalTransport(0xfa, performance.now(), 'SEQTRAK');   // Play on the instrument
    assert.equal(controls.at(-1), 'daw_start_transport', 'the DAW starts with it');
    assert.equal(w._instrumentPlays(0), true, 'the instrument plays the exported track, the DAW is silent there');
    assert.equal(w._instrumentPlays(1), false);
    w._handleExternalTransport(0xfc, performance.now(), 'SEQTRAK');
    assert.equal(controls.at(-1), 'daw_stop_transport');
    assert.equal(w._instrumentPlays(0), false);
});

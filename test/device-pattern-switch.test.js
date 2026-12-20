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

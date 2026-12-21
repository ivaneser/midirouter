import test from 'node:test';
import assert from 'node:assert/strict';
import { MIDIRouterWorker } from '../worker-midi.js';
import { DAWEngine } from '../daw.js';

const note = { channel: 1, note: 60, velocity: 80, start: 0, dur: 1 };

function dawWithClips(count = 4) {
    const daw = new DAWEngine({ trackCount: 1 });
    while (daw.tracks[0].clips.length < count) daw.addClip(0);
    daw.tracks[0].clips.forEach(clip => { clip.notes = [{ ...note }]; });
    return daw;
}

function stopTimers(playback) {
    clearTimeout(playback.stopTimer);
    clearTimeout(playback.prepareTimer);
    for (const timer of playback.prepared?.timeouts || []) clearTimeout(timer);
    for (const timer of playback.timeouts || []) clearTimeout(timer);
}

function setup(song, playing = 0) {
    const now = performance.now();
    const playback = { slot: playing, originMs: now - 500, loopBeats: 4, msPerBeat: 500, audioOffsetMs: 0 };
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker._trackPlayTimers = new Map([[0, playback]]);
    worker._broadcastState = () => {};
    worker.audioOffsetMs = 0;
    worker.daw = dawWithClips();
    worker.daw.clipState[0] = playing;
    Object.assign(worker.daw.tracks[0].song, song);
    return { worker, playback, daw: worker.daw, song: worker.daw.tracks[0].song };
}

test('while a song is being filled a press adds the clip instead of launching it', () => {
    const { worker, song, daw } = setup({ mode: 'fill' });
    assert.equal(worker._triggerPad(0, 2, performance.now()).action, 'song-step');
    worker._triggerPad(0, 0, performance.now());
    worker._triggerPad(0, 2, performance.now());
    assert.deepEqual(song.steps, [2, 0, 2]);
    assert.equal(daw.clipState[0], 0, 'nothing was launched');
    daw.tracks[0].clips[1].notes = [];
    worker._triggerPad(0, 1, performance.now());
    assert.deepEqual(song.steps, [2, 0, 2], 'an empty clip is not added');
});

test('a playing song queues the next step at the end of the clip and follows its order round and round', () => {
    const { worker, playback, song } = setup({ mode: 'play', steps: [0, 2, 2], pos: 0 });
    worker._queueSongStep(0, playback);
    try {
        assert.deepEqual(playback.nextClip, { slot: 2, song: true, songPos: 1 });
        assert.ok(playback.stopAtMs > performance.now() - 1);
        let launched;
        worker._stopTrackPlayback = () => worker._trackPlayTimers.delete(0);
        worker._triggerPad = (...args) => { launched = args; };
        worker._finishClipStop(0, playback);
        assert.equal(song.pos, 1);
        assert.deepEqual(launched.slice(0, 2), [0, 2]);
    } finally { stopTimers(playback); }
});

test('a one-clip song keeps looping and a hand press leaves the song, keeping the order', () => {
    const one = setup({ mode: 'play', steps: [0], pos: 0 });
    one.worker._queueSongStep(0, one.playback);
    assert.equal(one.playback.nextClip, undefined);

    const { worker, playback, song } = setup({ mode: 'play', steps: [0, 3], pos: 0 });
    worker._queueSongStep(0, playback);
    assert.equal(playback.nextClip.song, true);
    worker._triggerPad(0, 1, performance.now());
    try {
        assert.equal(song.mode, 'off');
        assert.deepEqual(song.steps, [0, 3]);
        assert.equal(playback.nextClip.slot, 1, 'the clip pressed is queued, not the song step');
        assert.equal(playback.nextClip.song, undefined);
    } finally { stopTimers(playback); }
});

test('Song button cycles off -> fill -> off when empty, and clear forgets the order', () => {
    const { worker, song } = setup({});
    worker._songAction(0, 'toggle');
    assert.equal(song.mode, 'fill');
    worker._songAction(0, 'toggle');
    assert.equal(song.mode, 'off');
    song.steps = [1, 2]; song.mode = 'play';
    worker._songAction(0, 'toggle');
    assert.equal(song.mode, 'off');
    assert.deepEqual(song.steps, [1, 2]);
    worker._songAction(0, 'clear');
    assert.deepEqual(song.steps, []);
});

test('removing a clip drops its steps and renumbers the others; a song is saved and restored', () => {
    const daw = dawWithClips(4);
    daw.tracks[0].song.steps = [0, 2, 3, 2];
    daw.tracks[0].song.mode = 'play';
    daw.removeClip(0, 2);
    assert.deepEqual(daw.tracks[0].song.steps, [0, 2]);
    const data = JSON.parse(JSON.stringify(daw.toData()));
    assert.deepEqual(data.tracks[0].song, [0, 2]);
    const other = new DAWEngine({ trackCount: 1 });
    other.loadData(data);
    assert.deepEqual(other.tracks[0].song.steps, [0, 2]);
    assert.equal(other.tracks[0].song.mode, 'off');
    assert.deepEqual(other.getState().tracks[0].song, { steps: [0, 2], mode: 'off', pos: 0 });
    daw.removeClip(0, 2); daw.removeClip(0, 0);   // the clips of the last steps go: no song left
    assert.deepEqual(daw.tracks[0].song.steps, []);
    assert.equal(daw.tracks[0].song.mode, 'off');
});

test('MCP song: the order is set whole, empty clips and bad numbers are left out, and play starts it', () => {
    const { worker, song, daw } = setup({ mode: 'fill', steps: [3] });
    daw.tracks[0].clips[1].notes = [];
    worker._setSong(0, [0, 1, 9, 2, 'x'], false);
    assert.deepEqual(song.steps, [0, 2]);
    assert.equal(song.mode, 'off');
    let started = 0;
    worker._startSong = () => { started++; song.mode = 'play'; };
    worker._setSong(0, [2, 0], true);
    assert.equal(started, 1);
    assert.deepEqual(song.steps, [2, 0]);
    worker._setSong(0, [], true);
    assert.deepEqual(song.steps, []);
    assert.equal(started, 1, 'an empty song does not start');
});

function stoppedWorker() {
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker._trackPlayTimers = new Map();
    worker._ledGlow = new Map();
    worker._pendingClipStarts = new Map();
    worker.daw = new DAWEngine({ trackCount: 3 });
    worker.daw.tracks.forEach(track => track.clips.forEach(clip => { clip.notes = [{ ...note }]; }));
    worker.started = [];
    for (const name of ['_broadcastState', '_syncPadClock', '_refreshPadLeds', '_clearStaleRecordingFeedback', '_emitVisualEvent', '_stopTrackPlayback', '_cancelPendingStart']) worker[name] = () => {};
    worker._startTrackPlayback = (trackIdx, slot, now, options) => worker.started.push([trackIdx, slot, options?.immediate]);
    return worker;
}

test('while the transport is stopped a clip is only queued and Play starts every queued clip together', () => {
    const worker = stoppedWorker();
    worker._triggerPad(0, 1, performance.now());
    worker._triggerPad(2, 0, performance.now());
    assert.deepEqual(worker.started, [], 'nothing sounds before Play');
    assert.deepEqual([...worker.daw.clipState], [1, -1, 0]);
    worker._triggerPad(2, 0, performance.now());   // pressing a queued clip again takes it out
    assert.equal(worker.daw.clipState[2], -1);
    worker._triggerPad(2, 1, performance.now());
    worker._startQueuedClips();
    assert.deepEqual(worker.started, [[0, 1, true], [2, 1, true]]);
});

test('a song made while stopped waits for Play', () => {
    const worker = stoppedWorker();
    const song = worker.daw.tracks[0].song;
    song.steps = [1, 0];
    worker._songAction(0, 'toggle');
    assert.equal(song.mode, 'play');
    assert.equal(worker.daw.clipState[0], 1);
    assert.deepEqual(worker.started, []);
    worker._startQueuedClips();
    assert.deepEqual(worker.started, [[0, 1, true]]);
});

test('the next clip of a song is scheduled before the boundary and taken over at it', () => {
    const { worker, playback } = setup({ mode: 'play', steps: [0, 2], pos: 0 });
    Object.assign(playback, { timeouts: new Set(), active: new Map() });
    worker._sendToSynthOutputs = () => {};
    worker._ledGlow = new Map();
    worker._refreshPadLeds = () => {};
    worker._cancelPendingStart = () => {};
    try {
        worker._queueSongStep(0, playback);
        assert.ok(playback.prepareTimer, 'the preparation is queued');
        worker._prepareNext(0, playback);
        const prepared = playback.prepared;
        assert.equal(prepared.slot, 2);
        assert.equal(prepared.originMs, playback.stopAtMs, 'beat 0 of the next clip is the boundary');
        assert.ok(prepared.timeouts.size > 0, 'its notes are already scheduled');
        worker._triggerPad = (trackIdx, slot) => { worker._startTrackPlayback(trackIdx, slot); };
        worker._finishClipStop(0, playback);
        assert.equal(worker._trackPlayTimers.get(0), prepared, 'the prepared playback plays on, nothing is rescheduled');
        assert.equal(playback.prepared, null);
        stopTimers(prepared);
    } finally { stopTimers(playback); }
});

test('a prepared clip is dropped when the song is left', () => {
    const { worker, playback } = setup({ mode: 'play', steps: [0, 2], pos: 0 });
    worker._sendToSynthOutputs = () => {};
    worker._queueSongStep(0, playback);
    worker._prepareNext(0, playback);
    const prepared = playback.prepared;
    worker._leaveSong(0);
    assert.equal(playback.prepared, null);
    assert.equal(prepared.timeouts.size, 0, 'its timers are cleared');
    stopTimers(playback);
});

test('pause keeps the clips and their beat, play carries on from the same beat', () => {
    const { worker, playback, daw } = setup({ mode: 'off' });
    const sent = [];
    Object.assign(playback, { timeouts: new Set(), active: new Map(), noteOnTimers: new Set(), msPerBeat: 500, loopBeats: 4 });
    playback.originMs = performance.now() - 1000;   // 2 beats in
    worker._sendToSynthOutputs = m => sent.push(m);
    worker.sendPanicNoteOff = () => {};
    worker._ledGlow = new Map();
    worker._refreshPadLeds = () => {};
    worker._syncPadClock = () => {};
    worker._cancelPendingStart = () => {};
    worker._transportPlaying = true;
    daw.startTransport();
    worker._pauseTransport();
    try {
        assert.equal(daw.paused, true);
        assert.equal(daw.playing, false);
        assert.equal(worker._trackPlayTimers.size, 0, 'the clip stopped');
        assert.equal(daw.clipState[0], 0, 'but stays chosen');
        const frozen = worker._clipPlaybackProgress();
        assert.equal(frozen.length, 1, 'the progress mark stays');
        assert.ok(Math.abs(frozen[0].progress - 0.5) < 0.03 && frozen[0].periodMs === 0, 'frozen at half of the clip');
        assert.ok(Math.abs(worker._pausedClips[0].beat - 2) < 0.1, `paused at beat ${worker._pausedClips[0].beat}`);
        worker._pausedClips[0].beat = 1;   // as if it had stopped at beat 1
        daw.startTransport();
        worker._resumeClips();
        const resumed = worker._trackPlayTimers.get(0);
        const beatNow = (performance.now() - resumed.originMs - resumed.audioOffsetMs) / resumed.msPerBeat;
        assert.ok(Math.abs(beatNow - 1) < 0.1, `resumed at beat ${beatNow}`);
        assert.equal(daw.paused, false);
    } finally { stopTimers(worker._trackPlayTimers.get(0) || {}); daw.stopTransport(); }
});

test('a note that ends where the same note starts again does not silence the next one', async () => {
    const worker = Object.create(MIDIRouterWorker.prototype);
    const sent = [];
    worker._sendToSynthOutputs = m => sent.push([...m].join(','));
    const timers = [];
    const playback = { originMs: performance.now(), loopBeats: 8, msPerBeat: 1000, audioOffsetMs: 0, timeouts: new Set(), active: new Map(), noteOnTimers: new Set() };
    // Timers are collected and run by hand, off first, then on: the order that used to silence the second note.
    playback.schedule = (fn, delay) => { timers.push({ fn, delay }); };
    worker._scheduleClipNotes(playback, { notes: [
        { channel: 1, note: 60, velocity: 90, start: 0, dur: 1 },
        { channel: 1, note: 60, velocity: 90, start: 1, dur: 1 },
    ] }, 0);
    const on1 = timers.shift(), on2 = timers.shift();
    on1.fn();                  // first note on (schedules its off at beat 1)
    on2.fn();                  // second note on at beat 1 ...
    const off1 = timers.find(t => t.delay > 900 && t.delay < 1100);
    sent.length = 0;
    off1.fn();                 // ... and only then the first note's off arrives late
    assert.deepEqual(sent, [], 'the late off of the first note is not sent: it would end the second');
});

test('Pause while a song is filled adds a bar of silence (-1, shown 00); only pauses are no song', () => {
    const { worker, song } = setup({ mode: 'fill' });
    worker._songAction(0, 'pause');
    assert.deepEqual(song.steps, [-1]);
    worker._songAction(0, 'toggle');
    assert.deepEqual([song.steps, song.mode], [[], 'off'], 'only a pause: no song');
    worker._songAction(0, 'toggle');   // fill again
    worker._triggerPad(0, 1, performance.now());
    worker._songAction(0, 'pause');
    worker._songAction(0, 'pause');
    worker._triggerPad(0, 2, performance.now());
    assert.deepEqual(song.steps, [1, -1, -1, 2]);
    const off = setup({ mode: 'off' });
    off.worker._songAction(0, 'pause');
    assert.deepEqual(off.song.steps, [], 'Pause does nothing outside filling');
});

test('a pause of a song plays nothing for one bar, then the song goes on with the next step', () => {
    const { worker, playback, song, daw } = setup({ mode: 'play', steps: [0, -1, -1, 2], pos: 0 });
    worker._ledGlow = new Map();
    worker._queueSongStep(0, playback);
    assert.deepEqual(playback.nextClip, { slot: -1, song: true, songPos: 1 });
    stopTimers(playback);
    worker._stopTrackPlayback = trackIdx => { const p = worker._trackPlayTimers.get(trackIdx); if (p) stopTimers(p); worker._trackPlayTimers.delete(trackIdx); };
    worker._refreshPadLeds = () => {};
    worker._broadcastStateLater = () => {};
    worker._finishClipStop(0, playback);
    const rest = worker._trackPlayTimers.get(0);
    try {
        assert.equal(rest.rest, true);
        assert.equal(daw.clipState[0], -1, 'no clip is lit during the pause');
        assert.equal(song.pos, 1);
        assert.equal(rest.loopBeats, 4, 'one bar');
        assert.equal(Math.round(rest.originMs), Math.round(daw._pressTime(playback.stopAtMs)), 'the pause begins where the clip ended');
        assert.deepEqual(rest.nextClip, { slot: -1, song: true, songPos: 2 }, 'a second bar of pause follows');
        assert.equal(Math.round(rest.stopAtMs - rest.originMs), 2000);
        let launched;
        worker._triggerPad = (...args) => { launched = args; };
        const second = (worker._finishClipStop(0, rest), worker._trackPlayTimers.get(0));
        assert.deepEqual(second.nextClip, { slot: 2, song: true, songPos: 3 });
        worker._finishClipStop(0, second);
        assert.deepEqual(launched.slice(0, 2), [0, 2], 'after the pause the next clip starts');
        assert.equal(song.pos, 3);
    } finally { for (const p of worker._trackPlayTimers.values()) stopTimers(p); }
});

test('pauses are kept by the MCP song, saved with the session, and a song of pauses alone is refused', () => {
    const { worker, song, daw } = setup({});
    worker._leaveSong = () => {};
    worker._setSong(0, [0, -1, 3], false);
    assert.deepEqual(song.steps, [0, -1, 3]);
    worker._setSong(0, [-1, -1], false);
    assert.deepEqual(song.steps, []);
    worker._setSong(0, [0, -1, 3], false);
    const other = new DAWEngine({ trackCount: 1 });
    other.loadData(JSON.parse(JSON.stringify(daw.toData())));
    assert.deepEqual(other.tracks[0].song.steps, [0, -1, 3]);
});

// A song recorded live: the transport plays while the track's song is filled.
function live(t, playing = 0) {
    const s = setup({ mode: 'fill' }, playing);
    s.daw.playing = true;
    const scheduled = [];
    s.playback.schedule = (fn, delay) => scheduled.push({ fn, delay });
    s.playback.originMs = performance.now() + 100;   // its first pass is still to come
    Object.assign(s.worker, { _ledGlow: new Map(), _refreshPadLeds() {}, _broadcastStateLater() {}, _queueDevicePattern() {} });
    s.worker._stopTrackPlayback = trackIdx => { const p = s.worker._trackPlayTimers.get(trackIdx); if (p) stopTimers(p); s.worker._trackPlayTimers.delete(trackIdx); };
    t.after(() => { for (const timer of s.worker._liveRestTimers?.values() ?? []) clearTimeout(timer); stopTimers(s.playback); });
    return { ...s, scheduled };
}

test('live song: a clip pressed while the transport plays is switched to, not added; each pass of the clip that plays adds it', t => {
    const { worker, song, playback, scheduled } = live(t);
    assert.notEqual(worker._triggerPad(0, 2, performance.now()).action, 'song-step');
    assert.equal(playback.nextClip.slot, 2, 'the pressed clip is queued as usual');
    assert.deepEqual(song.steps, [], 'nothing is added by the press itself');
    worker._armLivePasses(0, playback);
    assert.ok(Math.abs(scheduled[0].delay - 100) < 20, 'the first pass is counted as it begins');
    scheduled[0].fn();
    assert.deepEqual(song.steps, [0]);
    assert.ok(Math.abs(scheduled[1].delay - 2100) < 30, 'and the next one a clip length later');
    playback.stopAtMs = playback.originMs + 2000;   // the clip ends there: that boundary is no new pass
    scheduled[1].fn();
    assert.deepEqual(song.steps, [0]);
    worker._armLivePasses(0, playback);
    assert.equal(scheduled.length, 2, 'armed once per playback');
});

test('live song: after Pause or a stopped clip every bar of silence is a pause, until a clip plays again', t => {
    // The worker times by performance.now(): it moves with the mocked clock here.
    const base = performance.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    t.mock.method(performance, 'now', () => base + Date.now());
    const { worker, song, playback } = live(t);
    worker._songAction(0, 'pause');
    assert.ok(playback.stopAtMs > performance.now(), 'Pause stops the clip at its end');
    assert.equal(playback.nextClip, undefined);
    worker._finishClipStop(0, playback);
    assert.equal(worker._trackPlayTimers.has(0), false);
    t.mock.timers.tick(Math.max(0, playback.stopAtMs - performance.now()) + 20);
    assert.deepEqual(song.steps, [-1], 'the bar the clip stopped at is silent');
    t.mock.timers.tick(2000);
    t.mock.timers.tick(2000);
    assert.deepEqual(song.steps, [-1, -1, -1]);
    worker._triggerPad = MIDIRouterWorker.prototype._triggerPad;
    worker._pendingClipStarts = new Map([[0, 1]]);   // a clip pressed: it waits for the next bar
    t.mock.timers.tick(2000);
    assert.deepEqual(song.steps, [-1, -1, -1], 'no pause once a clip is about to play');
    assert.equal(worker._liveRestTimers.has(0), false);
});

test('a stopped transport keeps the hand-filled song: taps add steps, Pause adds one bar', () => {
    const { worker, song } = setup({ mode: 'fill' });
    worker._triggerPad(0, 1, performance.now());
    worker._songAction(0, 'pause');
    assert.deepEqual(song.steps, [1, -1]);
    assert.equal(worker._liveSong(0), null);
});

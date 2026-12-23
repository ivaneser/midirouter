import test from 'node:test';
import assert from 'node:assert/strict';
import { MIDIRouterWorker } from '../worker-midi.js';
import { DAWEngine } from '../daw.js';

const note = { channel: 1, note: 60, velocity: 80, start: 0, dur: 1 };
function engine(tracks = 4) {
    const daw = new DAWEngine({ trackCount: tracks });
    daw.tracks.forEach((track, i) => { while (track.clips.length < 3) daw.addClip(i); track.clips.forEach(clip => { clip.notes = [{ ...note }]; }); });
    return daw;
}

test('scenes are saved with the session and follow removed clips and tracks', () => {
    const daw = engine();
    daw.setScenes([{ clips: [0, 1, 2, 9], steps: 32, elements: 4 }, { clips: [2] }, { nonsense: true }]);
    assert.deepEqual(daw.scenes, [{ clips: [0, 1, 2, -1], elements: 4 }, { clips: [2, -1, -1, -1], elements: 0 }]);
    daw.removeClip(2, 0);
    daw.removeClip(1, 1);
    assert.deepEqual(daw.scenes[0].clips, [0, -1, 1, -1]);
    daw.removeTrack(1);
    assert.deepEqual(daw.scenes.map(s => s.clips), [[0, 1, -1], [2, -1, -1]]);
    const other = engine(2);
    other.loadData(JSON.parse(JSON.stringify(daw.toData())));
    assert.deepEqual(other.scenes, daw.scenes);
    assert.deepEqual(other.getState().scenes, daw.scenes);
    other.loadData({ ...daw.toData(), scenes: undefined });
    assert.deepEqual(other.scenes, [], 'a session saved without scenes has none');
});

// Tracks 1 and 2 play clips of one and two bars, track 3 is silent, track 4 plays its own song.
function setup({ playing = true } = {}) {
    const w = Object.create(MIDIRouterWorker.prototype), now = performance.now();
    w.daw = engine();
    w.daw.playing = playing;
    w.daw._playAnchorTime = now - 100;
    w.audioOffsetMs = 0;
    w._ledGlow = new Map();
    w.starts = [];
    w.muted = [];
    w._broadcastState = w._broadcastStateLater = w._refreshPadLeds = w._sendToSynthOutputs = () => {};
    w._startTrackPlayback = (trackIdx, slot) => w.starts.push([trackIdx, slot, performance.now()]);
    w._triggerPad = (trackIdx, slot) => { w.daw.clipState[trackIdx] = slot; w.starts.push([trackIdx, slot, performance.now()]); };
    w._prepareNext = () => {};
    w.outputs = new Map([['SEQTRAK', {}]]);
    w._sequencers = { instrument: ports => ports[0], selectPattern: () => true, muteTrack: (target, track, on) => w.muted.push([track, on]) };
    const plays = (slot, bars) => ({ slot, originMs: now - 100, audioOffsetMs: 0, loopBeats: bars * 4, msPerBeat: 25, timeouts: new Set(), active: new Map() });
    w._trackPlayTimers = new Map(playing ? [[0, plays(0, 1)], [1, plays(0, 2)], [3, plays(0, 1)]] : []);
    if (playing) w.daw.clipState = [0, 0, -1, 0];
    Object.assign(w.daw.tracks[3].song, { steps: [0, 1], mode: 'play' });
    w.daw.tempo = 2400;   // a beat of 25 ms
    return w;
}

test('a scene changes all its tracks at the same moment, the end of the longest clip; a track with its own song goes on', async () => {
    const w = setup();
    w.daw.setScenes([{ clips: [1, 2, 1, 2] }, { clips: [1, -1, 0, 2] }]);
    w._launchScene(1);
    w._launchScene(0);   // chosen again before it began: the last one counts
    const [one, two, , song] = [0, 1, 2, 3].map(i => w._trackPlayTimers.get(i));
    assert.deepEqual([one.nextClip, two.nextClip, song.nextClip], [{ slot: 1 }, { slot: 2 }, undefined]);
    assert.equal(one.stopAtMs, two.stopAtMs);
    assert.equal(song.stopAtMs, undefined);
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.deepEqual(w.starts.map(s => s.slice(0, 2)).sort(), [[0, 1], [1, 2], [2, 1]]);
    const times = w.starts.map(s => s[2]);
    assert.ok(Math.max(...times) - Math.min(...times) < 15, `${times}`);
    assert.ok(Math.abs(times[0] - one.stopAtMs) < 20);
});

test('a scene with the clip that plays already leaves it alone, and one without stops it', async () => {
    const w = setup();
    w.daw.setScenes([{ clips: [0, -1, -1, -1] }]);
    w._launchScene(0);
    assert.equal(w._trackPlayTimers.get(0).stopAtMs, undefined);
    assert.ok(w._trackPlayTimers.get(1).stopAtMs > performance.now());
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.deepEqual(w.starts, []);
    assert.deepEqual(w.daw.clipState, [0, -1, -1, 0]);
});

test('with the transport stopped the clips of a scene are queued for Play', () => {
    const w = setup({ playing: false });
    w.daw.setScenes([{ clips: [1, -1, 2, 2] }]);
    w._launchScene(0);
    assert.deepEqual(w.daw.clipState, [1, -1, 2, -1]);
    // The instrument starts the session: a silent track does not follow with its first clip.
    w.daw.setOnDevice(1, [1]);
    assert.deepEqual(w.daw.followDeviceTracks(), []);
});

test('a track the instrument plays itself is muted there by a scene without it, and sounds again after Stop', async () => {
    const w = setup();
    w._instrumentPlays = () => true;
    w.daw.setOnDevice(1, [1, 2, 3]);
    w.daw.setScenes([{ clips: [0, -1, -1, -1] }]);
    w._launchScene(0);
    assert.deepEqual(w.muted, []);
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.deepEqual(w.muted, [[2, true]]);
    w._endScene();
    assert.deepEqual(w.muted, [[2, true], [2, false]]);
});

// Clips that play as in the real worker, so that a scene can follow a scene.
function songSetup(options) {
    const w = setup(options);
    w.daw.tempo = 1200;   // a bar of 200 ms
    const began = performance.now();
    for (const playback of w._trackPlayTimers.values()) Object.assign(playback, { msPerBeat: 50, originMs: began - 20 });
    const start = (trackIdx, slot, at) => {
        w.daw.clipState[trackIdx] = slot;
        w.starts.push([trackIdx, slot, performance.now()]);
        w._trackPlayTimers.set(trackIdx, { slot, originMs: at, audioOffsetMs: 0, loopBeats: 4, msPerBeat: w.daw._secondsPerBeat() * 1000, timeouts: new Set(), active: new Map() });
    };
    w._startTrackPlayback = start;
    w._triggerPad = start;
    w.daw.tracks.forEach(track => track.clips.forEach(clip => { clip.length = 4; }));
    return w;
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the song of the scenes plays them one after another, round and round, each as long as its longest clip; off, the last one goes on', async () => {
    const w = songSetup();
    w._trackPlayTimers.delete(1);
    w.daw.clipState[1] = -1;
    w.daw.tracks[3].song.mode = 'off';
    w.daw.tracks[1].clips[0].length = 8;   // the longest clip of the second scene: two bars
    w.daw.setScenes([{ clips: [1, -1, -1, -1] }, { clips: [2, 0, -1, -1] }, { clips: [2, -1, -1, -1] }]);
    w._setSceneSong(true);
    const first = w._trackPlayTimers.get(0).stopAtMs;
    await wait(first - performance.now() + 1130);   // scenes of 1, 2 and 1 bars, then the first again
    w._setSceneSong(false);
    const at = (track, slot) => w.starts.filter(s => s[0] === track && s[1] === slot).map(s => Math.round((s[2] - first) / 200) + 0);
    assert.deepEqual(at(0, 1), [0, 4], 'the first scene, and again after 4 bars');
    assert.deepEqual(at(0, 2), [1, 5], 'the same clip in the third scene goes on');
    assert.deepEqual(at(1, 0), [1, 5]);
    assert.equal(w.daw.sceneSong.pos, 1);
    const count = w.starts.length;
    await wait(500);
    assert.equal(w.starts.length, count, 'off: nothing follows by itself');
    // On again: from the scene that plays.
    w._setSceneSong(true);
    await wait(250);
    assert.equal(w.daw.sceneSong.pos, 2);
    w._endScene();
    for (const p of w._trackPlayTimers.values()) { clearTimeout(p.stopTimer); clearTimeout(p.prepareTimer); }
});

test('the song of the scenes waits for Play, keeps its beat through a pause and a new tempo', async () => {
    const w = songSetup({ playing: false });
    w.daw.setScenes([{ clips: [1, -1, -1, -1] }, { clips: [2, -1, -1, -1] }]);
    w.daw.tracks[0].clips[1].length = 32;
    w._setSceneSong(true);
    assert.deepEqual(w.daw.clipState, [1, -1, -1, -1], 'the first scene is chosen');
    w.daw.playing = true;
    w._runScene(0, performance.now());
    await wait(100);   // 2 of 32 beats
    w._pauseScenes(performance.now());
    await wait(200);
    w._resumeScenes();
    const left = () => w._sceneRun.beats - (performance.now() - w._sceneRun.start) / w._sceneRun.msPerBeat;
    assert.ok(Math.abs(left() - 30) < 0.6, `${left()} beats left`);
    w.daw.tempo = 600;
    w._retempoScenes(performance.now());
    assert.ok(Math.abs(left() - 30) < 0.7, `${left()} beats left`);
    assert.equal(w._sceneRun.msPerBeat, 100);
    w._endScene();
});

test('with an external clock the ticks lead from scene to scene', () => {
    const w = songSetup();
    w._externalClockActive = true;
    w._externalMidiClock = { tickCount: 100 };
    w._trackPlayTimers = new Map();
    w.daw.setScenes([{ clips: [1, -1, -1, -1] }, { clips: [2, -1, -1, -1] }]);
    w.daw.sceneSong.on = true;
    w._runScene(0, 100);
    const launched = [];
    w._launchScene = (index, end) => launched.push([index, end]);
    w._tickSceneSong(150);
    assert.deepEqual(launched, []);
    w._tickSceneSong(184);
    assert.deepEqual(launched, [[1, 196]]);
});

test('a scene started again while it plays: its clips begin together once more', () => {
    const w = setup();
    const [short, long] = [w._trackPlayTimers.get(0), w._trackPlayTimers.get(1)];
    short.loopBeats = 3;   // out of step with the other one
    w.daw.setScenes([{ clips: [0, 0, -1, -1] }]);
    w._launchScene(0);
    assert.equal(w.daw.sceneSong.next, 0);
    assert.deepEqual(short.nextClip, { slot: 0 });
    assert.ok(Math.abs(short.stopAtMs - (long.originMs + 200)) < 1, 'at the end of the longest clip');
    assert.equal(long.stopAtMs, undefined, 'it begins anew there by itself');
    w._endScene();
    assert.equal(w.daw.sceneSong.next, null);
    clearTimeout(short.stopTimer); clearTimeout(short.prepareTimer);
});

test('the scene that plays is followed when the list is changed', () => {
    const w = setup({ playing: false });
    const [a, b, c] = [0, 1, 2].map(slot => ({ clips: [slot, -1, -1, -1] }));
    w.daw.setScenes([a, b, c]);
    w.daw.sceneSong.pos = 0;
    w._sceneRun = { index: 0 };
    w._changeScenes([b, c, a]);
    assert.deepEqual([w.daw.sceneSong.pos, w._sceneRun.index], [2, 2]);
    w._changeScenes([b, c]);
    assert.equal(w.daw.sceneSong.pos, 1, 'deleted: the nearest place');
    w._changeScenes([]);
    assert.equal(w.daw.sceneSong.pos, 0);
});

test('the song of the scenes switches the songs of the tracks off, and they come back together when it is switched off', async () => {
    const w = songSetup();
    w._startRest = (trackIdx, at, pos) => w.starts.push([trackIdx, 'rest', at, pos]);
    Object.assign(w.daw.tracks[1].song, { steps: [2, 0], mode: 'off' });   // not on: stays off
    Object.assign(w.daw.tracks[2].song, { steps: [-1, 1], mode: 'play' });
    w.daw.setScenes([{ clips: [1, 1, 1, 2] }]);
    w._setSceneSong(true);
    assert.deepEqual(w.daw.tracks.map(t => t.song.mode), ['off', 'off', 'off', 'off']);
    assert.deepEqual(w._trackPlayTimers.get(3).nextClip, { slot: 2 }, 'the scene leads the track now');
    await wait(430);   // the longest clip that played has two bars
    assert.deepEqual(w.daw.clipState, [1, 1, 1, 2]);
    w._setSceneSong(false);
    assert.deepEqual(w.daw.tracks.map(t => t.song.mode), ['off', 'off', 'play', 'play']);
    const [third, fourth] = [2, 3].map(i => w._trackPlayTimers.get(i));
    assert.deepEqual([third.nextClip, fourth.nextClip], [{ slot: -1, song: true, songPos: 0 }, { slot: 0, song: true, songPos: 0 }]);
    assert.equal(third.stopAtMs, fourth.stopAtMs);
    assert.ok(Math.abs((fourth.stopAtMs - w._sceneRun.start) % 200) < 1 || Math.abs((fourth.stopAtMs - w._sceneRun.start) % 200 - 200) < 1, 'when the scene ends');
    w._endScene();
    for (const p of w._trackPlayTimers.values()) { clearTimeout(p.stopTimer); clearTimeout(p.prepareTimer); clearTimeout(p.patternTimer); }
});

test('stopped, the songs of the tracks wait for Play again', () => {
    const w = setup({ playing: false });
    Object.assign(w.daw.tracks[2].song, { steps: [1], mode: 'play' });
    w.daw.setScenes([{ clips: [2, 2, 2, 2] }]);
    w._setSceneSong(true);
    assert.deepEqual(w.daw.clipState, [2, 2, 2, 2]);
    w._setSceneSong(false);
    assert.deepEqual(w.daw.tracks.map(t => t.song.mode), ['off', 'off', 'play', 'play']);
    assert.deepEqual(w.daw.clipState, [2, 2, 1, 0], 'the first steps of their songs');
});

test('the songs of the tracks and that of the scenes never play together: Song on a track ends the one of the scenes', () => {
    for (const [track, modes] of [[3, ['off', 'off', 'off', 'play']], [1, ['off', 'play', 'off', 'play']]]) {
        const w = setup({ playing: false });
        w.daw.tracks[1].song.steps = [1];
        w.daw.setScenes([{ clips: [2, 2, 2, 2] }]);
        w._setSceneSong(true);
        w._songAction(track, 'toggle');
        assert.equal(w.daw.sceneSong.on, false);
        assert.deepEqual(w.daw.tracks.map(t => t.song.mode), modes);
    }
    const w = setup({ playing: false });
    w.daw.setScenes([{ clips: [2, 2, 2, 2] }]);
    w._setSceneSong(true);
    w._setSong(0, [1, 2], false);
    assert.equal(w.daw.sceneSong.on, true, 'an order that is only written changes nothing');
    w._setSong(0, [1, 2], true);
    assert.deepEqual([w.daw.sceneSong.on, w.daw.tracks[0].song.mode, w.daw.tracks[3].song.mode], [false, 'play', 'play']);
});

test('in the song of the scenes the next scene and its clips are shown from the beginning of the one that plays', async () => {
    const w = songSetup();
    w.daw.tracks[3].song.mode = 'off';
    w._trackPlayTimers.delete(1);
    w.daw.clipState[1] = -1;
    w.daw.setScenes([{ clips: [0, -1, 1, -1] }, { clips: [1, 2, 1, -1] }]);
    const shown = () => { const state = w.daw.getState(); state.tracks.forEach((t, i) => { t.pendingSlot = w._trackPlayTimers.get(i)?.nextClip?.slot ?? null; }); w._showSceneAhead(state); return state; };
    assert.equal(shown().sceneSong.next, null, 'without the song nothing follows');
    w._launchScene(0);
    await wait(260);
    assert.equal(shown().sceneSong.next, null);
    // As if the scene had just begun: the next one is not queued yet.
    clearTimeout(w._sceneRun.timer);
    w.daw.sceneSong.on = true;
    const state = shown();
    assert.equal(w.daw.sceneSong.next, null, 'only shown');
    assert.equal(state.sceneSong.next, 1);
    assert.deepEqual(state.tracks.map(t => t.pendingSlot), [1, 2, null, null], 'the clip that goes on is not marked');
    w._launchScene(1);
    const queued = shown();
    assert.deepEqual([queued.tracks[1].pendingSlot, queued.tracks[1].playing], [2, false], 'queued on a silent track: not playing yet');
    w._endScene();
    assert.equal(shown().sceneSong.next, null, 'stopped');
    w._cancelPendingStart(1);
    for (const p of w._trackPlayTimers.values()) { clearTimeout(p.stopTimer); clearTimeout(p.prepareTimer); clearTimeout(p.patternTimer); }
});

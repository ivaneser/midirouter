import test from 'node:test';
import assert from 'node:assert/strict';
import { MIDIRouterWorker } from '../worker-midi.js';

// A note that ends where the clip loops while the same note starts at the loop start must not send the
// note-off that would cut the note beginning at that moment.
function play(notes) {
    const timers = [];
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, delay) => { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; };
    globalThis.clearTimeout = timer => { if (timer) timer.cleared = true; };
    try {
        const sent = [];
        const worker = Object.create(MIDIRouterWorker.prototype);
        worker._sendToSynthOutputs = bytes => sent.push(bytes);
        const playback = { slot: 0, timeouts: new Set(), noteOnTimers: new Set(), active: new Map(), originMs: performance.now(), audioOffsetMs: 0, loopBeats: 4, msPerBeat: 500 };
        playback.schedule = (fn, delay) => { const timer = setTimeout(fn, delay); playback.timeouts.add(timer); };
        worker._scheduleClipNotes(playback, { length: 4, notes }, 0);
        // Run the pending timers (note-ons, and the note-offs they schedule) for two passes.
        for (let round = 0; round < 6 && timers.length; round++) for (const timer of timers.splice(0)) if (!timer.cleared && timer.delay < 5000) timer.fn();
        return { sent, playback };
    } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
}

const note = (n, start, dur) => ({ note: n, start, dur, velocity: 100, channel: 1 });
const offs = sent => sent.filter(bytes => (bytes[0] & 0xf0) === 0x80).map(bytes => bytes[1]);

test('the note-off of a note ending at the loop end is dropped when the same note starts the loop', () => {
    const { sent, playback } = play([note(60, 0, 1), note(60, 3, 1), note(64, 3, 1)]);
    assert.ok(sent.some(bytes => bytes[0] === 0x90 && bytes[1] === 60), 'notes still play');
    // At the boundary the C4 still sounding is ended right before it starts again: no off later cuts the new one.
    const c4 = sent.filter(bytes => bytes[1] === 60).map(bytes => (bytes[0] & 0xf0) === 0x90 ? 'on' : 'off');
    assert.ok(!c4.join(' ').includes('on on'), 'never two note-ons of C4 in a row');
    assert.ok(offs(sent).includes(64), 'a note without a partner keeps its note-off');
    assert.ok(playback.held.has('1:60'), 'the bridged note is remembered as sounding, so a stop still releases it');
    assert.ok(!playback.held.has('1:64'));
});

// Fires timers in a chosen order, like timers of the same millisecond that run in any order.
function playOrdered(notes, pickNext) {
    const timers = [];
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    let now = 0;
    globalThis.setTimeout = (fn, delay) => { const timer = { fn, at: now + Math.max(0, delay), cleared: false, seq: timers.length }; timers.push(timer); return timer; };
    globalThis.clearTimeout = timer => { if (timer) timer.cleared = true; };
    try {
        const sent = [];
        const worker = Object.create(MIDIRouterWorker.prototype);
        worker._instrumentPlays = () => false;
        worker._sendToSynthOutputs = bytes => sent.push(bytes);
        const t0 = performance.now();
        const playback = { slot: 0, timeouts: new Set(), noteOnTimers: new Set(), active: new Map(), originMs: t0, audioOffsetMs: 0, loopBeats: 4, msPerBeat: 100 };
        playback.schedule = (fn, delay, isOn) => { const timer = setTimeout(fn, delay - (performance.now() - t0) + 0); timer.isOn = isOn; timer.at = Math.round(timer.at); playback.timeouts.add(timer); };
        worker._scheduleClipNotes(playback, { length: 4, notes }, 0);
        // Two passes: the earliest timers first; among timers due together, pickNext chooses.
        while (true) {
            const due = timers.filter(t => !t.cleared && !t.done && t.at < 800);
            if (!due.length) break;
            const at = Math.min(...due.map(t => t.at));
            const timer = pickNext(due.filter(t => Math.abs(t.at - at) <= 1));
            timer.done = true; now = timer.at; timer.fn();
        }
        return sent;
    } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
}

// What a synth that gives every note-on a voice of its own keeps sounding at the end.
function ringing(sent) {
    const voices = new Map();
    for (const [status, key] of sent) {
        if ((status & 0xf0) === 0x90) voices.set(key, (voices.get(key) || 0) + 1);
        else if ((status & 0xf0) === 0x80) voices.set(key, Math.max(0, (voices.get(key) || 0) - 1));
    }
    return [...voices].filter(([, n]) => n > 0).map(([key]) => key);
}

test('a repeated note that starts where the same note ends never stacks two note-ons, in either timer order', () => {
    const fast = [0, 0.25, 0.5, 0.75, 1, 1.25].map(start => note(62, start, 0.25));   // back-to-back sixteenths
    for (const [name, pick] of [['off first', due => due.find(t => !t.isOn) ?? due[0]], ['on first', due => due.find(t => t.isOn) ?? due[0]]]) {
        const sent = playOrdered(fast, pick);
        let sounding = 0, stacked = 0;
        for (const [status] of sent) {
            if ((status & 0xf0) === 0x90) { if (sounding) stacked++; sounding = 1; } else sounding = 0;
        }
        assert.equal(stacked, 0, `${name}: every note-on comes after the note before it has ended`);
        assert.deepEqual(ringing(sent), [], `${name}: nothing is left ringing`);
        assert.equal(sent.filter(([s]) => (s & 0xf0) === 0x90).length, 12, `${name}: every note of the two passes plays`);
    }
});

test('a note running over the loop end is ended before the next pass starts it again', () => {
    const sent = playOrdered([note(60, 0, 1), note(60, 3, 1)], due => due[0]);
    let sounding = 0, stacked = 0;
    for (const [status, key] of sent) {
        if (key !== 60) continue;
        if ((status & 0xf0) === 0x90) { if (sounding) stacked++; sounding = 1; } else sounding = 0;
    }
    assert.equal(stacked, 0);
});

test("a note longer than the rest of the clip is ended at the clip's end", () => {
    // Clip of 4 beats at 100 ms a beat: E4 from beat 3 lasting 3 beats would ring 200 ms into the next pass.
    const events = [];
    const timers = [];
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    let now = 0;
    globalThis.setTimeout = (fn, delay) => { const timer = { fn, at: now + Math.max(0, delay) }; timers.push(timer); return timer; };
    globalThis.clearTimeout = timer => { if (timer) timer.cleared = true; };
    try {
        const worker = Object.create(MIDIRouterWorker.prototype);
        worker._instrumentPlays = () => false;
        worker._sendToSynthOutputs = bytes => events.push({ at: now, on: (bytes[0] & 0xf0) === 0x90, key: bytes[1] });
        const t0 = performance.now();
        const playback = { slot: 0, timeouts: new Set(), noteOnTimers: new Set(), active: new Map(), originMs: t0, audioOffsetMs: 0, loopBeats: 4, msPerBeat: 100 };
        playback.schedule = (fn, delay) => setTimeout(fn, delay - (performance.now() - t0));
        worker._scheduleClipNotes(playback, { length: 4, notes: [note(64, 3, 3)] }, 0);
        while (true) {
            const due = timers.filter(t => !t.cleared && !t.done && t.at < 600).sort((a, b) => a.at - b.at)[0];
            if (!due) break;
            due.done = true; now = due.at; due.fn();
        }
    } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
    const off = events.find(e => !e.on && e.key === 64);
    assert.ok(off, 'it gets a note-off');
    assert.ok(Math.abs(off.at - 400) <= 2, `at the clip's end (400 ms), not ${Math.round(off.at)} ms`);
});

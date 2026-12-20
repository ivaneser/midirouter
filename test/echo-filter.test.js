import '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EchoFilter } from '../echo-filter.js';
import { CCMapper } from '../cc-mapper.js';
import { MIDIRouterWorker } from '../worker-midi.js';

/** A worker with no hardware: `echoing` ports send everything they receive straight back, as SEQTRAK does. */
function routerWith({ plain = [], echoing = [] }) {
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker.outputs = new Map();
    worker._mappings = new Map();
    worker.ccMapper = new CCMapper();
    worker.controllerEngine = { inputEvent: () => null, isExcludedOutput: () => false, profileForInput: () => null };
    worker.padMap = new Map();
    worker.controllerInputs = new Set();
    worker.daw = { recording: true };
    worker._correctIncomingNote = (device, channel, note) => note;
    const recorded = [];
    worker._recordPerformanceEvent = (status, note) => recorded.push([status, note]);
    const got = {};
    const pending = [];
    for (const name of [...plain, ...echoing]) {
        got[name] = [];
        const output = { sendMessage(bytes) {
            got[name].push([...bytes]);
            if (echoing.includes(name)) pending.push([name, [...bytes]]);
        } };
        worker._rememberSends(name, output);
        worker.outputs.set(name, output);
    }
    /** Deliver the echoes, and the echoes of those, until it is quiet. */
    const settle = () => {
        let count = 0;
        while (pending.length) {
            assert.ok(++count < 500, 'MIDI loop');
            const [name, bytes] = pending.shift();
            worker._onIncomingMessage(name, 0, bytes);
        }
    };
    const allNotesOff = () => {
        for (const output of worker.outputs.values()) {
            for (let channel = 0; channel < 16; channel++) output.sendMessage(Buffer.from([0xB0 | channel, 123, 0]));
        }
        settle();
        for (const name of Object.keys(got)) got[name].length = 0;
    };
    return { worker, got, recorded, settle, allNotesOff };
}

test('a synth that sends back what it gets neither loops nor plays the other synths', () => {
    const { worker, got, recorded, settle, allNotesOff } = routerWith({ plain: ['Blofeld'], echoing: ['SEQTRAK'] });
    allNotesOff();
    worker.outputs.get('SEQTRAK').sendMessage(Buffer.from([0x97, 60, 100]));
    worker.outputs.get('SEQTRAK').sendMessage(Buffer.from([0x87, 60, 0]));
    worker.outputs.get('SEQTRAK').sendMessage(Buffer.from([0xB7, 74, 30]));
    settle();
    assert.equal(got.SEQTRAK.length, 3, 'only what was sent');
    assert.deepEqual(got.Blofeld, [], 'nothing leaks to the Blofeld');
    assert.deepEqual(recorded, [], 'nor into a recording');
});

test('two synths that both echo settle too', () => {
    const { got, worker, settle, allNotesOff } = routerWith({ echoing: ['SEQTRAK', 'Other'] });
    allNotesOff();
    worker._onIncomingMessage('Keyboard', 0, [0x90, 60, 100]);
    settle();
    assert.deepEqual(got, { SEQTRAK: [[0x90, 60, 100]], Other: [[0x90, 60, 100]] });
});

test('playing the echoing synth itself still reaches the others and is recorded', () => {
    const { worker, got, recorded, settle, allNotesOff } = routerWith({ plain: ['Blofeld'], echoing: ['SEQTRAK'] });
    allNotesOff();
    worker._onIncomingMessage('SEQTRAK', 0, [0x97, 64, 90]);
    worker._onIncomingMessage('SEQTRAK', 0, [0x87, 64, 0]);
    settle();
    assert.deepEqual(got.Blofeld, [[0x97, 64, 90], [0x87, 64, 0]]);
    assert.deepEqual(got.SEQTRAK, [], 'not sent back to where it came from');
    assert.equal(recorded.length, 2);
});

test('only a port that proves to echo is filtered, each echo once', () => {
    const filter = new EchoFilter();
    for (let i = 0; i < 4; i++) filter.sent('S', [0xB0 | i, 123, 0], 0);
    assert.deepEqual([0, 1, 2, 3].map((i) => filter.isEcho('S', [0xB0 | i, 123, 0], 5)), [false, false, false, true]);
    filter.sent('S', [0x90, 60, 100], 100);
    assert.equal(filter.isEcho('S', [0x90, 60, 100], 110), true);
    assert.equal(filter.isEcho('S', [0x90, 60, 100], 120), false, 'the same note played on it right after');
    filter.sent('S', [0x90, 60, 0], 200);
    assert.equal(filter.isEcho('S', [0x80, 60, 64], 210), true, 'a note-off in its other form');
    filter.sent('S', [0x90, 61, 100], 300);
    assert.equal(filter.isEcho('S', [0x90, 61, 100], 900), false, 'too late for an echo');
    assert.equal(filter.isEcho('S', [0xF8], 900), false);
    filter.forget('S');
    assert.equal(filter.echoes('S'), false);
});

test('a synth that does not answer is never taken for an echoing one by chance', () => {
    const filter = new EchoFilter();
    for (let i = 0; i < 200; i++) {
        filter.sent('B', [0x90, 60, 100], i * 250);
        filter.sent('B', [0x80, 60, 0], i * 250 + 120);
        // Played along on its own keys now and then.
        if (i % 4 === 0) assert.equal(filter.isEcho('B', [0x80, 60, 0], i * 250 + 130), false);
    }
    assert.equal(filter.echoes('B'), false);
});

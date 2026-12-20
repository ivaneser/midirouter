import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceSequencers } from '../device-sequencers.js';
import { effectWrite } from '../device-sequencer.js';
import { VirtualSeqtrak } from '../testing/virtual-seqtrak.js';
import { DAWEngine } from '../daw.js';

function hub() {
    let seq;
    const sounds = [];
    const h = new DeviceSequencers({
        daw: new DAWEngine(), folder: '/nonexistent', protocolOf: () => 'patterns-7f1c0c',
        send: (port, bytes) => seq.receive(bytes), link: { replyMs: 30, gapMs: 0 },
        onSound: (port, part) => sounds.push([port, part]),
    });
    seq = new VirtualSeqtrak(bytes => h.receive('SEQTRAK', bytes));
    return { h, seq, sounds };
}

test('the effect types of tracks are read as the values of Track FX Type (sndp 0) and Track FX B Type (sndp 128)', async () => {
    const { h, seq } = hub();
    seq.mem.set(`49 ${0x22} 0`, [0, 0]);   // track 3: No Effect on A
    const result = await h.run('SEQTRAK', 'track_effects', { parts: [1, 3] });
    assert.deepEqual(result.values, { 1: { 0: 130, 128: 1711 }, 3: { 0: 0, 128: 1711 } });
});

test('a Parameter Change that sets an effect type is recognised; other messages are not', () => {
    assert.deepEqual(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x31, 0x34, 0, 13, 47, 0xf7]), { track: 4, sndp: 128, value: 1711 });
    assert.deepEqual(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x31, 0x20, 0, 1, 2, 0xf7]), { track: 0, sndp: 0, value: 130 });
    assert.equal(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x31, 0x20, 1, 1, 2, 0xf7]), null, 'another parameter of insertion A');
    assert.equal(effectWrite([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 0x30, 0x50, 0x0f, 1, 0xf7]), null);
    assert.equal(effectWrite([0xb0, 107, 64]), null);
});

test('a track that gets another sound on the instrument is reported', () => {
    const { h, sounds } = hub();
    assert.equal(h.receive('SEQTRAK', [0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 1, 0x17, 0x33, 0, 5, 0xf7]), false);
    assert.deepEqual(sounds, [['SEQTRAK', 8]]);
});

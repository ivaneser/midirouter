import test from 'node:test';
import assert from 'node:assert/strict';
import { cutPart, noteStart } from '../preset-recording.js';
import { phrase } from '../testing/phrase.js';

const RATE = 44100;
const near = (samples, seconds, within) => assert.ok(Math.abs(samples / RATE - seconds) <= within, `${samples / RATE} is not near ${seconds}`);

test('note 60 is found at both timings of the recordings', async () => {
    for (const step of [0.61, 0.67]) {
        const { from, detected } = await noteStart(phrase({ step }));
        assert.equal(detected, true);
        near(from, 3 * step, 0.012);
        assert.ok(from <= 3 * step * RATE, 'the attack is not lost');
    }
});

test('where no note stands out the usual place is taken, and told', async () => {
    const drone = Int16Array.from({ length: 5 * RATE }, (_, i) => 6000 * Math.sin(i * 0.04));
    const { from, detected } = await noteStart(drone);
    assert.equal(detected, false);
    assert.ok([1.805, 1.99].some(at => Math.abs(from / RATE - at) < 0.03));
});

test('a part begins at the attack and ends where the sound has died away, or at the limit', async () => {
    const pcm = phrase({ lead: 0.3, tail: 1.5, seconds: 8 });   // 0.3 s of silence in front, much behind
    const chord = await cutPart(pcm, 'chord');
    near(chord.from, 0.3, 0.02);
    // The last note is let go 1.2 s after its beginning and falls by 60 dB in 1.5 s.
    near(chord.to, 0.3 + 3 * 0.61 + 1.2 + 1.5, 0.15);
    assert.equal(chord.end, 'natural');
    assert.equal(chord.pcm.at(-1), 0);
    const short = await cutPart(pcm, 'chord', 2);
    assert.deepEqual([short.pcm.length, short.end], [2 * RATE, 'limit']);
    assert.equal((await cutPart(phrase({ seconds: 2.5 }), 'chord')).end, 'recording');
    assert.equal(await cutPart(new Int16Array(4 * RATE), 'note'), null);
});

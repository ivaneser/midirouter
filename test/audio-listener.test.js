import test from 'node:test';
import assert from 'node:assert/strict';
import { sliderToGain, driftRatio, PcmQueue, AudioListener, newAudioContext } from '../frontend/js/audio-listener.js';

test('the volume slider is unchanged sound in the middle and boosts up to +24 dB at the end', () => {
    assert.equal(sliderToGain(0), 0);
    assert.equal(sliderToGain(0.25), 0.5);
    assert.equal(sliderToGain(0.5), 1);
    assert.equal(sliderToGain(1), 16);
    assert.ok(Math.abs(20 * Math.log10(sliderToGain(1)) - 24.08) < 0.01);
    assert.equal(sliderToGain(-3), 0, 'out of range is clamped');
    assert.equal(sliderToGain(9), 16);
});

// 16-bit little-endian stereo bytes of `frames` frames starting at `first`: left = n, right = -n.
function pcm(first, frames) {
    const bytes = new Uint8Array(frames * 4), view = new DataView(bytes.buffer);
    for (let i = 0; i < frames; i++) { view.setInt16(i * 4, (first + i) % 30000, true); view.setInt16(i * 4 + 2, -((first + i) % 30000), true); }
    return bytes;
}
const values = block => Array.from(block, v => v * 32768);

test('lossless playing gives every sample as captured, however the bytes arrive', () => {
    const queue = new PcmQueue(2, 48000);
    const all = pcm(0, 200000);
    const left = [], right = [];
    for (let at = 0, n = 0; at < all.length; n++) {
        const size = [1, 7, 8191, 16384, 3, 99999][n % 6];
        queue.push(all.subarray(at, at += size));
        for (let block = queue.pull(1200); block; block = queue.pull(1200)) { left.push(...values(block[0])); right.push(...values(block[1])); }
    }
    assert.ok(left.length > 195000);
    assert.ok(left.every((v, i) => v === i % 30000), 'left channel is exact');
    assert.ok(right.every((v, i) => v === 0 - (i % 30000)), 'right channel is exact');
});

test('a speed correction has no seam, and the samples are exact again after it', () => {
    const queue = new PcmQueue(2, 48000);
    queue.push(pcm(0, 20000));
    const out = [];
    for (const ratio of [1, 1.0005, 1.0005, 1, 1]) out.push(...values(queue.pull(1000, ratio)[0]));
    const steps = out.slice(1).map((v, i) => v - out[i]);
    assert.ok(steps.every(step => step > 0.99 && step < 1.01), 'a ramp stays a ramp across blocks');
    assert.ok(out.slice(4000).every(Number.isInteger), 'whole samples once the speed is 1 again');
});

test('the speed is changed only for a buffer well off its size, until it is back', () => {
    assert.equal(driftRatio(0.1, 1), 1);
    assert.equal(driftRatio(0.4, 1), 1.0005);
    assert.equal(driftRatio(0.1, 1.0005), 1.0005);
    assert.equal(driftRatio(0.01, 1.0005), 1);
    assert.equal(driftRatio(-0.4, 1), 0.9995);
});

test('the lossless player schedules the blocks back to back and stops them with the stream', async t => {
    const started = [], stopped = [];
    const node = () => ({ connect() {}, disconnect() {}, getFloatTimeDomainData() {} });
    const context = {
        sampleRate: 48000, currentTime: 5, destination: node(), resume: async () => {},
        createGain: node, createAnalyser: node,
        createBuffer: (channels, frames) => ({ frames, data: [], copyToChannel(data, c) { this.data[c] = data; } }),
        createBufferSource() { return { ...node(), start(at) { started.push({ at, buffer: this.buffer }); }, stop() { stopped.push(this); } }; },
    };
    let url;
    const chunks = [pcm(0, 48000 * 3), pcm(48000 * 3, 24000)];
    t.mock.method(globalThis, 'fetch', async (address, { signal }) => {
        url = address;
        return {
            ok: true, headers: new Headers({ 'X-Sample-Rate': '48000', 'X-Channels': '2' }),
            body: { getReader: () => ({ read: () => chunks.length ? Promise.resolve({ value: chunks.shift(), done: false })
                : new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) }) },
        };
    });
    const states = [];
    const listener = new AudioListener(null, { onState: state => states.push(state) });
    listener.context = context;
    listener.setBuffer('lossless-3');
    const running = listener.start();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(url, '/audio/live?lossless=1&backfill=3');
    assert.ok(states.includes('live'));
    assert.ok(started.length >= 13);
    started.forEach((block, i) => assert.ok(Math.abs(block.at - (5.1 + i * 0.25)) < 1e-9, `block ${i} follows the one before`));
    assert.equal(Math.round(started[1].buffer.data[0][0] * 32768), 12000);
    listener.stop();
    await running;
    assert.equal(stopped.length, started.length);
});

test('the sound context runs at the capture rate, except on an iPhone or iPad', () => {
    class Context { constructor(options) { this.options = options; } }
    const mac = { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', maxTouchPoints: 0 };
    const phone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 };
    const pad = { ...mac, maxTouchPoints: 5 };
    assert.deepEqual(newAudioContext('playback', Context, mac).options, { latencyHint: 'playback', sampleRate: 48000 });
    assert.deepEqual(newAudioContext('playback', Context, phone).options, { latencyHint: 'playback' });
    assert.deepEqual(newAudioContext('interactive', Context, pad).options, { latencyHint: 'interactive' });
    class Picky extends Context { constructor(options) { if (options.sampleRate) throw new Error('no'); super(options); } }
    assert.deepEqual(newAudioContext('interactive', Picky, mac).options, { latencyHint: 'interactive' });
});

test('at an output rate of 44.1 kHz the lossless blocks continue one another', () => {
    const queue = new PcmQueue(2, 48000, 44100);
    queue.push(pcm(0, 29000));
    const out = [];
    for (let block = queue.pull(1102); block; block = queue.pull(1102)) out.push(...values(block[0]));
    assert.ok(out.length > 25000);
    assert.ok(out.slice(1).every((v, i) => Math.abs(v - out[i] - 48000 / 44100) < 0.01), 'a ramp stays an even ramp');
});

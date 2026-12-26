/** A recording as mcpi makes them of presets: MIDI 48, 52, 55, 60 one after another, `step` seconds apart, the last one twice as long.
 *  Each falls by 60 dB in `tail` seconds when it is let go. Int16Array, mono, 44100. */
export function phrase({ step = 0.61, lead = 0, tail = 0.3, seconds = 5, rate = 44100 } = {}) {
    const out = new Float32Array(Math.round(seconds * rate));
    [48, 52, 55, 60].forEach((note, n) => {
        const hz = 440 * 2 ** ((note - 69) / 12), held = n === 3 ? 1.2 : step * 0.9;
        for (let i = Math.round((lead + n * step) * rate), t = 0; i < out.length && t < held + 2 * tail; i++, t += 1 / rate) {
            const level = Math.min(1, t / 0.003) * (t < held ? 1 : 10 ** (-3 * (t - held) / tail));
            for (let k = 1; k <= 5; k++) out[i] += 5000 / k * level * Math.sin(2 * Math.PI * hz * k * t);
        }
    });
    return Int16Array.from(out, Math.round);
}

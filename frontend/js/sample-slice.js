/* === Cutting audio into samples: finding the hits, the places to cut, and the finished pieces. The page and the router
   (samples.js, the MCP tool) use the same code. Audio is an Int16Array, mono, 44100 samples a second. === */
export const RATE = 44100;
export const METHODS = ['hits', 'equal', 'beats', 'at'];
const HOP = 220, FRAME = 441;                    // 5 ms steps, 10 ms long
const MIN_GAP = 12;                              // steps between two hits: 60 ms
const MIN_SLICE = 441, MAX_SLICES = 64, FADE = 88;
const SILENCE_DB = -50;                          // under the loudest moment
const db = value => 20 * Math.log10(Math.max(value, 1e-6));

/** How loud each 5 ms are (dB): all of it, and its high part, where a hit shows best. */
function levels(pcm) {
    const count = Math.max(1, Math.ceil(pcm.length / HOP)), all = new Float32Array(count), high = new Float32Array(count);
    for (let i = 0; i < count; i++) {
        const from = i * HOP, to = Math.min(pcm.length, from + FRAME);
        let sum = 0, edge = 0;
        for (let k = from; k < to; k++) { const now = pcm[k] / 32768, step = now - (k ? pcm[k - 1] / 32768 : 0); sum += now * now; edge += step * step; }
        const length = Math.max(1, to - from);
        all[i] = db(Math.sqrt(sum / length));
        high[i] = db(Math.sqrt(edge / length));
    }
    return { all, high };
}

/** Where the sound begins and ends: silence in front and behind is left out. */
export function soundRange(pcm, { all } = levels(pcm)) {
    const quiet = all.reduce((max, v) => Math.max(max, v), -120) + SILENCE_DB;
    let first = 0, last = all.length - 1;
    while (first < last && all[first] < quiet) first++;
    while (last > first && all[last] < quiet) last--;
    return { from: first * HOP, to: Math.min(pcm.length, last * HOP + FRAME) };
}

/** The hits: [{ at (in samples), strength (0-1, against the strongest), levelDb }] in the order of time. */
export function findHits(pcm) {
    const { all, high } = levels(pcm), top = all.reduce((max, v) => Math.max(max, v), -120), floor = Math.max(top + SILENCE_DB, -80);
    const before = (list, i) => (i < 0 ? floor : Math.max(floor, list[i]));
    // How much louder it is than in the 15 ms before; quiet noise does not count.
    const rise = Array.from(all, (_, i) => {
        if (all[i] < floor + 10) return 0;
        const past = list => Math.max(before(list, i - 1), before(list, i - 2), before(list, i - 3));
        return Math.max(0, Math.max(floor, all[i]) - past(all)) + Math.max(0, Math.max(floor, high[i]) - past(high));
    });
    const hits = [];
    for (let i = 0; i < rise.length; i++) {
        if (rise[i] < 6) continue;
        let peak = i;
        for (let k = i; k < Math.min(rise.length, i + 4); k++) if (rise[k] > rise[peak]) peak = k;
        const last = hits.at(-1);
        if (last && i - last.step < MIN_GAP) continue;
        hits.push({ step: i, rise: rise[peak], levelDb: Math.max(...all.slice(i, i + 10)) });
        i = peak;
    }
    const strongest = Math.max(1, ...hits.map(h => h.rise));
    return hits.map(h => ({ at: attackIn(pcm, h.step * HOP), strength: Math.round(h.rise / strongest * 100) / 100, levelDb: Math.round(h.levelDb) }));
}

// The exact beginning of a hit: the first sample that stands out in its 10 ms, a millisecond earlier.
function attackIn(pcm, from) {
    const end = Math.min(pcm.length, from + FRAME);
    let loudest = 0, before = 0;
    for (let k = from; k < end; k++) loudest = Math.max(loudest, Math.abs(pcm[k]));
    for (let k = Math.max(0, from - HOP); k < from; k++) before = Math.max(before, Math.abs(pcm[k]));
    for (let k = from; k < end; k++) if (Math.abs(pcm[k]) > Math.max(before * 1.2, loudest * 0.2)) return Math.max(0, k - 44);
    return from;
}

/** What the audio is like, for somebody who cannot see or hear it. Times in seconds. */
export function analyze(pcm) {
    const range = soundRange(pcm), round = v => Math.round(v * 1000) / 1000;
    let peak = 0;
    for (const v of pcm) peak = Math.max(peak, Math.abs(v));
    return { seconds: round(pcm.length / RATE), peakDb: Math.round(db(peak / 32768) * 10) / 10, soundFrom: round(range.from / RATE), soundTo: round(range.to / RATE),
        hits: findHits(pcm).map(h => ({ ...h, at: round(h.at / RATE) })) };
}

/** The pieces [{ from, to }] in samples.
 *  hits: from hit to hit, the `count` strongest; equal: `count` parts of the same length; beats: `beats` long at `bpm`;
 *  at: `at` lists the seconds where pieces begin (each ends where the next begins) or [from, to] for every piece. */
export function sliceAudio(pcm, { method = 'hits', count = 7, bpm, beats = 1, at } = {}) {
    const wrong = text => { throw new RangeError(text); };
    if (!METHODS.includes(method)) wrong(`the method is one of ${METHODS.join(', ')}`);
    if ((method === 'hits' || method === 'equal') && !(Number.isInteger(count) && count >= 1 && count <= MAX_SLICES)) wrong(`count must be 1-${MAX_SLICES}`);
    const { from, to } = soundRange(pcm);
    let slices;
    if (method === 'at') {
        if (!Array.isArray(at) || !at.length || at.length > MAX_SLICES) wrong('at must list the seconds where the pieces begin');
        const time = value => (Number.isFinite(value) && value >= 0 && value <= pcm.length / RATE + 0.001 ? Math.min(pcm.length, Math.round(value * RATE)) : wrong(`at must be 0 to ${(pcm.length / RATE).toFixed(3)} seconds`));
        if (at.every(Array.isArray)) slices = at.map(([a, b]) => ({ from: time(a), to: time(b) }));
        else { const starts = at.map(time).sort((a, b) => a - b); slices = starts.map((start, i) => ({ from: start, to: starts[i + 1] ?? Math.max(to, start) })); }
    } else if (method === 'hits') {
        const hits = findHits(pcm), kept = hits.length > count ? [...hits].sort((a, b) => b.strength - a.strength).slice(0, count).sort((a, b) => a.at - b.at) : hits;
        const starts = kept.length ? kept.map(h => h.at) : [from];
        slices = starts.map((start, i) => ({ from: start, to: starts[i + 1] ?? to }));
    } else {
        if (method === 'beats' && !(bpm >= 20 && bpm <= 300 && beats >= 0.0625 && beats <= 64)) wrong('bpm must be 20-300 and beats 0.0625-64');
        // Loops keep their length: only the beat grid begins with the first sound.
        const start = method === 'beats' ? from : 0, length = method === 'beats' ? beats * 60 / bpm * RATE : pcm.length / count;
        const parts = method === 'beats' ? Math.min(MAX_SLICES, Math.max(1, Math.ceil((to - start) / length - 0.05))) : count;
        slices = Array.from({ length: parts }, (_, i) => ({ from: Math.round(start + i * length), to: Math.min(pcm.length, Math.round(start + (i + 1) * length)) }));
    }
    slices = slices.filter(s => s.to - s.from >= MIN_SLICE);
    return slices.length ? slices : wrong('there is nothing to cut: the pieces would be shorter than 10 ms');
}

/** A finished piece: faded over 2 ms at a cut so that it does not click, and as loud as it can be unless `normalize` is false. */
export function cutPiece(pcm, { from = 0, to = pcm.length } = {}, { normalize = true, gain } = {}) {
    const piece = pcm.slice(from, to);
    let peak = 1;
    for (const v of piece) peak = Math.max(peak, Math.abs(v));
    const factor = gain ?? (normalize ? 29204 / peak : 1);      // -1 dB
    const fadeIn = from > 0 ? Math.min(22, piece.length >> 2) : 0, fadeOut = to < pcm.length ? Math.min(FADE, piece.length >> 2) : 0;
    for (let i = 0; i < piece.length; i++) {
        let value = piece[i] * factor;
        if (i < fadeIn) value *= i / fadeIn;
        if (piece.length - 1 - i < fadeOut) value *= (piece.length - 1 - i) / fadeOut;
        piece[i] = Math.max(-32768, Math.min(32767, Math.round(value)));
    }
    return piece;
}
/** One gain for all pieces, so that they stay as loud to each other as they were. */
export function commonGain(pcm, slices) {
    let peak = 1;
    for (const { from, to } of slices) for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    return 29204 / peak;
}

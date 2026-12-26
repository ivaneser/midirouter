// The recordings mcpi has of presets: MIDI 48, 52, 55 (one beat each) and 60 (two), one after another. This cuts the 60, or all
// four ("chord"), out of one: from the attack to where the sound has died away.
//
// Where 60 begins is not written anywhere and differs: silence in front is cut away, a slow sound begins late, and the recordings
// were made with two different steps. Measured on 300 of them (5 synths) it is about 1.81 s or, on one synth, 1.99 s in.
// So a grid of three equal steps is laid where most speaks for it: new sound appears, and the pitch goes from each note to the next.
/** The MIDI note heard in a cut 'note', and the last one of a 'chord': the key that plays them as they were recorded. */
export const ROOT_NOTE = 60;
export const PARTS = ['note', 'chord'];
const RATE = 44100, SECONDS = 3.5, BEATS = [1, 2, 3], NOTES = [48, 52, 55];
const FFT = 1024, HOP = 0.005, SLOW_HOP = 0.02, SPAN = 10;      // SPAN: slow steps (0.2 s) compared before and after a change of pitch
const FROM = 0.3, TO = 2.6;                                     // seconds in which new sound is looked for
const USUAL = [{ step: 0.602, at: 1.805 }, { step: 0.663, at: 1.99 }], FAR = 1.5;   // FAR: the most that a place unlike these costs
const STEPS = [0.585, 0.68], OFFSETS = [-0.14, 0.16], FINE = 0.005;
const SURE = 1;                                                 // how much better a place must be than all others to be believed
const DRIFT = 0.13;                                             // an arpeggiator begins a note on its own beat
const BLOCK = 441, FADE_IN = 22, FADE_OUT = 882;                // 10 ms; 0.5 ms; 20 ms
const DEEP = 60, SHALLOW = 40;                                  // dB under the peak: where a sound has died away, by the noise of the recording

const COS = new Float64Array(FFT / 2), SIN = new Float64Array(FFT / 2), HANN = new Float64Array(FFT);
for (let i = 0; i < FFT; i++) { const a = 2 * Math.PI * i / FFT; HANN[i] = 0.5 - 0.5 * Math.cos(a); if (i < FFT / 2) { COS[i] = Math.cos(a); SIN[i] = -Math.sin(a); } }
const breathe = () => new Promise(resolve => setImmediate(resolve));   // the router has other things to do meanwhile
const median = list => Float32Array.from(list).sort()[list.length >> 1] ?? 0;

/** The magnitudes of the spectra of `width` samples around the places `a` and `b` in `audio` (what lies outside is silence). */
function spectra(audio, a, b, outA, outB, width = FFT) {
    const re = new Float64Array(FFT), im = new Float64Array(FFT);
    for (const [part, centre] of [[re, a], [im, b]]) {
        const from = Math.round(centre) - width / 2;
        for (let i = Math.max(0, -from), end = Math.min(width, audio.length - from); i < end; i++) part[i] = audio[from + i] * HANN[i * FFT / width];
    }
    for (let i = 1, j = 0; i < FFT; i++) {
        let bit = FFT >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let half = 1, stride = FFT / 2; half < FFT; half <<= 1, stride >>= 1) {
        for (let k = 0; k < half; k++) {
            const c = COS[k * stride], s = SIN[k * stride];
            for (let p = k, q = k + half; p < FFT; p += 2 * half, q += 2 * half) {
                const x = re[q] * c - im[q] * s, y = re[q] * s + im[q] * c;
                re[q] = re[p] - x; im[q] = im[p] - y; re[p] += x; im[p] += y;
            }
        }
    }
    // Two real signals went through as one complex one.
    for (let k = 1; k < outA.length; k++) {
        const m = FFT - k, xr = re[k] + re[m], xi = im[k] - im[m], yr = im[k] + im[m], yi = re[m] - re[k];
        outA[k] = Math.sqrt(xr * xr + xi * xi) / 2; outB[k] = Math.sqrt(yr * yr + yi * yi) / 2;
    }
}

/** `count` spectra, one every `hop` seconds from `from` on, changed by `each`. */
async function spectraOf(audio, rate, from, hop, count, bins, width, each) {
    const list = Array.from({ length: count + 1 }, () => new Float32Array(bins));
    for (let i = 0; i < count; i += 2) {
        spectra(audio, (from + i * hop) * rate, (from + (i + 1) * hop) * rate, list[i], list[i + 1], width);
        if (i % 32 === 30) await breathe();
    }
    for (const one of list) for (let k = 0; k < bins; k++) one[k] = each(one[k]);
    return list;
}

/** `by` samples become one, 1 is the loudest. */
function thinned(pcm, by, peak) {
    const out = new Float32Array(Math.floor(pcm.length / by));
    for (let i = 0; i < out.length; i++) { let sum = 0; for (let k = 0; k < by; k++) sum += pcm[i * by + k]; out[i] = sum / by / peak; }
    return out;
}

/** How much new sound there is every `hop` seconds against `back` steps before. */
async function newSound(audio, rate, from, to, hop, back, width) {
    const count = Math.max(0, Math.floor((to - from) / hop)), out = new Float32Array(count), bins = FFT / 2;
    const logs = await spectraOf(audio, rate, from, hop, count, bins, width, v => Math.log(0.1 + v));
    for (let i = back; i < count; i++) for (let k = 2; k < bins; k++) { const more = logs[i][k] - logs[i - back][k]; if (more > 0) out[i] += more / bins; }
    return out;
}

/** For each change of note, how clearly the pitch goes from the one to the next at every slow step (in any octave). */
async function pitchChanges(audio, rate, seconds) {
    const bins = Math.ceil(2100 / rate * FFT), count = Math.floor(seconds / SLOW_HOP), powers = await spectraOf(audio, rate, 0, SLOW_HOP, count, bins, FFT, v => v * v);
    const levels = NOTES.map(note => {
        const weight = Float64Array.from({ length: bins }, (_, k) => {
            const hz = k * rate / FFT, away = hz < 60 ? 6 : ((69 + 12 * Math.log2(hz / 440) - note) % 12 + 18) % 12 - 6;
            return Math.exp(-((away / 0.5) ** 2));
        });
        return Float64Array.from({ length: count }, (_, i) => { let sum = 1e-3; for (let k = 0; k < bins; k++) sum += weight[k] * powers[i][k]; return Math.log(sum); });
    });
    return [[0, 1], [1, 2], [2, 0]].map(([old, next]) => Float64Array.from({ length: count }, (_, i) => {
        if (i < 5 || i + 5 > count) return 0;
        const mean = (a, b) => { let sum = 0; for (let k = a; k < b; k++) sum += levels[next][k] - levels[old][k]; return sum / (b - a); };
        return mean(i, Math.min(count, i + SPAN)) - mean(Math.max(0, i - SPAN), i);
    }));
}

/** The attack near `at` (seconds): a few milliseconds before the new sound, or `at` where nothing stands out. */
async function attackNear(audio, at) {
    const from = Math.max(0, at - 0.05), flux = await newSound(audio, RATE, from, at + 0.05, 0.001, 5, FFT / 2), usual = median(flux);
    let top = 0;
    for (let i = 0; i < flux.length; i++) if (flux[i] > flux[top]) top = i;
    if (!(flux[top] > 3 * usual + 0.02)) return at;
    while (top > 0 && flux[top - 1] > usual + 0.3 * (flux[top] - usual) && flux[top - 1] > 0.02) top--;
    return from + top * 0.001;
}

/** Where note 60 begins in a recording (Int16Array, mono, 44100): { from (samples), detected: false if it is only where it usually is }. */
export async function noteStart(pcm) {
    const audio = pcm.subarray(0, SECONDS * RATE), seconds = audio.length / RATE;
    let peak = 1;
    for (let i = 0; i < audio.length; i++) peak = Math.max(peak, Math.abs(audio[i]));
    const flux = await newSound(thinned(audio, 2, peak), RATE / 2, FROM, Math.min(TO, seconds), HOP, 4), pitch = await pitchChanges(thinned(audio, 4, peak), RATE / 4, seconds);
    const floor = median(flux) + 0.02;
    // The most there is around the place of each change.
    const most = (list, from, hop, n, least) => list.reduce((max, v, i) => (Math.abs(from + i * hop - n * 0.63) < 0.28 ? Math.max(max, v) : max), least);
    const mostNew = BEATS.map(n => most(flux, FROM, HOP, n, 1e-3)), mostPitch = BEATS.map(n => most(pitch[n - 1], 0, SLOW_HOP, n, 3));
    // What speaks for the change number n at t: 0 to 3 for new sound, -1 to 3 for the pitch.
    const evidence = (n, t) => {
        let now = 0;
        for (let i = Math.round((t - FROM) / HOP), k = 0; k < 4; k++) now = Math.max(now, flux[i + k] ?? 0);
        return Math.min(3, Math.log(1 + now / floor)) * Math.sqrt(Math.min(1, now / mostNew[n - 1])) + Math.max(-1, 3 * (pitch[n - 1][Math.round(t / SLOW_HOP)] ?? 0) / mostPitch[n - 1]);
    };
    const grids = [];
    for (let step = STEPS[0]; step <= STEPS[1] + 1e-9; step += FINE) for (let offset = OFFSETS[0]; offset <= OFFSETS[1] + 1e-9; offset += FINE) {
        const at = offset + 3 * step, unusual = Math.min(FAR, ...USUAL.map(u => ((at - u.at) / 0.04) ** 2 / 2 + ((step - u.step) / 0.01) ** 2 * 0.15));
        grids.push({ step, at, score: evidence(1, offset + step) + evidence(2, offset + 2 * step) + evidence(3, at) - unusual });
    }
    const scoreWhere = wanted => grids.reduce((max, g) => (wanted(g) ? Math.max(max, g.score) : max), -Infinity);
    const best = grids.reduce((a, b) => (b.score > a.score ? b : a)), detected = best.score - scoreWhere(g => Math.abs(g.at - best.at) > 0.06) >= SURE;
    let at = best.at, score = -Infinity;
    if (detected) {
        for (let away = -DRIFT; away <= DRIFT + 1e-9; away += FINE) { const s = evidence(3, best.at + away) - (away / 0.1) ** 2; if (s > score) { score = s; at = best.at + away; } }
    } else for (const u of USUAL) { const s = scoreWhere(g => Math.abs(g.at - u.at) < 0.03 && Math.abs(g.step - u.step) < 0.01); if (s > score) { score = s; at = u.at; } }
    return { from: Math.min(pcm.length, Math.round(await attackNear(thinned(audio, 1, peak), at) * RATE)), detected };
}

/** How loud each 10 ms are (dB). */
function levelsOf(pcm) {
    const out = new Float32Array(Math.floor(pcm.length / BLOCK));
    for (let i = 0; i < out.length; i++) { let sum = 0; for (let k = i * BLOCK; k < (i + 1) * BLOCK; k++) sum += pcm[k] * pcm[k]; out[i] = 10 * Math.log10(sum / BLOCK + 0.01); }
    return out;
}

/** One part of a recording, 'note' (60) or 'chord' (all four notes, one after another), without the silence around it and faded where it is cut:
 *  { pcm, from, to (samples in the recording), detected (of 'note'), end: 'natural', 'limit' (still sounding after maxSeconds) or
 *  'recording' (the recording itself stops while it sounds) }. Null if there is nothing. */
export async function cutPart(pcm, part, maxSeconds = Infinity) {
    const { from: begin, detected } = part === 'note' ? await noteStart(pcm) : { from: 0 };
    const levels = levelsOf(pcm), first = Math.ceil(begin / BLOCK);
    let peak = -20, noise = Infinity, from = begin;
    for (let i = first; i < levels.length; i++) peak = Math.max(peak, levels[i]);
    for (let i = 0; i + 5 <= levels.length; i++) noise = Math.min(noise, (levels[i] + levels[i + 1] + levels[i + 2] + levels[i + 3] + levels[i + 4]) / 5);
    if (peak < 6) return null;
    const quiet = Math.min(peak - SHALLOW, Math.max(peak - DEEP, noise + 3));
    let last = levels.length - 1;
    while (last > first && levels[last] < quiet) last--;
    if (part !== 'note') {
        const heard = Math.min(peak - 20, Math.max(peak - 50, noise + 10));
        let i = 0;
        while (levels[i] < heard) i++;
        from = Math.max(0, (i - 1) * BLOCK);
    }
    const sound = Math.min(pcm.length, (last + 1) * BLOCK + FADE_OUT), to = Math.min(sound, from + Math.floor(maxSeconds * RATE));
    if (to - from < 0.03 * RATE) return null;
    const end = to < sound ? 'limit' : last >= levels.length - 2 && levels[last] > peak - 30 ? 'recording' : 'natural';
    const out = pcm.slice(from, to);
    if (from > 0) for (let i = 0; i < FADE_IN; i++) out[i] = Math.round(out[i] * i / FADE_IN);
    for (let i = 0; i < FADE_OUT; i++) out[out.length - 1 - i] = Math.round(out[out.length - 1 - i] * i / FADE_OUT);
    return { pcm: out, from, to, detected, end };
}

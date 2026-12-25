// The sampler track inside an instrument: its pads, the sample on each and how it sounds.
//
// It speaks the protocol "patterns-7f1c0c" (device-sequencer.js). The addresses are described in
// github.com/jaeggerr/seqtrak-docs (MIT), docs/03e-parameters-element.md. Read on a SEQTRAK by this router:
//   - a dump request to 11 13 <pad> gives a whole pad: 41 pA 00 (109 bytes), 42 pA 00 (71) and 50 pA 00 (112)
//   - the note range of pad p is the one note 60 + p
//   - the wave number of a pad with a factory sample is the number of the sample in the instrument's list, minus 1
//   - own audio goes over as a "waveform content" (docs/08-bulk-and-files.md); see RECORD for what makes it playable
import { randomBytes } from 'node:crypto';
import { SequencerError, assertStill } from './device-sequencer.js';

export const PADS = 7, TRACK = 10, FIRST_NOTE = 60;           // the sampler is track 11, on channel 11
const BANK = 62;                             // bank select MSB of the samples; the MIDI channel names the pad then
const SOUND = 0x41, TONE = 0x42, SAMPLE = 0x50;
const MUTES = [0x30, 0x40, 0x63];            // bit p: pad p + 1 is silent
const NAME_BYTES = 88, MIN_LOOP = 0x50, GRID = 16;
const LOAD_TRIES = 8;

const signed = zero => ({ from: raw => raw - zero, to: value => value + zero });
const decibels = { from: raw => (raw - 64) * 0.375, to: value => Math.round(value / 0.375) + 64 };
const plain = signed(0);

// What a pad can be set to: where it is, and its range in the units people use.
export const SETTINGS = {
    level: { at: [SOUND, 0x2e], min: 0, max: 127, ...plain },
    pan: { at: [SOUND, 0x0b], min: -63, max: 63, ...signed(64) },
    pitch: { at: [SOUND, 0x4f], min: -24, max: 24, ...signed(64) },          // semitones
    fine: { at: [SOUND, 0x50], min: -64, max: 63, ...signed(64) },
    attack: { at: [SOUND, 0x33], min: 0, max: 127, ...plain },
    release: { at: [SOUND, 0x37], min: 0, max: 127, ...plain },
    choke: { at: [SOUND, 0x0a], min: 0, max: 127, ...plain },                // pads of one group cut each other off; 0: none does (heard on a SEQTRAK)
    eqLow: { at: [TONE, 0x36], min: -12, max: 12, ...decibels },
    eqHigh: { at: [TONE, 0x39], min: -12, max: 12, ...decibels },
};
// Yes or no: `loop`, and whether a note plays the sample to its end (oneShot) or only while it is held.
const SWITCHES = { loop: { at: [SAMPLE, 0x5f], on: 1 }, oneShot: { at: [SOUND, 0x08], on: 0 } };
// In samples (44100 a second), four bytes each.
const POINTS = { start: 0x66, end: 0x6a, loopLength: 0x60 };

// ---- Own audio ----
export const SAMPLE_RATE = 44100, MAX_SAMPLE_SECONDS = 16;
export const CONTENT_MODE = [1, 0x10, 1], FREE_WAVES = [1, 0x10, 0x0d];
const HEADER = 5, AUDIO = 0x0a, WAVEFORM = 9;     // kinds of content messages
export const FIRST_OWN = 8192, SOME_NUMBER = FIRST_OWN + 392;   // the instrument gives the waveform a number itself
const PACKET = 3000, BLOCK = 64, KEPT_NAME = 77;
// The description of one sample ("keybank record"), as the instrument itself writes it, without rate and length. All its fixed
// values matter: with zeros at 04, 09, 0A, 0D, 0E, 13 and 22 a SEQTRAK took the sample, and then hung on the first note
// that played it, until it was switched off (tried twice). With these values it plays.
const RECORD = Buffer.from('007f017fff4000003c40400100020501000000010000000000000000000000000000ffff', 'hex');
const RECORD_BYTES = 64, ROOT = 8;   // the note that plays the audio as it is
// How a pad sounds with a sample of its own at first: the values all factory samples have, played to the end.
const NEUTRAL = { level: 100, pan: 0, pitch: 0, fine: 0, attack: 0, release: 50, eqLow: 0, eqHigh: 0, loop: false, oneShot: true };

const from28 = (bytes, at) => bytes.slice(at, at + 4).reduce((n, b) => n * 128 + b, 0);
const to28 = n => [21, 14, 7, 0].map(shift => (n >> shift) & 127);

// Eight bytes hold seven: the first carries their top bits. The text is UTF-8 and ends at the first zero.
export function nameOf(bytes) {
    const out = [];
    for (let i = 0; i < NAME_BYTES; i += 8) for (let k = 0; k < 7; k++) out.push(((bytes[i] >> (6 - k)) & 1) << 7 | bytes[i + 1 + k]);
    const end = out.indexOf(0);
    return Buffer.from(end < 0 ? out : out.slice(0, end)).toString('utf8').trim();
}

export function pack(raw) {
    const out = [];
    for (let i = 0; i < raw.length; i += 7) {
        const group = raw.subarray(i, i + 7);
        out.push(group.reduce((top, b, k) => top | (b >> 7) << (6 - k), 0));
        for (const b of group) out.push(b & 127);
    }
    return out;
}

export function unpack(packed) {
    const out = Buffer.alloc(Math.floor(packed.length / 8) * 7 + Math.max(0, packed.length % 8 - 1));
    for (let i = 0, n = 0; i < packed.length; i += 8) for (let k = 0; k < 7 && i + 1 + k < packed.length; k++) out[n++] = packed[i + 1 + k] | (packed[i] >> (6 - k) & 1) << 7;
    return out;
}

const block = (pad, group) => [group, pad << 4 | TRACK];

async function readPad(link, pad, mutes) {
    const dump = await link.dump([0x11, 0x13, pad], [SOUND, TONE, SAMPLE].map(group => [...block(pad, group), 0]));
    const blocks = Object.fromEntries([SOUND, TONE, SAMPLE].map((group, i) => [group, dump[i]]));
    const sound = blocks[SOUND], sample = blocks[SAMPLE];
    return {
        pad: pad + 1, note: sound[0x10], name: nameOf(sample), wave: sound[3] * 128 + sound[4], empty: !sound[0],
        ...Object.fromEntries(Object.entries(SETTINGS).map(([key, { at: [group, offset], from }]) => [key, from(blocks[group][offset])])),
        ...Object.fromEntries(Object.entries(POINTS).map(([key, offset]) => [key, from28(sample, offset)])),
        ...Object.fromEntries(Object.entries(SWITCHES).map(([key, { at: [group, offset], on }]) => [key, blocks[group][offset] === on])), muted: Boolean(mutes >> pad & 1),
    };
}

const checkPad = pad => { if (!Number.isInteger(pad) || pad < 0 || pad >= PADS) throw new SequencerError(`the pads are 1-${PADS}`); };

/** The pads (numbers from 0; without them all): [{ pad (from 1), note, name, wave, level, …, start, end, loop, loopLength, muted }]. */
export async function readPads(link, pads = [...Array(PADS).keys()]) {
    pads.forEach(checkPad);
    const mutes = await link.byte(MUTES), read = [];
    for (const pad of pads) read.push(await readPad(link, pad, mutes));
    return read;
}

/** The values given, checked: every wrong one is told before anything is written. `length`: of the sample, when known. */
export function checkValues(values, length = 2 ** 24) {
    const clean = {};
    for (const [key, value] of Object.entries(values ?? {})) {
        if (key === 'muted' || Object.hasOwn(SWITCHES, key)) {
            if (typeof value !== 'boolean') throw new SequencerError(`${key} must be true or false`);
            clean[key] = value;
        } else if (Object.hasOwn(SETTINGS, key) || Object.hasOwn(POINTS, key)) {
            const { min, max } = SETTINGS[key] ?? { min: key === 'loopLength' ? MIN_LOOP : 0, max: length - 1 };
            if (!Number.isFinite(value) || value < min || value > max) throw new SequencerError(`${key} must be ${min} to ${max}`);
            clean[key] = key.startsWith('eq') ? value : Math.round(value);
        } else throw new SequencerError(`a pad has no "${key}": ${[...Object.keys(SETTINGS), ...Object.keys(POINTS), ...Object.keys(SWITCHES), 'muted'].join(', ')}`);
    }
    // The instrument keeps the start at the beginning and the end at the last sample of a block of 16.
    if (clean.start !== undefined) clean.start -= clean.start % GRID;
    if (clean.end !== undefined) clean.end += GRID - 1 - clean.end % GRID;
    return clean;
}

/** Writes values (as readPads gives them) into a pad and gives the pad as it is then. */
export async function setPad(link, pad, values, length) {
    checkPad(pad);
    const clean = checkValues(values, length);
    const [was] = await readPads(link, [pad]);
    const start = clean.start ?? was.start, end = clean.end ?? was.end;
    if ((clean.start !== undefined || clean.end !== undefined) && end - start < GRID - 1) throw new SequencerError('the end must be after the start');
    // Only what changes is written: a SEQTRAK that gets the end it has already moves it 16 samples back.
    const changed = key => clean[key] !== undefined && clean[key] !== was[key];
    // The points never cross on their way.
    for (const key of start > was.end ? ['end', 'start', 'loopLength'] : ['start', 'end', 'loopLength']) if (changed(key)) await link.write([...block(pad, SAMPLE), POINTS[key]], to28(clean[key]));
    for (const [key, { at: [group, offset], to }] of Object.entries(SETTINGS)) if (changed(key)) await link.write([...block(pad, group), offset], [to(clean[key])]);
    for (const [key, { at: [group, offset], on }] of Object.entries(SWITCHES)) if (changed(key)) await link.write([...block(pad, group), offset], [clean[key] ? on : 1 - on]);
    if (changed('muted')) {
        const mutes = await link.byte(MUTES);
        await link.write(MUTES, [clean.muted ? mutes | 1 << pad : mutes & ~(1 << pad)]);
    }
    const [now] = await readPads(link, [pad]);
    const wrong = Object.keys(clean).filter(key => (key.startsWith('eq') ? Math.abs(now[key] - clean[key]) > 0.2 : now[key] !== clean[key]));
    if (wrong.length) throw new SequencerError(`The instrument did not take ${wrong.join(', ')} for pad ${pad + 1}`);
    return now;
}

/** Silences exactly these pads (numbers from 0), all at the same moment; the pads as they are then. */
export async function mutePads(link, silent) {
    silent.forEach(checkPad);
    await link.write(MUTES, [silent.reduce((bits, pad) => bits | 1 << pad, 0)]);
    return readPads(link);
}

/** Puts sample `number` (from 1) of the instrument's own list on a pad, with the settings the sample comes with; the choke group stays the pad's. */
export async function loadSample(link, pad, number) {
    checkPad(pad);
    const at = number - 1, [{ choke }] = await readPads(link, [pad]);
    for (const message of [[0xb0 | pad, 0, BANK], [0xb0 | pad, 32, at >> 7], [0xc0 | pad, at & 127]]) link.send(message);
    for (let i = 0; i < LOAD_TRIES; i++) {   // nothing tells when it is there
        await new Promise(resolve => setTimeout(resolve, link.settleMs));
        const [now] = await readPads(link, [pad]);
        if (now.wave === at) return now.choke === choke ? now : setPad(link, pad, { choke });
    }
    throw new SequencerError(`The instrument did not put sample ${number} on pad ${pad + 1}. Check that its MIDI settings for Bank Select and Program Change are on`);
}

/** How full the memory for own samples is (MB), and whether the instrument is sampling now. */
export async function samplerStatus(link) {
    return { memoryUsedMb: await link.byte([1, 0x10, 0x11]), memoryMb: await link.byte([1, 0x10, 0x13]), freeSamples: await link.byte(FREE_WAVES), sampling: await link.byte([1, 0x10, 0x22]) !== 0 };
}

const to14 = n => [n >> 7, n & 127];

/** Gives the instrument audio of its own: `pcm` is an Int16Array, mono, 44100 a second. The number of the new wave. */
export const sendWave = (link, pcm) => sendContent(link, pcm);

/** The same for a content that has audio in it (device-sound.js): its kind of `header`, its `number` and its `last` part. */
export async function sendContent(link, pcm, { root = FIRST_NOTE, header = HEADER, number = SOME_NUMBER, last } = {}) {
    if (!pcm.length || pcm.length > MAX_SAMPLE_SECONDS * SAMPLE_RATE) throw new SequencerError(`a sample is up to ${MAX_SAMPLE_SECONDS} seconds long`);
    await assertStill(link);
    if (!await link.byte(FREE_WAVES)) throw new SequencerError('The instrument has no room for more samples of its own');
    // Every sample the instrument is known to play well is a whole number of blocks long.
    const count = Math.ceil(pcm.length / BLOCK) * BLOCK, audio = Buffer.alloc(count * 2);
    pcm.forEach((value, i) => audio.writeInt16LE(value, i * 2));
    const record = Buffer.alloc(4 + RECORD_BYTES);
    record.writeUInt32LE(1, 0);
    RECORD.copy(record, 4);
    record[4 + ROOT] = root;
    record.writeUInt32LE(SAMPLE_RATE, 4 + 0x24);
    record.writeUInt32LE(count - 1, 4 + 0x30);
    record.writeUInt32LE(count, 4 + 0x3c);
    const put = async (kind, data, to = SOME_NUMBER) => {
        const answer = await link.transfer([kind, ...to14(to)], data);
        if (answer.result) throw new SequencerError(`The instrument refused the sample (code ${answer.result})`);
        return answer;
    };
    const wait = () => new Promise(resolve => setTimeout(resolve, link.settleMs));
    await link.write(CONTENT_MODE, [1]);
    try {
        await wait();
        await put(header, [0, 1, 0, 0, 0, 0, 0, 0, 0, last ? 1 : 0, ...to28(1), ...to28(audio.length)], number);
        const stream = [0, 0, ...pack(audio)], packets = Math.ceil(stream.length / PACKET);
        for (let i = 0; i < packets; i++) await put(AUDIO, [...to14(packets), ...to14(i), ...stream.slice(i * PACKET, (i + 1) * PACKET)]);
        const { assigned } = await put(WAVEFORM, [0, 1, 0, 0, ...pack(randomBytes(16)), 0, 0, 0, 0, ...Array(100).fill(0), last ? 3 : 2, 0, 0, ...pack(record)]);
        if (assigned < FIRST_OWN) throw new SequencerError('The instrument did not tell where it put the sample');
        const end = last && await put(last.kind, last.data, last.number);
        return { wave: assigned - FIRST_OWN, length: count, ...(end ? { last: end.assigned } : {}) };
    } finally {
        await link.write(CONTENT_MODE, [0]);
        await wait();
    }
}

/** The audio of a wave of the user's own that is in the instrument, as it is there: Int16Array, one channel of it. About 300 KB a second. */
export async function readWave(link, wave) {
    await assertStill(link);
    const wait = () => new Promise(resolve => setTimeout(resolve, link.settleMs));
    await link.write(CONTENT_MODE, [1]);
    try {
        await wait();
        const files = await link.content(HEADER, FIRST_OWN + wave);
        if (!files?.length) return null;
        const audio = unpack(files[0].slice(2));
        return Int16Array.from({ length: audio.length >> 1 }, (_, i) => audio.readInt16LE(i * 2));
    } finally {
        await link.write(CONTENT_MODE, [0]);
        await wait();
    }
}

/** Puts a wave that is in the instrument on a pad under a name, with `values` (setPad) or as neutral as a sample can be. */
export async function putWave(link, pad, { wave, length, name }, values = {}) {
    checkPad(pad);
    const text = Buffer.alloc(KEPT_NAME);
    text.write(name.slice(0, 40), 'utf8');
    await link.write([...block(pad, SOUND), 0], [1]);
    await link.write([...block(pad, SOUND), 3], to14(wave));
    for (const [i, b] of pack(text).entries()) await link.write([...block(pad, SAMPLE), i], [b]);
    const now = await setPad(link, pad, { ...NEUTRAL, start: 0, end: length - 1, loopLength: length - 1, ...values }, length);
    if (now.wave !== wave) throw new SequencerError(`The instrument did not put the sample on pad ${pad + 1}`);
    return now;
}

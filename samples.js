// The router's own samples: audio files to be cut and sent to the sampler of an instrument (device-sampler.js).
// They are kept as WAV, mono, 16 bit, 44100 Hz, in samples/ (per machine, not in git).
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordUntilQuiet, wavOf } from './audio-record.js';
import { RATE, commonGain, cutPiece } from './frontend/js/sample-slice.js';

export const MAX_SECONDS = 180, MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
export class SampleError extends Error {}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} _().#+-]{0,39}$/u;
const cleanName = name => {
    const clean = typeof name === 'string' ? name.normalize('NFC').trim().replace(/\.wav$/i, '') : '';
    if (!NAME.test(clean)) throw new SampleError('a sample needs a name of up to 40 letters, digits, spaces and _ - . ( ) # +');
    return clean;
};

/** A WAV file (8-32 bit or float, any rate) -> { rate, channels, frames, at(frame): the average of its channels, -1 to 1 }. */
export function readWav(file) {
    const wrong = text => { throw new SampleError(text); };
    if (file.length < 44 || file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WAVE') wrong('this is not a WAV file');
    let format = null, data = null;
    for (let at = 12; at + 8 <= file.length;) {
        const id = file.toString('latin1', at, at + 4), size = file.readUInt32LE(at + 4), body = file.subarray(at + 8, Math.min(file.length, at + 8 + size));
        if (id === 'fmt ' && body.length >= 16) format = { kind: body.readUInt16LE(0) === 0xfffe && body.length >= 26 ? body.readUInt16LE(24) : body.readUInt16LE(0), channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
        if (id === 'data') { data = body; break; }
        at += 8 + size + (size & 1);
    }
    if (!format || !data) wrong('the WAV file has no audio in it');
    const { kind, channels, rate, bits } = format, bytes = bits >> 3;
    const read = kind === 3 && bits === 32 ? at => data.readFloatLE(at) : kind !== 1 ? null
        : { 8: at => (data[at] - 128) / 128, 16: at => data.readInt16LE(at) / 32768, 24: at => data.readIntLE(at, 3) / 8388608, 32: at => data.readInt32LE(at) / 2147483648 }[bits];
    if (!read) wrong('the WAV file must be PCM of 8, 16, 24 or 32 bit, or 32 bit float');
    if (!channels || channels > 8 || rate < 4000 || rate > 192000) wrong('the WAV file has an unusual format');
    const frames = Math.floor(data.length / (channels * bytes));
    return { rate, channels, frames, at: frame => { let sum = 0; for (let c = 0; c < channels; c++) sum += read((frame * channels + c) * bytes); return sum / channels; } };
}

// Another rate becomes 44100 (or `target`) through a windowed sinc; the work is done in pieces, the router has other things to do meanwhile.
const HALF = 12, PHASES = 512, PIECE = 8192;
async function toRate({ rate, frames, at }, target = RATE) {
    const input = new Float32Array(frames);
    const breathe = () => new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < frames; i++) { const v = at(i); input[i] = Number.isFinite(v) ? v : 0; if (i % (PIECE * 4) === 0) await breathe(); }
    const step = rate / target, count = Math.round(frames / step), out = new Int16Array(count);
    const put = (i, value) => { out[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32768))); };
    if (rate === target) { for (let i = 0; i < count; i++) put(i, input[i]); return out; }
    const cut = Math.min(1, 1 / step) * 0.95, half = Math.ceil(HALF / cut), width = 2 * half;
    const table = new Float32Array((PHASES + 1) * width);
    for (let p = 0; p <= PHASES; p++) {
        let sum = 0;
        for (let k = 0; k < width; k++) {
            const x = k - half + 1 - p / PHASES, a = Math.PI * x * cut;
            sum += table[p * width + k] = (x ? Math.sin(a) / a : 1) * (0.5 + 0.5 * Math.cos(Math.PI * Math.max(-1, Math.min(1, x / half))));
        }
        for (let k = 0; k < width; k++) table[p * width + k] /= sum;
    }
    for (let i = 0; i < count; i++) {
        const place = i * step, base = Math.floor(place), row = Math.round((place - base) * PHASES) * width;
        let value = 0;
        for (let k = 0; k < width; k++) value += (input[base + k - half + 1] ?? 0) * table[row + k];
        put(i, value);
        if (i % PIECE === 0) await breathe();
    }
    return out;
}

/** The audio of a WAV file as the router keeps it: Int16Array, mono, 44100. */
export function pcmOf(file) {
    const wav = readWav(file);
    if (wav.frames / wav.rate > MAX_SECONDS) throw new SampleError(`a sample may be ${MAX_SECONDS / 60} minutes long`);
    return toRate(wav);
}

// Audio as the router keeps it -> as an instrument takes it.
const forInstrument = (pcm, rate) => (rate === RATE ? pcm : toRate({ rate: RATE, frames: pcm.length, at: i => pcm[i] / 32768 }, rate));

// How many bytes of audio a kept file has, by its first 44: something may stand behind the audio (the root note).
const audioBytes = (header, size) => Math.min(size - 44, header.toString('latin1', 36, 40) === 'data' ? header.readUInt32LE(40) : Infinity);
function secondsOf(path) {
    const file = openSync(path, 'r'), header = Buffer.alloc(44);
    try { readSync(file, header, 0, 44, 0); return Math.round(audioBytes(header, fstatSync(file).size) / 2 / RATE * 1000) / 1000; } finally { closeSync(file); }
}

export class SampleStore {
    constructor(folder) { this.folder = folder; }

    _path(name) { return join(this.folder, `${cleanName(name)}.wav`); }

    /** [{ name, seconds }], by name. */
    list() {
        if (!existsSync(this.folder)) return [];
        return readdirSync(this.folder).filter(file => file.endsWith('.wav') && !file.startsWith('.')).map(file => ({ name: file.slice(0, -4).normalize('NFC'), seconds: secondsOf(join(this.folder, file)) }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    }

    file(name) {
        try { return readFileSync(this._path(name)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; throw new SampleError(`there is no sample "${name}"`); }
    }

    read(name) {
        const file = this.file(name), pcm = new Int16Array(audioBytes(file, file.length) >> 1);
        for (let i = 0; i < pcm.length; i++) pcm[i] = file.readInt16LE(44 + i * 2);
        return pcm;
    }

    /** Keeps audio (Int16Array, mono, 44100) under a name that is free, or anew with `replace`. `rootNote`: the MIDI note heard in it, if known. */
    save(name, pcm, { replace = false, rootNote } = {}) {
        const path = this._path(name);
        if (!pcm.length) throw new SampleError('there is no audio in it');
        if (pcm.length > MAX_SECONDS * RATE) throw new SampleError(`a sample may be ${MAX_SECONDS / 60} minutes long`);
        if (!replace && existsSync(path)) throw new SampleError(`there is a sample "${cleanName(name)}" already`);
        mkdirSync(this.folder, { recursive: true });
        const temporary = join(this.folder, `.${process.pid}.new`);
        writeFileSync(temporary, wavOf(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), RATE, 1, rootNote));
        renameSync(temporary, path);
        return { name: cleanName(name), seconds: Math.round(pcm.length / RATE * 1000) / 1000 };
    }

    async import(name, file, options) {
        cleanName(name);
        return this.save(name, await pcmOf(file), options);
    }

    remove(name) {
        const path = this._path(name);
        if (!existsSync(path)) throw new SampleError(`there is no sample "${name}"`);
        rmSync(path);
        return { name: cleanName(name) };
    }
}

/** Records what the router hears, from the first sound until `quietFor` seconds of silence or `signal`, as a new sample.
 *  `listening` is called when a sound would be heard: the moment to play it. */
export async function recordSample(store, capture, name, { maxSeconds = 30, quietFor = 1.5, replace, signal, listening, rootNote } = {}) {
    cleanName(name);
    if (!replace && store.list().some(s => s.name === cleanName(name))) throw new SampleError(`there is a sample "${cleanName(name)}" already`);
    const release = capture.onDemand ? capture.hold() : () => {};
    try {
        const status = capture.onDemand ? await capture.ready(0.3) : capture.status();
        if (status.state !== 'live') throw new SampleError(status.error || 'the router hears no audio input now');
        const recording = recordUntilQuiet(capture, { maxSeconds, quietFor, signal });
        listening?.();
        const { pcm, sampleRate, channels, heardSound } = await recording;
        if (!heardSound) throw new SampleError('nothing was heard');
        return await store.import(name, wavOf(pcm, sampleRate, channels), { replace, rootNote });
    } finally { release(); }
}

/** Sends a sample, or its pieces [{ from, to }] one after another, to the pads of an instrument from `pad` on.
 *  `sampler` is the driver's (sequencer-drivers.js), `sequencer(target, op, args)` the way to the instrument; `progress(result, done, all)` is told every piece.
 *  `pcm` is audio that is not in the store. */
export async function sendToPads({ store, sequencer }, target, sampler, { name, pcm = store.read(name), slices, pad, normalize = true, values, title }, progress = () => {}) {
    if (!sampler) throw new SampleError('the instrument has no pads the router knows');
    const { pads, maxSeconds, sampleRate } = sampler;
    const pieces = slices ?? [{ from: 0, to: pcm.length }];
    if (!Array.isArray(pieces) || !pieces.length || !pieces.every(s => Number.isInteger(s?.from) && Number.isInteger(s?.to) && s.from >= 0 && s.to > s.from && s.to <= pcm.length)) throw new SampleError('the pieces are not inside the sample');
    if (!Number.isInteger(pad) || pad < 1 || pad > pads) throw new SampleError(`the pads are 1-${pads}`);
    if (pad + pieces.length - 1 > pads) throw new SampleError(`${pieces.length} pieces do not fit on the pads from ${pad} on: there are ${pads}`);
    const long = pieces.findIndex(s => s.to - s.from > maxSeconds * RATE);
    if (long >= 0) throw new SampleError(`${pieces.length > 1 ? `piece ${long + 1}` : 'the sample'} is longer than the ${maxSeconds} seconds a pad can hold`);
    const gain = normalize ? commonGain(pcm, pieces) : 1, sent = [];
    for (const [i, piece] of pieces.entries()) {
        const args = { pad: pad + i, name: title && pieces.length === 1 ? title : pieces.length > 1 ? `${title ?? name} ${i + 1}` : name, pcm: await forInstrument(cutPiece(pcm, piece, { gain }), sampleRate), values };
        const result = await sequencer(target, 'sampler_send', args);
        if (!result.ok) throw new SampleError(`${sent.length ? `${sent.length} of ${pieces.length} pieces are on the pads. ` : ''}${result.error}`);
        sent.push(result);
        progress(result, i + 1, pieces.length);
    }
    const { pads: _, replaced, ok, ...status } = sent.at(-1);
    return { ...status, pads: sent.flatMap(r => r.pads), replaced: sent.map(r => r.replaced) };
}

/** Makes a sound of an instrument out of a sample or a piece of it; `sounds` is the driver's (sequencer-drivers.js). `note` is the one heard in it,
 *  `pcm` is audio that is not in the store. */
export async function sendAsSound({ store, sequencer }, target, sounds, { name, pcm = store.read(name), slice, type, category, title, note = 60, normalize = true }) {
    if (!sounds) throw new SampleError('the router cannot make sounds in this instrument');
    const piece = slice ?? { from: 0, to: pcm.length }, wanted = { type, category: category ?? sounds.types[type]?.[0], name: title ?? name, note };
    if (!Number.isInteger(piece.from) || !Number.isInteger(piece.to) || piece.from < 0 || piece.to <= piece.from || piece.to > pcm.length) throw new SampleError('the piece is not inside the sample');
    if (piece.to - piece.from > sounds.maxSeconds * RATE) throw new SampleError(`a sound holds up to ${sounds.maxSeconds} seconds: cut a piece`);
    const problem = sounds.problem(wanted);
    if (problem) throw new SampleError(problem);
    const { ok, error, ...result } = await sequencer(target, 'sound_send', { ...wanted, pcm: await forInstrument(cutPiece(pcm, piece, { gain: normalize ? commonGain(pcm, [piece]) : 1 }), sounds.sampleRate) });
    if (!ok) throw new SampleError(error);
    return result;
}

/**
 * The samples over HTTP, for the page and for scripts:
 *   GET    /samples                        { samples: [{ name, seconds }] }
 *   GET    /samples?name=<name>            the WAV file
 *   POST   /samples?name=<name>[&replace=1]  keep the WAV file in the body
 *   DELETE /samples?name=<name>
 */
export function handleSamplesRequest(req, res, { store, changed }) {
    const send = (status, body) => { if (!res.writableEnded) { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(status === 413 ? { Connection: 'close' } : {}) }); res.end(JSON.stringify(body)); } };
    const fail = error => { if (!(error instanceof SampleError)) console.error('[SAMPLES]', error); send(error instanceof SampleError ? 400 : 500, { error: error.message }); };
    const query = new URL(req.url, 'http://localhost').searchParams, name = query.get('name');
    try {
        if (req.method === 'GET') {
            if (name === null) return send(200, { samples: store.list() });
            const file = store.file(name);
            res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': file.length, 'Cache-Control': 'no-store' });
            return res.end(file);
        }
        // Another web page must not change the router's samples.
        const { origin, host } = req.headers;
        if (origin && origin.replace(/^\w+:\/\//, '') !== host) return send(403, { error: 'Cross-origin requests are not allowed' });
        if (req.method === 'DELETE') { const removed = store.remove(name); changed(); return send(200, { ok: true, ...removed }); }
        if (req.method !== 'POST') return send(405, { error: 'GET, POST or DELETE' });
    } catch (error) { return fail(error); }
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
        size += chunk.length;
        if (size <= MAX_UPLOAD_BYTES) { chunks.push(chunk); return; }
        chunks.length = 0;
        send(413, { error: `The file is larger than ${MAX_UPLOAD_BYTES >> 20} MB.` });
    });
    req.on('end', () => {
        if (res.writableEnded) return;
        store.import(name, Buffer.concat(chunks), { replace: query.get('replace') === '1' }).then(kept => { changed(); send(200, { ok: true, ...kept }); }, fail);
    });
}

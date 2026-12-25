// What is on the pads of a sampler track, kept with a DAW session: the instrument has it only in its own project, and forgets it
// with that project. A session file names the samples and their settings; the audio of the user's own ones is here, in a folder.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { wavOf } from './audio-record.js';

const RATE = 44100, MOST_NAMES = 500;
const VALUES = ['level', 'pan', 'pitch', 'fine', 'attack', 'release', 'choke', 'eqLow', 'eqHigh', 'start', 'end', 'loopLength', 'loop', 'oneShot', 'muted'];

/** The audio of own samples, each once, whatever the number of sessions with it: <folder>/<id>.wav, and names.json for those the router sent. */
export class PadAudio {
    constructor(folder) { this.folder = folder; this.waves = new Map(); }

    _names() {
        try { this.names ??= JSON.parse(readFileSync(join(this.folder, 'names.json'), 'utf8')); } catch { /* none yet */ }
        return Array.isArray(this.names) ? this.names : this.names = [];
    }

    _write(file, data) {
        mkdirSync(this.folder, { recursive: true });
        const temporary = join(this.folder, `.${process.pid}.new`);
        writeFileSync(temporary, data);
        renameSync(temporary, join(this.folder, file));
    }

    /** Keeps `pcm` (Int16Array) as the wave of that number, name and length in an instrument. `sent`: it came from the router, so
     *  name and length are enough to know it again when the instrument has given it another number. Returns its id. */
    keep(device, { wave, name, length }, pcm, sent = false) {
        const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), audio = createHash('sha1').update(bytes).digest('hex').slice(0, 20);
        if (!existsSync(join(this.folder, `${audio}.wav`))) this._write(`${audio}.wav`, wavOf(bytes, RATE, 1));
        this.waves.set(`${device}:${wave}:${name}`, { length, audio });
        if (sent) {
            this.names = [...this._names().filter(n => n.device !== device || n.name !== name || n.length !== length), { device, name, length, audio }].slice(-MOST_NAMES);
            this._write('names.json', JSON.stringify(this.names));
        }
        return audio;
    }

    /** The id of what a pad plays, or null. A pad does not tell the whole length when its loop was shortened. */
    find(device, { wave, name, length }) {
        const known = this.waves.get(`${device}:${wave}:${name}`);
        const audio = known && known.length >= length ? known.audio : this._names().find(n => n.device === device && n.name === name && n.length === length)?.audio;
        return audio && existsSync(join(this.folder, `${audio}.wav`)) ? audio : null;
    }

    /** The audio as Int16Array; null when it is gone. */
    read(audio) {
        if (!/^[0-9a-f]{20}$/.test(audio ?? '')) return null;
        let file;
        try { file = readFileSync(join(this.folder, `${audio}.wav`)); } catch { return null; }
        return Int16Array.from({ length: (file.length - 44) >> 1 }, (_, i) => file.readInt16LE(44 + i * 2));
    }
}

/** A pad (as DeviceSequencers gives it) for a session file. */
export const entryOf = (pad, audio) => (pad.empty ? { pad: pad.pad, empty: true }
    : { pad: pad.pad, name: pad.name, ...(pad.sample ? { sample: pad.sample } : { audio, length: pad.length }), values: Object.fromEntries(VALUES.map(key => [key, pad[key]])) });
/** Whether a pad has the sample of an entry; its settings do not matter. */
export const sameSample = (entry, pad) => (entry.empty ? Boolean(pad.empty) : !pad.empty && (entry.sample ? entry.sample === pad.sample : !pad.sample && entry.name === pad.name && entry.length === pad.length));
/** The settings of an entry that the pad does not have. */
export const valuesFor = (entry, pad) => Object.fromEntries(Object.entries(entry.values ?? {}).filter(([key, value]) => VALUES.includes(key) && value !== pad[key]));
/** What a session file has, without anything that is not a pad: [{ device, pads }]. */
export const keptIn = data => (Array.isArray(data) ? data : []).filter(d => typeof d?.device === 'string' && Array.isArray(d.pads))
    .map(({ device, pads }) => ({ device, pads: pads.filter(p => Number.isInteger(p?.pad) && (p.empty || Number.isInteger(p.sample) || typeof p.name === 'string')) })).filter(d => d.pads.length);

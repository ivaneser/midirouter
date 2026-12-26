import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clipSignature, filledClips } from './daw.js';
import { entryOf, sameSample, valuesFor } from './kept-pads.js';
import { peaksOf } from './sample-peaks.js';
import { SequencerError, driverFor, samplerDriverFor } from './sequencer-drivers.js';

const KEEP_COPIES = 30;
// The instrument's name without its port address ("SEQTRAK", not "SEQTRAK:SEQTRAK MIDI 1 20:0"): the address changes when it is plugged in again.
export const deviceName = target => String(target).split(':')[0];
const folderName = target => deviceName(target).replace(/[^\w-]+/g, '_') || 'device';

// The sequencers of the connected instruments, one request at a time for each, whatever their protocol: each speaks
// through its driver (sequencer-drivers.js). Before anything is written, what was there goes to `folder`/<instrument>/<time>.json.
// Pads and own sounds may belong to another driver than the patterns (`sampler` in the device file), with a link of its own.
const takesAudio = op => op.startsWith('sampler_') || ['sound_send', 'sound_delete', 'own_sounds'].includes(op);

// { track (from 0): something } with the tracks as people count them.
const fromOne = byTrack => Object.fromEntries(Object.entries(byTrack).map(([track, value]) => [Number(track) + 1, value]));

export class DeviceSequencers {
    constructor({ daw, folder, protocolOf, samplerOf = () => undefined, send, link, samplesOf = () => [], wavesOf = () => null, padAudio = null, onPartType = () => {}, onSound = () => {}, onControl = () => {}, onPreset = () => {}, onScene = () => {}, onSongModeLeft = () => {} }) {
        Object.assign(this, { daw, folder, protocolOf, samplerOf, send, linkOptions: link, samplesOf, wavesOf, padAudio, onPartType, onSound, onControl, onPreset, onScene, onSongModeLeft });
        this.links = new Map();
        this.samplerLinks = new Map();   // only where the sampler has another driver than the sequencer
        this.busy = new Set();
        this.reading = new Map();   // instrument -> its settings being read: any other request waits for that
        this.padsBefore = new Map();   // instrument and pad -> the sample and settings it had before another sample was put there
        this.waves = new Map();   // instrument, number and name of an own sample -> its outline
        this.padsChanged = new Set();   // instrument and pad: another sample was put there through the router since the session was loaded or kept
        this.songPaused = new Set();   // instruments whose song mode the router left for a moment, to write into them
        this.songMode = new Set();   // instruments that play their own song: they choose the patterns, except on tracks that play a song of the DAW
    }

    driver(target) { return driverFor(this.protocolOf(target)); }
    samplerDriver(target) { return samplerDriverFor({ sequencer: this.protocolOf(target), sampler: this.samplerOf(target) }); }

    _link(target, driver) {
        const links = driver === this.driver(target) ? this.links : this.samplerLinks;
        let link = links.get(target);
        if (!link) links.set(target, link = driver.link(bytes => this.send(target, bytes), this.linkOptions));
        return link;
    }

    // Ports have the same name for input and output. True when the message was an answer. What an instrument tells
    // unasked (a track type changed on its own panel, a track's new sound) is reported, and left to the other listeners.
    receive(port, bytes) {
        if (this.links.get(port)?.receive(bytes) || this.samplerLinks.get(port)?.receive(bytes)) return true;
        const told = this.driver(port)?.unasked?.(bytes);
        if (told?.partType) this.onPartType(port, told.partType.part, told.partType.value);
        const paused = this.songPaused.has(port);
        if (told?.songMode !== undefined && !paused) this._setSongMode(port, told.songMode);
        // Its patterns are those of the scene now.
        if (!paused && this.songMode.has(port) && (told?.songMode || told?.scene !== undefined)) this.onScene(port);
        if (told?.sound) this.onSound(port, told.sound.part);   // its effects may have changed with it
        if (told?.changed) this.onSound(port, told.changed.part);
        if (told?.control) this.onControl(port, told.control.part, told.control.cc, told.control.value);
        return false;
    }

    _setSongMode(target, on) {
        if (on) this.songMode.add(target);
        else if (this.songMode.delete(target)) this.onSongModeLeft(target);   // the DAW leads all its tracks again
    }

    async run(target, op, args) {
        const driver = takesAudio(op) ? this.samplerDriver(target) : this.driver(target);
        if (!driver) throw new SequencerError(`"${target}" has no ${takesAudio(op) ? 'sampler' : 'sequencer'} the router can write to`);
        if (op === 'play' || op === 'stop') { this.send(target, [op === 'play' ? 0xfa : 0xfc]); return {}; }
        const needs = name => {
            if (!driver[name]) throw new SequencerError(`this instrument's sequencer cannot do "${op}"`);
            return driver[name];
        };
        const action = { status: () => driver.status(link), enable_replies: () => needs('enableReplies')(link), read: () => this._read(driver, link, args), write: () => this._write(target, driver, link, args),
            send_tracks: () => this._sendTracks(target, driver, link, args), replace_project: () => this._replaceProject(target, driver, link, args), import_tracks: () => this._importTracks(target, driver, link, args), import_project: () => this._importProject(target, driver, link, args), restore: () => this._restore(target, driver, link, args),
            song_pause: () => this._pauseSong(target, driver, link), song_resume: () => this._resumeSong(target, driver, link),
            send_scenes: () => this._sendScenes(target, driver, needs('writeScenes'), link), import_scenes: () => this._importScenes(target, driver, needs('readScenes'), link), restore_scenes: () => this._restoreScenes(target, needs('writeScenes'), link, args),
            sampler_read: () => this._readSampler(target, needs('sampler'), link, args), sampler_set: () => this._setPad(target, needs('sampler'), link, args),
            sampler_load: () => this._loadSample(target, needs('sampler'), link, args), sampler_undo: () => this._undoSample(target, needs('sampler'), link, args), sampler_send: () => this._sendSample(target, needs('sampler'), link, args),
            sampler_mute: async () => ({ pads: this._padsOf(target, await needs('sampler').mute(link, args.pads.map(p => p - 1))) }),
            sampler_keep: () => this._keepPads(target, needs('sampler'), link, args), sampler_restore: () => this._restorePads(target, needs('sampler'), link, args),
            sampler_wave: () => this._padWave(target, needs('sampler'), link, args),
            sound_delete: () => this._deleteSound(needs('sounds'), link, args),
            sound_send: () => this._sendSound(needs('sounds'), link, args), own_sounds: async () => ({ sounds: await needs('sounds').list(link) }),
            part_types: () => this._partTypes(target, driver, needs('partType'), link, args), track_state: () => this._trackState(needs('trackState'), link, args), quiet_state: () => this._quietState(driver, needs('quietState'), link, args),
            set_part_type: () => this._setPartType(target, driver, link, args),
            track_choke: async () => ({ chokes: fromOne(await needs('setChoke')(link, args.part - 1, args.on)) }) }[op];
        if (!action) throw new SequencerError(`unknown action "${op}"`);
        while (this.reading.has(target)) await this.reading.get(target);
        if (this.busy.has(target)) throw new SequencerError('the instrument is still busy with the previous request');
        const link = this._link(target, driver);
        this.busy.add(target);
        let read = null;
        if (['track_state', 'quiet_state', 'own_sounds'].includes(op)) this.reading.set(target, new Promise(resolve => { read = resolve; }));
        try { return await action(); } finally { this.busy.delete(target); if (read) { this.reading.delete(target); read(); } }
    }

    // ---- The sampler track: samples on pads (driver.sampler). Pads count from 1 here, as people do. ----

    // How long each sample of the instrument's list is: it tells only where a pad ends, so the furthest end ever seen counts.
    _sampleLengths(target) {
        this.lengths ??= new Map();
        const name = folderName(target);
        if (!this.lengths.has(name)) {
            let known = {};
            try { known = JSON.parse(readFileSync(join(this.folder, `${name}-samples.json`), 'utf8')); } catch { /* none yet */ }
            this.lengths.set(name, known);
        }
        return this.lengths.get(name);
    }

    _isOwn(target, wave) { return wave >= this.samplesOf(target).length; }

    // Own samples get other numbers when the instrument was off, so nothing is remembered of them: an untouched loop length is their length.
    _lengthOf(target, pad) {
        const known = this._isOwn(target, pad.wave) ? 0 : this._sampleLengths(target)[pad.wave] ?? 0;
        return pad.empty ? 0 : Math.max(known, pad.end + 1, pad.loopLength + 1);
    }

    // The pads as the page and the tools get them: with the number of the sample in the instrument's list (null: an own one).
    _padsOf(target, pads) {
        const lengths = this._sampleLengths(target);
        let longer = false;
        const found = pads.map(pad => {
            const { wave, ...shown } = pad, length = this._lengthOf(target, pad), own = this._isOwn(target, wave);
            if (!pad.empty && !own && lengths[wave] !== length) { lengths[wave] = length; longer = true; }
            return { ...shown, sample: pad.empty || own ? null : wave + 1, length, canUndo: this.padsBefore.has(`${target}:${pad.pad}`) };
        });
        if (longer) {
            mkdirSync(this.folder, { recursive: true });
            writeFileSync(join(this.folder, `${folderName(target)}-samples.json`), JSON.stringify(lengths));
        }
        return found;
    }

    async _readSampler(target, sampler, link, { pad } = {}) {
        const pads = this._padsOf(target, await sampler.read(link, pad === undefined ? undefined : [pad - 1]));
        const { types, nameLength } = this.samplerDriver(target).sounds ?? {};
        return { channel: sampler.channel, pads, ...(types ? { soundTypes: types, soundNameLength: nameLength } : {}), ...(await sampler.status(link)) };
    }

    async _setPad(target, sampler, link, { pad, values }) {
        const [was] = await sampler.read(link, [pad - 1]);
        return { pads: this._padsOf(target, [await sampler.set(link, pad - 1, values, this._lengthOf(target, was))]) };
    }

    // What the sample on a pad looks like: { wave: { length, peaks (sample-peaks.js) } or null }. Factory samples: from a file, since
    // the instrument does not give them. Own ones: read from the instrument once; it plays nothing meanwhile.
    async _padWave(target, sampler, link, { pad }) {
        const [now] = await sampler.read(link, [pad - 1]);
        if (now.empty) return { pad, wave: null };
        if (!this._isOwn(target, now.wave)) {
            const [length, peaks] = this.wavesOf(target)?.[now.wave] ?? [];
            return { pad, wave: peaks ? { length, peaks } : null };
        }
        const key = `${target}:${now.wave}:${now.name}`;
        if (!this.waves.has(key)) {
            if (this.daw.playing) throw new SequencerError('Stop the DAW to see the waveform of this sample');
            const pcm = await sampler.wave(link, now.wave);
            this.waves.set(key, pcm?.length ? { length: pcm.length, peaks: peaksOf(pcm) } : null);
        }
        return { pad, wave: this.waves.get(key) };
    }

    // What a pad had is kept until the next sample goes on it (undo).
    async _replaceSample(target, sampler, link, pad, put) {
        const [was] = await sampler.read(link, [pad - 1]), { freeSamples } = await sampler.status(link);
        const now = await put();
        const key = `${target}:${pad}`;
        this.padsChanged.add(key);
        if (was.empty) this.padsBefore.delete(key); else this.padsBefore.set(key, { ...was, length: this._lengthOf(target, was), freeSamples });
        return { pads: this._padsOf(target, [now]), replaced: was.empty ? null : was.name };
    }

    async _loadSample(target, sampler, link, { pad, sample }) {
        const count = this.samplesOf(target).length;
        if (!Number.isInteger(sample) || sample < 1 || sample > count) throw new SequencerError(`the samples are 1-${count}`);
        return this._replaceSample(target, sampler, link, pad, () => sampler.load(link, pad - 1, sample));
    }

    // Own audio (pcm: Int16Array, mono, at the rate of the sampler) goes into the instrument and on a pad.
    async _sendSample(target, sampler, link, { pad, name, pcm, values = {} }) {
        if (this.daw.playing) throw new SequencerError('Stop the DAW first: the instrument plays nothing while it receives a sample');
        const result = await this._replaceSample(target, sampler, link, pad, async () => {
            const sent = await sampler.send(link, pcm);
            this.waves.set(`${target}:${sent.wave}:${name}`, { length: pcm.length, peaks: peaksOf(pcm) });
            const now = await sampler.put(link, pad - 1, { ...sent, name }, values);
            this._keepAudio(target, { ...sent, name: now.name }, pcm, true);
            return now;
        });
        return { ...result, ...(await sampler.status(link)) };
    }

    // Own audio becomes a sound in the instrument's list; no track and no pad changes.
    // `type` names the message that carries the answer to the server and to the page, so the type of the sound has another name there.
    async _sendSound(sounds, link, { pcm, ...wanted }) {
        if (this.daw.playing) throw new SequencerError('Stop the DAW first: the instrument plays nothing while it receives a sound');
        const made = await sounds.send(link, pcm, wanted), { type, ...rest } = wanted;
        return { soundType: type, ...rest, ...made };
    }

    async _deleteSound(sounds, link, { preset, name }) {
        if (this.daw.playing) throw new SequencerError('Stop the DAW first: the instrument plays nothing while it deletes a sound');
        return sounds.remove(link, { preset, name });
    }

    async _undoSample(target, sampler, link, { pad }) {
        const key = `${target}:${pad}`, was = this.padsBefore.get(key);
        if (!was) throw new SequencerError(`nothing is kept of pad ${pad}`);
        const values = Object.fromEntries(['level', 'pan', 'pitch', 'fine', 'attack', 'release', 'eqLow', 'eqHigh', 'start', 'end', 'loopLength', 'loop', 'oneShot', 'muted'].map(k => [k, was[k]]));
        let now;
        if (this._isOwn(target, was.wave)) {
            // More room than then: the instrument was switched off or cleaned up, and the number may belong to another sample or to none.
            if ((await sampler.status(link)).freeSamples > was.freeSamples) { this.padsBefore.delete(key); throw new SequencerError(`"${was.name}" is not in the instrument any more`); }
            now = await sampler.put(link, pad - 1, was, values);
        } else {
            await sampler.load(link, pad - 1, was.wave + 1);
            now = await sampler.set(link, pad - 1, values, was.length);
        }
        this.padsBefore.delete(key);
        this.padsChanged.add(key);
        return { pads: this._padsOf(target, [now]) };
    }

    // ---- The pads of a session (kept-pads.js) ----

    // A full disk must not stop a sample on its way to a pad.
    _keepAudio(target, wave, pcm, sent) {
        try { return this.padAudio?.keep(deviceName(target), wave, pcm, sent) ?? null; }
        catch (error) { console.error(`[SAMPLER] The audio of "${wave.name}" was not kept: ${error.message}`); return null; }
    }

    // The pads for a session file: { kept, missing: numbers of pads whose own audio the router does not have }. `was` is what the
    // session has kept so far. When most of its samples are gone and nobody changed them through the router, the instrument has
    // another project now (or lost this one): then they stay as they were (kept: null), unless `force`. `look`: only compare.
    async _keepPads(target, sampler, link, { was, force = false, look = false }) {
        const raw = await sampler.read(link), pads = this._padsOf(target, raw);
        const samples = (was ?? []).filter(entry => !entry.empty), gone = samples.filter(entry => !pads.some(p => p.pad === entry.pad && sameSample(entry, p)));
        if (look) return { pads, different: gone.length };
        if (!force && gone.filter(entry => !this.padsChanged.has(`${target}:${entry.pad}`)).length * 2 > samples.length) return { pads, kept: null, different: gone.length };
        const kept = [], missing = [];
        for (const [i, pad] of pads.entries()) {
            let audio = null;
            if (!pad.empty && !pad.sample) {
                const wave = { wave: raw[i].wave, name: pad.name, length: pad.length };
                audio = this.padAudio?.find(deviceName(target), wave) ?? null;
                // One that was recorded on the instrument, say. It plays nothing while it gives a sample.
                if (!audio && !this.daw.playing) {
                    const pcm = await sampler.wave(link, wave.wave).catch(() => null);
                    if (pcm?.length) audio = this._keepAudio(target, wave, pcm);
                }
                audio ??= was?.find(entry => entry.pad === pad.pad && sameSample(entry, pad))?.audio ?? null;
                if (!audio) missing.push(pad.pad);
            }
            kept.push(entryOf(pad, audio));
        }
        for (const { pad } of pads) this.padsChanged.delete(`${target}:${pad}`);
        return { pads, kept, missing, different: 0 };
    }

    // Puts the pads of a session back: { pads, restored, failed: [{ pad, name }] (own ones without audio) }. What is there already is not sent again.
    // `spare`: pads that got another sample through the router since the session was saved or loaded stay as they are.
    async _restorePads(target, sampler, link, { pads: all, spare = false }) {
        const wanted = spare ? all.filter(entry => !this.padsChanged.has(`${target}:${entry.pad}`)) : all;
        const now = this._padsOf(target, await sampler.read(link)), failed = [];
        const work = wanted.filter(entry => !entry.empty && now.some(p => p.pad === entry.pad)).map(entry => ({ entry, there: sameSample(entry, now.find(p => p.pad === entry.pad)) }));
        if (this.daw.playing && work.some(({ entry, there }) => !there && !entry.sample)) throw new SequencerError('Stop the DAW first: the instrument plays nothing while it receives a sample');
        let restored = 0;
        for (const { entry, there } of work) {
            let pad = now.find(p => p.pad === entry.pad);
            if (!there && !entry.sample) {
                const pcm = this.padAudio?.read(entry.audio);
                if (!pcm) { failed.push({ pad: entry.pad, name: entry.name }); continue; }
                [pad] = (await this._sendSample(target, sampler, link, { pad: entry.pad, name: entry.name, pcm })).pads;
            } else if (!there) [pad] = (await this._loadSample(target, sampler, link, { pad: entry.pad, sample: entry.sample })).pads;
            const values = valuesFor(entry, pad);
            if (Object.keys(values).length) await this._setPad(target, sampler, link, { pad: entry.pad, values });
            restored++;
        }
        for (const { pad } of wanted) this.padsChanged.delete(`${target}:${pad}`);
        return { pads: this._padsOf(target, await sampler.read(link)), restored, failed, ...(await sampler.status(link)) };
    }

    async _read(driver, link, { track, patterns }) {
        const { selected, patterns: read } = await driver.readPatterns(link, track - 1, patterns?.map(p => p - 1));
        return { track, selected: selected + 1, patterns: read.map(p => ({ pattern: p.pattern + 1, beats: p.steps / 4, notes: p.notes })) };
    }

    async _put(target, driver, link, tracks, tempo) {
        let backup;
        const result = await driver.writePatterns(link, tracks, { tempo, keep: content => { backup = this._keep(target, content); } });
        return { ...result, backup, ...(await driver.status(link)) };
    }

    _write(target, driver, link, { track, pattern, beats, notes }) {
        const clips = [{ pattern: pattern - 1, length: beats, notes: notes.map(n => ({ ...n, dur: n.dur ?? n.duration })) }];
        return this._put(target, driver, link, [{ track: track - 1, clips }]);
    }

    // A project is written outside the song mode: { paused } tells whether it was left, and is to be entered again (song_resume).
    async _pauseSong(target, driver, link) {
        if (!driver.setSongMode || !await driver.inSongMode(link)) return { paused: false };
        this.songPaused.add(target);
        try { await driver.setSongMode(link, false); } catch (error) { this.songPaused.delete(target); throw error; }
        return { paused: true };
    }

    async _resumeSong(target, driver, link) {
        try { await driver.setSongMode(link, true); } finally {
            const on = await driver.inSongMode(link).catch(() => false);
            this.songPaused.delete(target);
            this._setSongMode(target, on);
        }
        return {};
    }

    // DAW tracks -> the instrument's tracks of the same channel: the clips with notes become patterns 1, 2, ...
    // From then on the instrument plays them and the router stays silent on these tracks.
    async _sendTracks(target, driver, link, { tracks, tempo }) {
        const planned = this._plan(driver, tracks);
        const result = await this._put(target, driver, link, planned, tempo ? this.daw.tempo : undefined);
        this._markSent(target, planned);
        return result;
    }

    // The whole project chosen on the instrument made anew from DAW tracks (a session just loaded): every pattern of
    // every track of the instrument is written, the clips with notes of the DAW track with its channel as patterns
    // 1, 2, ..., all other patterns empty (one bar), and the DAW tempo. What was there is kept as one copy (restore).
    async _replaceProject(target, driver, link, { tracks, tempo = true }) {
        const { tracks: TRACKS, patterns: PATTERNS } = driver.limits;
        const planned = this._plan(driver, tracks);
        await driver.assertNoSongMode?.(link);   // before the patterns: the scenes go with them
        const full = [...Array(TRACKS).keys()].map(track => {
            const own = planned.find(p => p.track === track);
            const clips = own ? [...own.clips] : [];
            for (let pattern = clips.length; pattern < PATTERNS; pattern++) clips.push({ pattern, length: 4, notes: [] });
            return { ...own, track, clips };
        });
        const result = await this._put(target, driver, link, full, tempo ? this.daw.tempo : undefined);
        // The router's tracks on the other channels of the instrument play nothing there now.
        this.daw.tracks.forEach((t, i) => { if (t.onDevice && t.channel <= TRACKS && !planned.some(p => p.source === t)) this.daw.setOnDevice(i, null); });
        this._markSent(target, planned);
        // The scenes go with it; without any here, those of the instrument stay.
        const scenes = driver.writeScenes && this.daw.scenes.length ? await this._withScenes(() => this._sendScenes(target, driver, driver.writeScenes, link)) : {};
        return { ...result, ...scenes };
    }

    // DAW track numbers -> what to write: [{ source, signatures, track (from 0), clips }]; throws before anything is written.
    _plan(driver, tracks) {
        const { tracks: TRACKS } = driver.limits;
        if (this.daw.recording) throw new SequencerError('a recording is running');
        const planned = [], used = new Map();
        for (const index of tracks) {
            const track = this.daw.tracks[index];
            if (!track) throw new SequencerError(`there is no track ${index + 1}`);
            const own = filledClips(track);
            if (!own.length) throw new SequencerError(`track ${index + 1} has no clip with notes`);
            if (track.channel > TRACKS) throw new SequencerError(`track ${index + 1} plays on channel ${track.channel}; the instrument has tracks 1-${TRACKS}`);
            if (used.has(track.channel)) throw new SequencerError(`tracks ${used.get(track.channel) + 1} and ${index + 1} both play on channel ${track.channel}`);
            used.set(track.channel, index);
            if (own.some(clip => clip.notes.some(n => n.channel !== track.channel))) throw new SequencerError(`track ${index + 1} has notes for other channels than its own`);
            const clips = own.map((clip, pattern) => ({ pattern, length: clip.length, notes: clip.notes.map(n => ({ ...n })) }));
            const problem = driver.problem(clips);
            if (problem) throw new SequencerError(`Track ${index + 1}: ${problem}`);
            planned.push({ source: track, signatures: own.map(clipSignature), track: track.channel - 1, clips });
        }
        return planned;
    }

    // The grid may have been edited meanwhile: the tracks are found again as objects, not by number.
    _markSent(target, planned) {
        for (const { source, track, signatures } of planned) {
            const index = this.daw.tracks.indexOf(source);
            if (index >= 0 && source.channel === track + 1) this.daw.setOnDevice(index, signatures, deviceName(target));
        }
    }

    // The instrument's patterns -> DAW clips, the way back of send_tracks: each DAW track gets the patterns 1-6 of the
    // instrument track with its channel. Pattern k goes into the clip that was sent as pattern k (the k-th clip with
    // notes), a pattern beyond them into the next clip without notes (a clip is added when there is none); a sent
    // pattern that is empty now empties its clip. The sound the track plays there becomes its preset. Nothing is written
    // to the instrument. When pattern k lands in the k-th clip with notes, the clips are what the instrument holds: the
    // track stays on it (a session the instrument starts leaves it to the instrument); else the router plays it again.
    async _importTracks(target, driver, link, { tracks }) {
        const { tracks: TRACKS, patterns: PATTERNS } = driver.limits;
        if (this.daw.recording) throw new SequencerError('a recording is running');
        const read = [];
        for (const index of new Set(tracks)) {
            const track = this.daw.tracks[index];
            if (!track) throw new SequencerError(`there is no track ${index + 1}`);
            if (track.channel > TRACKS) throw new SequencerError(`track ${index + 1} plays on channel ${track.channel}; the instrument has tracks 1-${TRACKS}`);
            const { patterns } = await driver.readPatterns(link, track.channel - 1, [...Array(PATTERNS).keys()]);
            const preset = driver.trackSound ? await driver.trackSound(link, track.channel - 1) : null;
            read.push({ source: track, channel: track.channel, patterns, preset });
        }
        // The grid may have been edited meanwhile: the tracks are found again as objects, not by number.
        const imported = [];
        for (const { source, channel, patterns, preset } of read) {
            const index = this.daw.tracks.indexOf(source);
            if (index < 0 || source.channel !== channel) continue;
            const sent = source.clips.map((clip, slot) => (clip.notes.length ? slot : -1)).filter(slot => slot >= 0);
            const used = new Set(sent);
            const freeSlot = () => {
                let slot = source.clips.findIndex((clip, i) => !used.has(i) && !clip.notes.length);
                if (slot < 0) slot = this.daw.addClip(index);
                if (slot >= 0) used.add(slot);
                return slot;
            };
            const clips = [], cleared = [];
            const bar = 4 * Math.max(1, this.daw._metronomeBeatsPerMeasure || 4);   // 16th steps in a bar
            patterns.forEach((pattern, k) => {
                const notes = pattern.notes;
                if (!notes.length) {
                    if (k < sent.length) { this.daw.clearClip(index, sent[k]); cleared.push(sent[k] + 1); }
                    return;
                }
                const slot = k < sent.length ? sent[k] : freeSlot();
                if (slot < 0) return;   // no room for another clip
                const steps = Math.max(1, pattern.steps);
                if (steps % bar === 0) this.daw.setClipNotes(index, slot, notes, channel, steps / bar);
                else this.daw.setClipNotes(index, slot, notes, channel, undefined, 0, steps);
                clips.push({ pattern: k + 1, clip: slot + 1, notes: notes.length, beats: steps / 4 });
            });
            // Clip k with notes is taken for pattern k: a pattern left empty between them breaks that.
            const inOrder = clips.every((c, i) => c.pattern === i + 1 && (i === 0 || c.clip > clips[i - 1].clip)) && !cleared.length;
            this.daw.setOnDevice(index, inOrder && clips.length ? filledClips(source).map(clipSignature) : null, deviceName(target));
            // The sound the instrument plays on this track becomes the track's preset (kept in the session).
            if (preset != null) this.onPreset(target, channel, preset);
            imported.push({ track: index + 1, clips, cleared, ...(preset != null ? { preset } : {}) });
        }
        return { imported };
    }

    // The whole project chosen on the instrument -> the DAW session, the way back of replace_project: every pattern with
    // notes of every track, pattern k into clip k of the DAW track with its channel (added when there is none), with the
    // track's sound and the tempo. The tracks on the instrument's channels then hold only what it holds: their other clips
    // and their songs go. Tracks on other channels stay. Everything is read before anything is changed.
    async _importProject(target, driver, link, { tempo = true }) {
        const { tracks: TRACKS, patterns: PATTERNS } = driver.limits;
        const assertIdle = () => {
            if (this.daw.recording) throw new SequencerError('a recording is running');
            if (this.daw.playing) throw new SequencerError('stop the DAW first: its clips are about to be replaced');
        };
        assertIdle();
        const read = [];
        for (let channel = 1; channel <= TRACKS; channel++) {
            const patterns = (await driver.readPatterns(link, channel - 1, [...Array(PATTERNS).keys()])).patterns.filter(p => p.notes.length);
            if (patterns.length) read.push({ channel, patterns, preset: driver.trackSound ? await driver.trackSound(link, channel - 1) : null });
        }
        if (!read.length) throw new SequencerError('the project chosen on the instrument has no notes; the session is unchanged');
        const status = await driver.status(link);
        assertIdle();
        const missing = read.filter(({ channel }) => !this.daw.tracks.some(t => t.channel === channel)).length;
        if (missing > this.daw.getState().maxTracks - this.daw.tracks.length) throw new SequencerError(`the session has no room for ${missing} more tracks`);

        this.daw.tracks.forEach((track, index) => {
            if (track.channel > TRACKS) return;
            track.clips.forEach((_, slot) => this.daw.clearClip(index, slot));
            track.song = { steps: [], mode: 'off', pos: 0 };
            this.daw.setOnDevice(index, null);
        });
        if (tempo && status.tempo) this.daw.setTempo(status.tempo);
        const bar = 4 * Math.max(1, this.daw._metronomeBeatsPerMeasure || 4);   // 16th steps in a bar
        const imported = [];
        for (const { channel, patterns, preset } of read) {
            let index = this.daw.tracks.findIndex(t => t.channel === channel);
            if (index < 0) this.daw.setTrackChannel(index = this.daw.addTrack(), channel);
            const track = this.daw.tracks[index];
            const clips = [];
            for (const { pattern, steps, notes } of patterns) {
                while (track.clips.length <= pattern && this.daw.addClip(index) >= 0);
                if (steps % bar === 0) this.daw.setClipNotes(index, pattern, notes, channel, steps / bar);
                else this.daw.setClipNotes(index, pattern, notes, channel, undefined, 0, Math.max(1, steps));
                clips.push({ pattern: pattern + 1, clip: pattern + 1, notes: notes.length, beats: steps / 4 });
            }
            // Clip k with notes is taken for pattern k: true only without an empty pattern between them.
            if (clips.every((c, i) => c.pattern === i + 1)) this.daw.setOnDevice(index, filledClips(track).map(clipSignature), deviceName(target));
            if (preset != null) this.onPreset(target, channel, preset);
            imported.push({ track: index + 1, channel, clips, ...(preset != null ? { preset } : {}) });
        }
        const scenes = driver.readScenes ? await this._withScenes(async () => this._takeScenes(driver, await driver.readScenes(link))) : {};
        return { ...status, imported, ...scenes };
    }

    async _restore(target, driver, link, { backup }) {
        const name = backup ?? this._copies(target).at(-1);
        if (!name || !this._copies(target).includes(name)) throw new SequencerError(name ? `there is no copy "${name}"` : 'there is no copy to put back');
        const content = JSON.parse(readFileSync(join(this.folder, folderName(target), `${name}.json`), 'utf8'));
        await driver.restorePatterns(link, content);
        // What the instrument plays now is not the router's clips any more.
        for (const { track } of content.tracks) this.daw.tracks.forEach((t, i) => { if (t.onDevice && t.channel === track + 1) this.daw.setOnDevice(i, null); });
        return { restored: name, tracks: content.tracks.map(t => ({ track: t.track + 1, patterns: t.patterns.map(p => p.pattern + 1) })) };
    }

    // The instrument (connected now) with a sequencer: the one named `device` when it is there, else the first. Or undefined.
    instrument(ports, device) {
        const all = ports.filter(port => this.driver(port));
        return all.find(port => deviceName(port) === device) ?? all[0];
    }

    // Selects a pattern (track from 1, pattern from 0) at once, outside the queue of run(): it is timed
    // by the DAW and must not wait for a read or write in progress. While the instrument plays its own song only a track that
    // follows a song of the DAW (`song`) gets one; the scenes lead the others. True when it was sent.
    selectPattern(target, track, pattern, { song = false } = {}) {
        const driver = this.driver(target);
        if (!driver || (this.songMode.has(target) && !song)) return false;
        driver.selectNow(this._link(target, driver), track - 1, pattern);
        return true;
    }

    // Mutes a track (from 1) while the instrument plays it itself; its scenes do that in its own song mode.
    muteTrack(target, track, on) {
        const driver = this.driver(target);
        if (driver?.muteNow && !this.songMode.has(target)) driver.muteNow(this._link(target, driver), track - 1, on);
    }

    // ---- Scenes: those of the DAW hold clips, those of the instrument (its song, played in their order) patterns ----

    // The scenes of the DAW -> the song of the project chosen on the instrument, which gets exactly these scenes. A clip is
    // the pattern it was written as. What the DAW has no track for stays as it was.
    async _sendScenes(target, driver, writeScenes, link) {
        const { scenes: MAX, tracks: TRACKS, patterns: PATTERNS } = driver.limits;
        const scenes = this.daw.scenes;
        if (!scenes.length) throw new SequencerError('there are no scenes yet');
        if (scenes.length > MAX) throw new SequencerError(`the instrument has room for ${MAX} scenes`);
        const byChannel = new Map();
        this.daw.tracks.forEach((track, index) => {
            if (track.channel > TRACKS) return;
            if (byChannel.has(track.channel)) throw new SequencerError(`tracks ${byChannel.get(track.channel) + 1} and ${index + 1} both play on channel ${track.channel}`);
            byChannel.set(track.channel, index);
        });
        const unsure = new Set();   // tracks never written to the instrument: clip N is taken for pattern N
        const now = await driver.readScenes(link);
        const wanted = scenes.map((scene, i) => {
            const old = now.scenes[Math.min(i, now.scenes.length - 1)] ?? { patterns: Array(TRACKS).fill(0), muted: Array(TRACKS).fill(0) };
            const patterns = [...old.patterns], muted = [...old.muted];
            for (const [channel, index] of byChannel) {
                const track = this.daw.tracks[index], slot = scene.clips[index] ?? -1;
                const silent = !(track.clips[slot]?.notes.length > 0);
                muted[channel - 1] = silent ? 1 : 0;
                if (silent) continue;
                const pattern = track.onDevice ? filledClips(track).indexOf(track.clips[slot]) : slot;
                if (!track.onDevice) unsure.add(index + 1);
                if (pattern >= (track.onDevice?.length ?? PATTERNS)) throw new SequencerError(`scene ${i + 1}: clip ${slot + 1} of track ${index + 1} is not on the instrument. Export the track first`);
                patterns[channel - 1] = pattern;
            }
            return { steps: 0, patterns, muted, solo: 0, elements: scene.elements };
        });
        let backup;
        const { project } = await writeScenes(link, wanted, { project: now.project, was: now.scenes, keep: content => { backup = this._keep(target, content, 'scenes'); } });
        return { project: project + 1, scenes: wanted.length, backup, ...(unsure.size ? { notExported: [...unsure] } : {}) };
    }

    // The song of the instrument -> the scenes of the DAW, instead of those it had. Tracks of other instruments keep the clip
    // they had in the scene with that number.
    async _importScenes(target, driver, readScenes, link) {
        const read = await readScenes(link);
        if (!read.scenes.length) throw new SequencerError('the project chosen on the instrument has no scenes');
        return { project: read.project + 1, ...this._takeScenes(driver, read) };
    }

    // The scenes of a whole project: its patterns are written or read already, so what fails here is only told.
    async _withScenes(act) {
        try {
            const { scenes, backup } = await act();
            return { scenes, ...(backup ? { scenesBackup: backup } : {}) };
        } catch (error) {
            if (!(error instanceof SequencerError)) throw error;
            return { scenesError: error.message };
        }
    }

    _takeScenes(driver, { scenes }) {
        const without = new Set();   // tracks with a pattern in a scene and no clip for it
        const old = this.daw.scenes;
        this.daw.setScenes(scenes.map((scene, i) => ({ elements: scene.elements, clips: this.daw.tracks.map((track, index) => {
            const part = track.channel - 1;
            if (part >= driver.limits.tracks) return old[i]?.clips[index] ?? -1;
            if (scene.muted[part] || (scene.solo && scene.solo !== part + 1)) return -1;
            const clip = track.onDevice ? filledClips(track).slice(0, track.onDevice.length)[scene.patterns[part]] : track.clips[scene.patterns[part]];
            if (clip?.notes.length > 0) return track.clips.indexOf(clip);
            without.add(index + 1);
            return -1;
        }) })));
        // A new project has scenes for patterns that are still empty: those at the end play nothing here.
        while (this.daw.scenes.length && this.daw.scenes.at(-1).clips.every(slot => slot < 0)) this.daw.scenes.pop();
        return { scenes: this.daw.scenes.length, ...(without.size ? { withoutClip: [...without] } : {}) };
    }

    async _restoreScenes(target, writeScenes, link, { backup }) {
        const name = backup ?? this._copies(target, 'scenes').at(-1);
        if (!name || !this._copies(target, 'scenes').includes(name)) throw new SequencerError(name ? `there is no copy "${name}" of scenes` : 'there is no copy of scenes to put back');
        const content = JSON.parse(readFileSync(join(this.folder, folderName(target), 'scenes', `${name}.json`), 'utf8'));
        const { project, scenes } = await writeScenes(link, content.scenes, { project: content.project, keep: now => { this._keep(target, now, 'scenes'); } });
        return { restored: name, project: project + 1, scenes: scenes.length };
    }

    // The settings of the tracks (from 1) asked: { values: { part: { sndp: effect type } }, controls: { part: { cc: value } }, sounds: { part: preset } }.
    // With `keepSounds` the presets are left out: the DAW has just chosen one, which the instrument may still be loading.
    async _trackState(trackState, link, { parts, keepSounds = false }) {
        const values = {}, controls = {}, sounds = {};
        for (const part of parts) {
            const state = await trackState(link, part - 1);
            values[part] = state.effects;
            controls[part] = state.controls;
            if (state.sound && !keepSounds) sounds[part] = state.sound;
        }
        return { values, controls, sounds };
    }

    async _quietState({ sounds, chokePairs = [] }, quietState, link, { parts }) {
        const { project, controls, chokes = {} } = await quietState(link, parts.map(part => part - 1));
        // Another number of free sounds: some were made or removed on the instrument.
        return { project, ...(sounds ? { freeSounds: await sounds.free(link) } : {}), controls: fromOne(controls), chokes: fromOne(chokes), chokePairs };
    }

    // Asked when the instrument was connected: whether it is in song mode is learnt with it.
    async _partTypes(target, driver, partType, link, { parts }) {
        const types = {};
        if (driver.inSongMode) this._setSongMode(target, await driver.inSongMode(link));
        for (const part of parts) types[part] = await partType(link, part - 1);
        return { types };
    }

    // Changes the type of a track (1-based). Its patterns are lost on the instrument: a copy of all six is kept first.
    async _setPartType(target, driver, link, { part, value }) {
        if (!driver.setPartType || !driver.snapshot) throw new SequencerError("this instrument's tracks have no types to change");
        if (!Number.isInteger(part) || part < 1 || part > driver.limits.tracks) throw new SequencerError(`there is no track ${part}`);
        const before = await driver.partType(link, part - 1);
        if (before === value) return { part, value, backup: null };   // not `type`: that names the worker's message
        const backup = this._keep(target, await driver.snapshot(link, part - 1));
        await driver.setPartType(link, part - 1, value);
        // The patterns the router wrote there are gone.
        this.daw.tracks.forEach((t, i) => { if (t.onDevice && t.channel === part) this.daw.setOnDevice(i, null); });
        this.onPartType(target, part, value);
        return { part, value, backup };
    }

    _copies(target, kind = '') {
        try { return readdirSync(join(this.folder, folderName(target), kind)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort(); }
        catch { return []; }
    }

    _keep(target, content, kind = '') {
        const dir = join(this.folder, folderName(target), kind), name = new Date().toISOString().replace(/[:.]/g, '-');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${name}.json`), JSON.stringify(content));
        for (const old of this._copies(target, kind).slice(0, -KEEP_COPIES)) rmSync(join(dir, `${old}.json`), { force: true });
        return name;
    }
}

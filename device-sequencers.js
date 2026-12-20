import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clipSignature, filledClips } from './daw.js';
import { SequencerError, SequencerLink, SEQUENCERS, clipProblem, enableReplies, notesOf, readPatterns, restorePatterns, status, writePatterns, TRACKS } from './device-sequencer.js';

const KEEP_COPIES = 30;
const folderName = target => target.split(':')[0].replace(/[^\w-]+/g, '_') || 'device';

// The sequencers of the connected instruments, one request at a time for each. Before anything is written, what was
// there goes to `folder`/<instrument>/<time>.json.
export class DeviceSequencers {
    constructor({ daw, folder, protocolOf, send, link }) {
        Object.assign(this, { daw, folder, protocolOf, send, linkOptions: link });
        this.links = new Map();
        this.busy = new Set();
    }

    // Ports have the same name for input and output. True when the message was an answer.
    receive(port, bytes) { return this.links.get(port)?.receive(bytes) ?? false; }

    async run(target, op, args) {
        if (!SEQUENCERS.includes(this.protocolOf(target))) throw new SequencerError(`"${target}" has no sequencer the router can write to`);
        if (op === 'play' || op === 'stop') { this.send(target, [op === 'play' ? 0xfa : 0xfc]); return {}; }
        const action = { status: () => status(link), enable_replies: () => enableReplies(link), read: () => this._read(link, args), write: () => this._write(target, link, args),
            send_tracks: () => this._sendTracks(target, link, args), restore: () => this._restore(target, link, args) }[op];
        if (!action) throw new SequencerError(`unknown action "${op}"`);
        if (this.busy.has(target)) throw new SequencerError('the instrument is still busy with the previous request');
        let link = this.links.get(target);
        if (!link) this.links.set(target, link = new SequencerLink(bytes => this.send(target, bytes), this.linkOptions));
        this.busy.add(target);
        try { return await action(); } finally { this.busy.delete(target); }
    }

    async _read(link, { track, patterns }) {
        const { selected, patterns: read } = await readPatterns(link, track - 1, patterns?.map(p => p - 1));
        return { track, selected: selected + 1, patterns: read.map(p => ({ pattern: p.pattern + 1, beats: p.steps / 4, notes: notesOf(p.events) })) };
    }

    async _put(target, link, tracks, tempo) {
        let backup;
        const result = await writePatterns(link, tracks, { tempo, keep: content => { backup = this._keep(target, content); } });
        return { ...result, backup, ...(await status(link)) };
    }

    _write(target, link, { track, pattern, beats, notes }) {
        const clips = [{ pattern: pattern - 1, length: beats, notes: notes.map(n => ({ ...n, dur: n.dur ?? n.duration })) }];
        return this._put(target, link, [{ track: track - 1, clips }]);
    }

    // DAW tracks -> the instrument's tracks of the same channel: the clips with notes become patterns 1, 2, ...
    // From then on the instrument plays them and the router stays silent on these tracks.
    async _sendTracks(target, link, { tracks, tempo }) {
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
            const problem = clipProblem(clips);
            if (problem) throw new SequencerError(`Track ${index + 1}: ${problem}`);
            planned.push({ source: track, signatures: own.map(clipSignature), track: track.channel - 1, clips });
        }
        const result = await this._put(target, link, planned, tempo ? this.daw.tempo : undefined);
        // The grid may have been edited meanwhile: the tracks are found again as objects, not by number.
        for (const { source, track, signatures } of planned) {
            const index = this.daw.tracks.indexOf(source);
            if (index >= 0 && source.channel === track + 1) this.daw.setOnDevice(index, signatures);
        }
        return result;
    }

    async _restore(target, link, { backup }) {
        const name = backup ?? this._copies(target).at(-1);
        if (!name || !this._copies(target).includes(name)) throw new SequencerError(name ? `there is no copy "${name}"` : 'there is no copy to put back');
        const content = JSON.parse(readFileSync(join(this.folder, folderName(target), `${name}.json`), 'utf8'));
        await restorePatterns(link, content);
        // What the instrument plays now is not the router's clips any more.
        for (const { track } of content.tracks) this.daw.tracks.forEach((t, i) => { if (t.onDevice && t.channel === track + 1) this.daw.setOnDevice(i, null); });
        return { restored: name, tracks: content.tracks.map(t => ({ track: t.track + 1, patterns: t.patterns.map(p => p.pattern + 1) })) };
    }

    _copies(target) {
        try { return readdirSync(join(this.folder, folderName(target))).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort(); }
        catch { return []; }
    }

    _keep(target, content) {
        const dir = join(this.folder, folderName(target)), name = new Date().toISOString().replace(/[:.]/g, '-');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${name}.json`), JSON.stringify(content));
        for (const old of this._copies(target).slice(0, -KEEP_COPIES)) rmSync(join(dir, `${old}.json`), { force: true });
        return name;
    }
}

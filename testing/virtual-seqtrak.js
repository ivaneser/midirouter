import { pack } from '../device-sampler.js';
// A SEQTRAK's sequencer as far as the router uses it, answering like the real one is documented to (including its traps:
// patterns 4-6 silently refused in normal mode, drum tracks answering only step requests, lost requests).
export class VirtualSeqtrak {
    constructor(reply = () => {}) {
        Object.assign(this, { reply, replies: true, lose: 0, requests: 0, corrupt: false, writes: 0 });
        this.mem = new Map([['0 0 16', [1]], ['0 0 42', [1]], ['1 16 32', [0]], ['1 16 33', [0]], ['1 16 34', [0]], ['1 16 21', [0]], ['48 64 118', [0, 120]], ['48 64 121', [0]]]);
        for (let t = 0; t < 11; t++) {
            this.mem.set(`1 ${0x10 | t} 60`, [t < 7 ? 1 : 2]);
            this.mem.set(`48 ${0x50 | t} 15`, [0]);
            this.mem.set(`48 ${0x50 | t} 8`, [0]);   // its choke group
            for (let p = 0; p < 6; p++) this.mem.set(`48 ${0x50 | t} ${0x16 + 2 * p}`, [0, 16]);
            this.mem.set(`49 ${0x20 | t} 0`, [1, 2]);     // insertion A: SPX HALL (130)
            this.mem.set(`49 ${0x30 | t} 0`, [13, 47]);   // insertion B: LP-HP FILTER (1711)
            if (t !== 9) this.mem.set(`1 ${0x10 | t} 51`, [(761 + t) >> 7, (761 + t) & 127]);   // CurrentSound: sound 762 + t (the sampler, track 10, does not tell)
        }
        // The settings of the tracks, those of the effects as slider positions, and the CC that sets each.
        this.ccs = new Map();
        for (let t = 0; t < 11; t++) {
            for (const [cc, h, m, l, value] of [[7, 0x30, 0x50, 0, 100], [10, 0x30, 0x50, 1, 64], [0, 0x30, 0x50, 0x29, 0], [117, 0x31, 0x10, 3, 64], [118, 0x31, 0x10, 4, 64], [119, 0x31, 0x10, 5, 64],
                [91, 0x31, 0x10, 0x19, 0], [94, 0x31, 0x10, 0x1a, 0], [25, 0x31, 0x10, 0x1c, 64], [65, 0x31, 0x10, 0x1e, 0], [5, 0x31, 0x10, 0x1f, 0], [26, 0x31, 0x10, 0x23, 1], [73, 0x31, 0x10, 0x2c, 64],
                [75, 0x31, 0x10, t < 7 || t === 10 ? 0x2d : 0, 64], [0, 0x31, 0x10, t < 7 || t === 10 ? 0 : 0x2d, 64], [74, 0x31, 0x10, 0x36, 64], [71, 0x31, 0x10, 0x37, 64], [21, 0x31, 0x10, 0x48, 64], [20, 0x31, 0x10, 0x4d, 64],
                [27, 0x31, 0x50, 0, 0], [29, 0x31, 0x50, 8, 3], [107, 1, 0x10, 0x5c, 10 + t], [108, 1, 0x10, 0x5d, 40 + t], [109, 1, 0x10, 0x5e, 100 + t],
                ...[0x59, 0x5a, 0x5b, 0x5f, 0x60, 0x61].map((low, i) => [0, 1, 0x10, low, 20 * (i + 1)])]) {
                this.mem.set(`${h} ${m | t} ${l}`, [value]);
                if (cc) this.ccs.set(`${t} ${cc}`, `${h} ${m | t} ${l}`);
            }
            this.mem.set(`49 ${0x50 | t} 20`, [0, 100]);   // the gate of its arpeggio: 100 %
        }
        this.mem.set('72 9 0', [4]);
        this.patterns = Array.from({ length: 11 }, () => Array.from({ length: 6 }, () => []));   // raw events of 8 bytes
        this.retrigger = new Map();
        this.mem.set('1 16 23', [0]);
        // The song of a new project: three scenes, each with its pattern on all tracks.
        this.scenes = [0, 1, 2].map(p => [0, 0, ...Array(11).fill(p), ...Array(20).fill(0)]);
        this.scene = 0;
        // The sampler: a pad is three blocks of bytes; `waves` holds the length of every wave, own ones from 392 on, with their audio.
        this.waves = new Map(Array.from({ length: 392 }, (_, i) => [i, { length: 16000 + i * 16 }]));
        this.pads = Array.from({ length: 7 }, (_, p) => {
            const pad = { 0x41: Array(109).fill(0), 0x42: Array(71).fill(0), 0x50: Array(112).fill(0) };
            Object.assign(pad[0x41], { 0: 1, 1: 1, 8: 1, 0x0b: 64, 0x10: 60 + p, 0x11: 60 + p, 0x2e: 100, 0x37: 50, 0x4f: 64, 0x50: 64 });
            Object.assign(pad[0x42], { 0x36: 64, 0x39: 64 });
            return pad;
        });
        this.pads.forEach((_, p) => this._factory(p, p * 10));
        for (const [key, value] of [['1 16 17', [0]], ['1 16 19', [3, 126]], ['1 16 13', [12, 112]], ['1 16 1', [0]], ['48 64 99', [0]]]) this.mem.set(key, value);
        this.mem.set('1 16 9', [16, 0]);
        this.sounds = [];   // its own ones, from 4096 on
        this.bank = [];
        this.content = null;
        this.played = [];
    }
    // ---- The sampler, as measured on a real one (device-sampler.js) ----
    _set28(block, at, n) { [21, 14, 7, 0].forEach((shift, i) => { block[at + i] = (n >> shift) & 127; }); }
    _wave(p, wave) {
        const pad = this.pads[p], length = this.waves.get(wave)?.length ?? 0;
        pad[0x41][3] = wave >> 7; pad[0x41][4] = wave & 127;
        for (const [at, n] of [[0x60, length - 1], [0x66, 0], [0x6a, length - 1]]) this._set28(pad[0x50], at, Math.max(0, n));
    }
    _factory(p, wave) {
        this._wave(p, wave);
        this.pads[p][0x41][0x0a] = 0;   // the settings of the sample come with it
        const name = Buffer.from(`Sample ${wave + 1}`), block = this.pads[p][0x50];
        block.fill(0, 0, 88);
        name.forEach((b, i) => { block[Math.floor(i / 7) * 8 + 1 + i % 7] = b; });
    }
    _bulk(address, data) {
        const body = [0x0c, ...address, ...data], sum = body.reduce((n, b) => n + b, 0) % 128;
        this.reply([0xf0, 0x43, 0, 0x7f, 0x1c, body.length >> 7, body.length & 127, ...body, (128 - sum) % 128, 0xf7]);
    }
    // Its list of own sounds of one type and category, in pages of 3000 bytes that wait to be acknowledged.
    _list(h, m, l) {
        const entries = this.sounds.flatMap((sound, i) => {
            const content = sound?.content;   // a deleted one leaves its place empty
            if (!content || content[0x6d] !== (m & 15) || content[0x6e] !== l) return [];
            const entry = Array(228).fill(0);
            [entry[0], entry[1]] = [4096 + i >> 7, 4096 + i & 127];
            content.subarray(8, 40).forEach((b, k) => { entry[25 + k] = b; });
            return entry;
        });
        const count = Math.ceil(entries.length / 3000);
        this.pages = Array.from({ length: Math.max(1, count) }, (_, i) => [count >> 7, count & 127, i >> 7, i & 127, ...entries.slice(i * 3000, (i + 1) * 3000)]);
        this.listAddress = [h, m, l];
        this._bulk(this.listAddress, this.pages.shift());
    }
    _dump(h, m, l) {
        if (h === 0x0c && this.lose && ++this.requests % this.lose === 0) return;
        if (h === 0x0c) return this._list(h, m, l);
        if (h !== 0x11 || m !== 0x13 || !this.pads[l]) return;
        if (this.lose && ++this.requests % this.lose === 0) return;
        this._bulk([0x11, 0x13, l], []);
        for (const group of [0x41, 0x42, 0x50]) this._bulk([group, l << 4 | 10, 0], this.pads[l][group]);
        this._bulk([0x12, 0x13, l], []);
    }
    _padWrite(h, m, l, d) {
        const p = m >> 4, block = this.pads[p]?.[h];
        if (!block) return;
        if (h === 0x41 && l === 3) return this._wave(p, d[0] << 7 | d[1]);
        // The trap of the real one: the end it has already, written again, moves 16 samples back.
        if (h === 0x50 && l === 0x6a && d.every((b, i) => block[l + i] === b)) return this._set28(block, l, d.reduce((n, b) => n * 128 + b, 0) - 16);
        d.forEach((b, i) => { block[l + i] = b; });
    }
    // A wave that is asked for: header, packets of audio and the waveform, each after the one before was acknowledged. Factory
    // waves come back empty; outside the content mode it refuses (code 9).
    _giveWave(number) {
        const at = [number >> 7, number & 127], wave = this.waves.get(number - 8192), refuse = code => this._bulk([1, 0x22, 0], [code, 5, ...at, 0, 0, 0, 0]);
        this.gave = (this.gave ?? 0) + 1;
        if (this.mem.get('1 16 1')[0] !== 1) return refuse(9);
        if (!wave?.audio) return this._bulk([5, ...at], []);
        const stream = [0, 0, ...pack(wave.audio)], count = Math.ceil(stream.length / 3000), to14 = n => [n >> 7, n & 127];
        this.parts = Array.from({ length: count }, (_, i) => [[0x0a, ...at], [...to14(count), ...to14(i), ...stream.slice(i * 3000, (i + 1) * 3000)]]);
        if (this.dropPart !== undefined) this.parts.splice(this.dropPart, 1);
        this.parts.push([[9, ...at], [0, 1, 0, 0, ...Array(100).fill(0)]]);
        this._bulk([5, ...at], [0, 1, ...Array(16).fill(0)]);
    }
    // Content sent to it: header (5), packets of audio (0A), the waveform (9). Every part is accepted on its own.
    _receiveContent(b) {
        const [kind, high, low] = b.slice(8, 11), data = b.slice(11, -2);
        if (kind === 1 && high === 0x21) { if (this.parts?.length) this._bulk(...this.parts.shift()); return; }
        if (kind === 1 && high === 0x22) { if (this.pages?.length) this._bulk(this.listAddress, this.pages.shift()); return; }
        const accept = (result, number = 0) => this._bulk([1, 0x21, 0], [result, kind, high, low, 0, 0, number >> 7, number & 127]);
        const sum = b.slice(7, -1).reduce((n, v) => n + v, 0) % 128, size = b[5] << 7 | b[6];
        if (sum || size !== b.length - 9 || this.mem.get('1 16 1')[0] !== 1 || this.mem.get('1 16 32')[0] || this.refuseContent) return accept(7);
        const unpack = list => { const out = []; for (let i = 0; i < list.length; i += 8) for (let k = 1; k < 8 && i + k < list.length; k++) out.push((list[i] >> (7 - k) & 1) << 7 | list[i + k]); return Buffer.from(out); };
        if (kind === 1 && high === 0x41) {
            const at = (data[0] << 7 | data[1]) - 4096;
            if (!this.sounds[at] || data.length !== 2) return accept(127);
            this.sounds[at] = null;
            if (this.losesToo !== undefined) this.sounds[this.losesToo] = null;
            const room = this.mem.get('1 16 9'), rest = (room[0] << 7 | room[1]) + 1;
            this.mem.set('1 16 9', [rest >> 7, rest & 127]);
            return this.silent ? undefined : accept(0);
        }
        if (kind === 5 || kind === 3) { this.content = { bytes: data.slice(14, 18).reduce((n, v) => n * 128 + v, 0), stream: [], next: 0 }; return accept(0); }
        if (kind === 0x0a) {
            if ((data[2] << 7 | data[3]) !== this.content.next++) return accept(127);
            this.content.stream.push(...data.slice(4));
            return accept(0);
        }
        if (kind === 7) {   // the sound, after its audio and waveform; it plays the wave that came with it
            this.sounds.push({ content: unpack(data.slice(129)), wave: Math.max(...this.waves.keys()) });
            const room = this.mem.get('1 16 9'), rest = (room[0] << 7 | room[1]) - 1;
            this.mem.set('1 16 9', [rest >> 7, rest & 127]);
            return accept(0, 4095 + this.sounds.length);
        }
        const audio = unpack(this.content.stream.slice(2)), record = unpack(data.slice(130)).subarray(4), number = Math.max(...this.waves.keys()) + 1;
        if (audio.length !== this.content.bytes) return accept(127);
        this.waves.set(number, { length: record.readUInt32LE(0x3c), audio, rate: record.readUInt32LE(0x24), root: record[8], playable: record[4] === 0xff && record[9] === 0x40 && record[0x0d] === 2 && record[0x22] === 0xff });
        const free = this.mem.get('1 16 13'), left = (free[0] << 7 | free[1]) - 1;
        this.mem.set('1 16 13', [left >> 7, left & 127]);
        accept(0, 8192 + number);
    }
    get(key) { return this.mem.get(key); }
    selected(t) { return this.mem.get(`48 ${0x50 | t} 15`)[0]; }
    events(t) { return this.patterns[t][this.selected(t)]; }
    isDrum(t) { return this.mem.get(`1 ${0x10 | t} 60`)[0] === 1; }
    receive(b) {
        if (b[0] === 0xfa || b[0] === 0xfc) { this.mem.set('1 16 32', [b[0] === 0xfa ? 1 : 0]); return; }
        if ((b[0] & 0xf0) === 0x90 && (b[0] & 15) === 10) this.played.push(b[1]);
        if ((b[0] & 15) < 7 && (b[0] & 0xf0) === 0xb0 && (b[1] === 0 || b[1] === 32)) this.bank[b[1]] = b[2];
        if ((b[0] & 0xf0) === 0xc0 && this.bank[0] === 62) this._factory(b[0] & 15, this.bank[32] << 7 | b[1]);
        const place = (b[0] & 0xf0) === 0xb0 && (b[1] === 23 ? `48 ${0x50 | b[0] & 15} 41` : this.ccs.get(`${b[0] & 15} ${b[1]}`));
        if (place) this.mem.set(place, [b[1] === 23 ? (b[2] >= 64 ? 0x7d : 0) : b[2]]);
        if (b[0] !== 0xf0) return;
        if ((b[2] & 0xf0) === 0) return this._receiveContent(b);
        const [h, m, l] = b.slice(6, 9), data = b.slice(9, -1);
        if (b[2] === 0x20 && h === 5) return this._giveWave(m << 7 | l);
        if (b[2] === 0x20) return this.replies ? this._dump(h, m, l) : undefined;
        if (b[2] === 0x30) {
            if (!this.replies || (this.lose && ++this.requests % this.lose === 0)) return;
            const found = this._read(h, m, l);
            if (found) this.reply([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, h, m, l, ...found, 0xf7]);
        } else if (b[2] === 0x10) this._write(h, m, l, data);
    }
    _roll(h, m, get, base) { return h === get && (m >> 4) < (base ? 4 : 7) ? base + (m >> 4) : null; }
    _read(h, m, l) {
        if (h === 0x71) return m === 0x40 ? this.scenes[l]?.slice() ?? [] : m === 0x10 && l === 4 ? [this.scene] : null;
        if (h === 0x70) {
            const t = m & 15;
            if (t > 6 || !this.isDrum(t)) return null;
            const e = this.events(t).find(x => Math.floor((x[0] << 7 | x[1]) / 120) === l);
            if ((m & 0x70) === 0x60) return [e?.level || 0];   // the step's probability level
            return e ? [e[3], e[4], e.retrigger || 0, (e[0] << 7 | e[1]) % 120, e[6], e[7]] : [];
        }
        const t = this._roll(h, m, 0x75, 7) ?? this._roll(h, m, 0x25, 0);
        if (t != null) return this.events(t)[(m & 15) << 7 | l]?.slice() ?? [];
        return this.mem.get(`${h} ${m} ${l}`) ?? null;
    }
    // As measured on a real one: see SCENES in device-sequencer.js.
    _song(m, l, d) {
        const t = m & 15, scene = this.scenes[d[0]];
        if (m === 0 && l === 0) { while (this.scenes.length <= d[0]) this.scenes.push(this.scenes[this.scene].slice()); this.scene = d[0]; }
        else if (m === 0x20 && l === 0) { this.scenes.splice(d[0], 1); this.scene = Math.min(this.scene, this.scenes.length - 1); }
        else if (m === 0x10 && l === 4) this.scene = d[0];
        else if (!scene) return;
        else if (m === 0x10 && l === 0) { const steps = Math.min(128, d[1] << 7 | d[2]); scene[0] = steps >> 7; scene[1] = steps & 127; }
        else if (m === 0x10 && l === 3) scene[13] = d[1];
        else if (l === 1) { scene[2 + t] = this.corruptScenes ? 0 : d[1]; this.mem.set(`48 ${0x50 | t} 15`, [d[1]]); }
        else if (l === 2) scene[14 + t] = d[1];
        else if (l === 9) scene[25] = d[1] ? scene[25] | 1 << t : scene[25] & ~(1 << t);
    }
    _write(h, m, l, d) {
        this.writes++;
        const sort = list => list.sort((a, b) => (a[0] << 7 | a[1]) - (b[0] << 7 | b[1]));
        if ((h === 0x41 || h === 0x42 || h === 0x50) && (m & 15) === 10) this._padWrite(h, m, l, d);
        else if (h === 0x71) this._song(m, l, d);
        else if (h === 0x70) {
            const t = m & 15, list = this.events(t);
            if (!this.isDrum(t)) return;
            const at = list.findIndex(x => Math.floor((x[0] << 7 | x[1]) / 120) === d[0]);
            if ((m & 0x70) === 0 && l === 0) {
                if (at >= 0) list.splice(at, 1);
                const tick = d[0] * 120 + 60;
                list.push([tick >> 7, tick & 127, 0, d[1], this.corrupt ? 1 : d[2], 0, d[3], d[4]]);
            } else if ((m & 0x70) === 0x10 && at >= 0 && l === 0) { const tick = d[0] * 120 + d[1]; list[at][0] = tick >> 7; list[at][1] = tick & 127; }
            else if ((m & 0x70) === 0x10 && at >= 0 && l === 3) list[at].retrigger = d[1];
            else if ((m & 0x70) === 0x10 && at >= 0 && l === 4) list[at].level = d[1];
            sort(list);
        } else if (h === 0x72 || h === 0x22) { const e = d.slice(); if (this.corrupt) e[4] = 1;
            const t = (h === 0x72 ? 7 : 0) + (m >> 4), list = this.events(t), at = e[0] << 7 | e[1], [high, low] = this.mem.get(`48 ${0x50 | t} ${0x16 + 2 * this.selected(t)}`);
            if (at >= (high << 7 | low) * 120) return;   // past the end of the pattern
            // A note ends where the same one begins again.
            for (const x of list) { const from = x[0] << 7 | x[1]; if (!e[2] && !x[2] && x[3] === e[3] && from < at && from + (x[6] << 7 | x[7]) > at) { x[6] = (at - from) >> 7; x[7] = (at - from) & 127; } }
            list.push(e); sort(list); }
        else if (h === 1 && l === 0x37) this.patterns[m & 15][d[0]] = [];
        else if (h === 1 && m === 0x33 && l === 0) {   // a drum track becomes DRUM 1 / SYNTH 2 / DRUMKIT 3: its patterns are gone
            const [t, type] = d, refused = this.mem.get('1 16 32')[0] === 1 ? 2 : this.refuseType ?? 0;
            if (!refused && t < 7 && type >= 1 && type <= 3) { this.mem.set(`1 ${0x10 | t} 60`, [type]); this.patterns[t] = Array.from({ length: 6 }, () => []); }
            this.reply([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, 1, 0x33, 1, t, refused, 0xf7]);
        }
        else if (h === 0x30 && l === 0x0f) { const limit = this.mem.get('48 64 121')[0] ? 5 : 2; this.mem.set(`${h} ${m} ${l}`, [Math.min(limit, d[0])]); }
        else { if (h === 0 && l === 0x10) this.replies = d[0] === 1; this.mem.set(`${h} ${m} ${l}`, d.slice()); }
    }
}

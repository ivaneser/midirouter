// Patterns inside an instrument: read them, write clips into them, put them back.
//
// A device has this when its map says `sequencer: "patterns-7f1c0c"`: the protocol its sequencer
// speaks, named by the model bytes of its System Exclusive messages (the SEQTRAK's).
// The messages are described in github.com/jaeggerr/seqtrak-docs (MIT), docs/04-sequencer-editing.md. What shapes this file:
//   - a write is never acknowledged, so everything written is read back and compared
//   - a write lands in the pattern that is SELECTED on the track, in the CURRENT project: both are checked around it
//   - a request is sometimes lost, so silence is asked again and never taken for "empty"
//   - the instrument's own sequencer must stand still

export class SequencerError extends Error {}

export const SEQUENCERS = ['patterns-7f1c0c'];
export const TICKS_PER_BEAT = 480, TICKS_PER_STEP = 120, MAX_STEPS = 128, PATTERNS = 6, TRACKS = 11;
// Where a note on the grid stands in its step: tick 60 on a drum track (the instrument puts it there), tick 0 in an event
// list. Measured on a SEQTRAK by its audio output: list notes at tick 60 sounded half a step late, drum notes on time.
const CENTRE = 60;
const centreOf = drum => (drum ? CENTRE : 0);
// A drum step plays with a chance: one of eight levels, 0-7 on the wire. Measured on a SEQTRAK by its audio (every step of a
// pattern at one level, about 145 steps a level): 146, 133, 111, 96, 71, 54, 32 and 20 hits, so level n plays (8 - n) / 8 of
// the time. A chance becomes the nearest level. Event lists (synths, DX, sampler) have no chance.
export const LEVEL_CHANCE = [100, 88, 75, 63, 50, 38, 25, 13];
const levelOf = chance => LEVEL_CHANCE.reduce((best, value, level) => (Math.abs(value - chance) < Math.abs(LEVEL_CHANCE[best] - chance) ? level : best), 0);
const GAP_MS = 2, REPLY_MS = 250, TRIES = 4, MAX_EVENTS = 1024;
// Requests on their way at once: over Bluetooth an answer takes about 40 ms, and one by one a drum pattern took seconds.
// Measured on a SEQTRAK over Bluetooth: 128 steps in 3.9 s one by one, 0.35 s with 32 at once, none of 64 at once lost.
const WINDOW = 32;
const DRUM_TYPE = 1, MAX_GATE = 16383;
const HEAD = [0xf0, 0x43], MODEL = [0x7f, 0x1c, 0x0c];

const to14 = n => [n >> 7, n & 127];
const from14 = (msb, lsb) => (msb << 7) | lsb;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One instrument's request and reply channel. `send(bytes)` puts a message on its port; feed it what arrives with receive().
export class SequencerLink {
    constructor(send, { replyMs = REPLY_MS, gapMs = GAP_MS, window = WINDOW } = {}) {
        this.send = send;
        this.replyMs = replyMs;
        this.gapMs = gapMs;
        this.window = this.maxWindow = window;
        this.answered = 0;   // in a row
        this.pending = new Map();   // address -> the request waiting for its answer
        this.expected = new Set();
    }

    // True when the message answers the request that is waiting.
    receive(bytes) {
        for (const wait of this.expected) {
            if (bytes.length >= 10 && bytes[2] === 0x10 && wait.address.every((b, i) => bytes[6 + i] === b) && wait.first.every((b, i) => bytes[9 + i] === b)) {
                this.expected.delete(wait);
                clearTimeout(wait.timer);
                wait.resolve(bytes.slice(9, -1));
                return true;
            }
        }
        const key = bytes.slice(6, 9).join();
        const wait = this.pending.get(key);
        if (!wait || bytes.length < 10 || bytes[1] !== 0x43 || (bytes[2] & 0xf0) !== 0x10 || bytes.at(-1) !== 0xf7
            || !MODEL.every((b, i) => bytes[3 + i] === b)) return false;
        this.pending.delete(key);
        clearTimeout(wait.timer);
        wait.resolve(bytes.slice(9, -1));
        return true;
    }

    _ask(address) {
        return new Promise(resolve => {
            const key = address.join();
            this.pending.set(key, { resolve, timer: setTimeout(() => { this.pending.delete(key); resolve(null); }, this.replyMs) });
            this.send([...HEAD, 0x30, ...MODEL, ...address, 0xf7]);
        });
    }

    async read(address) {
        for (let i = 0; i < TRIES; i++) {
            const data = await this._ask(address);
            if (data) {
                if (++this.answered % 64 === 0) this.window = Math.min(this.maxWindow, this.window * 2);
                return data;
            }
            this.answered = 0;
            this.window = Math.max(1, this.window >> 1);   // too much at once for this instrument or its link
        }
        throw new SequencerError('The instrument does not answer. Check that it is on and that its USB MIDI setting "Transmit System Exclusive" is on (enable_replies switches it on)');
    }

    // The answers to several requests, in their order, with up to `window` of them on their way at once.
    async readAll(addresses) {
        const answers = [];
        let next = 0, running = 0;
        await new Promise((resolve, reject) => {
            const fill = () => {
                if (next >= addresses.length && !running) return resolve();
                while (running < this.window && next < addresses.length) {
                    const index = next++;
                    running++;
                    this.read(addresses[index]).then(data => { answers[index] = data; running--; fill(); }, error => { next = addresses.length; reject(error); });
                }
            };
            fill();
        });
        return answers;
    }

    async byte(address) {
        const data = await this.read(address);
        if (!data.length) throw new SequencerError(`The instrument gave no value for ${address.map(b => b.toString(16)).join(' ')}`);
        return data.length > 1 ? from14(data[0], data[1]) : data[0];
    }

    // The next message from the instrument at `address` whose data begins with `first`, or null after `ms`.
    expect(address, first, ms) {
        return new Promise(resolve => {
            const wait = { address, first, resolve, timer: setTimeout(() => { this.expected.delete(wait); resolve(null); }, ms) };
            this.expected.add(wait);
        });
    }

    async write(address, data = []) {
        this.send([...HEAD, 0x10, ...MODEL, ...address, ...data, 0xf7]);
        await sleep(this.gapMs);
    }
}

const AT = {
    replies: [0, 0, 0x10], sync: [0, 0, 0x2a], playing: [1, 0x10, 0x20], recording: [1, 0x10, 0x21], sampling: [1, 0x10, 0x22],
    project: [1, 0x10, 0x15], tempo: [0x30, 0x40, 0x76], allPatterns: [0x30, 0x40, 0x79],
    type: t => [1, 0x10 | t, 0x3c], clear: t => [1, 0x10 | t, 0x37],
    selected: t => [0x30, 0x50 | t, 0x0f], steps: (t, pattern) => [0x30, 0x50 | t, 0x16 + 2 * pattern],
};

// ---- Track types: a drum track of the instrument may become a synth track and back ----
// Command 01 33 00 <track> <type>, acknowledged on 01 33 01 <track> <result>; the type a track has is 01 1t 3C
// (seqtrak-docs 13-track-types.md, verified on hardware there). It deletes the track's patterns and replaces its sound.
const RETYPE = [1, 0x33, 0], RETYPED = [1, 0x33, 1], RETYPE_MS = 5000;
const RETYPE_REFUSED = { 1: 'it did nothing', 2: 'its sequencer is playing', 3: 'it is sampling', 4: 'it is in mixer or song mode', 5: 'it is in content mode', 6: 'it is busy' };

export const partType = (link, track) => link.byte(AT.type(track));

// The two insertion effects of a track: their types (2 bytes) at 31 2p 00 (A) and 31 3p 00 (B), as the device file's
// "Track FX Type" (sndp 0) and "Track FX B Type" (sndp 128) give them.
export const EFFECT_SNDP = { a: 0, b: 128 };
export async function trackEffects(link, track) {
    return { [EFFECT_SNDP.a]: await link.byte([0x31, 0x20 | track, 0]), [EFFECT_SNDP.b]: await link.byte([0x31, 0x30 | track, 0]) };
}
// The effect type a Parameter Change to the instrument sets, as { track (from 0), sndp, value }, or null.
export function effectWrite(bytes) {
    if (bytes.length !== 12 || bytes[0] !== 0xf0 || bytes[1] !== 0x43 || (bytes[2] & 0xf0) !== 0x10 || !MODEL.every((b, i) => bytes[3 + i] === b)) return null;
    if (bytes[6] !== 0x31 || bytes[8] !== 0 || ![0x20, 0x30].includes(bytes[7] & 0xf0)) return null;
    return { track: bytes[7] & 15, sndp: (bytes[7] & 0xf0) === 0x20 ? EFFECT_SNDP.a : EFFECT_SNDP.b, value: bytes[9] * 128 + bytes[10] };
}

export async function setPartType(link, track, value) {
    await assertStill(link);
    const answer = link.expect(RETYPED, [track], RETYPE_MS);
    await link.write(RETYPE, [track, value]);
    const ack = await answer;
    if (ack && ack[1] !== 0) throw new SequencerError(`The instrument refused to change track ${track + 1}: ${RETYPE_REFUSED[ack[1]] ?? `code ${ack[1]}`}`);
    for (let i = 0; i < 10; i++) {   // without an acknowledgement the type itself tells
        if (await partType(link, track) === value) return;
        await sleep(300);
    }
    throw new SequencerError(`Track ${track + 1} did not change its type`);
}

// The sound a track plays: its number in the instrument's sound catalog (from 1), or null when the track does not tell
// (the sampler track gives no answer). CurrentSound (01 1t 33) is that number - 1.
export async function trackSound(link, track) {
    try { return (await link.byte([1, 0x10 | track, 0x33])) + 1; }
    catch (error) { if (error instanceof SequencerError) return null; throw error; }
}

// Everything of a track before a change that deletes its patterns (a new type), to be kept as a copy restorePatterns puts back.
export async function snapshot(link, track) {
    return { project: (await status(link)).project - 1, allPatterns: await link.byte(AT.allPatterns), tempo: null, tracks: [{ track, ...(await readPatterns(link, track, [...Array(PATTERNS).keys()])) }] };
}

// What the instrument tells unasked: a track type changed on its own panel (01 1t 3C) or a track's new sound (01 1t 33).
// { partType: { part (from 1), value } }, { sound: { part } } or null.
export function unasked(bytes) {
    if (bytes.length < 11 || bytes[2] !== 0x10 || bytes[6] !== 1 || (bytes[7] & 0xf0) !== 0x10) return null;
    const part = (bytes[7] & 15) + 1;
    if (bytes.length === 11 && bytes[8] === 0x3c) return { partType: { part, value: bytes[9] } };
    if (bytes[8] === 0x33) return { sound: { part } };
    return null;
}

// The settings of the instrument that matter here.
export async function status(link) {
    const out = {};
    for (const key of ['project', 'tempo', 'playing', 'recording', 'sync']) out[key] = await link.byte(AT[key]);
    return { project: out.project + 1, tempo: out.tempo, playing: out.playing === 1, recording: out.recording === 1, followsMidiClock: out.sync === 1 };
}

// Lets the instrument answer at all; the only setting this file changes without reading it first.
export async function enableReplies(link) {
    await link.write(AT.replies, [1]);
    return { enabled: await link.byte(AT.replies) === 1 };
}

async function assertStill(link) {
    if (await link.byte(AT.playing)) throw new SequencerError('The sequencer of the instrument is running: stop it first');
    if (await link.byte(AT.recording) || await link.byte(AT.sampling)) throw new SequencerError('The instrument is recording: stop it first');
}

// ---- The two ways a track keeps its notes. Both speak in events { tick, note, velocity, gate, raw } ----

// Drum tracks: at most one note in a step, addressed by the step.
const stepGrid = track => ({
    async read(link, steps) {
        const grid = await link.readAll(Array.from({ length: steps }, (_, step) => [0x70, 0x40 | track, step]));
        const filled = grid.flatMap((d, step) => (d.length < 6 ? [] : [{ d, step }]));
        const levels = await link.readAll(filled.map(({ step }) => [0x70, 0x60 | track, step]));
        return filled.map(({ d, step }, i) => {
            if (!levels[i].length) throw new SequencerError(`The instrument gave no chance for step ${step + 1}`);
            return { tick: step * TICKS_PER_STEP + d[3], note: d[0], velocity: d[1], gate: from14(d[4], d[5]), retrigger: d[2], level: levels[i][0] };
        });
    },
    async add(link, e) {
        const step = Math.floor(e.tick / TICKS_PER_STEP), micro = e.tick % TICKS_PER_STEP;
        await link.write([0x70, track, 0], [step, e.note, e.velocity, ...to14(e.gate)]);
        if (micro !== CENTRE) await link.write([0x70, 0x10 | track, 0], [step, micro]);
        if (e.retrigger) await link.write([0x70, 0x10 | track, 3], [step, e.retrigger]);
        if (e.level) await link.write([0x70, 0x10 | track, 4], [step, e.level]);
    },
});

// The other tracks: a list of events, several at a time allowed. Drum tracks turned into synths count from 0 in their own
// block; the synths, DX and the sampler count from 0 in another.
const eventList = track => {
    const [add, get, n] = track < 7 ? [0x22, 0x25, track] : [0x72, 0x75, track - 7];
    return {
        async read(link) {
            const events = [];
            // The list ends at the first empty place; a few places past it are asked for nothing.
            for (let i = 0; i < MAX_EVENTS;) {
                const count = Math.min(link.window, MAX_EVENTS - i);
                const places = Array.from({ length: count }, (_, k) => [get, (n << 4) | ((i + k) >> 7), (i + k) & 127]);
                for (const d of await link.readAll(places)) {
                    if (d.length < 8) return events;
                    events.push({ tick: from14(d[0], d[1]), note: d[3], velocity: d[4], gate: from14(d[6], d[7]), raw: d.slice(0, 8) });
                }
                i += count;
            }
            throw new SequencerError(`The pattern holds more than ${MAX_EVENTS} events`);
        },
        add: (link, e) => link.write([add, n << 4, 0], e.raw ?? [...to14(e.tick), 0, e.note, e.velocity, 0, ...to14(e.gate)]),
    };
};

const same = (a, b) => {
    const keys = list => list.map(e => (e.raw ?? [...to14(e.tick), 0, e.note, e.velocity, 0, ...to14(e.gate)]).filter((_, i) => i !== 5).join() + `,${e.retrigger || 0},${e.level || 0}`).sort();
    const [x, y] = [keys(a), keys(b)];
    return x.length === y.length && x.every((k, i) => k === y[i]);
};

const storeOf = async (link, track) => (await link.byte(AT.type(track)) === DRUM_TYPE ? { drum: true, ...stepGrid(track) } : eventList(track));

// Pattern Select without waiting for an answer: while the instrument plays, the router times it to a pattern's end.
// Patterns 4-6 answer only in the project's advanced mode (see openPatterns): it is switched on first, as a write of them does.
export async function selectNow(link, track, pattern) {
    if (pattern >= 3) await link.write(AT.allPatterns, [1]);
    await link.write(AT.selected(track), [pattern]);
}

async function select(link, track, pattern) {
    await link.write(AT.selected(track), [pattern]);
    const now = await link.byte(AT.selected(track));
    if (now !== pattern) throw new SequencerError(`Pattern ${pattern + 1} of track ${track + 1} could not be selected (the instrument stays on ${now + 1})`);
}

// ---- Clips and events ----

// Clip notes (beats) as events of a pattern of `steps` steps. A drum track has one note in a step: the first stays.
export function eventsOf(notes, steps, drum) {
    const events = [], taken = new Set();
    let dropped = 0, noChance = 0, outside = 0;
    for (const n of [...notes].sort((a, b) => a.start - b.start || b.velocity - a.velocity)) {
        if (n.start * 4 >= steps) { outside++; continue; }   // past the end of the pattern
        const tick = Math.min(steps * TICKS_PER_STEP - 1, Math.round(n.start * TICKS_PER_BEAT) + centreOf(drum));
        const step = Math.floor(tick / TICKS_PER_STEP);
        if (drum && taken.has(step)) { dropped++; continue; }
        taken.add(step);
        const event = { tick, note: n.note, velocity: Math.max(1, Math.min(127, n.velocity || 80)), gate: Math.max(1, Math.min(MAX_GATE, Math.round(n.dur * TICKS_PER_BEAT))) };
        if (n.chance < 100) {
            if (drum) event.level = levelOf(n.chance);
            else noChance++;
        }
        events.push(event);
    }
    return { events, dropped: dropped + outside, noChance };
}

export const notesOf = events => events.filter(e => !e.raw || e.raw[2] === 0).map(e => ({
    note: e.note, velocity: e.velocity, start: Math.max(0, Math.round((e.tick - centreOf(!e.raw)) / TICKS_PER_BEAT * 1000) / 1000), dur: Math.round(e.gate / TICKS_PER_BEAT * 1000) / 1000,
    ...(e.level ? { chance: LEVEL_CHANCE[e.level] } : {}),
}));

// Why a set of clips cannot go into one track, or null. `length` is in beats.
export function clipProblem(clips) {
    if (clips.length > PATTERNS) return `a track of the instrument has ${PATTERNS} patterns and ${clips.length} clips were given`;
    const long = clips.find(c => c.length * 4 > MAX_STEPS);
    if (long) return `a clip of ${long.length} beats is too long: a pattern holds ${MAX_STEPS / 4} beats at most`;
    if (clips.some(c => !Number.isInteger(c.pattern) || c.pattern < 0 || c.pattern >= PATTERNS)) return `patterns are numbered 1-${PATTERNS}`;
    return new Set(clips.map(c => c.pattern)).size < clips.length ? 'two clips were given for one pattern' : null;
}

// ---- Reading ----

async function readContent(link, track, store, pattern) {
    await select(link, track, pattern);
    const steps = await link.byte(AT.steps(track, pattern));
    return { pattern, steps, events: await store.read(link, steps) };
}

// Reading a pattern that is not selected selects it for a moment; the selection is put back.
export async function readPatterns(link, track, patterns) {
    await assertStill(link);
    const selected = await link.byte(AT.selected(track));
    const store = await storeOf(link, track);
    const restoreMode = await openPatterns(link, patterns ?? [selected]);
    const out = [];
    try { for (const pattern of patterns ?? [selected]) out.push(await readContent(link, track, store, pattern)); }
    finally {
        await select(link, track, selected);
        await restoreMode();
    }
    return { selected, patterns: out };
}

// Patterns 4-6 exist only in the advanced mode of the project: without it the instrument silently stays on 3.
async function openPatterns(link, patterns) {
    if (patterns.every(p => p < 3) || await link.byte(AT.allPatterns) === 1) return async () => {};
    await link.write(AT.allPatterns, [1]);
    return async () => { await link.write(AT.allPatterns, [0]); };
}

// ---- Writing ----

async function putContent(link, track, store, { pattern, steps, events }) {
    await select(link, track, pattern);
    await link.write(AT.clear(track), [pattern]);
    await link.write(AT.steps(track, pattern), to14(steps));
    if (await link.byte(AT.steps(track, pattern)) !== steps) throw new SequencerError(`The length of pattern ${pattern + 1} on track ${track + 1} was not taken over`);
    if ((await store.read(link, steps)).length) throw new SequencerError(`Pattern ${pattern + 1} of track ${track + 1} could not be emptied`);
    for (const event of events) await store.add(link, event);
    if (await link.byte(AT.selected(track)) !== pattern) throw new SequencerError('Another pattern was selected on the instrument during the writing');
    if (!same(await store.read(link, steps), events)) throw new SequencerError(`Pattern ${pattern + 1} of track ${track + 1} reads back differently from what was sent`);
}

// Puts back what keepPatterns() returned.
export async function restorePatterns(link, backup) {
    await assertStill(link);
    if (await link.byte(AT.project) !== backup.project) throw new SequencerError(`The copy belongs to project ${backup.project + 1}: choose it on the instrument first`);
    await openPatterns(link, backup.tracks.flatMap(t => [t.selected, ...t.patterns.map(p => p.pattern)]));
    for (const { track, selected, patterns } of backup.tracks) {
        const store = await storeOf(link, track);
        for (const content of patterns) await putContent(link, track, store, content);
        await select(link, track, selected);
    }
    if (backup.tempo != null) await link.write(AT.tempo, to14(backup.tempo));
    await link.write(AT.allPatterns, [backup.allPatterns]);
}

// Writes clips into the instrument. `tracks`: [{ track, clips: [{ pattern, length, notes }] }], track and pattern from 0.
// `keep(backup)` gets what was there before and must have stored it before anything is changed. When a write fails, the
// old content is put back. The first pattern written on each track stays selected.
export async function writePatterns(link, tracks, { tempo, keep }) {
    await assertStill(link);
    for (const { track, clips } of tracks) {
        const problem = clipProblem(clips);
        if (problem) throw new SequencerError(`Track ${track + 1}: ${problem}`);
    }
    const backup = { project: await link.byte(AT.project), allPatterns: await link.byte(AT.allPatterns), tempo: tempo == null ? null : await link.byte(AT.tempo), tracks: [] };
    const stores = new Map();
    for (const { track, clips } of tracks) {
        stores.set(track, await storeOf(link, track));
        const { selected, patterns } = await readPatterns(link, track, clips.map(c => c.pattern));
        backup.tracks.push({ track, selected, patterns });
    }
    await keep(backup);

    const written = [];
    try {
        await openPatterns(link, tracks.flatMap(t => t.clips.map(c => c.pattern)));
        for (const { track, clips } of tracks) {
            const store = stores.get(track);
            for (const clip of clips) {
                const steps = Math.max(1, Math.round(clip.length * 4));
                const { events, dropped, noChance } = eventsOf(clip.notes, steps, store.drum);
                if (await link.byte(AT.project) !== backup.project) throw new SequencerError('Another project was chosen on the instrument during the writing');
                // A pattern that already holds exactly this (an empty one staying empty) is left as it is.
                const before = backup.tracks.find(t => t.track === track).patterns.find(p => p.pattern === clip.pattern);
                if (before && before.steps === steps && same(before.events, events)) {
                    written.push({ track: track + 1, pattern: clip.pattern + 1, steps, notes: events.length, unchanged: true });
                    continue;
                }
                await putContent(link, track, store, { pattern: clip.pattern, steps, events });
                written.push({ track: track + 1, pattern: clip.pattern + 1, steps, notes: events.length, ...(dropped ? { dropped } : {}), ...(noChance ? { chanceLeftOut: noChance } : {}) });
            }
            await select(link, track, clips[0].pattern);
        }
        if (tempo != null) {
            const bpm = Math.max(5, Math.min(300, Math.round(tempo)));
            await link.write(AT.tempo, to14(bpm));
            if (await link.byte(AT.tempo) !== bpm) throw new SequencerError('The tempo was not taken over');
        }
    } catch (error) {
        try { await restorePatterns(link, backup); }
        catch (again) { throw new SequencerError(`${error.message}. The old patterns could not be put back (${again.message}); their copy is kept`); }
        throw new SequencerError(`${error.message}. The old patterns were put back`);
    }
    return { project: backup.project + 1, written };
}

/* === Sampler: the pads of a sampler track inside a connected instrument. A press plays the pad and opens its settings;
   another sample from the instrument's own list goes on it at once. Everything is kept by the instrument, in its project. === */
import { attachMidiKnob } from './midi-knob.js?v=27';
import { createWave, peaksRange } from './wave-canvas.js?v=2';
import { createEnvelope, createLevels } from './universal-widgets.js?v=15';

const RATE = 44100, BLOCK = 16, RETRY_MS = 1500, ANSWER_MS = 20000, SEND_MS = 90000, SOUND_MS = 180000;
const both = value => (value > 0 ? `+${value}` : String(value));
const seconds = samples => `${(samples / RATE).toFixed(samples < RATE ? 3 : 2)} s`;
const KNOBS = [   // key, label, lowest, highest, value of a double click, text
    ['level', 'Level', 0, 127, 100, String], ['pan', 'Pan', -63, 63, 0, v => (v ? `${v < 0 ? 'L' : 'R'}${Math.abs(v)}` : 'C')],
    ['pitch', 'Pitch', -24, 24, 0, v => `${both(v)} st`], ['fine', 'Fine', -64, 63, 0, both],
];
const EQ_STEP = 0.375;   // dB
const EQ = [['eqLow', 'Low EQ'], ['eqHigh', 'High EQ']].map(([key, label]) => ({ name: key, label, min: -32, max: 32, default: 0, format: v => `${both(Number((v * EQ_STEP).toFixed(1)))} dB` }));

/** Which pads are silent (numbers) after Solo was pressed on pad `number`: all the others, or, when it plays alone already,
 *  those that were silent `before` (null: not known, then none). */
export const solo = pads => (pads.filter(p => !p.empty && !p.muted).length === 1 && pads.filter(p => !p.empty).length > 1 ? pads.find(p => !p.empty && !p.muted).pad : null);
export const mutesAfterSolo = (pads, number, before) => (solo(pads) === number ? before ?? [] : pads.filter(p => p.pad !== number).map(p => p.pad));

/** The samples of the list by group, in the order of their numbers: [[group, [[number, name], …]], …]. */
export function samplesByGroup(samples) {
    const groups = new Map();
    samples.forEach(({ name, group = 'Samples' }, i) => { if (!groups.has(group)) groups.set(group, []); groups.get(group).push([i + 1, name]); });
    return [...groups];
}
/** Start and end so that at least one block of samples stays between them: the point that is moved stops at the other. */
export function movePoint(pad, key, value) {
    const last = pad.length - 1;
    if (key === 'start') return { start: Math.max(0, Math.min(value - value % BLOCK, pad.end - BLOCK + 1)) };
    return { end: Math.min(last, Math.max(value - value % BLOCK + BLOCK - 1, pad.start + BLOCK - 1)) };
}

/** The pads of a session file (kept-pads.js) that have another sample now. */
export const otherSamples = (kept, pads) => kept.filter(k => !k.empty && !pads.some(p => p.pad === k.pad && !p.empty && (k.sample ? k.sample === p.sample : !p.sample && k.name === p.name && k.length === p.length)));
const keptText = ({ missing }) => (missing.length ? `The session does not have the audio of pad ${missing.join(', ')} yet: stop the DAW and the instrument, and save it again` : 'The samples on the pads are kept with the session');

/** What a pad plays, for the line in its picture (wave-canvas.js): from where to where, how fast, and where a loop begins. */
export const heardOf = ({ start, end, pitch = 0, fine = 0, loop, loopLength }) => ({ from: start, to: end + 1, speed: 2 ** ((pitch + fine / 100) / 12),
    loopFrom: loop ? Math.max(start, end - loopLength) : null });

/** `send(message)` sends to the router, `play(target, channel, note, on)` plays a pad, `samplesOf(target)` resolves with the
 *  list of samples of an instrument. Returns { panel, show(name), devices(names), handle(message), connected(on), playing(on) }:
 *  the panel is put into the card of the sampler track by the list of devices (device-manager.js), which tells whose it is. */
export function setupSampler({ send, play, samplesOf, onChange = () => {}, doc = document }) {
    const el = id => doc.getElementById(id);
    const panel = el('sampler-panel'), padBox = el('sampler-pads'), editor = el('sampler-editor'), status = el('sampler-status'), refresh = el('sampler-refresh'), restore = el('sampler-restore'), keep = el('sampler-keep');
    const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
    let online = false, running = false, shown = false, target = null, channel = 11, pads = [], samples = [], chosen = 1, sounds = null;
    // One request at a time; values moved meanwhile wait together and go in the next one.
    let busy = null, timer = null, retry = null, waiting = new Map(), again = false, hear = null;

    const open = () => shown && online && target;
    const pad = () => pads.find(p => p.pad === chosen);
    const tell = (text, bad = false) => { status.textContent = text; status.classList.toggle('error', bad); };
    function request(op, args) {
        busy = { op, args, locks: !['sampler_set', 'sampler_mute'].includes(op) };
        clearTimeout(timer);
        timer = setTimeout(() => { busy = null; tell('No answer from the router', true); render(); }, { sampler_send: SEND_MS, sampler_wave: SEND_MS, sampler_keep: SOUND_MS, sampler_restore: SOUND_MS * 2, sound_send: SOUND_MS }[op] ?? ANSWER_MS);
        send({ type: 'device-sampler', target, op, args });
        if (busy.locks) render();
    }
    function next() {
        if (busy || !open()) return;
        const [first] = waiting;
        if (first) { waiting.delete(first[0]); request('sampler_set', { pad: first[0], values: first[1] }); }
        else if (mutes) { const silent = mutes; mutes = null; request('sampler_mute', { pads: silent }); }
        else if (again) { again = false; request('sampler_read', {}); }
        else if (editor.open && pad() && !pad().empty && !waves.has(waveKey(pad()))) {   // what the chosen pad looks like; only an own sample takes a while
            const p = pad();
            request('sampler_wave', { pad: p.pad });
            Object.assign(busy, { wave: waveKey(p) });
            if (!p.sample) tell('Reading the waveform…');
        }
    }
    const read = () => { again = true; next(); };
    function set(values, p = pad()) {
        Object.assign(p, values);
        waiting.set(p.pad, { ...waiting.get(p.pad), ...values });
        next();
    }
    function put(changed) {
        for (const now of changed) {
            const at = pads.findIndex(p => p.pad === now.pad), next = { ...now, ...waiting.get(now.pad), ...(mutes ? { muted: mutes.includes(now.pad) } : {}) };   // what is moved right now stays under the finger
            if (at < 0) pads.push(next); else pads[at] = next;
        }
    }
    function load(number) {
        const now = pad();
        if (busy || !now) return render();
        hear = now.pad;
        request('sampler_load', { pad: now.pad, sample: number });
    }

    // Solo: the others fall silent together, in one message.
    let mutes = null, before = null;   // the pads that are to be silent; those that were before Solo
    function pressSolo(number) {
        const silent = mutesAfterSolo(pads, number, before);
        if (solo(pads) === null) before = pads.filter(p => p.muted).map(p => p.pad); else if (solo(pads) === number) before = null;
        for (const p of pads) { p.muted = silent.includes(p.pad); const wait = waiting.get(p.pad); if (wait) delete wait.muted; }
        mutes = silent;
        render();
        next();
    }

    // ---- The pads: a press is heard at once, for as long as it is held ----
    let lineOf = null;   // the sample whose picture has the line of what is heard
    function sound(p, on, to = { target, channel }) {
        play(to.target, to.channel, p.note, on);
        if (to.target !== target || p.pad !== chosen) return;
        const now = pad();
        if (on && now.muted) wave.stop();
        else if (on) { lineOf = waveKey(now); wave.play(heardOf(now)); }
        else if (!now.oneShot || now.loop) wave.stop();
    }
    const tap = p => { const to = { target, channel }; sound(p, true, to); setTimeout(() => sound(p, false, to), 400); };
    const down = new Map();   // pointer or key -> the pad it holds
    const release = id => { const held = down.get(id); if (held) { down.delete(id); sound(held, false, held); } };
    function press(id, number) {
        const hit = pads.find(p => p.pad === number);
        if (!hit || !online || down.has(id)) return;
        const other = chosen !== number;
        chosen = number;
        if (!hit.empty) { down.set(id, { target, channel, note: hit.note, pad: number }); sound(hit, true); }
        if (other) { render(); next(); }
    }
    for (const type of ['pointerup', 'pointercancel']) doc.defaultView.addEventListener(type, event => release(event.pointerId));
    doc.defaultView.addEventListener('blur', () => [...down.keys()].forEach(release));
    const CHOKE = 'A pad cuts off the sound of the other pads in its group. Off: they sound together';
    // The choice of a choke group: under every pad, and for the chosen one in its settings. `of` gives the pad.
    function chokeList(of, words) {
        const node = make('select', { title: CHOKE });
        node.addEventListener('change', () => { set({ choke: Number(node.value) }, of()); render(); });
        return Object.assign(node, { show(p, locked) {
            const groups = [...new Set([0, 1, 2, 3, 4, 5, 6, 7, p.choke])];   // another one may come from the tools
            if (node.childElementCount !== groups.length || !groups.every((n, i) => node.children[i].value === String(n))) node.replaceChildren(...groups.map(n => make('option', { value: String(n), textContent: words(n) })));
            node.value = String(p.choke);
            node.disabled = locked || Boolean(p.empty);
            node.classList.toggle('on', p.choke > 0);
            node.setAttribute('aria-label', `Choke group: pad ${p.pad}`);
        } });
    }
    function padButton(p) {
        const key = make('button', { type: 'button', className: 'sampler-pad' }, make('b'), make('span')), now = () => pads.find(other => other.pad === p.pad);
        key.addEventListener('pointerdown', event => { if (!event.button) press(event.pointerId, p.pad); });
        key.addEventListener('keydown', event => { if ([' ', 'Enter'].includes(event.key) && !event.repeat) { event.preventDefault(); press('key', p.pad); } });
        for (const type of ['keyup', 'blur']) key.addEventListener(type, () => release('key'));
        const switches = [button('Mute', 'Silence this pad', () => { set({ muted: !now().muted }, now()); render(); }),
            button('Solo', 'Silence all the other pads; press again to hear those that were heard before', () => pressSolo(p.pad))];
        return make('div', { className: 'sampler-slot' }, key, chokeList(now, n => (n ? `Choke ${n}` : 'Choke off')), make('div', { className: 'sampler-switches' }, ...switches));
    }

    // ---- The settings of the chosen pad ----
    const inputs = new Map();   // key -> { input, output, text }
    function knob([key, label, min, max, reset, text]) {
        const input = make('input', { type: 'range', className: 'midi-knob-input', min, max, step: 1 }), output = make('output', { className: 'midi-knob-value' });
        input.setAttribute('aria-label', label);
        const dial = make('span', { className: `midi-knob${min < 0 ? ' bipolar' : ''}` }, make('span', { className: 'midi-knob-face' }), input);
        attachMidiKnob(input, dial, output, value => set({ [key]: value }), { reset, text });
        inputs.set(key, { input, output, text });
        return make('label', { className: 'uw-knob' }, make('span', { className: 'uw-knob-name', textContent: label }), dial, output);
    }
    const list = make('select', { title: 'The sample of this pad, from the list of the instrument' });
    list.setAttribute('aria-label', 'Sample');
    list.addEventListener('change', () => { if (list.value) load(Number(list.value)); });
    const button = (text, label, onClick) => { const node = make('button', { type: 'button', textContent: text, title: label }); node.setAttribute('aria-label', label); node.addEventListener('click', onClick); return node; };
    const step = by => () => { const to = (pad()?.sample ?? (by > 0 ? 0 : samples.length + 1)) + by; if (to >= 1 && to <= samples.length) load(to); };
    const previous = button('‹', 'Previous sample', step(-1)), following = button('›', 'Next sample', step(1));
    const undo = button('Undo', 'Put back the sample this pad had before, with its settings', () => { if (!busy) { hear = chosen; request('sampler_undo', { pad: chosen }); } });
    const loop = button('Loop', 'On: the sample repeats while the pad is held', () => { set({ loop: !pad().loop }); render(); });
    const oneShot = button('One shot', 'On: a note plays the sample to its end. Off: only while it is held', () => { set({ oneShot: !pad().oneShot }); render(); });
    const choke = chokeList(pad, n => (n ? `Group ${n}` : 'Off'));
    const chokeAll = button('All pads', 'Give every pad this choke group: with one group for all, each sample stops the one before it', () => {
        const { choke: group } = pad();
        for (const p of pads) if (!p.empty && p.choke !== group) set({ choke: group }, p);
        render();
    });
    const chokeBox = make('div', { className: 'sampler-choke' }, make('span', { textContent: 'Choke', title: CHOKE }), choke, chokeAll);
    const whole = button('Whole sample', 'Play the sample from its beginning to its end', () => { set({ start: 0, end: pad().length - 1 }); render(); });
    const title = make('span');   // beside the word "Sound": also while the section is closed
    editor.querySelector('summary').append(title);
    editor.addEventListener('toggle', () => { if (editor.open) { render(); next(); } });
    // Attack and release as the graph the synths have; it reads and moves the chosen pad.
    const envelope = createEnvelope({ title: 'Envelope', attack: { name: 'attack' }, release: { name: 'release' }, held: false },
        { get: ({ name }) => pad()?.[name], set: ({ name }, value) => set({ [name]: value }) });
    const eq = createLevels({ controls: EQ }, { get: ({ name }) => pad()?.[name] / EQ_STEP, set: ({ name }, value) => set({ [name]: value * EQ_STEP }) });
    // The sample as a picture, cut at its ends with the handles or with numbers. Without a waveform the handles still work.
    const wave = createWave({ doc,
        onMove(end, at) { set(movePoint(pad(), end === 'from' ? 'start' : 'end', Math.round(at) - (end === 'to' ? 1 : 0))); drawWave(); },
        onMoved: () => render(),
        onPress() { const p = pad(); if (p && !p.empty && online) tap(p); } });
    function point(key, label) {
        const input = make('input', { type: 'number', min: 0, step: 0.001, title: `${label} of what the pad plays, in seconds. The sample itself stays whole` });
        input.addEventListener('change', () => { if (input.value !== '') set(movePoint(pad(), key, Math.round(Number(input.value) * RATE) - (key === 'end' ? 1 : 0))); render(); });
        return { input, label: make('label', {}, label, input) };
    }
    const start = point('start', 'Start'), end = point('end', 'End');
    editor.append(make('div', { className: 'sampler-choice' }, previous, list, following, undo, loop, oneShot, chokeBox),
        wave.canvas,
        make('div', { className: 'sampler-points' }, start.label, whole, end.label),
        make('div', { className: 'sampler-sound' }, envelope, make('div', { className: 'sampler-knobs' }, ...KNOBS.map(knob)), eq));
    refresh.addEventListener('click', read);
    // The samples kept with the DAW session: shown when the pads have others, to choose which of the two stay.
    let session = null, keptPads = [];   // the name of the open session; [{ device, pads }] in it
    const keptHere = () => (target && keptPads.find(k => k.device === target.split(':')[0])?.pads) || [];
    const others = () => (pads.length ? otherSamples(keptHere(), pads) : []);
    restore.addEventListener('click', () => { if (busy) return; if (running) return tell('Stop the DAW first', true); request('sampler_restore', {}); tell('Putting the samples of the session on the pads…'); });
    keep.addEventListener('click', () => { if (busy) return; request('sampler_keep', {}); tell('Keeping the pads with the session…'); });

    const waves = new Map();   // sample -> { length, range } or null: the instrument does not tell what it looks like
    const waveKey = p => (p.sample ? `${p.sample}` : `own ${p.pad} ${p.name}`);
    function drawWave() {
        const p = pad();
        if (p.empty || waveKey(p) !== lineOf) wave.stop();
        if (p.empty) return wave.show(null);
        wave.show({ length: p.length, from: p.start, to: p.end + 1, range: waves.get(waveKey(p))?.range, slices: [{ from: 0, to: p.length }] });
        start.input.value = (p.start / RATE).toFixed(3);
        end.input.value = ((p.end + 1) / RATE).toFixed(3);
        start.input.max = end.input.max = (p.length / RATE).toFixed(3);
        const about = `${seconds(p.end + 1 - p.start)} of ${seconds(p.length)}`;
        wave.canvas.title = about;
        wave.canvas.setAttribute('aria-label', `${p.name}: ${about}`);
    }
    function render() {
        if (padBox.childElementCount !== pads.length) padBox.replaceChildren(...pads.map(padButton));
        const locked = !online || Boolean(busy?.locks), alone = solo(pads);
        [...padBox.children].forEach(({ children: [node, group, switches] }, i) => {
            const p = pads[i];
            group.show(p, locked);
            [['Mute', p.muted], ['Solo', alone === p.pad]].forEach(([text, on], k) => {
                const at = switches.children[k];
                at.disabled = locked || Boolean(p.empty);
                at.classList.toggle('on', on);
                at.setAttribute('aria-pressed', String(on));
                at.setAttribute('aria-label', `${text}: pad ${p.pad}`);
            });
            node.children[0].textContent = p.pad;
            node.children[1].textContent = p.empty ? 'empty' : p.name;
            node.title = p.empty ? `Pad ${p.pad} is empty` : `Pad ${p.pad}: ${p.name}`;
            node.classList.toggle('chosen', p.pad === chosen);
            node.classList.toggle('muted', p.muted);
            node.setAttribute('aria-pressed', String(p.pad === chosen));
        });
        onChange();
        const p = pad();
        editor.hidden = !p;
        refresh.disabled = restore.disabled = keep.disabled = Boolean(busy) || !online;
        const differ = others();
        restore.hidden = keep.hidden = !differ.length;
        restore.title = `Put back what "${session}" was saved with: ${differ.map(k => `pad ${k.pad} ${k.name}`).join(', ')}`;
        keep.title = `Keep what is on the pads now with "${session}" instead of ${differ.map(k => k.name).join(', ')}`;
        if (!p) return;
        title.textContent = `Pad ${p.pad} · ${p.empty ? 'empty' : p.name}`;
        const own = p.sample ? [] : [make('option', { value: '', textContent: p.empty ? 'Choose a sample' : `${p.name} (own)` })];
        if (list.dataset.of !== `${target}:${samples.length}:${own.length ? p.name : ''}`) {
            list.dataset.of = `${target}:${samples.length}:${own.length ? p.name : ''}`;
            list.replaceChildren(...own, ...samplesByGroup(samples).map(([group, entries]) => {
                const box = make('optgroup', { label: group });
                box.append(...entries.map(([number, name]) => make('option', { value: String(number), textContent: name })));
                return box;
            }));
        }
        list.value = p.sample ? String(p.sample) : '';
        for (const node of [list, previous, following, undo, loop, oneShot, chokeAll, whole, start.input, end.input]) node.disabled = locked;
        undo.disabled ||= !p.canUndo;
        for (const [node, on] of [[loop, p.loop], [oneShot, p.oneShot]]) { node.disabled ||= Boolean(p.empty); node.classList.toggle('on', on); node.setAttribute('aria-pressed', String(on)); }
        choke.show(p, locked);
        chokeAll.disabled ||= Boolean(p.empty) || pads.every(other => other.empty || other.choke === p.choke);
        whole.disabled ||= p.start === 0 && p.end >= p.length - 1;
        for (const [key, { input, output, text }] of inputs) {
            input.disabled = locked || p.empty;
            input.value = String(p[key]);
            output.textContent = text(p[key]);
            input.dispatchEvent(new Event('knob-sync'));
        }
        for (const widget of [envelope, eq]) { widget.inert = locked || Boolean(p.empty); widget.dispatchEvent(new Event('widget-sync')); }
        for (const input of [start.input, end.input]) input.disabled ||= Boolean(p.empty);
        wave.canvas.hidden = Boolean(p.empty);
        wave.canvas.inert = locked;
        drawWave();
    }

    async function select(name) {
        if (target === name) return;
        target = name;
        pads = []; samples = []; sounds = null; waves.clear(); waiting = new Map(); busy = null; mutes = before = null;
        tell('');
        render();
        if (!name) return;
        const found = await samplesOf(name).catch(() => []);
        if (target !== name) return;
        samples = found;
        render();
        read();
    }

    panel.remove();   // it waits here until a sampler track is opened
    panel.hidden = false;
    return {
        panel,
        /** The panel is open in the card of this instrument; null: it is closed (what is being sent goes on). */
        show(name) {
            const before = shown;
            shown = Boolean(name);
            if (!name) return;
            if (name !== target) select(name);
            else if (!before) read();
        },
        /** The connected instruments with a sampler: one that is gone is forgotten. */
        devices(names) { if (target && !names.includes(target)) select(null); },
        handle(msg) {
            if (msg.target !== target) return;
            if (msg.done && msg.mine && busy) {   // some of the pieces are there
                clearTimeout(timer);
                timer = setTimeout(() => { busy = null; tell('No answer from the router', true); render(); }, SEND_MS);
                put(msg.pads);
                tell(`Sending: ${msg.done} of ${msg.all}`);
                return render();
            }
            const mine = busy && msg.op === busy.op && msg.mine, asked = mine ? busy : null;
            if (mine) { clearTimeout(timer); busy = null; }
            if (msg.op === 'sampler_send') for (const key of [...waves.keys()]) if (key.startsWith('own ')) waves.delete(key);   // a name may be used again
            // A waveform that could not be read is not asked for again until something changes.
            if (asked?.wave && !/still busy/.test(msg.error)) waves.set(asked.wave, msg.ok && msg.wave ? { ...msg.wave, range: peaksRange(msg.wave) } : null);
            if (msg.ok) {
                if (msg.channel) channel = msg.channel;
                if (msg.soundTypes) sounds = { types: msg.soundTypes, nameLength: msg.soundNameLength };
                put(msg.pads ?? []);
                if (mine && msg.op === 'sound_send') tell(`"${msg.name}" is in the instrument: ${msg.soundType}, ${msg.category}`);
                else if (mine && msg.op === 'sampler_send') tell('Save the session to keep the samples with it');
                else if (mine && msg.op === 'sampler_restore') tell(msg.failed.length ? `The router does not have the audio of ${msg.failed.map(f => `pad ${f.pad} (${f.name})`).join(', ')}` : 'The samples of the session are on the pads', msg.failed.length > 0);
                else if (mine && msg.op === 'sampler_keep') tell(keptText(msg), msg.missing.length > 0);
                else if (mine && msg.op !== 'sampler_set') tell('');
                const heard = mine && hear && !running ? pads.find(p => p.pad === hear) : null;
                if (heard) tap(heard);
            } else if (mine) {
                tell(msg.error, true);
                if (/still busy/.test(msg.error)) { clearTimeout(retry); retry = setTimeout(read, RETRY_MS); }
                else if (!['sampler_read', 'sampler_wave'].includes(msg.op)) again = true;   // show what the instrument really has
            }
            if (mine) hear = null;
            render();
            next();
        },
        /** The pads may have changed: they are read again when they are seen. */
        refresh() { if (open()) read(); },
        /** What the open session has kept of the pads; { text, bad } when there is something to say about it. */
        sessionPads(msg) {
            session = msg.session; keptPads = msg.kept;
            if (shown) render();
            const name = msg.target?.split(':')[0];
            if (msg.event === 'loaded' && msg.different) return { text: `The pads of the ${name} have other samples than this session: put them back in its Sampler track`, bad: true };
            if (msg.event === 'left') return { text: `Saved. The pads of the ${name} have quite other samples now, so the session keeps those it had: choose in its Sampler track`, bad: true };
            if (msg.event === 'failed') return { text: `Saved, but without what is on the pads of the ${name} now: ${msg.error}`, bad: true };
            if (msg.event === 'kept' && msg.missing.length) return { text: keptText(msg), bad: true };
            return null;
        },
        // For the own samples (own-samples.js): the instrument, the chosen pad, how many pads there are from it on, and pieces for them.
        target: () => target,
        pad: () => chosen,
        room: () => pads.length - chosen + 1,
        free: () => Boolean(online && !busy && pad()),
        sendOwn(name, slices) {
            if (busy || !pad()) return;
            if (running) return tell('Stop the DAW first', true);
            hear = chosen;
            request('sampler_send', { name, slices, pad: chosen });
            tell(slices.length > 1 ? `Sending: 0 of ${slices.length}` : 'Sending…');
        },
        // What sounds the instrument takes ({ types, nameLength }), or null; and one piece as a new sound in its list.
        sounds: () => sounds,
        sendSound(name, slice, wanted) {
            if (busy || !sounds) return;
            if (running) return tell('Stop the DAW first', true);
            request('sound_send', { name, slice, ...wanted });
            tell('Sending…');
        },
        connected(on) { online = on; busy = null; if (!on) wave.stop(); waiting.clear(); down.clear(); clearTimeout(timer); if (on) read(); render(); },
        playing(on) {
            if (running && !on) { for (const [key, known] of waves) if (!known) waves.delete(key); running = on; next(); }   // own samples are not read while the DAW plays
            running = on;
        },
    };
}

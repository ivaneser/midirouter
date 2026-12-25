/* === Sampler: the pads of a sampler track inside a connected instrument. A press plays the pad and opens its settings;
   another sample from the instrument's own list goes on it at once. Everything is kept by the instrument, in its project. === */
import { attachMidiKnob } from './midi-knob.js?v=27';
import { createEnvelope, createLevels } from './universal-widgets.js?v=14';

const RATE = 44100, BLOCK = 16, RETRY_MS = 1500, ANSWER_MS = 20000, SEND_MS = 90000, SOUND_MS = 180000;
const both = value => (value > 0 ? `+${value}` : String(value));
const seconds = samples => `${(samples / RATE).toFixed(samples < RATE ? 3 : 2)} s`;
const KNOBS = [   // key, label, lowest, highest, value of a double click, text
    ['level', 'Level', 0, 127, 100, String], ['pan', 'Pan', -63, 63, 0, v => (v ? `${v < 0 ? 'L' : 'R'}${Math.abs(v)}` : 'C')],
    ['pitch', 'Pitch', -24, 24, 0, v => `${both(v)} st`], ['fine', 'Fine', -64, 63, 0, both],
];
const EQ_STEP = 0.375;   // dB
const EQ = [['eqLow', 'Low EQ'], ['eqHigh', 'High EQ']].map(([key, label]) => ({ name: key, label, min: -32, max: 32, default: 0, format: v => `${both(Number((v * EQ_STEP).toFixed(1)))} dB` }));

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

/** `send(message)` sends to the router, `play(target, channel, note, on)` plays a pad, `samplesOf(target)` resolves with the
 *  list of samples of an instrument. Returns { panel, show(name), devices(names), handle(message), connected(on), playing(on) }:
 *  the panel is put into the card of the sampler track by the list of devices (device-manager.js), which tells whose it is. */
export function setupSampler({ send, play, samplesOf, onChange = () => {}, doc = document }) {
    const el = id => doc.getElementById(id);
    const panel = el('sampler-panel'), padBox = el('sampler-pads'), editor = el('sampler-editor'), status = el('sampler-status'), refresh = el('sampler-refresh');
    const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
    let online = false, running = false, shown = false, target = null, channel = 11, pads = [], samples = [], chosen = 1, sounds = null;
    // One request at a time; values moved meanwhile wait together and go in the next one.
    let busy = null, timer = null, retry = null, waiting = new Map(), again = false, hear = null;

    const open = () => shown && online && target;
    const pad = () => pads.find(p => p.pad === chosen);
    const tell = (text, bad = false) => { status.textContent = text; status.classList.toggle('error', bad); };
    function request(op, args) {
        busy = { op, args };
        clearTimeout(timer);
        timer = setTimeout(() => { busy = null; tell('No answer from the router', true); render(); }, { sampler_send: SEND_MS, sound_send: SOUND_MS }[op] ?? ANSWER_MS);
        send({ type: 'device-sampler', target, op, args });
        if (op !== 'sampler_set') render();
    }
    function next() {
        if (busy || !open()) return;
        const [first] = waiting;
        if (first) { waiting.delete(first[0]); request('sampler_set', { pad: first[0], values: first[1] }); }
        else if (again) { again = false; request('sampler_read', {}); }
    }
    const read = () => { again = true; next(); };
    function set(values) {
        Object.assign(pad(), values);
        waiting.set(chosen, { ...waiting.get(chosen), ...values });
        next();
    }
    function put(changed) {
        for (const now of changed) {
            const at = pads.findIndex(p => p.pad === now.pad), next = { ...now, ...waiting.get(now.pad) };   // what is moved right now stays under the finger
            if (at < 0) pads.push(next); else pads[at] = next;
        }
    }
    function load(number) {
        const now = pad();
        if (busy || !now) return render();
        hear = now.pad;
        request('sampler_load', { pad: now.pad, sample: number });
    }

    // ---- The pads: a press is heard at once, for as long as it is held ----
    const down = new Map();   // pointer or key -> the pad it holds
    const release = id => { const held = down.get(id); if (held) { down.delete(id); play(held.target, held.channel, held.note, false); } };
    function press(id, number) {
        const hit = pads.find(p => p.pad === number);
        if (!hit || !online || down.has(id)) return;
        if (!hit.empty) { down.set(id, { target, channel, note: hit.note }); play(target, channel, hit.note, true); }
        if (chosen !== number) { chosen = number; render(); }
    }
    for (const type of ['pointerup', 'pointercancel']) doc.defaultView.addEventListener(type, event => release(event.pointerId));
    doc.defaultView.addEventListener('blur', () => [...down.keys()].forEach(release));
    function padButton(p) {
        const button = make('button', { type: 'button', className: 'sampler-pad' }, make('b'), make('span'));
        button.addEventListener('pointerdown', event => { if (!event.button) press(event.pointerId, p.pad); });
        button.addEventListener('keydown', event => { if ([' ', 'Enter'].includes(event.key) && !event.repeat) { event.preventDefault(); press('key', p.pad); } });
        for (const type of ['keyup', 'blur']) button.addEventListener(type, () => release('key'));
        return button;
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
    const mute = button('Mute', 'Silence this pad', () => { set({ muted: !pad().muted }); render(); });
    const loop = button('Loop', 'On: the sample repeats while the pad is held', () => { set({ loop: !pad().loop }); render(); });
    const oneShot = button('One shot', 'On: a note plays the sample to its end. Off: only while it is held', () => { set({ oneShot: !pad().oneShot }); render(); });
    const whole = button('Whole sample', 'Play the sample from its beginning to its end', () => { set({ start: 0, end: pad().length - 1 }); render(); });
    const title = make('h3');
    // Attack and release as the graph the synths have; it reads and moves the chosen pad.
    const envelope = createEnvelope({ title: 'Envelope', attack: { name: 'attack' }, release: { name: 'release' }, held: false },
        { get: ({ name }) => pad()?.[name], set: ({ name }, value) => set({ [name]: value }) });
    const eq = createLevels({ controls: EQ }, { get: ({ name }) => pad()?.[name] / EQ_STEP, set: ({ name }, value) => set({ [name]: value * EQ_STEP }) });
    // The sample as a bar; its two round handles cut it at the beginning and at the end.
    function handle(key, label) {
        const input = make('input', { type: 'range', min: 0, max: 1, step: 1 }), output = make('output');
        input.setAttribute('aria-label', label);
        input.addEventListener('input', () => { set(movePoint(pad(), key, Number(input.value))); output.textContent = seconds(pad()[key]); input.value = String(pad()[key]); drawRegion(); });
        inputs.set(key, { input, output, text: seconds });
    }
    handle('start', 'Start'); handle('end', 'End');
    const region = make('div', { className: 'sampler-region' }, make('i'), inputs.get('start').input, inputs.get('end').input);
    editor.append(title,
        make('div', { className: 'sampler-choice' }, previous, list, following, undo, mute, loop, oneShot),
        region,
        make('div', { className: 'sampler-points' }, inputs.get('start').output, whole, inputs.get('end').output),
        make('div', { className: 'sampler-sound' }, envelope, make('div', { className: 'sampler-knobs' }, ...KNOBS.map(knob)), eq));
    refresh.addEventListener('click', read);

    function drawRegion() {
        const p = pad(), part = at => `${Math.min(100, at / Math.max(1, p.length) * 100)}%`;
        region.firstChild.style.left = part(p.start);
        region.firstChild.style.right = `calc(100% - ${part(p.end + 1)})`;
        inputs.get('start').input.style.zIndex = p.start > p.length / 2 ? 2 : 1;   // where both meet at the end, the one that can still move is on top
        inputs.get('end').input.style.zIndex = p.start > p.length / 2 ? 1 : 2;
        region.title = `${seconds(p.end + 1 - p.start)} of ${seconds(p.length)}`;
    }
    function render() {
        if (padBox.childElementCount !== pads.length) padBox.replaceChildren(...pads.map(padButton));
        [...padBox.children].forEach((node, i) => {
            const p = pads[i];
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
        refresh.disabled = Boolean(busy) || !online;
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
        const locked = !online || Boolean(busy && busy.op !== 'sampler_set');
        for (const node of [list, previous, following, undo, mute, loop, oneShot, whole]) node.disabled = locked;
        undo.disabled ||= !p.canUndo;
        for (const [node, on] of [[mute, p.muted], [loop, p.loop], [oneShot, p.oneShot]]) { node.classList.toggle('on', on); node.setAttribute('aria-pressed', String(on)); }
        whole.disabled ||= p.start === 0 && p.end >= p.length - 1;
        for (const [key, { input, output, text }] of inputs) {
            if (key === 'start' || key === 'end') input.max = String(Math.max(1, p.length - 1));
            input.disabled = locked || p.empty;
            input.value = String(p[key]);
            output.textContent = text(p[key]);
            input.dispatchEvent(new Event('knob-sync'));
        }
        for (const widget of [envelope, eq]) { widget.inert = locked || Boolean(p.empty); widget.dispatchEvent(new Event('widget-sync')); }
        drawRegion();
    }

    async function select(name) {
        if (target === name) return;
        target = name;
        pads = []; samples = []; sounds = null; waiting = new Map(); busy = null;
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
            const mine = busy && msg.op === busy.op && msg.mine;
            if (mine) { clearTimeout(timer); busy = null; }
            if (msg.ok) {
                if (msg.channel) channel = msg.channel;
                if (msg.soundTypes) sounds = { types: msg.soundTypes, nameLength: msg.soundNameLength };
                put(msg.pads ?? []);
                if (mine && msg.op === 'sound_send') tell(`"${msg.name}" is in the instrument: ${msg.soundType}, ${msg.category}`);
                else if (mine && msg.op === 'sampler_send') tell('Save the project on the instrument to keep it');
                else if (mine && msg.op !== 'sampler_set') tell('');
                const heard = mine && hear && !running ? pads.find(p => p.pad === hear) : null;
                if (heard) { play(target, channel, heard.note, true); setTimeout(() => play(target, channel, heard.note, false), 400); }
            } else if (mine) {
                tell(msg.error, true);
                if (/still busy/.test(msg.error)) { clearTimeout(retry); retry = setTimeout(read, RETRY_MS); }
                else if (msg.op !== 'sampler_read') again = true;   // show what the instrument really has
            }
            if (mine) hear = null;
            render();
            next();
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
        connected(on) { online = on; busy = null; waiting.clear(); down.clear(); clearTimeout(timer); if (on) read(); render(); },
        playing(on) { running = on; },
    };
}

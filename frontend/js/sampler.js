/* === Sampler: the pads of a sampler track inside a connected instrument. A press plays the pad and opens its settings;
   another sample from the instrument's own list goes on it at once. Everything is kept by the instrument, in its project. === */
const RATE = 44100, BLOCK = 16, RETRY_MS = 1500, ANSWER_MS = 20000, SEND_MS = 90000;
const both = value => (value > 0 ? `+${value}` : String(value));
const seconds = samples => `${(samples / RATE).toFixed(samples < RATE ? 3 : 2)} s`;
const SLIDERS = [
    ['level', 'Level', 0, 127, 1, String], ['pan', 'Pan', -63, 63, 1, v => (v ? `${v < 0 ? 'L' : 'R'}${Math.abs(v)}` : 'C')],
    ['pitch', 'Pitch', -24, 24, 1, v => `${both(v)} st`], ['fine', 'Fine', -64, 63, 1, both],
    ['attack', 'Attack', 0, 127, 1, String], ['release', 'Release', 0, 127, 1, String],
    ['eqLow', 'Low EQ', -12, 12, 0.375, v => `${both(Number(v.toFixed(1)))} dB`], ['eqHigh', 'High EQ', -12, 12, 0.375, v => `${both(Number(v.toFixed(1)))} dB`],
];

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
 *  list of samples of an instrument. Returns { devices(names), handle(message), connected(on), playing(on) }. */
export function setupSampler({ send, play, samplesOf, nameOf = String, onChange = () => {}, doc = document }) {
    const el = id => doc.getElementById(id);
    const section = el('sampler-section'), padBox = el('sampler-pads'), editor = el('sampler-editor'), status = el('sampler-status'), chooser = el('sampler-device');
    const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
    let online = false, running = false, targets = [], target = null, channel = 11, pads = [], samples = [], chosen = 1;
    // One request at a time; values moved meanwhile wait together and go in the next one.
    let busy = null, timer = null, retry = null, waiting = new Map(), again = false, hear = null;

    const open = () => section.open && online && target;
    const pad = () => pads.find(p => p.pad === chosen);
    const tell = (text, bad = false) => { status.textContent = text; status.classList.toggle('error', bad); };
    function request(op, args) {
        busy = { op, args };
        clearTimeout(timer);
        timer = setTimeout(() => { busy = null; tell('No answer from the router', true); render(); }, op === 'sampler_send' ? SEND_MS : ANSWER_MS);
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
    function slider(key, label, min, max, step, text, onInput) {
        const input = make('input', { type: 'range', min, max, step }), output = make('output');
        input.setAttribute('aria-label', label);
        input.addEventListener('input', () => { onInput(Number(input.value)); output.textContent = text(pad()[key]); input.value = String(pad()[key]); });
        inputs.set(key, { input, output, text });
        return make('label', {}, make('span', { textContent: label }), input, output);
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
    const region = make('div', { className: 'sampler-region' }, make('i'));
    editor.append(title,
        make('div', { className: 'sampler-choice' }, previous, list, following, undo, mute, loop, oneShot),
        region,
        make('div', { className: 'sampler-sliders' },
            slider('start', 'Start', 0, 1, BLOCK, seconds, v => { set(movePoint(pad(), 'start', v)); drawRegion(); }), slider('end', 'End', 0, 1, BLOCK, seconds, v => { set(movePoint(pad(), 'end', v)); drawRegion(); }),
            ...SLIDERS.map(([key, label, min, max, by, text]) => slider(key, label, min, max, by, text, v => set({ [key]: v })))),
        whole);
    el('sampler-refresh').addEventListener('click', read);
    section.addEventListener('toggle', () => { if (section.open) read(); });
    chooser.addEventListener('change', () => select(chooser.value));

    function drawRegion() {
        const p = pad(), part = at => `${Math.min(100, at / Math.max(1, p.length) * 100)}%`;
        region.firstChild.style.left = part(p.start);
        region.firstChild.style.right = `calc(100% - ${part(p.end + 1)})`;
        region.title = `${seconds(p.end + 1 - p.start)} of ${seconds(p.length)}`;
    }
    function render() {
        section.hidden = !targets.length;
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
        el('sampler-refresh').disabled = Boolean(busy) || !online;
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
            if (key === 'start' || key === 'end') { input.max = String(Math.max(1, p.length - 1)); input.step = '1'; }
            input.disabled = locked || p.empty;
            input.value = String(p[key]);
            output.textContent = text(p[key]);
        }
        drawRegion();
    }

    async function select(name) {
        if (target === name) return;
        target = name;
        pads = []; samples = []; waiting = new Map(); busy = null;
        tell('');
        render();
        if (!name) return;
        const found = await samplesOf(name).catch(() => []);
        if (target !== name) return;
        samples = found;
        render();
        read();
    }

    return {
        /** The connected instruments with a sampler. */
        devices(names) {
            if (names.join('\n') === targets.join('\n')) return;
            targets = names;
            chooser.replaceChildren(...names.map(name => make('option', { value: name, textContent: nameOf(name) })));
            chooser.hidden = names.length < 2;
            select(names.includes(target) ? target : names[0] ?? null);
            chooser.value = target ?? '';
            render();
        },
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
                put(msg.pads);
                if (mine && msg.op === 'sampler_send') tell('Save the project on the instrument to keep it');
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
        // For the own samples (own-samples.js): the chosen pad, how many pads there are from it on, and pieces for them.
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
        connected(on) { online = on; busy = null; waiting.clear(); down.clear(); clearTimeout(timer); if (on) read(); render(); },
        playing(on) { running = on; },
    };
}

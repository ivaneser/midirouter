/* === Own samples of the router: bring an audio file or record what it hears, cut it, send the pieces to the pads. === */
import { RATE, METHODS, commonGain, cutPiece, sliceAudio } from './sample-slice.js?v=1';
import { noteName } from './piano-roll.js?v=61';

const MAX_SECONDS = 180, MAX_SENT = 16;   // in the router, in the instrument
const LABELS = { hits: 'Hits', equal: 'Equal parts', beats: 'Beats' };
const time = samples => `${(samples / RATE).toFixed(2)} s`;
/** A file name as a sample name: only what the router takes, up to 40 characters. */
export const sampleName = file => file.normalize('NFC').replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N} _().#+-]+/gu, '_').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 40).trim() || 'Sample';
/** A sample name as a sound of an instrument may be called: Latin letters, digits and signs. */
export const soundName = (name, length) => name.normalize('NFD').replace(/[^ -~]+/g, '').trim().slice(0, length).trim() || 'Sound';
/** A name nobody has: "Take 1", "Take 2", … */
export const freeName = (names, base = 'Take') => { for (let i = 1; ; i++) if (!names.includes(`${base} ${i}`)) return `${base} ${i}`; };
export function wavFile(pcm) {
    const file = new DataView(new ArrayBuffer(44 + pcm.length * 2)), text = (at, s) => [...s].forEach((c, i) => file.setUint8(at + i, c.charCodeAt(0)));
    text(0, 'RIFF'); file.setUint32(4, 36 + pcm.length * 2, true); text(8, 'WAVEfmt '); file.setUint32(16, 16, true);
    file.setUint16(20, 1, true); file.setUint16(22, 1, true); file.setUint32(24, RATE, true); file.setUint32(28, RATE * 2, true);
    file.setUint16(32, 2, true); file.setUint16(34, 16, true); text(36, 'data'); file.setUint32(40, pcm.length * 2, true);
    pcm.forEach((v, i) => file.setInt16(44 + i * 2, v, true));
    return file.buffer;
}

/** `sampler` puts pieces on the pads (sampler.js); `tempo()` is the tempo of the DAW. */
export function setupOwnSamples({ send, sampler, tempo = () => 120, doc = document }) {
    const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
    const button = (text, label, onClick) => { const node = make('button', { type: 'button', textContent: text, title: label }); node.setAttribute('aria-label', label); node.addEventListener('click', onClick); return node; };
    const box = sampler.panel.querySelector('#own-samples');
    let samples = [], name = '', pcm = null, slices = [], chosen = 0, recording = false, context = null, source = null;

    const list = make('select');
    list.setAttribute('aria-label', 'Own sample');
    list.addEventListener('change', () => open(list.value));
    const file = make('input', { type: 'file', accept: 'audio/*,.wav,.aif,.aiff,.mp3,.m4a,.flac,.ogg', hidden: true });
    file.addEventListener('change', () => { const [picked] = file.files; file.value = ''; if (picked) upload(picked); });
    const add = button('Upload', 'Bring an audio file (up to 3 minutes) and choose where it goes', () => { uploader.hidden = !uploader.hidden; render(); });
    const record = button('Record', 'Record what the router hears, from the first sound on', () => {
        recording = !recording;
        send(recording ? { type: 'sample-record', name: freeName(samples.map(s => s.name)) } : { type: 'sample-record' });
        tell(recording ? 'Waiting for sound…' : '');
        render();
    });
    const remove = button('Delete', 'Delete this sample from the router', async () => { if (confirm(`Delete "${name}" from the router?`)) await ask(`?name=${encodeURIComponent(name)}`, { method: 'DELETE' }); });
    const status = make('span', { className: 'sampler-status' });
    status.setAttribute('role', 'status');
    const canvas = make('canvas', { className: 'sample-wave', tabIndex: 0 });
    canvas.setAttribute('role', 'img');
    const method = make('select', { title: 'Where to cut' }, ...METHODS.filter(m => LABELS[m]).map(value => make('option', { value, textContent: LABELS[value] })));
    method.setAttribute('aria-label', 'Cut by');
    const number = (label, value, min, max, step) => {
        const input = make('input', { type: 'number', value, min, max, step });
        input.addEventListener('input', cut);
        return { input, label: make('label', {}, label, input) };
    };
    const count = number('Pieces', 16, 1, 64, 1), bpm = number('BPM', 120, 20, 300, 0.1), beats = number('Beats', 1, 0.25, 64, 0.25);
    method.addEventListener('change', cut);
    const one = button('', 'Send the marked piece to the chosen pad', () => sampler.sendOwn(name, [slices[chosen]]));
    const all = button('', 'Send the pieces to the pads, from the chosen one on', () => sampler.sendOwn(name, slices.slice(0, sampler.room())));
    const cutter = make('div', { className: 'sample-cutter' }, method, count.label, bpm.label, beats.label, one, all);
    // Where audio goes in the instrument: one of `extra` ([value, text]) or a type of its sounds, played over the keys.
    const words = text => text[0].toUpperCase() + text.slice(1);
    function destination(extra = []) {
        const type = make('select', { title: 'Where it goes in the instrument' }), category = make('select', { title: 'The kind of sound: its category in the list of the instrument' });
        type.setAttribute('aria-label', 'Destination'); category.setAttribute('aria-label', 'Category');
        const root = make('select', { title: 'The note that is heard in the sample: this key plays it as it is' }, ...Array.from({ length: 128 }, (_, n) => make('option', { value: String(n), textContent: noteName(n) })));
        root.value = '60';
        const title = make('input', { type: 'text', className: 'sound-name' });
        const note = make('label', {}, 'Note in it', root), named = make('label', {}, 'Name', title);
        const isSound = () => Boolean(sampler.sounds()?.types[type.value]);
        function kinds() {
            if (isSound()) category.replaceChildren(...sampler.sounds().types[type.value].map(value => make('option', { value, textContent: words(value) })));
            category.hidden = note.hidden = named.hidden = !isSound();
        }
        type.addEventListener('change', () => { kinds(); render(); });
        return {
            nodes: [make('label', {}, 'To', type), category, note, named], type, title, isSound,
            /** The choices as they are now: [value, text] of each; what was chosen stays. */
            update(placeholder) {
                const sounds = sampler.sounds(), choices = [...extra.map(([value, text]) => [value, text()]), ...Object.keys(sounds?.types ?? {}).map(value => [value, `${words(value)} sound`])], of = choices.join();
                if (type.dataset.of !== of) {
                    const was = type.value;
                    type.dataset.of = of;
                    type.replaceChildren(...choices.map(([value, textContent]) => make('option', { value, textContent })));
                    if (choices.some(([value]) => value === was)) type.value = was;
                    else { type.value = choices[extra.length ? 0 : choices.length - 1]?.[0] ?? ''; kinds(); }
                }
                if (sounds) title.maxLength = sounds.nameLength;
                title.placeholder = placeholder;
            },
            wanted: sample => ({ type: type.value, category: category.value, note: Number(root.value), title: soundName(title.value || sample, sampler.sounds().nameLength) }),
        };
    }
    const place = destination();
    const asSound = button('', 'Make the marked piece a new sound in the list of the instrument', () => sampler.sendSound(name, slices[chosen], place.wanted(name)));
    const maker = make('div', { className: 'sample-cutter' }, ...place.nodes, asSound);
    // Asked before a file is picked: the whole of it goes there at once.
    const goal = destination([['pad', () => `Sampler pad ${sampler.pad()}`], ['', () => 'Only the router']]);
    const pick = button('Choose file…', 'Bring an audio file (up to 3 minutes)', () => file.click());
    const uploader = make('div', { className: 'sample-cutter sample-upload', hidden: true }, ...goal.nodes, pick);
    // The sounds of the user that are in the instrument: there they can be deleted, without a track that plays them.
    const inside = new Map();   // instrument -> its sounds
    let deleting = null;
    const soundList = make('select');
    soundList.setAttribute('aria-label', 'User sound');
    soundList.addEventListener('change', () => render());
    const mySounds = () => inside.get(sampler.target()) ?? [];
    const removeSound = button('Delete', 'Delete this sound from the instrument', () => {
        const target = sampler.target(), sound = mySounds().find(s => String(s.preset) === soundList.value);
        if (!sound || !confirm(`Delete the sound "${sound.name}" from the instrument?\n\nIt cannot be undone. Projects and sessions that use it lose it.`)) return;
        deleting = sound.name;
        send({ type: 'own-sound-delete', target, preset: sound.preset, name: sound.name });
        tell(`Deleting "${sound.name}"…`);
        render();
    });
    const keeper = make('div', { className: 'sample-cutter', hidden: true }, make('label', {}, 'User sounds', soundList), removeSound);
    function renderSounds() {
        const sounds = mySounds(), of = `${sampler.target()}\n${sounds.map(s => `${s.preset} ${s.name}`).join('\n')}`;
        keeper.hidden = !sounds.length;
        if (soundList.dataset.of !== of) {
            const was = soundList.value;
            soundList.dataset.of = of;
            soundList.replaceChildren(make('option', { value: '', textContent: 'Choose a sound' }), ...[...new Set(sounds.map(s => s.type))].map(type => make('optgroup', { label: words(type) },
                ...sounds.filter(s => s.type === type).map(s => make('option', { value: String(s.preset), textContent: `${s.preset} · ${s.name} (${s.group})` })))));
            soundList.value = sounds.some(s => String(s.preset) === was) ? was : '';
        }
        soundList.disabled = Boolean(deleting);
        removeSound.disabled = Boolean(deleting) || !soundList.value;
    }
    box.append(make('div', { className: 'sampler-choice' }, list, add, record, remove, status, file), uploader, canvas, cutter, maker, keeper);

    const tell = (text, bad = false) => { status.textContent = text; status.classList.toggle('error', bad); };
    async function ask(query, options) {
        try {
            const answer = await fetch(`/samples${query}`, options), body = await answer.json();
            if (!answer.ok) { tell(body.error, true); return body; }
            return body;
        } catch { tell('No answer from the router', true); return {}; }
    }

    async function upload(picked) {
        tell('Reading the file…');
        let audio;
        try { audio = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await picked.arrayBuffer()); }
        catch { return tell('This file cannot be read as audio', true); }
        if (audio.duration > MAX_SECONDS) return tell('A sample may be 3 minutes long', true);
        const tracks = Array.from({ length: audio.numberOfChannels }, (_, c) => audio.getChannelData(c));
        const mono = Int16Array.from({ length: audio.length }, (_, i) => Math.max(-32768, Math.min(32767, Math.round(tracks.reduce((sum, t) => sum + t[i], 0) / tracks.length * 32768))));
        const wanted = sampleName(picked.name), exists = samples.some(s => s.name === wanted);
        if (exists && !confirm(`There is a sample "${wanted}" already. Replace it?`)) return tell('');
        tell('Sending…');
        const { ok, name: kept } = await ask(`?name=${encodeURIComponent(wanted)}&replace=1`, { method: 'POST', body: wavFile(mono) });
        if (!ok) return;
        tell('');
        await open(kept, true);
        if (pcm && name === kept) deliver();
    }
    // The file that was just brought goes where the user chose; when it cannot, it waits in the router, and the page tells why.
    function deliver() {
        uploader.hidden = true;
        if (goal.type.value) {
            const all = { from: 0, to: pcm.length };
            if (pcm.length > MAX_SENT * RATE) tell(`It is longer than ${MAX_SENT} s: mark a piece and send that`, true);
            else if (!sampler.free()) tell('It is in the router: the instrument is busy, send it from here', true);
            else if (goal.isSound()) sampler.sendSound(name, all, goal.wanted(name));
            else sampler.sendOwn(name, [all]);
        }
        goal.title.value = '';
        render();
    }

    async function open(wanted, again = false) {
        if (wanted === name && pcm && !again) return;
        stop();
        name = wanted; pcm = null; slices = []; chosen = 0; place.title.value = '';
        render();
        if (!wanted) return;
        try {
            const answer = await fetch(`/samples?name=${encodeURIComponent(wanted)}`);
            if (!answer.ok) throw new Error((await answer.json()).error);
            const audio = new Int16Array((await answer.arrayBuffer()).slice(44));
            if (name !== wanted) return;
            pcm = audio;
        } catch (error) { if (name === wanted) tell(error.message, true); }
        bpm.input.value = String(Math.round(tempo() * 10) / 10);
        cut();
    }
    function cut() {
        chosen = 0;
        slices = [];
        if (pcm) try {
            slices = sliceAudio(pcm, { method: method.value, count: Number(count.input.value), bpm: Number(bpm.input.value), beats: Number(beats.input.value) });
            tell('');
        } catch (error) { tell(error.message, true); }
        render();
    }

    // ---- Seeing and hearing it ----
    function stop() { try { source?.stop(); } catch { /* it has ended */ } source = null; }
    function hear(slice) {
        stop();
        context ??= new AudioContext();
        context.resume();
        const piece = cutPiece(pcm, slice, { gain: Math.min(4, commonGain(pcm, slices)) }), buffer = context.createBuffer(1, piece.length, RATE);
        buffer.getChannelData(0).set(Float32Array.from(piece, v => v / 32768));
        source = Object.assign(context.createBufferSource(), { buffer });
        source.connect(context.destination);
        source.start();
    }
    function choose(index) { if (!slices[index]) return; chosen = index; render(); hear(slices[index]); }
    canvas.addEventListener('pointerdown', event => {
        if (!pcm || event.button) return;
        const at = event.offsetX / canvas.clientWidth * pcm.length, found = slices.findIndex(s => at >= s.from && at < s.to);
        if (found >= 0) choose(found);
    });
    canvas.addEventListener('keydown', event => {
        const to = { ArrowLeft: chosen - 1, ArrowRight: chosen + 1, Enter: chosen, ' ': chosen }[event.key];
        if (to !== undefined) { event.preventDefault(); choose(to); }
    });
    function draw() {
        const width = canvas.clientWidth, height = canvas.clientHeight, scale = doc.defaultView.devicePixelRatio || 1;
        if (!width || !pcm) return;
        canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
        const g = canvas.getContext('2d'), style = doc.defaultView.getComputedStyle(canvas), x = at => at / pcm.length * canvas.width, middle = canvas.height / 2;
        slices.forEach((s, i) => {
            g.fillStyle = style.getPropertyValue(i === chosen ? '--piece-chosen' : i % 2 ? '--piece-odd' : '--piece-even');
            g.fillRect(x(s.from), 0, Math.max(1, x(s.to) - x(s.from)), canvas.height);
        });
        g.fillStyle = style.color;
        const step = pcm.length / canvas.width;
        for (let column = 0; column < canvas.width; column++) {
            let low = 0, high = 0;
            for (let i = Math.floor(column * step), end = Math.min(pcm.length, (column + 1) * step); i < end; i++) { if (pcm[i] < low) low = pcm[i]; if (pcm[i] > high) high = pcm[i]; }
            const top = middle - high / 32768 * middle, bottom = middle - low / 32768 * middle;
            g.fillRect(column, top, 1, Math.max(scale, bottom - top));
        }
        g.fillStyle = style.getPropertyValue('--piece-edge');
        for (const s of slices) g.fillRect(x(s.from), 0, scale, canvas.height);
    }
    function render() {
        const names = samples.map(s => s.name);
        if (list.dataset.of !== names.join('\n')) {
            list.dataset.of = names.join('\n');
            list.replaceChildren(make('option', { value: '', textContent: names.length ? 'Own samples' : 'No own samples yet' }), ...samples.map(s => make('option', { value: s.name, textContent: `${s.name} · ${s.seconds.toFixed(1)} s` })));
        }
        list.value = name;
        remove.hidden = !name;
        renderSounds();
        goal.update('Name of the file');
        add.classList.toggle('on', !uploader.hidden);
        add.setAttribute('aria-expanded', String(!uploader.hidden));
        record.textContent = recording ? 'Stop' : 'Record';
        record.classList.toggle('on', recording);
        const sounds = sampler.sounds();
        canvas.hidden = cutter.hidden = !pcm;
        maker.hidden = !pcm || !sounds;
        if (!pcm) return;
        count.label.hidden = method.value === 'beats';
        bpm.label.hidden = beats.label.hidden = method.value !== 'beats';
        const pad = sampler.pad(), fits = Math.min(slices.length, sampler.room()), piece = slices[chosen];
        one.textContent = `Piece ${chosen + 1} → pad ${pad}`;
        all.textContent = fits < slices.length ? `First ${fits} → pads ${pad}–${pad + fits - 1}` : `All ${fits} → pads ${pad}–${pad + fits - 1}`;
        all.hidden = fits < 2;
        one.disabled = all.disabled = !piece || !sampler.free();
        if (sounds) {
            place.update(soundName(name, sounds.nameLength));
            asSound.textContent = `Piece ${chosen + 1} → sound`;
            asSound.disabled = !piece || !sampler.free();
        }
        const about = piece ? `Piece ${chosen + 1} of ${slices.length}: ${time(piece.to - piece.from)}` : '';
        canvas.title = about;
        canvas.setAttribute('aria-label', `${name}. ${about}`);
        draw();
    }
    new ResizeObserver(draw).observe(canvas);

    return {
        render,
        async refresh() { const { samples: found } = await ask(''); if (found) this.update(found); },
        update(found) {
            samples = found;
            if (name && !samples.some(s => s.name === name)) open('');
            render();
        },
        recorded(result) {
            recording = false;
            if (result.ok) { tell(''); open(result.name, true); } else tell(result.error, true);
            render();
        },
        /** The user's sounds in an instrument, as the router read them. */
        updateSounds({ port, sounds }) { inside.set(port, sounds ?? []); render(); },
        soundDeleted({ port, preset, name: sound, ok, error }) {
            deleting = null;
            if (ok) inside.set(port, (inside.get(port) ?? []).filter(s => s.preset !== preset));
            tell(ok ? `"${sound}" is deleted from the instrument` : `"${sound}" is not deleted: ${error}`, !ok);
            render();
        },
        disconnected() { recording = false; deleting = null; render(); },
    };
}

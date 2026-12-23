/* === Scenes: fixed combinations of clips, one for each track, started together. They belong to the session; an instrument
   with a song of scenes in its own sequencer can be given them, and they can be read from it. === */
const MAX_SCENES = 16, BAR = 16, MAX_STEPS = 128, NO_CLIP = -1;
export const SCENE_OPS = ['send_scenes', 'import_scenes', 'restore_scenes'];
const shortName = port => String(port).split(':')[0].trim();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const copyOf = scene => ({ ...scene, clips: [...scene.clips] });
const clipName = slot => (slot < 0 ? '–' : String(slot + 1).padStart(2, '0'));

/** The scenes with the one at `from` moved to `to`. */
export function moveScene(scenes, from, to) {
    const list = [...scenes];
    const [scene] = list.splice(from, 1);
    list.splice(Math.max(0, Math.min(list.length, to)), 0, scene);
    return list;
}
/** The scenes with a copy of the one at `index` after it. */
export const doubleScene = (scenes, index) => [...scenes.slice(0, index + 1), copyOf(scenes[index]), ...scenes.slice(index + 1)];
export const setClip = (scene, track, slot) => ({ ...scene, clips: scene.clips.map((c, t) => (t === track ? slot : c)) });
/** A scene of the clips that play now (chosen ones too, while the transport is stopped). */
export const sceneOfNow = tracks => ({ clips: tracks.map(t => (t.activeSlot >= 0 && t.clips[t.activeSlot]?.notes > 0 ? t.activeSlot : NO_CLIP)), steps: 0, elements: 0 });
/** Whether the tracks play this scene now; tracks with a song of their own do not count. */
export const isPlaying = (scene, tracks) => {
    const led = tracks.map((t, i) => [t, scene.clips[i]]).filter(([t]) => t.song?.mode !== 'play');
    const has = (t, slot) => (slot >= 0 && t.clips[slot]?.notes > 0 ? slot : NO_CLIP);
    return led.some(([t, slot]) => has(t, slot) >= 0) && led.every(([t, slot]) => has(t, slot) === (t.activeSlot >= 0 ? t.activeSlot : NO_CLIP));
};
export const lengthText = steps => (!steps ? 'Auto' : steps % BAR ? `${steps} steps` : steps === BAR ? '1 bar' : `${steps / BAR} bars`);

/** `send(message)` sends to the router, `trackName(channel)` names a track. Returns { devices(names), update(dawState), result(answer), connected(on) }. */
export function setupScenes({ send, trackName = () => null, doc = document }) {
    const el = id => doc.getElementById(id);
    const table = el('scenes-table'), status = el('scenes-status'), choice = el('scenes-device');
    let names = [], device = null, backup = null, busy = '', timer = null, online = false, scenes = [], tracks = [], song = { on: false, pos: 0 }, shown = '';
    const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
    const say = (text, error = false) => { status.textContent = text; status.classList.toggle('error', error); };
    const change = next => { scenes = next; say(''); render(); send({ type: 'daw-scenes', scenes }); };

    function ask(op, args, text) {
        busy = text;
        say(text);
        render();
        send({ type: 'device-sequencer', target: device, op, args });
        clearTimeout(timer);   // no answer can come when the connection broke meanwhile
        timer = setTimeout(() => { busy = ''; say('No answer from the router', true); render(); }, 60000);
    }
    choice.addEventListener('change', () => { device = choice.value; backup = null; say(''); render(); });
    el('scenes-send').addEventListener('click', () => {
        if (confirm(`Send ${scenes.length === 1 ? 'this scene' : `these ${scenes.length} scenes`} to the project chosen on the ${shortName(device)}?\n\nThey replace its scenes; a copy is kept. Its patterns do not change: export the tracks first. Its sequencer must be stopped, and it must not be in Song mode.`)) ask('send_scenes', {}, 'Sending…');
    });
    el('scenes-read').addEventListener('click', () => {
        if (!scenes.length || confirm(`Read the scenes of the ${shortName(device)}? They replace the ${scenes.length} here.`)) ask('import_scenes', {}, 'Reading…');
    });
    el('scenes-restore').addEventListener('click', () => {
        if (confirm(`Put back the scenes that were on the ${shortName(device)} before the last sending?`)) ask('restore_scenes', { backup }, 'Sending…');
    });
    el('scenes-add').addEventListener('click', () => change([...scenes, sceneOfNow(tracks)]));

    el('scenes-song').addEventListener('click', () => send({ type: 'daw-scene-song', on: !song.on }));

    // ---- A scene is dragged by its number, with a finger too; the arrow keys move it as well ----
    let drag = null;
    const grips = () => [...table.querySelectorAll('.scene-grip')];
    const columnAt = x => {
        const at = grips().findIndex(head => x < head.getBoundingClientRect().right);
        return at < 0 ? grips().length - 1 : at;
    };
    function grip(index) {
        const button = make('button', { type: 'button', className: 'scene-grip', textContent: String(index + 1), title: `Scene ${index + 1}: drag to move it (or the arrow keys)`, disabled: Boolean(busy) });
        button.setAttribute('aria-label', `Scene ${index + 1}, move with the arrow keys`);
        button.addEventListener('pointerdown', event => {
            if (event.button || busy) return;
            drag = { from: index, to: index };
            button.setPointerCapture(event.pointerId);
        });
        button.addEventListener('pointermove', event => {
            if (!drag) return;
            drag.to = columnAt(event.clientX);
            grips().forEach((head, i) => {
                head.classList.toggle('dragged', i === drag.from);
                head.classList.toggle('drop', i === drag.to && drag.to !== drag.from);
            });
        });
        const end = done => () => {
            const { from, to } = drag ?? {};
            drag = null;
            if (done && from !== undefined && from !== to) change(moveScene(scenes, from, to));
            else { grips().forEach(head => head.classList.remove('dragged', 'drop')); render(); }
        };
        button.addEventListener('pointerup', end(true));
        button.addEventListener('pointercancel', end(false));
        button.addEventListener('keydown', event => {
            const to = index + ({ ArrowLeft: -1, ArrowRight: 1 }[event.key] ?? 0);
            if (to === index || to < 0 || to >= scenes.length) return;
            event.preventDefault();
            change(moveScene(scenes, index, to));
            grips()[to].focus();
        });
        return button;
    }

    function select(label, options, value, onChange, className = '') {
        const node = make('select', { className, disabled: Boolean(busy), title: label });
        node.setAttribute('aria-label', label);
        node.append(...options.map(([v, text]) => make('option', { value: String(v), textContent: text })));
        node.value = String(value);
        node.addEventListener('change', () => onChange(node.value));
        return node;
    }
    const replace = (index, scene) => change(scenes.map((s, i) => (i === index ? scene : s)));
    const button = (text, label, onClick, disabled, className = 'scene-small') => {
        const node = make('button', { type: 'button', className, textContent: text, title: label, disabled: Boolean(busy || disabled) });
        node.setAttribute('aria-label', label);
        node.addEventListener('click', onClick);
        return node;
    };
    const nameOf = (track, i) => trackName(track.channel) ?? `Track ${i + 1}`;
    const row = (name, cells) => make('tr', {}, make('th', { scope: 'row', textContent: name }), ...cells.map(cell => make('td', {}, cell)));

    // The state comes with every change of the DAW: the table is made anew only when something in it changed, so that an
    // open list or a scene being dragged is left alone.
    function render() {
        const connected = names.length > 0;
        el('scenes-device-label').hidden = names.length < 2;
        for (const [id, off] of [['scenes-send', !scenes.length], ['scenes-read', false]]) {
            el(id).hidden = !connected;
            el(id).disabled = off || !online || Boolean(busy);
        }
        el('scenes-send').textContent = `Send to ${shortName(device ?? '')}`;
        el('scenes-read').textContent = `Read from ${shortName(device ?? '')}`;
        el('scenes-restore').hidden = !backup;
        el('scenes-restore').disabled = Boolean(busy) || !online;
        el('scenes-add').disabled = !tracks.length || scenes.length >= MAX_SCENES || Boolean(busy) || !online;
        el('scenes-scroll').hidden = !scenes.length;
        el('scenes-song').disabled = !scenes.length || !online;
        el('scenes-song').classList.toggle('song-play', song.on);
        el('scenes-song').setAttribute('aria-pressed', String(song.on));
        // In the song two scenes with the same clips are told apart by their place.
        const playing = scenes.map((scene, i) => (song.on ? i === song.pos : isPlaying(scene, tracks)));
        const now = JSON.stringify([scenes, tracks.map((t, i) => [nameOf(t, i), t.song?.mode === 'play', t.clips.map(c => c.notes > 0)]), connected, busy, online]);
        if (now !== shown && !drag) {
            shown = now;
            const lengths = [0, ...Array.from({ length: MAX_STEPS / BAR }, (_, i) => (i + 1) * BAR)];
            const at = el('scenes-scroll').scrollLeft;
            table.replaceChildren(
                make('thead', {}, make('tr', {}, make('th', { scope: 'col', textContent: 'Scene' }), ...scenes.map((_, i) => make('th', { scope: 'col' }, grip(i))))),
                make('tbody', {},
                    row('Start', scenes.map((_, i) => button('▶', `Start scene ${i + 1}: all tracks change together`, () => send({ type: 'daw-launch-scene', scene: i }), !online, 'scene-start'))),
                    ...tracks.map((track, t) => row(nameOf(track, t) + (track.song?.mode === 'play' ? ' ♪' : ''), scenes.map((scene, i) => {
                        const slot = scene.clips[t] ?? NO_CLIP, empty = slot >= 0 && !(track.clips[slot]?.notes > 0);
                        const choices = [NO_CLIP, ...track.clips.flatMap((clip, s) => (clip.notes > 0 || s === slot ? [s] : []))];
                        return select(`Scene ${i + 1}, ${nameOf(track, t)}${track.song?.mode === 'play' ? ' (plays its song now)' : ''}`, choices.map(s => [s, clipName(s) + (s === slot && empty ? ' empty' : '')]), slot,
                            v => replace(i, setClip(scene, t, Number(v))), slot < 0 || empty ? 'silent' : `clip-${slot % 6 + 1}`);
                    }))),
                    row('Length', scenes.map((scene, i) => select(`Scene ${i + 1}: how long it lasts in the song (Auto: its longest clip)`,
                        (lengths.includes(scene.steps) ? lengths : [...lengths, scene.steps].sort((a, b) => a - b)).map(n => [n, lengthText(n)]), scene.steps, v => replace(i, { ...scene, steps: Number(v) })))),
                    row('', scenes.map((_, i) => make('div', { className: 'scene-tools' },
                        button('⧉', `Double scene ${i + 1}`, () => change(doubleScene(scenes, i)), scenes.length >= MAX_SCENES),
                        button('✕', `Delete scene ${i + 1}`, () => change(scenes.filter((__, k) => k !== i))))))));
            el('scenes-scroll').scrollLeft = at;
        }
        table.querySelectorAll('.scene-start').forEach((node, i) => { node.classList.toggle('playing', playing[i]); node.setAttribute('aria-pressed', String(playing[i])); });
    }

    return {
        /** The connected instruments with a sequencer. */
        devices(list) {
            if (same(list, names)) return;
            names = [...list];
            choice.replaceChildren(...names.map(name => make('option', { value: name, textContent: shortName(name) })));
            // The address in the name changes when the instrument is plugged in again.
            const again = names.includes(device) ? device : names.find(name => device && shortName(name) === shortName(device));
            if (!again) backup = null;
            device = again ?? names[0] ?? null;
            choice.value = device ?? '';
            render();
        },
        update(state) {
            if (!Array.isArray(state?.tracks)) return;
            ({ tracks } = state);
            song = state.sceneSong ?? song;
            scenes = state.scenes ?? [];
            render();
        },
        connected(on) {
            online = on;
            if (!on && busy) { clearTimeout(timer); busy = ''; say('The connection broke before the answer came.', true); }
            render();
        },
        result(msg) {
            clearTimeout(timer);
            busy = '';
            const name = shortName(msg.target), some = (list, text) => (list?.length ? ` ${list.length === 1 ? 'Track' : 'Tracks'} ${list.join(', ')}: ${text}` : '');
            if (!msg.ok) {
                say(msg.error, true);
                if (/does not answer/.test(msg.error)
                    && confirm('The instrument does not answer, and nothing was written or read.\n\nMost likely its USB MIDI setting "Transmit System Exclusive" is off. Switch it on?')) send({ type: 'device-sequencer', target: msg.target, op: 'enable_replies' });
            } else if (msg.op === 'send_scenes') {
                backup = msg.backup;
                say(`Sent and checked. Save the project on the ${name} to keep the scenes.${some(msg.notExported, `not exported to the ${name}, so clip 01 was taken for its pattern 1, and so on.`)}`);
            } else if (msg.op === 'import_scenes') say(`${msg.scenes} ${msg.scenes === 1 ? 'scene' : 'scenes'} read from project ${msg.project}.${msg.withoutClip ? ' Where a pattern has no clip here, the track is silent (–).' : ''}`);
            else { backup = null; say(`The old scenes are back on the ${name}.`); }
            render();
        },
    };
}

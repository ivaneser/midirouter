/* === Scenes: fixed combinations of clips, one for each track, started together. They belong to the session; the export and
   import of the whole session take them to and from an instrument with scenes of its own. === */
const MAX_SCENES = 16, NO_CLIP = -1;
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
export const sceneOfNow = tracks => ({ clips: tracks.map(t => (t.activeSlot >= 0 && t.clips[t.activeSlot]?.notes > 0 ? t.activeSlot : NO_CLIP)), elements: 0 });
/** Whether the tracks play this scene now; tracks with a song of their own do not count. */
export const isPlaying = (scene, tracks) => {
    const led = tracks.map((t, i) => [t, scene.clips[i]]).filter(([t]) => t.song?.mode !== 'play');
    const has = (t, slot) => (slot >= 0 && t.clips[slot]?.notes > 0 ? slot : NO_CLIP);
    return led.some(([t, slot]) => has(t, slot) >= 0) && led.every(([t, slot]) => has(t, slot) === (t.activeSlot >= 0 ? t.activeSlot : NO_CLIP));
};

/** `send(message)` sends to the router, `trackName(channel)` names a track. Returns { update(dawState), connected(on) }. */
export function setupScenes({ send, trackName = () => null, doc = document }) {
    const el = id => doc.getElementById(id);
    const table = el('scenes-table');
    let online = false, scenes = [], tracks = [], song = { on: false, pos: 0, next: null }, shown = '';
    const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
    const change = next => { scenes = next; render(); send({ type: 'daw-scenes', scenes }); };

    el('scenes-add').addEventListener('click', () => change([...scenes, sceneOfNow(tracks)]));

    el('scenes-song').addEventListener('click', () => send({ type: 'daw-scene-song', on: !song.on }));

    // ---- A press on the number of a scene starts it; dragged by it, with a finger too, it moves, as with the arrow keys ----
    let drag = null, dragged = false;
    const grips = () => [...table.querySelectorAll('.scene-grip')];
    const columnAt = x => {
        const at = grips().findIndex(head => x < head.getBoundingClientRect().right);
        return at < 0 ? grips().length - 1 : at;
    };
    function grip(index) {
        const button = make('button', { type: 'button', className: 'scene-grip', textContent: String(index + 1), title: `Start scene ${index + 1}: all clips change together. Drag it (or use the arrow keys) to move the scene` });
        button.setAttribute('aria-label', `Start scene ${index + 1}; the arrow keys move it`);
        button.addEventListener('pointerdown', event => {
            if (event.button) return;
            drag = { from: index, to: index };
            dragged = false;
            button.setPointerCapture(event.pointerId);
        });
        button.addEventListener('pointermove', event => {
            if (!drag) return;
            drag.to = columnAt(event.clientX);
            if (drag.to !== drag.from) dragged = true;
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
        button.addEventListener('click', () => {
            if (!dragged && online) send({ type: 'daw-launch-scene', scene: index });
            dragged = false;
        });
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
        const node = make('select', { className, title: label });
        node.setAttribute('aria-label', label);
        node.append(...options.map(([v, text]) => make('option', { value: String(v), textContent: text })));
        node.value = String(value);
        node.addEventListener('change', () => onChange(node.value));
        return node;
    }
    const replace = (index, scene) => change(scenes.map((s, i) => (i === index ? scene : s)));
    const button = (text, label, onClick, disabled) => {
        const node = make('button', { type: 'button', className: 'scene-small', textContent: text, title: label, disabled: Boolean(disabled) });
        node.setAttribute('aria-label', label);
        node.addEventListener('click', onClick);
        return node;
    };
    const nameOf = (track, i) => trackName(track.channel) ?? `Track ${i + 1}`;
    const row = (name, cells) => make('tr', {}, make('th', { scope: 'row', textContent: name }), ...cells.map(cell => make('td', {}, cell)));

    // The state comes with every change of the DAW: the table is made anew only when something in it changed, so that an
    // open list or a scene being dragged is left alone.
    function render() {
        el('scenes-add').disabled = !tracks.length || scenes.length >= MAX_SCENES || !online;
        el('scenes-scroll').hidden = !scenes.length;
        el('scenes-song').disabled = !scenes.length || !online;
        el('scenes-song').classList.toggle('song-play', song.on);
        el('scenes-song').setAttribute('aria-pressed', String(song.on));
        // In the song two scenes with the same clips are told apart by their place.
        const playing = scenes.map((scene, i) => (song.on ? i === song.pos : isPlaying(scene, tracks)));
        const now = JSON.stringify([scenes, tracks.map((t, i) => [nameOf(t, i), t.song?.mode === 'play', t.clips.map(c => c.notes > 0)])]);
        if (now !== shown && !drag) {
            shown = now;
            const at = el('scenes-scroll').scrollLeft;
            table.replaceChildren(
                make('thead', {}, make('tr', {}, make('th', { scope: 'col', textContent: 'Scene' }), ...scenes.map((_, i) => make('th', { scope: 'col' }, grip(i))))),
                make('tbody', {},
                    ...tracks.map((track, t) => row(nameOf(track, t), scenes.map((scene, i) => {
                        const slot = scene.clips[t] ?? NO_CLIP, empty = slot >= 0 && !(track.clips[slot]?.notes > 0);
                        const choices = [NO_CLIP, ...track.clips.flatMap((clip, s) => (clip.notes > 0 || s === slot ? [s] : []))];
                        return select(`Scene ${i + 1}, ${nameOf(track, t)}${track.song?.mode === 'play' ? ' (plays its song now)' : ''}`, choices.map(s => [s, clipName(s) + (s === slot && empty ? ' empty' : '')]), slot,
                            v => replace(i, setClip(scene, t, Number(v))), slot < 0 || empty ? 'silent' : `clip-${slot % 6 + 1}`);
                    }))),
                    row('', scenes.map((_, i) => make('div', { className: 'scene-tools' },
                        button('⧉', `Double scene ${i + 1}`, () => change(doubleScene(scenes, i)), scenes.length >= MAX_SCENES),
                        button('✕', `Delete scene ${i + 1}`, () => change(scenes.filter((__, k) => k !== i))))))));
            el('scenes-scroll').scrollLeft = at;
        }
        grips().forEach((node, i) => { node.classList.toggle('playing', playing[i]); node.classList.toggle('waiting', song.next === i && !playing[i]); node.setAttribute('aria-pressed', String(playing[i])); });
    }

    return {
        update(state) {
            if (!Array.isArray(state?.tracks)) return;
            ({ tracks } = state);
            song = state.sceneSong ?? song;
            scenes = state.scenes ?? [];
            render();
        },
        connected(on) { online = on; render(); },
    };
}

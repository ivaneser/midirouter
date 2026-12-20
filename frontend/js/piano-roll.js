import { SCALES, scaleById, isAllowed, nearestAllowed } from './scales.js?v=2';

// The chances a note can have, in percent: the levels of the step probability of an instrument's own sequencer.
const CHANCES = [100, 88, 75, 63, 50, 38, 25, 13];

const NS = 'http://www.w3.org/2000/svg';
const pitches = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export function noteName(note) { return `${pitches[note % 12]}${Math.floor(note / 12) - 1}`; }

export class PianoRoll {
    constructor() {
        this.section = document.getElementById('piano-roll-section');
        this.channel = document.getElementById('piano-roll-channel');
        this.clip = document.getElementById('piano-roll-clip');
        if (!this.section) return;
        for (let n = 1; n <= 16; n++) this.channel.add(new Option(`Ch ${n}`, String(n)));
        this.channel.addEventListener('change', () => { this.selectedClip = null; this.update(this.state); });
        this.clip.addEventListener('change', () => { this.selectedClip = null; this.render(); });
        this.section.addEventListener('toggle', () => { if (this.section.open) this.update(this.state); });
        // Horizontal zoom in pixels per beat: a long clip scrolls sideways instead of being squeezed into the width.
        this.zoom = Math.max(4, Math.min(160, Number(localStorage.getItem('piano-roll-zoom')) || 28));
        const view = document.getElementById('piano-roll-view');
        const rescale = factor => {
            const centre = view.scrollLeft + view.clientWidth / 2;
            // While following, the zoom keeps the playing position in the middle, and following goes on at once.
            const following = this.follow?.checked && this.playingBeat != null;
            const beat = following ? this.playingBeat : this.beatAtX ? this.beatAtX(centre) : 0;
            this.zoom = Math.max(4, Math.min(160, this.zoom * factor));
            localStorage.setItem('piano-roll-zoom', String(this.zoom));
            this.keepBeat = beat;
            this.render();
        };
        document.getElementById('piano-roll-zoom-in')?.addEventListener('click', () => rescale(1.4));
        document.getElementById('piano-roll-zoom-out')?.addEventListener('click', () => rescale(1 / 1.4));
        this.follow = document.getElementById('piano-roll-follow');
        // Scrolling sideways by hand turns "Follow playhead" off; scrolling up and down does not.
        // (A scroll that left the horizontal position where the roll put it is a vertical one.)
        this.leftSet = 0;
        view.addEventListener('scroll', () => {
            if (Math.abs(view.scrollLeft - this.leftSet) > 2) { this.leftSet = view.scrollLeft; if (this.follow) this.follow.checked = false; }
        }, { passive: true });
        // Turned on again, the roll goes back to the playing position at once.
        this.follow?.addEventListener('change', () => { if (this.follow.checked) this.updateProgress(this.positions || []); });
        // The chance of the selected note. The steps are those an instrument's own sequencer can keep (see device-sequencer.js).
        this.chance = document.getElementById('piano-roll-chance');
        for (const value of CHANCES) this.chance?.add(new Option(`${value} %`, String(value)));
        this.chance?.addEventListener('change', () => {
            const clip = this.clips?.find(c => c.key === this.clip.value);
            if (!this.selected || !clip?.all.includes(this.selected)) return;
            const value = Number(this.chance.value);
            if (value < 100) this.selected.chance = value; else delete this.selected.chance;
            this.commit(clip);
            this.render();
        });
        // The clip's own length in 16th steps; empty gives whole bars back.
        this.steps = document.getElementById('piano-roll-steps');
        this.steps?.addEventListener('change', () => {
            const clip = this.clips?.find(c => c.key === this.clip.value);
            if (!clip) return;
            const text = this.steps.value.trim();
            const steps = text === '' ? null : Math.round(Number(text));
            if (steps !== null && !(steps >= 1 && steps <= 128)) { this.showSteps(clip); return; }
            this.onEdit?.({ type: 'daw-set-clip-steps', trackIdx: clip.track, slot: clip.slot, steps });
        });
        this.rootSelect = document.getElementById('piano-roll-root');
        this.scaleSelect = document.getElementById('piano-roll-scale');
        if (this.rootSelect && this.scaleSelect) {
            pitches.forEach((name, i) => this.rootSelect.add(new Option(name, String(i))));
            this.scaleSelect.add(new Option('No scale (all notes)', ''));
            const groups = new Map();
            for (const scale of SCALES) {
                if (!groups.has(scale.group)) {
                    const group = document.createElement('optgroup');
                    group.label = scale.group;
                    groups.set(scale.group, group);
                    this.scaleSelect.add(group);
                }
                groups.get(scale.group).appendChild(new Option(scale.name, scale.id));
            }
            this.rootSelect.addEventListener('change', () => this.scaleChanged());
            this.scaleSelect.addEventListener('change', () => this.scaleChanged());
        }
    }

    update(state) {
        this.state = state;
        if (this.drag) return; // a state broadcast must not redraw under the user's pointer
        this.paused = !!state?.paused;
        this.positions = state?.playing === false && !state?.paused ? [] : state?.clipProgress || [];
        if (!state) return;
        // The scale's controls live in the Keyboard panel: they follow the session even while the roll is folded.
        if (this.scaleSelect && state.scaleId !== undefined && (this.scaleSelect.value !== (state.scaleId || '') || this.rootSelect.value !== String(state.scaleRoot ?? 0))) {
            this.scaleSelect.value = state.scaleId || '';
            this.rootSelect.value = String(state.scaleRoot ?? 0);
            this.scaleSelect.dispatchEvent(new Event('scale-sync'));
        }
        if (!this.section) return;
        if (!this.section.open) return;   // folded: nothing is computed or drawn until it is opened (the state is kept)
        // The roll shows the clip that plays on its track: when a song (or a press) switches the clip, it switches too.
        const [shownTrack, shownSlot] = (this.selectedClip ? `${this.selectedClip.track}:${this.selectedClip.slot}` : this.clip.value || '').split(':').map(Number);
        const active = state.tracks?.[shownTrack]?.activeSlot;
        if (Number.isInteger(shownTrack) && this.lastActive?.[shownTrack] !== undefined && this.lastActive[shownTrack] !== active && active >= 0 && active !== shownSlot
            && state.tracks[shownTrack].clips?.[active]?.notes > 0) this.selectedClip = { track: shownTrack, slot: active };
        this.lastActive = (state.tracks || []).map(t => t.activeSlot);
        if (this.selectedClip && !state.tracks?.[this.selectedClip.track]?.clips?.[this.selectedClip.slot]) this.selectedClip = null;
        const requested = this.selectedClip;
        if (requested) {
            const track = state.tracks?.[requested.track];
            const first = track?.clips?.[requested.slot]?.events?.[0];
            const channel = track?.channelAssigned ? track.channel : first?.channel;
            if (channel) this.channel.value = String(channel);
        }
        const selected = requested ? `${requested.track}:${requested.slot}` : this.clip.value;
        this.clips = [];
        state.tracks?.forEach((track, t) => track.clips?.forEach((clip, s) => {
            const notes = (clip.events || []).filter(n => n.channel === Number(this.channel.value));
            if (notes.length || (requested?.track === t && requested?.slot === s)) this.clips.push({ key: `${t}:${s}`, track: t, slot: s, label: `Track ${t + 1} · Clip ${s + 1}`, length: clip.length, steps: clip.steps ?? null, notes, all: clip.events || [] });
        }));
        this.clip.replaceChildren();
        for (const clip of this.clips) this.clip.add(new Option(clip.label, clip.key));
        if (this.clips.some(c => c.key === selected)) this.clip.value = selected;
        this.clip.disabled = !this.clips.length;
        this.render();
    }

    // The Steps field shows the clip's own length, or its length in whole bars as a hint.
    showSteps(clip) {
        if (!this.steps) return;
        this.steps.disabled = !clip;
        if (document.activeElement === this.steps) return;
        this.steps.value = clip?.steps ? String(clip.steps) : '';
        this.steps.placeholder = clip ? `${Math.round(clip.length * 4)} (bars)` : '';
    }

    selectClip(track, slot) {
        this.selectedClip = { track, slot };
        if (this.state) this.update(this.state);
    }

    render() {
        if (!this.section?.open) return;
        this.playhead = null;
        this.noteRects = [];
        const view = document.getElementById('piano-roll-view');
        const status = document.getElementById('piano-roll-status');
        // The roll is redrawn on every state message: the scroll position is kept for the same clip.
        const clipKey = this.clip.value;
        const scrolled = this.renderedKey === clipKey ? { left: view.scrollLeft, top: view.scrollTop } : { left: 0, top: view.scrollTop };
        view.replaceChildren();
        const clip = this.clips?.find(c => c.key === this.clip.value);
        const keep = this.selectedKey;
        this.selected = keep && clip ? clip.notes.find(n => n.channel === keep.channel && n.note === keep.note && n.start === keep.start) || null : null;
        status.textContent = clip ? 'Click to add, drag to move, drag the right edge to resize, double-click a note to remove it' : 'No recorded notes on this channel.';
        const position = document.getElementById('piano-roll-position');
        if (position) position.textContent = 'Stopped';
        this.showSteps(clip);
        if (!clip) return;
        // Notes past the end of a clip made shorter stay in it, unseen and silent, until it is made longer again.
        const notes = clip.notes.filter(n => Number.isFinite(n.note) && Number.isFinite(n.start) && Number.isFinite(n.dur) && n.start < clip.length);
        // Room above and below the notes (at least two octaves) so new notes can be placed.
        const pitchesInUse = notes.length ? notes.map(n => n.note) : [60];
        let low = Math.max(0, Math.min(...pitchesInUse) - 4);
        let high = Math.min(127, Math.max(...pitchesInUse) + 4);
        if (high - low < 24) {
            const extra = 24 - (high - low);
            low = Math.max(0, low - Math.ceil(extra / 2));
            high = Math.min(127, high + Math.floor(extra / 2));
        }
        const beats = Math.max(1, clip.length);
        const left = 52, row = 18, top = 26, height = top + (high - low + 1) * row;
        // At least this.zoom pixels per beat: a short clip fills the width, a long one scrolls sideways.
        const available = Math.max(480, view.clientWidth || 960);
        const width = Math.ceil(left + beats * Math.max(this.zoom, (available - left) / beats));
        const svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('tabindex', '0');
        svg.setAttribute('width', width);
        svg.setAttribute('height', height);
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
        svg.setAttribute('aria-label', `${clip.label}, MIDI channel ${this.channel.value}, ${notes.length} notes, editable`);
        const add = (tag, attrs, text) => {
            const el = document.createElementNS(NS, tag);
            for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
            if (text) el.textContent = text;
            svg.appendChild(el); return el;
        };
        const x = beat => left + beat / beats * (width - left);
        // The note names stay at the left edge while the roll scrolls: they are a second svg, sticky.
        const keys = document.createElementNS(NS, 'svg');
        keys.setAttribute('class', 'piano-roll-keys');
        keys.setAttribute('width', left);
        keys.setAttribute('height', height);
        keys.setAttribute('viewBox', `0 0 ${left} ${height}`);
        keys.setAttribute('aria-hidden', 'true');
        const addKey = (tag, attrs, text) => {
            const el = document.createElementNS(NS, tag);
            for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
            if (text) el.textContent = text;
            keys.appendChild(el); return el;
        };
        for (let pitch = high; pitch >= low; pitch--) {
            const y = top + (high - pitch) * row;
            const allowed = isAllowed(pitch, this.root, this.scale);
            // Same two shades as the piano keys: without a scale the black keys are dark; with one, the
            // notes outside it take the dark shade and the notes inside it the light one.
            const dark = this.scale ? !allowed : [1, 3, 6, 8, 10].includes(pitch % 12);
            const fill = dark ? '#131b22' : '#202b34';
            add('rect', { x: 0, y, width, height: row, fill });
            addKey('rect', { x: 0, y, width: left, height: row, fill });
            if (allowed && this.scale && (pitch - this.root) % 12 === 0) addKey('rect', { x: 0, y, width: left - 2, height: row, fill: '#a6d477', opacity: 0.25 });
            addKey('text', { x: 5, y: y + 13, fill: allowed ? '#aab9c7' : '#5b6874', 'font-size': 11 }, noteName(pitch));
        }
        addKey('rect', { x: 0, y: 0, width: left, height: top, fill: '#131b22' });
        // A beat line as often as it can be read: every beat when zoomed in, fewer when zoomed out.
        const step = Math.max(1, Math.ceil(14 / ((width - left) / beats)));
        for (let beat = 0; beat <= beats; beat += step) {
            add('line', { x1: x(beat), x2: x(beat), y1: top, y2: height, stroke: '#3a4853' });
            add('text', { x: x(beat) + 3, y: 17, fill: '#aab9c7', 'font-size': 11 }, String(beat + 1));
        }
        const geometry = { left, width, row, top, high, low, beats, height };
        for (const note of notes) {
            const rect = add('rect', { x: 0, y: 0, width: 1, height: row - 4, rx: 3, fill: '#a6d477', 'data-note': '1', style: 'cursor: grab; touch-action: none' });
            const title = document.createElementNS(NS, 'title');
            rect.appendChild(title);
            const entry = { rect, note, title };
            this.paintNote(entry, geometry);
            this.noteRects.push(entry);
            rect.addEventListener('pointerdown', e => this.beginDrag(e, entry, clip, geometry, svg));
        }
        svg.addEventListener('click', e => {
            if (e.target.dataset?.note) return;
            if (performance.now() < (this.ignoreClickUntil || 0)) return;
            this.addNote(e, clip, geometry, svg);
        });
        svg.addEventListener('keydown', e => {
            if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected && clip.notes.includes(this.selected)) {
                e.preventDefault();
                this.removeNote(clip, this.selected);
            }
        });
        this.playhead = add('line', { x1: left, x2: left, y1: 0, y2: height, stroke: '#ffb967', 'stroke-width': 2, 'pointer-events': 'none', visibility: 'hidden' });
        this.beatToX = x;
        this.beatAtX = px => (px - left) / (width - left) * beats;
        const wrap = document.createElement('div');
        wrap.className = 'piano-roll-wrap';
        wrap.append(keys, svg);
        view.appendChild(wrap);
        this.renderedKey = clipKey;
        view.scrollTop = scrolled.top;
        view.scrollLeft = this.keepBeat != null ? Math.max(0, x(this.keepBeat) - view.clientWidth / 2) : scrolled.left;
        this.keepBeat = null;
        this.leftSet = view.scrollLeft;
        this.updateProgress(this.positions || []);
    }

    get root() { return Number(this.rootSelect?.value) || 0; }
    get scale() { return scaleById(this.scaleSelect?.value); }

    // The scale is a session setting: the router refits every clip and corrects incoming notes.
    scaleChanged() {
        this.onEdit?.({ type: 'daw-set-scale', root: Number(this.rootSelect.value) || 0, scale: this.scaleSelect.value || null });
        this.render();
    }

    snapStep() {
        const grid = this.state?.quantizeGrid;
        return grid > 0 ? grid : 0.25;
    }

    // Pointer position in beats and pitch, from the svg's own coordinate system.
    pointerPosition(e, g, svg) {
        const point = svg.createSVGPoint();
        point.x = e.clientX; point.y = e.clientY;
        const p = point.matrixTransform(svg.getScreenCTM().inverse());
        return {
            beat: (p.x - g.left) / (g.width - g.left) * g.beats,
            pitch: g.high - Math.floor((p.y - g.top) / g.row),
            px: p.x,
        };
    }

    select(note) {
        this.selected = note;
        this.selectedKey = note ? { channel: note.channel, note: note.note, start: note.start } : null;
        if (this.chance) {
            this.chance.disabled = !note;
            const value = note?.chance ?? 100;
            if (![...this.chance.options].some(o => Number(o.value) === value)) this.chance.add(new Option(`${value} %`, String(value)));
            this.chance.value = String(value);
        }
    }

    paintNote({ rect, note, title }, g) {
        const wide = (g.width - g.left) / g.beats;
        rect.setAttribute('x', g.left + Math.max(0, note.start) * wide);
        rect.setAttribute('y', g.top + (g.high - note.note) * g.row + 2);
        rect.setAttribute('width', Math.max(2, note.dur * wide));
        rect.setAttribute('opacity', 0.45 + (note.velocity || 80) / 127 * 0.55);
        const chance = note.chance < 100;
        rect.setAttribute('stroke', this.selected === note ? '#ffffff' : chance ? '#ffd27a' : 'none');
        rect.setAttribute('stroke-dasharray', chance && this.selected !== note ? '3 2' : 'none');
        title.textContent = `${noteName(note.note)} · Beat ${note.start + 1} · ${note.dur} beats · Velocity ${note.velocity}${chance ? ` · Chance ${note.chance} %` : ''}`;
    }

    beginDrag(e, entry, clip, g, svg) {
        if (e.button !== 0) return;
        e.preventDefault();
        const note = entry.note;
        // Two quick presses on the same note delete it. Detected here rather than with the
        // browser's dblclick, which is lost when the roll is redrawn between the two clicks.
        const now = performance.now();
        const same = this.lastPress && this.lastPress.channel === note.channel && this.lastPress.note === note.note && this.lastPress.start === note.start;
        if (same && now - this.lastPress.time < 400) {
            this.lastPress = null;
            // The roll is redrawn under the pointer, so the click that ends this press would land on the empty
            // grid and add a note where the deleted one was.
            this.ignoreClickUntil = now + 500;
            this.removeNote(clip, note);
            return;
        }
        this.lastPress = { channel: note.channel, note: note.note, start: note.start, time: now };
        const here = this.pointerPosition(e, g, svg);
        const wide = (g.width - g.left) / g.beats;
        const edge = g.left + (note.start + note.dur) * wide;
        const mode = here.px > edge - 8 && note.dur * wide > 16 ? 'resize' : 'move';
        this.select(note);
        svg.focus({ preventScroll: true });
        entry.rect.setPointerCapture(e.pointerId);
        this.drag = { mode, entry, original: { start: note.start, dur: note.dur, note: note.note }, grab: here.beat - note.start, moved: false };
        const step = this.snapStep();
        const snap = beat => Math.round(beat / step) * step;
        const move = ev => {
            const at = this.pointerPosition(ev, g, svg);
            if (this.drag.mode === 'resize') {
                note.dur = Math.max(step, Math.min(snap(at.beat - note.start), clip.length - note.start));
            } else {
                note.start = Math.max(0, Math.min(snap(at.beat - this.drag.grab), clip.length - step));
                note.note = nearestAllowed(Math.max(0, Math.min(127, at.pitch)), this.root, this.scale);
            }
            this.drag.moved = true;
            this.paintNote(entry, g);
        };
        const finish = ev => {
            entry.rect.removeEventListener('pointermove', move);
            entry.rect.removeEventListener('pointerup', finish);
            entry.rect.removeEventListener('pointercancel', finish);
            const { moved } = this.drag;
            this.drag = null;
            if (moved) {
                this.lastPress = null;
                this.select(note);
                this.commit(clip);
                if (this.state) this.update(this.state);
            } else {
                this.paintNote(entry, g);
            }
        };
        entry.rect.addEventListener('pointermove', move);
        entry.rect.addEventListener('pointerup', finish);
        entry.rect.addEventListener('pointercancel', finish);
        this.paintNote(entry, g);
    }

    addNote(e, clip, g, svg) {
        const at = this.pointerPosition(e, g, svg);
        if (at.beat < 0 || at.beat >= clip.length || at.pitch < 0 || at.pitch > 127) return;
        if (!isAllowed(at.pitch, this.root, this.scale)) return;
        const step = this.snapStep();
        const start = Math.min(Math.floor(at.beat / step) * step, clip.length - step);
        const note = { channel: Number(this.channel.value), note: at.pitch, start, dur: Math.min(Math.max(step, 0.5), clip.length - start), velocity: 100 };
        clip.all.push(note);
        clip.notes.push(note);
        this.select(note);
        this.commit(clip);
        this.render();
    }

    removeNote(clip, note) {
        clip.all.splice(clip.all.indexOf(note), 1);
        clip.notes.splice(clip.notes.indexOf(note), 1);
        if (this.selected === note) this.select(null);
        this.commit(clip);
        this.render();
    }

    // Writes the whole clip (every channel) back to the router.
    commit(clip) {
        this.onEdit?.({
            type: 'daw-edit-clip',
            trackIdx: clip.track,
            slot: clip.slot,
            notes: clip.all.map(n => ({ note: n.note, start: n.start, dur: n.dur, velocity: n.velocity, channel: n.channel, ...(n.chance < 100 ? { chance: n.chance } : {}) })),
        });
    }

    updateProgress(positions, paused = this.paused) {
        this.positions = positions;
        this.paused = paused;
        if (!this.section?.open || !this.playhead) return;
        const clip = this.clips?.find(c => c.key === this.clip.value);
        const progress = positions.find(p => `${p.trackIdx}:${p.slot}` === clip?.key);
        const active = progress && Number.isFinite(progress.progress);
        const beat = active ? Math.max(0, Math.min(1, progress.progress)) * clip.length : 0;
        this.playingBeat = active ? beat : null;
        this.playhead.setAttribute('visibility', active ? 'visible' : 'hidden');
        if (active) {
            const px = this.beatToX(beat);
            this.playhead.setAttribute('x1', px);
            this.playhead.setAttribute('x2', px);
            // The marker runs to the middle of the view, then the clip scrolls under it, until the clip's end meets the
            // right edge; then the marker runs on to the end. (Not while the user has just scrolled or drags a note.)
            const view = document.getElementById('piano-roll-view');
            if (view && this.follow?.checked && !this.drag) {
                const target = Math.max(0, Math.min(px - view.clientWidth / 2, view.scrollWidth - view.clientWidth));
                if (Math.abs(view.scrollLeft - target) >= 1) { view.scrollLeft = target; this.leftSet = view.scrollLeft; }
            }
        }
        for (const { rect, note } of this.noteRects) {
            const sounding = active && !this.paused && beat >= note.start && beat < note.start + note.dur;
            rect.setAttribute('fill', sounding ? '#ffcf80' : '#a6d477');
            rect.setAttribute('stroke', sounding ? '#fff1d2' : this.selected === note ? '#ffffff' : note.chance < 100 ? '#ffd27a' : 'none');
        }
        const position = document.getElementById('piano-roll-position');
        if (position) position.textContent = active ? `${this.paused ? 'Paused · ' : ''}${beat.toFixed(2)} / ${clip.length} beats` : 'Stopped';
    }
}

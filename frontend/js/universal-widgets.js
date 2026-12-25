// Universal graph widgets for any synth: envelope, LFO, filter response, oscillator waveform, mixer faders and
// amount bars. A module's controls are matched by name (a map can name the role itself with "role"), so every
// device map gets the graphs its controls support without extra configuration.
//
// Values go through `io`: io.get(def) gives a control's value (sliders in their own min..max, drop-downs as the
// raw value the synth takes, toggles 0/127) or undefined when unknown; io.set(def, value) sends one.

import { attachMidiKnob } from './midi-knob.js?v=27';
import { dropdownIndex, dropdownRaw } from './synth-catalog.js?v=37';

const NS = 'http://www.w3.org/2000/svg';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clamp01 = v => clamp(v, 0, 1);

function svg(tag, attrs = {}) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
}
function html(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
}

// ---- values -------------------------------------------------------------------------------------------------

const lo = d => Number(d.min ?? 0);
const hi = d => Number(d.max ?? 127);
const isDropdown = d => Array.isArray(d.options) && d.options.length > 0;
const isToggle = d => d.type === 'toggle' && !isDropdown(d);
export const isSlider = d => !!d && !isDropdown(d) && !isToggle(d) && d.type !== 'button';
const bipolar = d => d.center != null || lo(d) < 0;
const zeroOf = d => d.center != null ? Number(d.center) : 0;

function read(io, d) {
    const v = d ? io.get(d) : undefined;
    if (v !== undefined && v !== null && Number.isFinite(Number(v))) return Number(v);
    if (!d) return 0;
    if (d.default != null) return Number(d.default);
    if (isDropdown(d)) return dropdownRaw(d, 0);
    return d.center != null ? Number(d.center) : Math.max(lo(d), Math.min(0, hi(d)));   // signed ranges start at 0
}
const fracOf = (d, v) => hi(d) > lo(d) ? clamp01((v - lo(d)) / (hi(d) - lo(d))) : 0;
const fromFrac = (d, f) => Math.round(lo(d) + clamp01(f) * (hi(d) - lo(d)));
const optionIndex = (d, raw) => clamp(dropdownIndex(d, raw), 0, d.options.length - 1);
const optionName = (d, raw) => String(d.options[optionIndex(d, raw)]);

/** A value as the synth shows it: an option name, a signed amount, or a number. */
export function formatValue(d, v) {
    if (!d) return '';
    if (isDropdown(d)) return optionName(d, v);
    if (isToggle(d)) return v > 0 ? 'On' : 'Off';
    // `displayScale`: what one step is worth in the unit shown (an EQ gain of 0.5 dB per step).
    const shown = (bipolar(d) ? v - zeroOf(d) : v) * (d.displayScale ?? 1);
    const sign = bipolar(d) && shown > 0 ? '+' : '';
    const unit = d.unit === 'semitones' ? ' st' : d.unit === 'dB' ? ' dB' : '';
    return `${sign}${d.displayScale ? shown : Math.round(shown)}${unit}`;
}
const label = d => d.label || d.name;

/** The outer frame every widget shares; remote changes arrive as `widget-sync` unless a drag is under way. */
function frame(kind, title, defs, redraw) {
    const wrap = html('div', `synth-widget nrpn-widget uw-widget uw-${kind}`);
    wrap.dataset.pairs = defs.filter(Boolean).map(d => `${d.cc ?? ''}:${d.nrpn ?? ''}`).join(' ');
    const head = html('div', 'synth-widget-head');
    const name = html('span', '', title);
    const readout = html('output', '');
    head.append(name, readout);
    if (title) wrap.appendChild(head);
    wrap.addEventListener('widget-sync', () => { if (!wrap.dataset.dragging) redraw(); });
    return { wrap, readout };
}

/** Pointer drag on `el`: start(fx, fy) once, then move(fx, fy, rawY) (0..1, y up) until release; rawY is not
 * clamped, so a drag that goes past the edge keeps counting (relative moves can reach both ends). */
function onDrag(el, wrap, { start, move, end }) {
    let id = null;
    const at = event => {
        const box = el.getBoundingClientRect();
        if (!box.width || !box.height) return null;
        const rawY = 1 - (event.clientY - box.top) / box.height;
        return [clamp01((event.clientX - box.left) / box.width), clamp01(rawY), rawY];
    };
    el.addEventListener('pointerdown', event => {
        if (event.button !== 0 || id !== null) return;
        const p = at(event);
        if (!p) return;
        event.preventDefault();
        id = event.pointerId;
        el.setPointerCapture?.(id);
        wrap.dataset.dragging = '1';
        start?.(...p);
        move?.(...p);
    });
    el.addEventListener('pointermove', event => {
        if (event.pointerId !== id) return;
        const p = at(event);
        if (p) move?.(...p);
    });
    const finish = event => {
        if (event.pointerId !== id) return;
        if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id);
        id = null;
        delete wrap.dataset.dragging;
        end?.();
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
}

/** Option buttons (few options) or a drop-down (many) for a drop-down control. */
function optionPicker(d, io, onPick, { glyphs } = {}) {
    if (d.options.length > 12) {
        const select = html('select', 'uw-select');
        select.setAttribute('aria-label', label(d));
        d.options.forEach(text => select.appendChild(html('option', '', String(text))));
        select.addEventListener('change', () => { io.set(d, dropdownRaw(d, select.selectedIndex)); onPick(); });
        return { el: select, draw: raw => { select.selectedIndex = optionIndex(d, raw); } };
    }
    const row = html('div', 'uw-chips');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', label(d));
    // Options that come in pairs, "X" and "X · flag" (the Blofeld's single-trigger envelope modes), become one
    // button per X and a switch for the flag.
    const names = d.options.map(String);
    const parts = names.map(n => n.split(' · '));
    const flags = [...new Set(parts.filter(p => p.length === 2).map(p => p[1]))];
    const bases = parts.filter(p => p.length === 1).map(p => p[0]);
    if (flags.length === 1 && bases.length * 2 === names.length && bases.every(b => names.includes(`${b} · ${flags[0]}`))) {
        const flag = flags[0];
        let current = 0;
        const choose = (base, on) => {
            const index = names.indexOf(on ? `${base} · ${flag}` : base);
            io.set(d, dropdownRaw(d, index));
            onPick();
        };
        const baseButtons = bases.map(base => {
            const button = html('button', 'uw-chip', base);
            button.type = 'button';
            button.setAttribute('aria-label', `${label(d)} ${base}`);
            button.addEventListener('click', () => choose(base, parts[current].length === 2));
            row.appendChild(button);
            return button;
        });
        const toggle = html('button', 'uw-chip uw-flag', flag);
        toggle.type = 'button';
        toggle.setAttribute('aria-label', `${label(d)}: ${flag}`);
        toggle.addEventListener('click', () => choose(parts[current][0], parts[current].length !== 2));
        row.appendChild(toggle);
        return { el: row, draw: raw => {
            current = optionIndex(d, raw);
            baseButtons.forEach((b, n) => b.setAttribute('aria-pressed', String(bases[n] === parts[current][0])));
            toggle.setAttribute('aria-pressed', String(parts[current].length === 2));
        } };
    }
    const buttons = d.options.map((text, index) => {
        const button = html('button', 'uw-chip', glyphs?.(String(text)) || shortName(String(text)));
        button.type = 'button';
        button.title = String(text);
        button.setAttribute('aria-label', `${label(d)} ${text}`);
        button.addEventListener('click', () => { io.set(d, dropdownRaw(d, index)); onPick(); });
        row.appendChild(button);
        return button;
    });
    return { el: row, draw: raw => { const i = optionIndex(d, raw); buttons.forEach((b, n) => b.setAttribute('aria-pressed', String(n === i))); } };
}
const shortName = text => text.replace(/\s*dB\b/i, '').replace(/\s+(\d)/, '$1');

// ---- planning -----------------------------------------------------------------------------------------------

const ENV_STAGE = [
    ['attackLevel', /\battack ?level\b/i], ['attack', /\b(attack|rise)\b/i], ['hold', /\bhold\b/i],
    ['decay2', /\bdecay ?2\b/i], ['decay', /\b(decay|fall)\b/i], ['sustain2', /\bsustain ?2\b/i],
    ['sustain', /\bsustain\b/i], ['release', /\brelease\b/i], ['mode', /\b(mode|trigger)\b/i],
];
const LFO_PART = [
    ['rate', /\b(rate|speed|freq(uency)?)\b/i], ['shape', /\b(shape|wave(form)?)\b/i], ['delay', /\b(delay|fade)\b/i],
    ['depth', /\b(depth|amount|amt|intensity)\b/i], ['phase', /\bphase\b/i],
];
const roleOf = (c, table) => {
    if (c.role) { const hit = table.find(([role]) => role === c.role); if (hit) return [hit[0], '']; }
    for (const [role, pattern] of table) {
        const m = (c.name || '').match(pattern);
        if (m) return [role, (c.name.slice(0, m.index)).trim().toLowerCase()];
    }
    return null;
};

/**
 * Pick the graphs a module's controls support. Returns { widgets, rest }; each widget is { kind, ... } with the
 * controls it draws, and `rest` keeps the controls no graph took (shown as bars or knobs).
 */
export function planUniversal(controls) {
    const used = new Set(), widgets = [];
    const free = () => controls.filter(c => !used.has(c));
    const take = list => list.filter(Boolean).forEach(c => used.add(c));

    // Step patterns: controls that carry packed step fields (the Blofeld's arpeggiator user steps).
    const stepControls = free().filter(c => Number.isInteger(c.step) && Array.isArray(c.stepFields));
    if (stepControls.length) {
        const count = Math.max(...stepControls.map(c => c.step));
        const steps = Array.from({ length: count }, (_, i) => ({ n: i + 1, bytes: stepControls.filter(c => c.step === i + 1).sort((a, b) => (a.stepByte ?? 0) - (b.stepByte ?? 0)) }));
        const first = stepControls[0];
        const lengthDef = Number.isInteger(first.stepLength) ? { name: 'Pattern length', sndp: first.stepLength, type: 'dropdown', min: 0, max: count - 1, options: steps.map(s => String(s.n)) } : null;
        widgets.push({ kind: 'u-steps', steps, fields: first.stepFields, lengthDef });
        take(stepControls);
    }

    // LFOs: controls whose name says LFO, grouped by the LFO's name ("LFO1 Speed", "LFO 2 Shape").
    const lfos = new Map();
    for (const c of free()) {
        const m = (c.name || '').match(/^(.*?\blfo\s*\d*)\s*(.*)$/i);
        if (!m && c.role?.startsWith('lfo-') !== true) continue;
        const key = m ? m[1].trim().toLowerCase() : 'lfo';
        const part = roleOf({ ...c, name: m ? m[2] : c.name, role: c.role?.replace(/^lfo-/, '') }, LFO_PART);
        if (!part) continue;
        if (!lfos.has(key)) lfos.set(key, { title: m ? m[1].trim() : 'LFO' });
        const lfo = lfos.get(key);
        if (!lfo[part[0]] && (part[0] !== 'shape' || isDropdown(c)) && (part[0] === 'shape' || isSlider(c))) lfo[part[0]] = c;
    }
    for (const lfo of lfos.values()) {
        if (!(lfo.rate && (lfo.shape || lfo.depth))) continue;
        widgets.push({ kind: 'u-lfo', ...lfo });
        take([lfo.rate, lfo.shape, lfo.delay, lfo.depth, lfo.phase]);
    }

    // Envelopes: stage names grouped by what comes before them ("Amp Env Attack", "Filter Env Decay2").
    const envs = new Map();
    for (const c of free()) {
        const hit = roleOf(c, ENV_STAGE);
        if (!hit) continue;
        const [stage, prefix] = hit;
        if (stage === 'mode' ? !isDropdown(c) : !isSlider(c)) continue;
        if (!envs.has(prefix)) envs.set(prefix, { title: c.name.slice(0, prefix.length).trim() || 'Envelope' });
        const env = envs.get(prefix);
        if (!env[stage]) env[stage] = c;
    }
    for (const env of envs.values()) {
        const times = ['attack', 'decay', 'release'].filter(k => env[k]).length;
        if (times + (env.sustain ? 1 : 0) < 2) continue;
        // An attack and one fall (the SEQTRAK's "Decay/Release"): nothing is held between them, as in the envelope of a sample.
        if (env.attack && env.decay && !['hold', 'sustain', 'decay2', 'sustain2', 'release', 'mode'].some(k => env[k])) {
            env.release = env.decay;
            delete env.decay;
            env.held = false;
        }
        widgets.push({ kind: 'u-env', ...env });
        take(['attack', 'attackLevel', 'hold', 'decay', 'sustain', 'decay2', 'sustain2', 'release', 'mode'].map(k => env[k]));
    }

    // Filters: a cutoff with its resonance, type, envelope amount and drive.
    for (const cutoff of free().filter(c => isSlider(c) && (c.role === 'cutoff' || (/cut-?off/i.test(c.name) && !/env|mod|amount|depth|sweep/i.test(c.name))))) {
        const prefix = cutoff.name.slice(0, cutoff.name.search(/cut-?off/i)).trim().toLowerCase();
        // With no name in front of "Cutoff", only names that say "filter" (or the bare word) belong to it, so
        // "Volume EG Type" or "Amp Env Amount" are not taken for the filter's.
        const mine = (re, bare) => free().find(c => c !== cutoff && re.test(c.name)
            && (prefix ? c.name.toLowerCase().startsWith(prefix) : /filter/i.test(c.name) || bare.test(c.name.trim())));
        const plan = {
            kind: 'u-filter', title: cutoff.name.slice(0, prefix.length).trim() || 'Filter', cutoff,
            res: free().find(c => c.role === 'resonance') || mine(/resonance|\bres\b|emphasis|\bq\b/i, /^(resonance|res|emphasis|q)$/i),
            type: free().find(c => c.role === 'filter-type') || mine(/\b(type|mode|morph)\b/i, /^(type|mode)$/i),
            env: free().find(c => c.role === 'filter-env') || mine(/env(elope)?\s*(amount|amt|depth|int)/i, /^env(elope)?\s*(amount|amt|depth)$/i),
        };
        if (plan.res && !isSlider(plan.res)) plan.res = null;
        if (plan.env && !isSlider(plan.env)) plan.env = null;
        widgets.push(plan);
        take([plan.cutoff, plan.res, plan.type, plan.env]);
    }

    // Oscillators: a wave list with something to show next to it (pulse width or pitch).
    for (const shape of free().filter(c => isDropdown(c) && (c.role === 'wave' || /\b(shape|wave(form)?)\b/i.test(c.name)))) {
        const prefix = shape.name.slice(0, shape.name.search(/\b(shape|wave)/i)).trim().toLowerCase();
        const same = (re, not) => free().find(c => re.test(c.name) && !(not && not.test(c.name)) && c.name.toLowerCase().startsWith(prefix));
        const plan = {
            kind: 'u-osc', title: shape.name.slice(0, prefix.length).trim() || 'Oscillator', shape,
            pw: same(/\bpw\b|pulse ?width/i, /pwm|mod/i), octave: same(/octave|\boct\b/i),
            semitone: same(/semi|coarse|transpose/i), detune: same(/detune|fine/i),
        };
        for (const k of ['pw', 'semitone', 'detune']) if (plan[k] && !isSlider(plan[k])) plan[k] = null;
        if (!(plan.pw || plan.octave || plan.semitone || plan.detune)) continue;
        widgets.push(plan);
        take([plan.shape, plan.pw, plan.octave, plan.semitone, plan.detune]);
    }

    // A mixer: two or more level faders.
    const levels = free().filter(c => isSlider(c) && (c.unit === 'level' || /\blevel$/i.test(c.name)));
    if (levels.length >= 2) {
        widgets.push({ kind: 'u-levels', controls: levels });
        take(levels);
    }
    return { widgets, rest: free() };
}

// ---- envelope -----------------------------------------------------------------------------------------------

/** Envelope graph: drag the corner points (time across, level up); ADS1DS2R, one-shot and loop modes are drawn.
 *  `held: false` in the plan: nothing is held between the stages, the release begins at the point of the attack. */
export function createEnvelope(plan, io) {
    const defs = ['attack', 'attackLevel', 'hold', 'decay', 'sustain', 'decay2', 'sustain2', 'release', 'mode'].map(k => plan[k]);
    const { wrap, readout } = frame('env', plan.title, defs, () => load());
    const W = 240, H = 110, top = 10, bottom = 100, left = 8;
    const graph = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'uw-plot', role: 'application', tabindex: '0',
        'aria-label': `${plan.title}: drag the points; arrow keys move the chosen one` });
    const fill = svg('polygon', { class: 'synth-adsr-fill' });
    const line = svg('polyline', { class: 'synth-adsr-line' });
    const loopArc = svg('path', { class: 'uw-loop' });
    const keyLine = svg('line', { class: 'uw-keyoff', y1: top - 6, y2: bottom });
    graph.append(fill, keyLine, line, loopArc);
    const handles = {};
    const state = {};
    let mode = { extended: !!(plan.decay2 || plan.sustain2), oneShot: false, loop: '' };
    let chosen = 'attack';

    const parseMode = () => {
        if (!plan.mode) return;
        const name = optionName(plan.mode, state.mode);
        mode = {
            extended: /s1|ds2|d2/i.test(name) || /loop all/i.test(name),
            oneShot: /one ?shot/i.test(name),
            loop: /loop all/i.test(name) ? 'all' : /loop/i.test(name) ? 'sustain' : '',
        };
    };
    // Each time stage owns a slot so the shape never folds over itself.
    const layout = () => {
        const order = ['attack', 'hold', 'decay', ...(mode.extended ? ['decay2'] : []), 'gate', 'release'].filter(k => (k === 'gate' ? plan.held !== false : plan[k]));
        const slot = (W - left - 8) / order.length;
        const level = k => plan[k] ? top + (1 - fracOf(plan[k], state[k])) * (bottom - top) : null;
        let x = left;
        const pts = [[x, bottom]], at = {};
        const peak = mode.extended && plan.attackLevel ? level('attackLevel') : top;
        const s1 = plan.sustain ? level('sustain') : (plan.decay ? bottom : top);
        const s2 = plan.sustain2 ? level('sustain2') : s1;
        for (const k of order) {
            const width = k === 'gate' ? (mode.oneShot ? slot * 0.25 : slot) : fracOf(plan[k], state[k]) * slot;
            const startX = x;
            x += width;
            const y = { attack: peak, hold: peak, decay: s1, decay2: s2, gate: mode.extended ? s2 : s1, release: bottom }[k];
            if (k === 'gate' && mode.oneShot) pts.push([x, pts.at(-1)[1]]);
            else pts.push([x, y]);
            at[k] = { x, y, startX, slotEnd: startX + slot };
        }
        return { pts, at, slot };
    };
    const draw = () => {
        parseMode();
        const { pts, at } = layout();
        line.setAttribute('points', pts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' '));
        fill.setAttribute('points', [...pts, [pts.at(-1)[0], bottom]].map(p => p.join(',')).join(' '));
        if (at.gate) { keyLine.setAttribute('x1', at.gate.x); keyLine.setAttribute('x2', at.gate.x); }
        keyLine.style.display = mode.oneShot || !at.gate ? 'none' : '';
        if (mode.loop && at.gate) {
            const from = mode.loop === 'all' ? left : (at.decay?.x ?? left);
            const to = at.gate.x;
            loopArc.setAttribute('d', `M${to},${top - 2} C${to},${top - 9} ${from},${top - 9} ${from},${top - 2}`);
            loopArc.style.display = '';
        } else loopArc.style.display = 'none';
        for (const [k, h] of Object.entries(handles)) {
            const p = at[k];
            h.style.display = p ? '' : 'none';
            if (!p) continue;
            h.setAttribute('cx', p.x); h.setAttribute('cy', p.y);
            h.classList.toggle('chosen', k === chosen);
        }
        const parts = [['A', 'attack'], ['H', 'hold'], ['D', 'decay'], ['S', 'sustain'], ...(mode.extended ? [['D2', 'decay2'], ['S2', 'sustain2']] : []), ['R', 'release']]
            .filter(([, k]) => plan[k]).map(([n, k]) => `${n} ${formatValue(plan[k], state[k])}`);
        readout.textContent = parts.join(' · ');
        modePicker?.draw(state.mode);
    };
    for (const k of ['attack', 'hold', 'decay', 'decay2', 'release']) {
        if (!plan[k]) continue;
        const h = svg('circle', { r: 6, class: 'synth-dot' });
        h.dataset.stage = k;
        handles[k] = h;
        graph.appendChild(h);
    }
    const levelOf = { attack: 'attackLevel', decay: 'sustain', decay2: 'sustain2' };
    const set = (k, value) => {
        if (!plan[k]) return;
        value = clamp(Math.round(value), lo(plan[k]), hi(plan[k]));
        if (value === state[k]) return;
        state[k] = value;
        io.set(plan[k], value);
    };
    onDrag(graph, wrap, {
        start: (fx, fy) => {
            const { at } = layout();
            // Time decides; without a held stage two points can stand over each other, so there their height counts too.
            const far = k => Math.hypot(at[k].x - fx * W, plan.held === false ? at[k].y - (1 - fy) * H : 0);
            const near = Object.keys(handles).filter(k => at[k]).sort((a, b) => far(a) - far(b))[0];
            if (near) chosen = near;
        },
        move: (fx, fy) => {
            const { at, slot } = layout();
            const p = at[chosen];
            if (!p) return;
            set(chosen, fromFrac(plan[chosen], (fx * W - p.startX) / slot));
            const lv = levelOf[chosen];
            if (plan[lv] && (chosen !== 'attack' || mode.extended)) set(lv, fromFrac(plan[lv], (fy * H - (H - bottom)) / (bottom - top)));
            draw();
        },
    });
    graph.addEventListener('keydown', event => {
        const step = event.shiftKey ? 1 : 6;
        const dx = { ArrowRight: step, ArrowLeft: -step }[event.key], dy = { ArrowUp: step, ArrowDown: -step }[event.key];
        if (event.key === 'Tab' || (!dx && !dy)) return;
        event.preventDefault();
        if (dx) set(chosen, state[chosen] + dx);
        const lv = levelOf[chosen];
        if (dy && plan[lv]) set(lv, state[lv] + dy);
        draw();
    });
    wrap.appendChild(graph);
    const modePicker = plan.mode ? optionPicker(plan.mode, io, () => { state.mode = read(io, plan.mode); draw(); }) : null;
    if (modePicker) wrap.appendChild(modePicker.el);
    const load = () => {
        for (const k of ['attack', 'attackLevel', 'hold', 'decay', 'sustain', 'decay2', 'sustain2', 'release', 'mode']) if (plan[k]) state[k] = read(io, plan[k]);
        if (!plan[chosen]) chosen = Object.keys(handles)[0];
        draw();
    };
    load();
    return wrap;
}

// ---- LFO ----------------------------------------------------------------------------------------------------

const WAVE_KINDS = [
    ['sh', /s\s*&\s*h|sample|step/i], ['random', /random|noise|rnd/i], ['square', /square|pulse|sqr/i],
    ['sawdown', /saw ?down|ramp ?down|inv.*saw/i], ['saw', /saw|ramp/i], ['triangle', /tri/i], ['sine', /sin/i], ['off', /^off$|^-$|^none$/i],
];
const waveKind = name => WAVE_KINDS.find(([, re]) => re.test(name))?.[0] || 'table';
const GLYPH = { sine: '∿', triangle: '△', square: '⊓', saw: '◿', sawdown: '◺', random: '≈', sh: '⊔⊓', off: '—' };
const noise = k => ((Math.sin(k * 127.1 + 311.7) * 43758.5453) % 1 + 1) % 1 * 2 - 1;

/** One sample (-1..1) of a named wave at a phase in cycles; `duty` is the pulse width (0..1). */
export function waveSample(kind, cycles, duty = 0.5, seed = 0) {
    const t = cycles - Math.floor(cycles);
    switch (kind) {
        case 'sine': return Math.sin(2 * Math.PI * t);
        case 'triangle': return t < 0.25 ? 4 * t : t < 0.75 ? 2 - 4 * t : 4 * t - 4;
        case 'square': return t < duty ? 1 : -1;
        case 'saw': return 1 - 2 * t;
        case 'sawdown': return 2 * t - 1;
        case 'sh': return noise(Math.floor(cycles * 2) + seed);
        case 'random': {
            const k = Math.floor(cycles * 2), f = cycles * 2 - k, s = (1 - Math.cos(Math.PI * f)) / 2;
            return noise(k + seed) * (1 - s) + noise(k + 1 + seed) * s;
        }
        case 'off': return 0;
        default: {
            // A wavetable: a steady mix of harmonics chosen by its number, so each one has its own look.
            let v = 0, total = 0;
            for (let h = 1; h <= 6; h++) {
                const a = Math.abs(noise(seed * 7 + h)) / h;
                v += a * Math.sin(2 * Math.PI * h * t + seed * h);
                total += a;
            }
            return total ? v / total : 0;
        }
    }
}

/** LFO plot: drag across to set the speed (and up/down for depth); the strip below sets the fade-in delay. */
export function createLfo(plan, io) {
    const { wrap, readout } = frame('lfo', plan.title, [plan.rate, plan.shape, plan.delay, plan.depth, plan.phase], () => load());
    const W = 240, H = 104, left = 8, right = 232, top = 8, bottom = 72, stripY = 90, midY = (top + bottom) / 2;
    const graph = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'uw-plot', role: 'application', tabindex: '0',
        'aria-label': `${plan.title}: drag across for speed${plan.depth ? ', up and down for depth' : ''}${plan.delay ? '; the strip below sets the delay' : ''}` });
    const zero = svg('line', { x1: left, y1: midY, x2: right, y2: midY, class: 'synth-cross' });
    const fade = svg('polygon', { class: 'uw-fade' });
    const curve = svg('polyline', { class: 'synth-adsr-line' });
    const dot = svg('circle', { r: 6, class: 'synth-dot' });
    graph.append(zero, fade, curve, dot);
    let track = null, marker = null;
    if (plan.delay || plan.phase) {
        track = svg('line', { x1: left, y1: stripY, x2: right, y2: stripY, class: 'nrpn-lfo-track' });
        marker = svg('circle', { r: 6, cy: stripY, class: 'synth-dot' });
        graph.append(track, marker);
    }
    wrap.appendChild(graph);
    const state = {};
    const shapeName = () => plan.shape ? optionName(plan.shape, state.shape) : 'Sine';
    const picker = plan.shape ? optionPicker(plan.shape, io, () => { state.shape = read(io, plan.shape); draw(); },
        { glyphs: name => GLYPH[waveKind(name)] }) : null;
    if (picker) wrap.appendChild(picker.el);
    const strip = plan.delay || plan.phase;
    const draw = () => {
        const speed = fracOf(plan.rate, state.rate);
        const cycles = 0.75 + speed * 7.25;
        const depth = plan.depth ? fracOf(plan.depth, state.depth) : 1;
        const delay = plan.delay ? fracOf(plan.delay, state.delay) * 0.6 : 0;
        const phase = plan.phase ? fracOf(plan.phase, state.phase) : 0;
        const kind = waveKind(shapeName());
        const amp = (bottom - top) / 2 * 0.92 * Math.max(depth, 0.04);
        const points = [];
        for (let i = 0; i <= 200; i++) {
            const u = i / 200;
            const gain = delay > 0 ? clamp01(u / delay) : 1;
            points.push(`${(left + u * (right - left)).toFixed(1)},${(midY - waveSample(kind, u * cycles + phase) * amp * gain).toFixed(1)}`);
        }
        curve.setAttribute('points', points.join(' '));
        const dx = left + delay * (right - left);
        fade.setAttribute('points', `${left},${midY} ${dx},${midY - amp} ${dx},${midY + amp}`);
        fade.style.display = delay > 0 ? '' : 'none';
        dot.setAttribute('cx', left + speed * (right - left));
        dot.setAttribute('cy', midY);   // the speed handle rides on the zero line
        if (marker) marker.setAttribute('cx', left + (plan.delay ? fracOf(plan.delay, state.delay) : phase) * (right - left));
        picker?.draw(state.shape);
        readout.textContent = [`Speed ${Math.round(state.rate)}`, plan.depth && `Depth ${formatValue(plan.depth, state.depth)}`,
            plan.delay && `Delay ${Math.round(state.delay)}`, plan.phase && `Phase ${Math.round(state.phase)}`].filter(Boolean).join(' · ');
    };
    const set = (k, value) => {
        if (!plan[k] || value === state[k]) return;
        state[k] = value;
        io.set(plan[k], value);
    };
    let onStrip = false;
    onDrag(graph, wrap, {
        start: (fx, fy) => { onStrip = !!strip && fy * H < H - (stripY - 8); },
        move: (fx, fy) => {
            const x = (fx * W - left) / (right - left);
            if (onStrip) set(plan.delay ? 'delay' : 'phase', fromFrac(plan.delay || plan.phase, x));
            else {
                set('rate', fromFrac(plan.rate, x));
                if (plan.depth) set('depth', fromFrac(plan.depth, ((fy * H - (H - bottom)) / (bottom - top))));
            }
            draw();
        },
    });
    graph.addEventListener('keydown', event => {
        const step = event.shiftKey ? 1 : 6;
        const k = { ArrowRight: ['rate', step], ArrowLeft: ['rate', -step], ArrowUp: ['depth', step], ArrowDown: ['depth', -step] }[event.key];
        if (!k || !plan[k[0]]) return;
        event.preventDefault();
        set(k[0], clamp(state[k[0]] + k[1], lo(plan[k[0]]), hi(plan[k[0]])));
        draw();
    });
    const load = () => {
        for (const k of ['rate', 'shape', 'delay', 'depth', 'phase']) if (plan[k]) state[k] = read(io, plan[k]);
        draw();
    };
    load();
    return wrap;
}

// ---- filter -------------------------------------------------------------------------------------------------

/** What a filter type name means for the curve: response kind and number of poles. */
export function filterKind(name) {
    const n = String(name || '');
    const kind = /bypass|^off$/i.test(n) ? 'flat' : /notch|band ?reject|\bbr\b/i.test(n) ? 'notch' : /comb\s*-|comb\s*minus/i.test(n) ? 'comb-'
        : /comb/i.test(n) ? 'comb+' : /band|\bbp\b|^bp/i.test(n) ? 'bp' : /high|\bhp\b|^hp/i.test(n) ? 'hp' : 'lp';
    const poles = /24|4 ?pole|ladder|ppg/i.test(n) ? 4 : /6\s*db|1 ?pole/i.test(n) ? 1 : 2;
    return { kind, poles };
}

/** Magnitude in dB of a filter at frequency ratio r = f / fc with resonance 0..1. */
export function filterResponse({ kind, poles }, r, res) {
    const q = 0.6 + res * res * 9;
    const two = (x, qq) => 1 / Math.sqrt((1 - x * x) ** 2 + (x / qq) ** 2);
    const db = v => 20 * Math.log10(Math.max(v, 1e-5));
    switch (kind) {
        case 'flat': return 0;
        case 'lp': return db(poles >= 4 ? two(r, q) * two(r, 0.7071) : poles === 1 ? 1 / Math.sqrt(1 + r * r) : two(r, q));
        case 'hp': return db(poles >= 4 ? two(1 / r, q) * two(1 / r, 0.7071) : poles === 1 ? r / Math.sqrt(1 + r * r) : two(1 / r, q));
        case 'bp': { const v = (r / q) * two(r, q); return db(poles >= 4 ? v * v * q : v * Math.sqrt(q)); }
        case 'notch': { const v = Math.abs(1 - r * r) * two(r, Math.max(q * 0.5, 0.5)); return db(poles >= 4 ? v * v : v); }
        case 'comb+': return db(0.5 + 0.5 * (1 - res * 0.9) + (0.5 + res * 3) * Math.max(0, Math.cos(2 * Math.PI * r)) ** 4) - 2;
        case 'comb-': return db(Math.abs(Math.cos(Math.PI * r)) * (1 + res) + 0.05);
        default: return 0;
    }
}

/** Filter response curve: drag for cutoff (across) and resonance (up); the diamond sets the envelope amount. */
export function createFilter(plan, io) {
    const { wrap, readout } = frame('filter', plan.title, [plan.cutoff, plan.res, plan.type, plan.env], () => load());
    const W = 240, H = 110, left = 6, right = 234, top = 8, bottom = 96;
    const graph = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'uw-plot', role: 'application', tabindex: '0',
        'aria-label': `${plan.title}: cutoff across${plan.res ? ', resonance up and down' : ''}; arrow keys work too` });
    for (let i = 1; i < 6; i++) graph.appendChild(svg('line', { x1: left + i * (right - left) / 6, y1: top, x2: left + i * (right - left) / 6, y2: bottom, class: 'synth-grid' }));
    const zeroDb = svg('line', { x1: left, x2: right, class: 'synth-cross' });
    const fill = svg('polygon', { class: 'synth-adsr-fill' });
    const curve = svg('polyline', { class: 'synth-adsr-line' });
    const envLine = svg('line', { class: 'uw-env-line' });
    const envDot = svg('path', { class: 'uw-env-dot' });
    const dot = svg('circle', { r: 6, class: 'synth-dot' });
    graph.append(zeroDb, fill, curve, envLine, envDot, dot);
    wrap.appendChild(graph);
    const state = {};
    const picker = plan.type && isDropdown(plan.type) ? optionPicker(plan.type, io, () => { state.type = read(io, plan.type); draw(); }) : null;
    if (picker) wrap.appendChild(picker.el);
    const dbTop = 24, dbBottom = -36;
    const yOf = db => top + (dbTop - clamp(db, dbBottom, dbTop)) / (dbTop - dbBottom) * (bottom - top);
    // A morphing type (a slider "LP-BP-HP") blends the neighbouring responses.
    const response = (r, res) => {
        if (!plan.type) return filterResponse({ kind: 'lp', poles: 2 }, r, res);
        if (isDropdown(plan.type)) return filterResponse(filterKind(optionName(plan.type, state.type)), r, res);
        const kinds = (plan.type.name.match(/\(([^)]+)\)/)?.[1] || 'LP-BP-HP').split(/[-/]/).map(k => filterKind(k));
        const pos = fracOf(plan.type, state.type) * (kinds.length - 1), i = Math.min(Math.floor(pos), kinds.length - 2), f = pos - i;
        return filterResponse(kinds[i], r, res) * (1 - f) + filterResponse(kinds[i + 1], r, res) * f;
    };
    const draw = () => {
        const fc = fracOf(plan.cutoff, state.cutoff);
        const res = plan.res ? fracOf(plan.res, state.res) : 0;
        const points = [];
        for (let i = 0; i <= 160; i++) {
            const u = i / 160;
            const r = 2 ** ((u - fc) * 9);   // nine octaves across the plot
            points.push([left + u * (right - left), yOf(response(r, res))]);
        }
        curve.setAttribute('points', points.map(p => p.map(n => n.toFixed(1)).join(',')).join(' '));
        fill.setAttribute('points', [...points, [right, bottom], [left, bottom]].map(p => p.map(n => n.toFixed(1)).join(',')).join(' '));
        zeroDb.setAttribute('y1', yOf(0)); zeroDb.setAttribute('y2', yOf(0));
        const cx = left + fc * (right - left);
        dot.setAttribute('cx', cx);
        dot.setAttribute('cy', clamp(yOf(response(1, res)), top + 4, bottom - 4));   // on the curve at the cutoff
        if (plan.env) {
            const amount = (state.env - (bipolar(plan.env) ? zeroOf(plan.env) : lo(plan.env))) / (hi(plan.env) - lo(plan.env));
            const ex = clamp(cx + amount * (right - left) * (bipolar(plan.env) ? 1 : 0.6), left, right);
            const ey = bottom - 6;
            envLine.setAttribute('x1', cx); envLine.setAttribute('x2', ex); envLine.setAttribute('y1', ey); envLine.setAttribute('y2', ey);
            envDot.setAttribute('d', `M${ex},${ey - 6} L${ex + 6},${ey} L${ex},${ey + 6} L${ex - 6},${ey} Z`);
        }
        envLine.style.display = envDot.style.display = plan.env ? '' : 'none';
        picker?.draw(state.type);
        readout.textContent = [`Cutoff ${formatValue(plan.cutoff, state.cutoff)}`, plan.res && `Res ${formatValue(plan.res, state.res)}`,
            plan.env && `Env ${formatValue(plan.env, state.env)}`, plan.type && !picker && `${label(plan.type)} ${Math.round(state.type)}`].filter(Boolean).join(' · ');
    };
    const set = (k, value) => {
        if (!plan[k]) return;
        value = clamp(Math.round(value), lo(plan[k]), hi(plan[k]));
        if (value === state[k]) return;
        state[k] = value;
        io.set(plan[k], value);
    };
    let grabbed = 'cutoff', fromY = 0, fromRes = 0;
    onDrag(graph, wrap, {
        start: (fx, fy, rawY) => {
            const ex = Number(envDot.getAttribute('d')?.match(/^M([\d.]+)/)?.[1]);
            grabbed = plan.env && fy * H > H - bottom && fy * H < H - bottom + 14 && Math.abs(fx * W - ex) < 14 ? 'env' : 'cutoff';
            fromY = rawY; fromRes = plan.res ? fracOf(plan.res, state.res) : 0;
        },
        move: (fx, fy, rawY) => {
            const x = (fx * W - left) / (right - left);
            if (grabbed === 'env') {
                const cx = fracOf(plan.cutoff, state.cutoff);
                const span = bipolar(plan.env) ? 1 : 0.6;
                set('env', (bipolar(plan.env) ? zeroOf(plan.env) : lo(plan.env)) + (x - cx) / span * (hi(plan.env) - lo(plan.env)));
            } else {
                set('cutoff', fromFrac(plan.cutoff, x));
                // Up and down moves the resonance from where it was: half the graph's height is the whole range, and
                // the pointer may leave the graph, so 0 and the maximum are always within reach.
                if (plan.res) set('res', fromFrac(plan.res, fromRes + (rawY - fromY) * 2));
            }
            draw();
        },
    });
    graph.addEventListener('keydown', event => {
        const step = event.shiftKey ? 1 : 8;
        const k = { ArrowRight: ['cutoff', step], ArrowLeft: ['cutoff', -step], ArrowUp: ['res', step], ArrowDown: ['res', -step] }[event.key];
        if (!k || !plan[k[0]]) return;
        event.preventDefault();
        set(k[0], state[k[0]] + k[1]);
        draw();
    });
    const load = () => {
        for (const k of ['cutoff', 'res', 'type', 'env']) if (plan[k]) state[k] = read(io, plan[k]);
        draw();
    };
    load();
    return wrap;
}

// ---- oscillator ---------------------------------------------------------------------------------------------

/** A number you drag up/down (or scroll, or use the arrow keys) instead of a knob; double-click resets. */
function stepper(d, io, onChange) {
    const box = html('div', 'uw-stepper');
    box.tabIndex = 0;
    box.setAttribute('role', 'spinbutton');
    box.setAttribute('aria-label', label(d));
    const name = html('span', 'uw-stepper-name', label(d).replace(/^(osc\s*\d\s*)/i, ''));
    const value = html('span', 'uw-stepper-value');
    box.append(name, value);
    const dropdown = isDropdown(d);
    let current = read(io, d);
    const index = () => dropdown ? optionIndex(d, current) : current;
    const span = () => dropdown ? d.options.length - 1 : hi(d) - lo(d);
    const setIndex = i => {
        const next = dropdown ? dropdownRaw(d, clamp(Math.round(i), 0, d.options.length - 1)) : clamp(Math.round(i), lo(d), hi(d));
        if (next === current) return;
        current = next;
        io.set(d, next);
        draw();
        onChange();
    };
    const draw = () => {
        value.textContent = formatValue(d, current);
        box.setAttribute('aria-valuetext', value.textContent);
    };
    let startY = 0, startIndex = 0, id = null;
    box.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        event.preventDefault();
        id = event.pointerId; startY = event.clientY; startIndex = index();
        box.setPointerCapture?.(id);
        box.classList.add('dragging');
    });
    box.addEventListener('pointermove', event => {
        if (event.pointerId !== id) return;
        const pixelsPerStep = dropdown ? 14 : Math.max(1.5, 160 / span());
        setIndex(startIndex + Math.round((startY - event.clientY) / pixelsPerStep));
    });
    const end = event => { if (event.pointerId === id) { id = null; box.classList.remove('dragging'); } };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', end);
    box.addEventListener('wheel', event => { event.preventDefault(); setIndex(index() + (event.deltaY < 0 ? 1 : -1)); }, { passive: false });
    box.addEventListener('keydown', event => {
        const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        setIndex(index() + step * (event.shiftKey && !dropdown ? 10 : 1));
    });
    box.addEventListener('dblclick', () => setIndex(dropdown ? optionIndex(d, d.default ?? dropdownRaw(d, Math.floor(d.options.length / 2))) : (d.default ?? d.center ?? lo(d))));
    draw();
    return { el: box, sync: () => { current = read(io, d); draw(); } };
}

/** Oscillator: the waveform it makes (drag across for pulse width), the wave list, and pitch steppers. */
export function createOscillator(plan, io) {
    const { wrap, readout } = frame('osc', plan.title, [plan.shape, plan.pw, plan.octave, plan.semitone, plan.detune], () => load());
    const W = 240, H = 70, left = 6, right = 234, top = 8, bottom = 62, midY = (top + bottom) / 2;
    const graph = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'uw-plot', role: 'application', tabindex: '0',
        'aria-label': `${plan.title} waveform${plan.pw ? ': drag across for pulse width' : ''}` });
    const zero = svg('line', { x1: left, y1: midY, x2: right, y2: midY, class: 'synth-cross' });
    const curve = svg('polyline', { class: 'synth-adsr-line' });
    const pwMark = svg('line', { class: 'uw-pw', y1: top, y2: bottom });
    graph.append(zero, pwMark, curve);
    const state = {};
    const nav = html('div', 'uw-wave-nav');
    const prev = html('button', 'uw-chip', '‹'), next = html('button', 'uw-chip', '›');
    const waveName = html('span', 'uw-wave-name');
    prev.type = next.type = 'button';
    prev.setAttribute('aria-label', `Previous ${label(plan.shape)}`);
    next.setAttribute('aria-label', `Next ${label(plan.shape)}`);
    const quick = html('div', 'uw-chips');
    // The plain shapes as one-click buttons, the whole list with the arrows or the drop-down.
    const plain = plan.shape.options.map((name, index) => ({ name: String(name), index })).filter(o => waveKind(o.name) !== 'table').slice(0, 6);
    const quickButtons = plain.map(o => {
        const b = html('button', 'uw-chip', GLYPH[waveKind(o.name)] || o.name);
        b.type = 'button'; b.title = o.name;
        b.setAttribute('aria-label', `${label(plan.shape)} ${o.name}`);
        b.addEventListener('click', () => pick(o.index));
        quick.appendChild(b);
        return { b, index: o.index };
    });
    const many = plan.shape.options.length > plain.length;
    const select = many ? html('select', 'uw-select') : null;
    if (select) {
        select.setAttribute('aria-label', label(plan.shape));
        plan.shape.options.forEach(text => select.appendChild(html('option', '', String(text))));
        select.addEventListener('change', () => pick(select.selectedIndex));
        nav.append(prev, select, next);
    } else nav.append(prev, waveName, next);
    const pick = index => {
        index = clamp(index, 0, plan.shape.options.length - 1);
        const raw = dropdownRaw(plan.shape, index);
        if (raw !== state.shape) { state.shape = raw; io.set(plan.shape, raw); }
        draw();
    };
    prev.addEventListener('click', () => pick(optionIndex(plan.shape, state.shape) - 1));
    next.addEventListener('click', () => pick(optionIndex(plan.shape, state.shape) + 1));
    const steppers = ['octave', 'semitone', 'detune'].filter(k => plan[k]).map(k => stepper(plan[k], io, () => draw()));
    const pitch = html('div', 'uw-steppers');
    steppers.forEach(s => pitch.appendChild(s.el));
    wrap.append(graph, quick, nav);
    if (steppers.length) wrap.appendChild(pitch);
    const duty = () => plan.pw ? 0.5 - fracOf(plan.pw, state.pw) * 0.46 : 0.5;
    const draw = () => {
        const index = optionIndex(plan.shape, state.shape);
        const name = String(plan.shape.options[index]);
        const kind = waveKind(name);
        const points = [];
        for (let i = 0; i <= 200; i++) {
            const u = i / 200;
            points.push(`${(left + u * (right - left)).toFixed(1)},${(midY - waveSample(kind, u * 2, duty(), index) * (bottom - top) / 2 * 0.9).toFixed(1)}`);
        }
        curve.setAttribute('points', points.join(' '));
        const px = left + duty() * (right - left) / 2;
        pwMark.setAttribute('x1', px); pwMark.setAttribute('x2', px);
        pwMark.style.display = plan.pw && kind === 'square' ? '' : 'none';
        waveName.textContent = name;
        if (select) select.selectedIndex = index;
        quickButtons.forEach(({ b, index: i }) => b.setAttribute('aria-pressed', String(i === index)));
        readout.textContent = [name, plan.pw && `PW ${Math.round(state.pw)}`].filter(Boolean).join(' · ');
    };
    if (plan.pw) {
        onDrag(graph, wrap, {
            move: fx => {
                const value = fromFrac(plan.pw, ((0.5 - clamp(fx * 2, 0.04, 0.5)) / 0.46));
                if (value !== state.pw) { state.pw = value; io.set(plan.pw, value); }
                draw();
            },
        });
        graph.addEventListener('keydown', event => {
            const step = { ArrowRight: -4, ArrowLeft: 4 }[event.key];
            if (!step) return;
            event.preventDefault();
            const value = clamp(state.pw + step, lo(plan.pw), hi(plan.pw));
            if (value !== state.pw) { state.pw = value; io.set(plan.pw, value); }
            draw();
        });
    }
    const load = () => {
        state.shape = read(io, plan.shape);
        if (plan.pw) state.pw = read(io, plan.pw);
        steppers.forEach(s => s.sync());
        draw();
    };
    load();
    return wrap;
}

// ---- mixer and bars -----------------------------------------------------------------------------------------

/** Vertical faders side by side (a mixer); one that goes below zero fills from its middle. `format(value)` of a control is its text. */
export function createLevels(plan, io) {
    const { wrap } = frame('levels', '', plan.controls, () => syncs.forEach(fn => fn()));
    const row = html('div', 'uw-faders');
    wrap.appendChild(row);
    const syncs = plan.controls.map(d => {
        const cell = html('div', 'uw-fader');
        const track = html('div', 'uw-fader-track');
        track.tabIndex = 0;
        track.setAttribute('role', 'slider');
        track.setAttribute('aria-label', label(d));
        track.setAttribute('aria-valuemin', String(lo(d)));
        track.setAttribute('aria-valuemax', String(hi(d)));
        if (bipolar(d)) track.classList.add('bipolar');
        const fillEl = html('div', 'uw-fader-fill');
        track.appendChild(fillEl);
        const value = html('output', 'uw-fader-value');
        cell.append(value, track, html('span', 'uw-fader-name', label(d)));
        row.appendChild(cell);
        let current = read(io, d);
        const draw = () => {
            const at = fracOf(d, current), from = bipolar(d) ? fracOf(d, zeroOf(d)) : 0;
            fillEl.style.bottom = `${Math.min(at, from) * 100}%`;
            fillEl.style.height = `${Math.abs(at - from) * 100}%`;
            value.textContent = d.format ? d.format(current) : String(Math.round(current));
            track.setAttribute('aria-valuenow', String(current));
        };
        const set = v => { v = clamp(Math.round(v), lo(d), hi(d)); if (v !== current) { current = v; io.set(d, v); } draw(); };
        onDrag(track, wrap, { move: (fx, fy) => set(fromFrac(d, fy)) });
        track.addEventListener('keydown', event => {
            const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
            if (!step) return;
            event.preventDefault();
            set(current + step * (event.shiftKey ? 1 : 6));
        });
        track.addEventListener('dblclick', () => set(d.default ?? hi(d)));
        draw();
        return () => { current = read(io, d); draw(); };
    });
    return wrap;
}

/** Knobs side by side, each with its name above and its value below; what an effect's knob is called, and whether it is there,
 *  depends on the effect (io.label, as for the bars). */
export function createKnobs(controls, io) {
    const { wrap } = frame('knobs', '', controls, () => syncs.forEach(fn => fn()));
    const row = html('div', 'uw-knob-row');
    wrap.appendChild(row);
    const syncs = controls.map(d => {
        const cell = html('label', 'uw-knob'), name = html('span', 'uw-knob-name'), value = html('output', 'midi-knob-value');
        const dial = html('span', 'midi-knob' + (bipolar(d) ? ' bipolar' : '')), input = html('input', 'midi-knob-input');
        Object.assign(input, { type: 'range', min: String(lo(d)), max: String(hi(d)), step: '1', value: String(read(io, d)) });
        dial.append(html('span', 'midi-knob-face'), input);
        cell.append(name, dial, value);
        row.appendChild(cell);
        attachMidiKnob(input, dial, value, v => io.set(d, v), { center: d.center == null ? undefined : Number(d.center), reset: d.default ?? (bipolar(d) ? zeroOf(d) : lo(d)), text: v => formatValue(d, v) });
        const title = () => {
            const named = io.label?.(d);
            name.textContent = named ?? label(d);
            input.setAttribute('aria-label', name.textContent);
            if (d.description) name.title = d.description;
            cell.hidden = named === null;
        };
        title();
        return () => { title(); input.value = String(read(io, d)); input.dispatchEvent(new Event('knob-sync')); };
    });
    return wrap;
}

/** Horizontal bars for amounts: drag along, bipolar ones fill from the centre; double-click resets. */
export function createBars(controls, io) {
    const { wrap } = frame('bars', '', controls, () => syncs.forEach(fn => fn()));
    const list = html('div', 'uw-bars');
    wrap.appendChild(list);
    const syncs = controls.map(d => {
        const row = html('div', 'uw-bar');
        // What an effect's slider controls depends on the effect: io.label knows its name now.
        // null: the effect chosen now has no such slider, so the bar is hidden.
        const named = () => io.label?.(d);
        const title = () => named() ?? label(d);
        const name = html('span', 'uw-bar-name', title());
        const track = html('div', 'uw-bar-track' + (bipolar(d) ? ' bipolar' : ''));
        track.tabIndex = 0;
        track.setAttribute('role', 'slider');
        track.setAttribute('aria-label', title());
        track.setAttribute('aria-valuemin', String(lo(d)));
        track.setAttribute('aria-valuemax', String(hi(d)));
        if (d.description) track.title = d.description;
        const fillEl = html('div', 'uw-bar-fill');
        track.appendChild(fillEl);
        const value = html('output', 'uw-bar-value');
        row.append(name, track, value);
        row.hidden = named() === null;
        list.appendChild(row);
        let current = read(io, d);
        const draw = () => {
            const f = fracOf(d, current);
            if (bipolar(d)) {
                const z = fracOf(d, zeroOf(d));
                fillEl.style.left = `${Math.min(f, z) * 100}%`;
                fillEl.style.width = `${Math.abs(f - z) * 100}%`;
            } else {
                fillEl.style.left = '0%';
                fillEl.style.width = `${f * 100}%`;
            }
            value.textContent = formatValue(d, current);
            track.setAttribute('aria-valuenow', String(current));
            track.setAttribute('aria-valuetext', value.textContent);
        };
        const set = v => { v = clamp(Math.round(v), lo(d), hi(d)); if (v !== current) { current = v; io.set(d, v); } draw(); };
        onDrag(track, wrap, { move: fx => set(fromFrac(d, fx)) });
        track.addEventListener('keydown', event => {
            const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
            if (!step) return;
            event.preventDefault();
            set(current + step * (event.shiftKey ? 1 : Math.max(1, Math.round((hi(d) - lo(d)) / 32))));
        });
        track.addEventListener('dblclick', () => set(d.default ?? (bipolar(d) ? zeroOf(d) : lo(d))));
        draw();
        return () => {
            current = read(io, d);
            name.textContent = title();
            track.setAttribute('aria-label', title());
            row.hidden = named() === null;
            draw();
        };
    });
    return wrap;
}

// ---- step pattern -------------------------------------------------------------------------------------------

const STEP_GLYPHS = { normal: '●', pause: '·', previous: '↶', first: '⇤', last: '⇥', 'first+last': '⇤⇥', chord: '≡', random: '?' };
const stepGlyph = name => STEP_GLYPHS[String(name).toLowerCase()] || String(name).slice(0, 2);
const getField = (byte, f) => (byte >> f.shift) & ((1 << f.bits) - 1);
const putField = (byte, f, v) => (byte & ~(((1 << f.bits) - 1) << f.shift)) | ((v & ((1 << f.bits) - 1)) << f.shift);

/** A step pattern editor: a row of kinds to paint, toggles (glide) and bar lanes (accent, length, timing).
 * Each step is one or more bytes with packed fields; drag across a lane to draw several steps at once. */
export function createSteps(plan, io) {
    const defs = plan.steps.flatMap(s => s.bytes);
    const { wrap, readout } = frame('steps', 'User pattern', defs, () => load());
    wrap.classList.add('uw-steps-widget');
    const count = plan.steps.length;
    const fields = plan.fields;
    const kindField = fields.find(f => f.name === 'type' && f.options);
    const toggles = fields.filter(f => f.bits === 1);
    const lanes = fields.filter(f => f !== kindField && f.bits > 1);
    const neutralBytes = [0, 1].map(b => fields.filter(f => f.byte === b).reduce((v, f) => putField(v, f, f.neutral ?? 0), 0));
    const bytes = plan.steps.map(() => [...neutralBytes]);
    let active = 0, length = count, brush = 0;
    const value = (i, f) => getField(bytes[i][f.byte], f);
    const set = (i, f, v) => {
        const def = plan.steps[i].bytes[f.byte];
        const next = putField(bytes[i][f.byte], f, clamp(v, 0, (1 << f.bits) - 1));
        if (!def || next === bytes[i][f.byte]) return;
        bytes[i][f.byte] = next;
        io.set(def, next);
    };
    const title = f => f.name.charAt(0).toUpperCase() + f.name.slice(1);
    const show = (f, v) => f.options ? f.options[v] : f.bits === 1 ? (v ? 'on' : 'off') : String(v);

    // The kinds to paint with.
    let palette = null;
    if (kindField) {
        palette = optionPicker({ name: 'Step kind', options: kindField.options }, { set: (d, v) => { brush = v; draw(); } }, () => {},
            { glyphs: name => `${stepGlyph(name)} ${name}` });
        palette.el.classList.add('uw-step-palette');
        wrap.appendChild(palette.el);
    }
    const grid = html('div', 'uw-steps');
    grid.style.setProperty('--steps', String(count));
    wrap.appendChild(grid);
    const numbers = html('div', 'uw-step-row uw-step-numbers');
    numbers.appendChild(html('span', 'uw-step-label', 'Step'));
    const numberTrack = html('div', 'uw-step-track');
    const numberCells = plan.steps.map(s => { const c = html('span', 'uw-step-cell', String(s.n)); numberTrack.appendChild(c); return c; });
    numbers.appendChild(numberTrack);
    grid.appendChild(numbers);

    const rows = [];
    const row = (f, kind) => {
        const el = html('div', `uw-step-row uw-step-${kind}`);
        el.appendChild(html('span', 'uw-step-label', kind === 'kind' ? 'Kind' : title(f)));
        const track = html('div', 'uw-step-track');
        track.tabIndex = 0;
        track.setAttribute('role', 'grid');
        track.setAttribute('aria-label', `${kind === 'kind' ? 'Step kind' : title(f)} of each step: arrows choose a step and change it`);
        const cells = plan.steps.map(() => {
            const cell = html('span', 'uw-step-cell');
            if (kind === 'lane') cell.appendChild(html('span', 'uw-step-fill'));
            track.appendChild(cell);
            return cell;
        });
        el.appendChild(track);
        grid.appendChild(el);
        const column = fx => clamp(Math.floor(fx * count), 0, count - 1);
        const levels = (1 << f.bits) - 1;
        let toggleTo = null;
        onDrag(track, wrap, {
            start: fx => { active = column(fx); toggleTo = kind === 'toggle' ? 1 - value(active, f) : null; },
            move: (fx, fy) => {
                active = column(fx);
                if (kind === 'kind') set(active, f, brush);
                else if (kind === 'toggle') set(active, f, toggleTo);
                else set(active, f, Math.round(fy * levels));
                draw();
            },
        });
        track.addEventListener('keydown', event => {
            const k = event.key;
            if (k === 'ArrowLeft' || k === 'ArrowRight') active = clamp(active + (k === 'ArrowRight' ? 1 : -1), 0, count - 1);
            else if (k === 'ArrowUp' || k === 'ArrowDown') {
                if (kind === 'toggle') set(active, f, k === 'ArrowUp' ? 1 : 0);
                else set(active, f, value(active, f) + (k === 'ArrowUp' ? 1 : -1));
            } else if ((k === ' ' || k === 'Enter') && kind !== 'lane') set(active, f, kind === 'kind' ? brush : 1 - value(active, f));
            else if (k === 'Delete' || k === 'Backspace') set(active, f, f.neutral ?? 0);
            else return;
            event.preventDefault();
            draw();
        });
        track.addEventListener('dblclick', () => { set(active, f, f.neutral ?? 0); draw(); });
        rows.push({ f, kind, cells });
    };
    if (kindField) row(kindField, 'kind');
    toggles.forEach(f => row(f, 'toggle'));
    lanes.forEach(f => row(f, 'lane'));

    const draw = () => {
        palette?.draw(brush);
        for (const { f, kind, cells } of rows) {
            const levels = (1 << f.bits) - 1, neutral = f.neutral ?? 0;
            cells.forEach((cell, i) => {
                const v = value(i, f);
                cell.classList.toggle('off', i >= length);
                cell.classList.toggle('active', i === active);
                if (kind === 'kind') { cell.textContent = stepGlyph(f.options[v]); cell.title = `Step ${i + 1}: ${f.options[v]}`; cell.classList.toggle('rest', /pause/i.test(f.options[v])); }
                else if (kind === 'toggle') { cell.textContent = v ? '⌒' : ''; cell.classList.toggle('on', !!v); cell.title = `Step ${i + 1}: ${title(f)} ${v ? 'on' : 'off'}`; }
                else {
                    const fill = cell.children[0], a = neutral / levels, b = v / levels;
                    fill.style.bottom = `${Math.min(a, b) * 100}%`;
                    fill.style.height = `${Math.max(Math.abs(b - a), 0.04) * 100}%`;
                    cell.classList.toggle('changed', v !== neutral);
                    cell.title = `Step ${i + 1}: ${title(f)} ${show(f, v)}`;
                }
            });
        }
        numberCells.forEach((cell, i) => { cell.classList.toggle('off', i >= length); cell.classList.toggle('active', i === active); });
        readout.textContent = `Step ${active + 1}: ` + fields.map(f => `${f.name === 'type' ? '' : `${f.name} `}${show(f, value(active, f))}`).join(' · ')
            + (length < count ? ` — plays ${length} of ${count}` : '');
    };
    const load = () => {
        plan.steps.forEach((s, i) => s.bytes.forEach((def, b) => {
            const v = io.get(def);
            bytes[i][b] = v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : neutralBytes[b];
        }));
        if (plan.lengthDef) {
            const raw = io.get(plan.lengthDef);
            length = Number.isFinite(Number(raw)) && raw !== undefined && raw !== null ? clamp(Number(raw) + 1, 1, count) : count;
        }
        draw();
    };
    load();
    return wrap;
}

/** The widget for a plan from planUniversal. */
export function createUniversalWidget(plan, io) {
    switch (plan.kind) {
        case 'u-env': return createEnvelope(plan, io);
        case 'u-lfo': return createLfo(plan, io);
        case 'u-filter': return createFilter(plan, io);
        case 'u-osc': return createOscillator(plan, io);
        case 'u-levels': return createLevels(plan, io);
        case 'u-steps': return createSteps(plan, io);
        default: return null;
    }
}

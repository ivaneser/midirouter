import { mapOf } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { flattenControls, getControlsForModel } from '../frontend/js/synth-catalog.js';
import { planUniversal, filterKind, filterResponse, waveSample, formatValue, createBars, createFilter, createEnvelope, createOscillator } from '../frontend/js/universal-widgets.js';
import { buildStages } from '../frontend/js/synth-stages.js';

const load = file => flattenControls(mapOf(file));
const names = plan => Object.fromEntries(Object.entries(plan).filter(([k, v]) => v?.name || (k === 'title' && v)).map(([k, v]) => [k, v.name ?? v]));
// The browser loads maps with fetch; here they come from disk.
globalThis.fetch = async url => ({ ok: true, status: 200, json: async () => mapOf(url.match(/([\w-]+)\.json/)[1]) });

// A small DOM: enough elements, attributes, classes and listeners for the widgets to be built and driven.
class El {
    constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {}; this.dataset = {}; this.style = { setProperty(k, v) { this[k] = v; } }; this.className = ''; this.textContent = ''; }
    get classList() { const el = this; return { add: c => { el.className = `${el.className} ${c}`.trim(); }, remove: c => { el.className = el.className.split(' ').filter(x => x !== c).join(' '); }, toggle: (c, on) => { const has = el.className.split(' ').includes(c); if (on ?? !has) { if (!has) el.className = `${el.className} ${c}`.trim(); } else el.className = el.className.split(' ').filter(x => x !== c).join(' '); }, contains: c => el.className.split(' ').includes(c) }; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    appendChild(c) { this.children.push(c); return c; }
    append(...cs) { cs.forEach(c => this.appendChild(c)); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    querySelector(sel) { const cls = sel.replace(/^\./, ''); const find = el => { for (const c of el.children) { if (c.className?.split?.(' ').includes(cls)) return c; const hit = find(c); if (hit) return hit; } return null; }; return find(this); }
    querySelectorAll(sel) { const cls = sel.replace(/^\./, ''); return all(this, el => el !== this && el.className?.split?.(' ').includes(cls)); }
    prepend(c) { this.children.unshift(c); }
    replaceChildren(...cs) { this.children = cs; }
    get offsetTop() { return 0; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; }
    set selectedIndex(v) { this._i = v; }
    get selectedIndex() { return this._i ?? 0; }
}
globalThis.document = { createElement: tag => new El(tag), createElementNS: (ns, tag) => new El(tag) };
const all = (el, fn, out = []) => { if (fn(el)) out.push(el); el.children.forEach(c => all(c, fn, out)); return out; };
const fakeIo = values => {
    const sent = [];
    return { sent, get: d => values[d.name], set: (d, v) => { values[d.name] = v; sent.push([d.name, v]); } };
};
const key = (el, k, shiftKey = false) => el.listeners.keydown({ key: k, shiftKey, preventDefault() {} });

test('Blofeld modules get an oscillator, mixer, filter curve, envelopes and LFOs; amounts are left for bars', async () => {
    const controls = await getControlsForModel('waldorf_blofeld');
    const stages = buildStages(controls, controls.layout);
    const module = (stage, title) => stages[stage].modules.find(m => m.title === title).groups.flatMap(g => g.controls);
    const osc1 = planUniversal(module(0, 'Oscillator 1'));
    assert.deepEqual(osc1.widgets.map(w => w.kind), ['u-osc']);
    assert.deepEqual(names(osc1.widgets[0]), { title: 'Oscillator', shape: 'Shape', pw: 'PW (Pulse Width)', octave: 'Octave', semitone: 'Semitone', detune: 'Detune' });
    assert.deepEqual(osc1.rest.map(c => c.name), ['PWM Modulation', 'FM Amount']);
    assert.equal(osc1.widgets[0].shape.options[3], 'Triangle');
    const mixer = planUniversal(module(0, 'Mixer'));
    assert.deepEqual(mixer.widgets[0].controls.map(c => c.name), ['Osc 1', 'Osc 2', 'Osc 3', 'Noise']);
    const filter = planUniversal(module(1, 'Filter 1'));
    assert.deepEqual(names(filter.widgets[0]), { title: 'Filter', cutoff: 'Cutoff', res: 'Resonance', type: 'Type', env: 'Env Amount' });
    assert.deepEqual(filter.rest.map(c => c.name), ['Drive', 'Keytrack', 'Env Velocity', 'Cutoff Mod', 'FM Amount']);
    const env = planUniversal(module(3, 'Amp envelope')).widgets[0];
    assert.deepEqual(names(env), { title: 'Amp Env', attack: 'Amp Env Attack', attackLevel: 'Amp Env Attack Level', decay: 'Amp Env Decay', sustain: 'Amp Env Sustain', decay2: 'Amp Env Decay2', sustain2: 'Amp Env Sustain2', release: 'Amp Env Release', mode: 'Amp Env Mode' });
    const lfo = planUniversal(module(4, 'LFO 1')).widgets[0];
    assert.deepEqual(names(lfo), { title: 'LFO1', rate: 'LFO1 Speed', shape: 'LFO1 Shape', delay: 'LFO1 Delay' });
    assert.equal(planUniversal(module(4, 'Matrix')).widgets.length, 0, 'the matrix is drawn by its own widget');
});

test('other synths get the graphs their controls support', () => {
    const plan = file => planUniversal(load(file)).widgets.map(w => `${w.kind}:${Object.values(names(w)).join('/')}`);
    const craft = plan('modal_craft_synth_v2');
    assert.ok(craft.includes('u-lfo:LFO 1/LFO 1 Rate/LFO 1 Depth'), craft.join('\n'));
    assert.ok(craft.includes('u-filter:Filter/Cutoff/Resonance/Filter Morph (LP-BP-HP)/Filter Env Amount'), craft.join('\n'));
    assert.equal(craft.filter(w => w.startsWith('u-env')).length, 3, 'filter, amp and mod envelopes');
    const nts = plan('korg_nts1');
    assert.ok(nts.includes('u-filter:Filter/Cutoff/Resonance/Filter Type'), nts.join('\n'));
    assert.ok(nts.includes('u-lfo:Osc LFO/Osc LFO Rate/Osc LFO Depth'), nts.join('\n'));
    assert.ok(nts.some(w => w.startsWith('u-env:') && w.includes('Attack') && w.includes('Release')));
    const freak = plan('arturia_microfreak');
    assert.ok(freak.includes('u-filter:Filter/Filter Cutoff/Filter Resonance/Filter Envelope Amount'), freak.join('\n'));
    assert.ok(freak.some(w => w.startsWith('u-env:Cycling Envelope') && w.includes('Hold')));
    assert.ok(!freak.some(w => w.startsWith('u-osc')), 'no oscillator graph without a wave list');
});

test('filter curves follow the type name; waves follow the shape name', () => {
    assert.deepEqual(filterKind('LP 24dB'), { kind: 'lp', poles: 4 });
    assert.deepEqual(filterKind('HP 12dB'), { kind: 'hp', poles: 2 });
    assert.deepEqual(filterKind('Notch 24dB').kind, 'notch');
    assert.deepEqual(filterKind('Comb-').kind, 'comb-');
    assert.deepEqual(filterKind('PPG LP'), { kind: 'lp', poles: 4 });
    const lp = filterKind('LP 24dB'), hp = filterKind('HP 24dB');
    assert.ok(filterResponse(lp, 0.1, 0) > -1 && filterResponse(lp, 8, 0) < -60, 'low pass: lows pass, highs fall 24 dB/octave');
    assert.ok(filterResponse(hp, 8, 0) > -1 && filterResponse(hp, 0.1, 0) < -60);
    assert.ok(filterResponse(lp, 1, 1) > filterResponse(lp, 1, 0) + 12, 'resonance makes a peak at the cutoff');
    assert.equal(filterResponse(filterKind('Bypass'), 3, 1), 0);
    assert.equal(waveSample('square', 0.2, 0.25), 1);
    assert.equal(waveSample('square', 0.3, 0.25), -1, 'pulse width moves the edge');
    assert.ok(Math.abs(waveSample('sine', 0.25) - 1) < 1e-9);
    assert.equal(formatValue({ min: 0, max: 127, center: 64, unit: 'semitones' }, 67), '+3 st');
    assert.equal(formatValue({ options: ["16'", "8'"], values: [52, 64] }, 64), "8'");
});

test('bars, the filter curve, envelopes and oscillators send what is dragged or keyed', () => {
    const amount = { name: 'FM Amount', min: 0, max: 127 }, pan = { name: 'Pan', min: -64, max: 63 };
    const io = fakeIo({ 'FM Amount': 10 });
    const bars = createBars([amount, pan], io);
    const tracks = all(bars, el => el.className.startsWith('uw-bar-track'));
    assert.equal(tracks[1].className, 'uw-bar-track bipolar');
    key(tracks[0], 'ArrowRight');
    assert.deepEqual(io.sent.at(-1), ['FM Amount', 14]);
    tracks[1].listeners.dblclick();
    assert.equal(io.sent.length, 1, 'pan already at its centre');
    key(tracks[1], 'ArrowLeft', true);
    assert.deepEqual(io.sent.at(-1), ['Pan', -1]);

    const cutoff = { name: 'Cutoff', min: 0, max: 127 }, res = { name: 'Resonance', min: 0, max: 127 };
    const type = { name: 'Type', type: 'dropdown', min: 0, max: 2, options: ['Bypass', 'LP 24dB', 'HP 12dB'] };
    const fio = fakeIo({ Cutoff: 60, Resonance: 0, Type: 1 });
    const filter = createFilter({ title: 'Filter', cutoff, res, type }, fio);
    const plot = all(filter, el => el.attributes.class === 'uw-plot')[0];
    key(plot, 'ArrowRight');
    key(plot, 'ArrowUp', true);
    assert.deepEqual(fio.sent, [['Cutoff', 68], ['Resonance', 1]]);
    const chips = all(filter, el => el.className === 'uw-chip');
    assert.deepEqual(chips.map(c => c.textContent), ['Bypass', 'LP24', 'HP12']);
    assert.equal(chips[1].attributes['aria-pressed'], 'true');
    chips[2].listeners.click();
    assert.deepEqual(fio.sent.at(-1), ['Type', 2]);

    const t = n => ({ name: n, min: 0, max: 127 });
    const mode = { name: 'Env Mode', type: 'dropdown', options: ['ADSR', 'ADS1DS2R', 'One Shot'], min: 0, max: 2 };
    const eio = fakeIo({ 'Env Attack': 0, 'Env Sustain': 100, 'Env Mode': 0 });
    const env = createEnvelope({ title: 'Env', attack: t('Env Attack'), decay: t('Env Decay'), sustain: t('Env Sustain'), decay2: t('Env Decay2'), sustain2: t('Env Sustain2'), release: t('Env Release'), mode }, eio);
    const handles = all(env, el => el.tagName === 'circle');
    assert.equal(handles.find(h => h.dataset.stage === 'decay2').style.display, 'none', 'ADSR mode hides the second decay');
    const eplot = all(env, el => el.attributes.class === 'uw-plot')[0];
    key(eplot, 'ArrowRight');
    assert.deepEqual(eio.sent.at(-1), ['Env Attack', 6]);
    all(env, el => el.className === 'uw-chip')[1].listeners.click();
    assert.deepEqual(eio.sent.at(-1), ['Env Mode', 1]);
    assert.equal(handles.find(h => h.dataset.stage === 'decay2').style.display, '', 'ADS1DS2R shows it');

    const shape = { name: 'Shape', type: 'dropdown', min: 0, max: 6, options: ['Off', 'Pulse', 'Saw', 'Triangle', 'Sine', 'Wavetable 1', 'Wavetable 2'] };
    const octave = { name: 'Octave', type: 'dropdown', options: ["16'", "8'", "4'"], values: [52, 64, 76], min: 0, max: 2 };
    const oio = fakeIo({ Shape: 1, Octave: 64 });
    const osc = createOscillator({ title: 'Osc', shape, octave }, oio);
    assert.deepEqual(all(osc, el => el.className === 'uw-chip' && el.title).map(c => c.title), ['Off', 'Pulse', 'Saw', 'Triangle', 'Sine'], 'plain shapes as buttons');
    all(osc, el => el.attributes['aria-label'] === 'Next Shape')[0].listeners.click();
    assert.deepEqual(oio.sent.at(-1), ['Shape', 2]);
    const step = all(osc, el => el.className === 'uw-stepper')[0];
    key(step, 'ArrowUp');
    assert.deepEqual(oio.sent.at(-1), ['Octave', 76], 'octave steps through its values');
});

test('paired options ("X" and "X · flag") become one button per X and a switch for the flag', () => {
    const modes = ['ADSR', 'ADS1DS2R', 'One Shot'];
    const mode = { name: 'Mode', type: 'dropdown', options: [...modes, ...modes.map(m => `${m} · single trigger`)], values: [0, 1, 2, 32, 33, 34], min: 0, max: 5 };
    const t = n => ({ name: n, min: 0, max: 127 });
    const io = fakeIo({ Mode: 1 });
    const env = createEnvelope({ title: 'Env', attack: t('A'), decay: t('D'), sustain: t('S'), release: t('R'), mode }, io);
    const chips = all(env, el => /^uw-chip( |$)/.test(el.className));
    assert.deepEqual(chips.map(c => c.textContent), [...modes, 'single trigger']);
    chips.at(-1).listeners.click();
    assert.deepEqual(io.sent.at(-1), ['Mode', 33], 'ADS1DS2R with single trigger');
    chips[2].listeners.click();
    assert.deepEqual(io.sent.at(-1), ['Mode', 34], 'the flag stays on when the mode changes');
    assert.equal(chips.at(-1).attributes['aria-pressed'], 'true');
});

test('a 16-slot matrix shows one amount bar per slot, filling from the centre', async () => {
    const { planNrpnWidgets, createNrpnWidget } = await import('../frontend/js/nrpn-widgets.js');
    const controls = await getControlsForModel('waldorf_blofeld');
    const plan = planNrpnWidgets(controls.filter(c => c.section === 'matrix'), null, []).widgets.find(w => w.kind === 'matrix');
    const values = { 'Mod 1 Amount': 69 };
    const io = { get: d => values[d.name], set: (d, v) => { values[d.name] = v; io.sent.push([d.name, v]); }, sent: [], knob: () => { throw new Error('no knobs'); }, onChange() {} };
    const widget = createNrpnWidget(plan, io);
    const tracks = all(widget, el => el.className === 'nrpn-matrix-bar-track');
    assert.equal(tracks.length, 16);
    assert.equal(all(widget, el => el.className === 'nrpn-matrix-bar-value')[0].textContent, '+5');
    key(tracks[1], 'ArrowLeft');
    assert.deepEqual(io.sent.at(-1), ['Mod 2 Amount', 60], 'from the centre (64) down by 4');
});

test('the Blofeld arpeggiator steps become a step editor that packs each field into its byte', async () => {
    const { createUniversalWidget } = await import('../frontend/js/universal-widgets.js');
    const controls = await getControlsForModel('waldorf_blofeld');
    const stages = buildStages(controls, controls.layout);
    const arp = stages.find(s => s.title === 'Arpeggiator');
    assert.deepEqual(arp.modules.map(m => m.title), ['Arpeggiator', 'Steps']);
    assert.deepEqual(arp.modules[0].groups.map(g => g.label), ['Play', 'Notes', 'Live (CC)']);
    const plan = planUniversal(arp.modules[1].groups.flatMap(g => g.controls));
    assert.equal(plan.rest.length, 0);
    const steps = plan.widgets[0];
    assert.equal(steps.kind, 'u-steps');
    assert.equal(steps.steps.length, 16);
    assert.deepEqual(steps.steps[2].bytes.map(c => c.sndp), [329, 345]);
    // Step 1 is "Chord" with glide and accent *2; step 3's second byte keeps its spare bit 3 when its timing changes.
    const values = { 'Arp Step 1': (6 << 4) | 8 | 5, 'Arp Step 3 Timing': 76, 'Pattern length': 3 };
    const io = fakeIo(values);
    const widget = createUniversalWidget(steps, io);
    const tracks = all(widget, el => el.className === 'uw-step-track');
    const [, kinds, glide, accent, , timing] = tracks;   // the first row is the step numbers
    const cells = track => track.children;
    assert.equal(cells(kinds)[0].textContent, '≡');
    assert.equal(cells(glide)[0].textContent, '⌒');
    assert.equal(cells(kinds)[4].className.includes('off'), true, 'steps after the pattern length are dimmed');
    // Paint "Pause" on step 2, then move to step 3 and nudge its timing later.
    all(widget, el => el.attributes['aria-label'] === 'Step kind Pause')[0].listeners.click();
    kinds.listeners.pointerdown({ button: 0, pointerId: 1, clientX: 9, clientY: 50, preventDefault() {} });
    assert.deepEqual(io.sent.at(-1), ['Arp Step 2', (1 << 4) | 4], 'pause, neutral accent');
    key(timing, 'ArrowRight');
    key(timing, 'ArrowUp');
    assert.deepEqual(io.sent.at(-1), ['Arp Step 3 Timing', 77], 'timing +1, length and bit 3 kept');
    key(glide, ' ');
    assert.deepEqual(io.sent.at(-1), ['Arp Step 3', 8 | 4], 'glide on');
    key(accent, 'ArrowDown');
    assert.deepEqual(io.sent.at(-1), ['Arp Step 3', 8 | 3]);
});

test('without a held stage the release begins at the point of the attack and moves with it', () => {
    const t = name => ({ name, min: 0, max: 127 }), io = fakeIo({ A: 0, R: 0 });
    const env = createEnvelope({ title: 'Envelope', attack: t('A'), release: t('R'), held: false }, io);
    const plot = all(env, el => el.attributes.class === 'uw-plot')[0];
    const x = stage => Number(all(env, el => el.dataset?.stage === stage)[0].attributes.cx);
    assert.equal(x('release'), x('attack'));
    const box = plot.getBoundingClientRect(), press = (px, py) => { const at = { button: 0, pointerId: 1, clientX: box.left + px / 240 * box.width, clientY: box.top + py / 110 * box.height, preventDefault() {} }; plot.listeners.pointerdown(at); plot.listeners.pointerup(at); };
    press(20, 98);   // both stand at the left edge: the lower one is the release
    assert.equal(io.sent.at(-1)[0], 'R');
    const length = x('release') - x('attack');
    press(40, 12);
    assert.equal(io.sent.at(-1)[0], 'A');
    assert.ok(x('attack') > 30 && Math.abs(x('release') - x('attack') - length) < 0.01, 'the release keeps its length');
});

test('filter resonance follows the pointer past the edge of the graph, so the maximum is reachable', () => {
    const cutoff = { name: 'Cutoff', min: 0, max: 127 }, res = { name: 'Resonance', min: 0, max: 127 };
    const io = fakeIo({ Cutoff: 64, Resonance: 64 });
    const filter = createFilter({ title: 'Filter', cutoff, res }, io);
    const plot = all(filter, el => el.attributes.class === 'uw-plot')[0];
    plot.listeners.pointerdown({ button: 0, pointerId: 7, clientX: 50, clientY: 20, preventDefault() {} });
    plot.listeners.pointermove({ pointerId: 7, clientX: 50, clientY: 0 });
    assert.equal(io.sent.filter(([n]) => n === 'Resonance').at(-1)[1], 115, 'up a fifth of the height moves 40% of the range: 64 + 51');
    plot.listeners.pointermove({ pointerId: 7, clientX: 50, clientY: -60 });
    assert.equal(io.sent.filter(([n]) => n === 'Resonance').at(-1)[1], 127, 'past the top edge');
    plot.listeners.pointermove({ pointerId: 7, clientX: 50, clientY: 140 });
    assert.equal(io.sent.filter(([n]) => n === 'Resonance').at(-1)[1], 0);
});

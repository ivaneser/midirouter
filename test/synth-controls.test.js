/**
 * Focused tests for synth-map loading, safe control rendering, and MIDI CC send
 * behavior through DeviceManager's real card interaction path.
 *  1. getControlsForModel(model) fetches /device_maps/<file>.json and returns
 *     controls after checking response.ok (tests stub global fetch using Node
 *     fs to load the actual JSON map files).
 *  2. renderControlDefinition(controlDef) produces safe DOM instructions from
 *     each control definition (slider / dropdown / toggle).
 *  3. buildMidiCcBytes(model, cc, value) emits [0xB0, cc, value] only on user
 *     interaction — never auto-emitted at render time.
 *  4. Integration: DeviceManager.render() lists every connected MIDI port in a
 *     single flat `#device-list` without sending any MIDI.
 *
 * These run BEFORE implementation -> expected to FAIL red at first.
 */

import { DEVICES, catalog } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceManager } from '../frontend/js/device-manager.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CATALOG_PATH = '../frontend/js/synth-catalog.js';

let getControlsForModel, renderControlDefinition, buildMidiCcBytes;

// Stub global fetch so the ESM module's browser path works in Node tests.
// Each call resolves with an object shaped like a real Response.ok + json().
function stubFetch() {
    const mapFiles = {
        'modal_craft_synth_v2.json': readFileSync(
            join(DEVICES, 'modal_craft_synth_v2.json'), 'utf-8'
        ),
        'korg_nts1.json': readFileSync(
            join(DEVICES, 'korg_nts1.json'), 'utf-8'
        ),
        'arturia_microfreak.json': readFileSync(join(DEVICES, 'arturia_microfreak.json'), 'utf-8'),
        'waldorf_blofeld.json': readFileSync(join(DEVICES, 'waldorf_blofeld.json'), 'utf-8'),
        'yamaha_seqtrak.json': readFileSync(join(DEVICES, 'yamaha_seqtrak.json'), 'utf-8'),
    };

    globalThis.fetch = async (url) => {
        const file = url.split('/').pop(); // /device_maps/<file>.json -> <file>
        if (!mapFiles[file]) {
            return { ok: false, status: 404 };
        }
        return {
            ok: true,
            status: 200,
            json: async () => JSON.parse(mapFiles[file]),
        };
    };
}

// description/zones are LLM-facing metadata and do not affect the UI.
const core = ({ description, zones, ...rest }) => rest;

test.before(async () => {
    stubFetch();
    const mod = await import(new URL(CATALOG_PATH, import.meta.url).href);
    getControlsForModel = mod.getControlsForModel;
    renderControlDefinition = mod.renderControlDefinition;
    buildMidiCcBytes = mod.buildMidiCcBytes;
});

// ---------------------------------------------------------------------------
// 1. Map loading — getControlsForModel(model) fetches the exact map URL
// ---------------------------------------------------------------------------

test('getControlsForModel("modal_craft_synth_v2") returns 39 controls after fetching /device_maps/modal_craft_synth_v2.json', async () => {
    const controls = await getControlsForModel('modal_craft_synth_v2');
    assert.ok(Array.isArray(controls), 'returns an array of controls');
    assert.equal(controls.length, 39, 'matches map count exactly');
    // First control from the JSON must be intact.
    assert.deepEqual(core(controls[0]), {
        cc: 1, name: 'Modulation', min: 0, max: 127, type: 'slider', unit: '%', category: 'mod'
    });
});

test('getControlsForModel("korg_nts1") returns 29 controls after fetching /device_maps/korg_nts1.json (fixed count)', async () => {
    const controls = await getControlsForModel('korg_nts1');
    assert.ok(Array.isArray(controls), 'returns an array of controls');
    assert.equal(controls.length, 29, 'matches actual map count (29 sliders+dropdowns)');
    // First control from the JSON must be intact.
    assert.deepEqual(core(controls[0]), {
        cc: 14, name: 'Volume EG Type', min: 0, max: 4, type: 'dropdown',
        options: ['ADSR', 'AHR', 'AR', 'AR loop', 'Open'], values: [0, 38, 90, 64, 115], category: 'osc'
    });
});

test('getControlsForModel returns a fresh copy each call (no shared mutation)', async () => {
    const a = await getControlsForModel('modal_craft_synth_v2');
    const b = await getControlsForModel('modal_craft_synth_v2');
    a.push({ cc: 999 }); // mutate
    assert.equal(b.length, 39, 'second call is not affected by mutating the first');
});

test('MicroFreak loads its documented 21 CC controls with corrected parameter types', async () => {
    const controls = await getControlsForModel('arturia_microfreak');
    assert.equal(controls.length, 21);
    assert.equal(new Set(controls.map(control => control.cc)).size, 21);
    assert.equal(controls.find(control => control.cc === 2).type, 'slider');
    assert.equal(controls.find(control => control.cc === 9).type, 'slider');
    assert.equal(controls.find(control => control.cc === 93).name, 'LFO Rate (free)');
    assert.equal(controls.find(control => control.cc === 94).name, 'LFO Rate (sync)');
    assert.equal(controls.find(control => control.cc === 64).type, 'toggle');
});

test('getControlsForModel returns undefined for an unknown model (no crash)', async () => {
    const result = await getControlsForModel('nonexistent-model');
    assert.equal(result, undefined);
});

test('getControlsForModel handles fetch errors gracefully (non-ok response)', async () => {
    // Temporarily break fetch to simulate a 404.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    try {
        const controls = await getControlsForModel('modal_craft_synth_v2');
        assert.ok(Array.isArray(controls), 'returns empty array on fetch error');
        assert.equal(controls.length, 0, 'empty array on non-ok response');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

// ---------------------------------------------------------------------------
// 2. renderControlDefinition — produces safe DOM instructions per definition
// ---------------------------------------------------------------------------

test('slider definition renders as range input instruction with min=0 max=127', () => {
    const def = { cc: 7, name: 'Volume', min: 0, max: 127, type: 'slider', unit: '%', category: 'amp' };
    const instr = renderControlDefinition(def);
    assert.equal(instr.tag, 'input');
    assert.equal(instr.attrs.type, 'range');
    assert.equal(instr.attrs.min, '0');
    assert.equal(instr.attrs.max, '127');
    assert.ok(instr.attrs['data-cc'] !== undefined, 'carries data-cc attribute');
});

test('dropdown definition renders as select instruction with option labels', () => {
    const def = {
        cc: 14, name: 'Volume EG Type', min: 0, max: 5, type: 'dropdown',
        options: ['ADSR', 'AHR', 'AR', 'AR loop', 'Open'], category: 'osc'
    };
    const instr = renderControlDefinition(def);
    assert.equal(instr.tag, 'select');
    assert.ok(Array.isArray(instr.options), 'provides option labels array');
    assert.deepEqual(instr.options, ['ADSR', 'AHR', 'AR', 'AR loop', 'Open']);
});

test('toggle definition renders as checkbox instruction with on-threshold', () => {
    const def = {
        cc: 64, name: 'Hold 1 (Sustain)', min: 0, max: 127, type: 'toggle',
        on_threshold: 64, category: 'keyboard'
    };
    const instr = renderControlDefinition(def);
    assert.equal(instr.tag, 'input');
    assert.equal(instr.attrs.type, 'checkbox');
    assert.ok(instr.attrs['data-cc'] !== undefined, 'carries data-cc attribute');
});

test('renderControlDefinition is safe against malicious definition names (textContent)', () => {
    const def = { cc: 1, name: '<script>alert(1)</script>', type: 'slider', min: 0, max: 127 };
    const instr = renderControlDefinition(def);
    assert.equal(instr.tag, 'input');
    // The label instruction must use textContent-safe structure (no raw HTML).
    assert.ok(instr.label.useTextContent !== false, 'label must be textContent-safe');
});

// ---------------------------------------------------------------------------
// 3. buildMidiCcBytes — emits exactly [0xB0, cc, value], never at render time
// ---------------------------------------------------------------------------

test('buildMidiCcBytes returns [0xB0, cc, value] for a slider adjustment', () => {
    assert.deepEqual(buildMidiCcBytes('modal_craft_synth_v2', 7, 64), [0xB0, 7, 64]);
});

test('buildMidiCcBytes returns [0xB0, cc, value] for a toggle activation', () => {
    assert.deepEqual(buildMidiCcBytes('korg_nts1', 64, 127), [0xB0, 64, 127]);
});

test('buildMidiCcBytes never mutates or returns the same array reference', () => {
    const a = buildMidiCcBytes('modal_craft_synth_v2', 7, 50);
    const b = buildMidiCcBytes('modal_craft_synth_v2', 7, 50);
    a[2] = 999;
    assert.equal(b[2], 50, 'returned arrays are independent copies');
});

test('buildMidiCcBytes clamps value to 0..127 range for MIDI safety', () => {
    const over = buildMidiCcBytes('modal_craft_synth_v2', 7, 200);
    assert.deepEqual(over, [0xB0, 7, 127], 'clamps above 127 to 127');
    const under = buildMidiCcBytes('modal_craft_synth_v2', 7, -5);
    assert.deepEqual(under, [0xB0, 7, 0], 'clamps below 0 to 0');
});

// ---------------------------------------------------------------------------
// 4. Interaction-only MIDI (integration-style): no send on render, right payload
// ---------------------------------------------------------------------------

test('renderControlDefinition does not return anything that looks like a MIDI message', () => {
    // Rendering must never emit [0xB0, cc, value]-shaped arrays.
    for (const def of [
        { cc: 7, name: 'Volume', type: 'slider', min: 0, max: 127 },
        { cc: 14, name: 'Volume EG Type', type: 'dropdown', options: ['A', 'B'] },
        { cc: 64, name: 'Hold', type: 'toggle', on_threshold: 64 },
    ]) {
        const instr = renderControlDefinition(def);
        assert.ok(
            !Array.isArray(instr),
            `renderControlDefinition for ${def.type} must return an instruction object, not a MIDI array`
        );
        assert.equal(
            Array.isArray(instr.bytes) ? instr.bytes[0] : undefined,
            undefined,
            'instruction must never carry a bytes property (MIDI is only sent on user change events)'
        );
    }
});

test('buildMidiCcBytes for a dropdown uses its option index as the value', () => {
    // Dropdown value = option index per the map contract.
    assert.deepEqual(
        buildMidiCcBytes('korg_nts1', 14, 2),
        [0xB0, 14, 2],
        'dropdown value is its option index'
    );
});

test('bipolar controls start at zero and translate signed values to MIDI CC bytes', () => {
    const definition = { cc: 11, name: 'Panpot', type: 'slider', min: -64, max: 63, center: 0 };
    assert.equal(renderControlDefinition(definition).attrs.value, '0');
    assert.equal(renderControlDefinition({ ...definition, center: undefined }).attrs.value, '0');
    assert.equal(renderControlDefinition({ ...definition, default: 12 }).attrs.value, '12');
    assert.deepEqual(buildMidiCcBytes('modal_craft_synth_v2', 11, -64, definition), [0xB0, 11, 0]);
    assert.deepEqual(buildMidiCcBytes('modal_craft_synth_v2', 11, 0, definition), [0xB0, 11, 64]);
    assert.deepEqual(buildMidiCcBytes('modal_craft_synth_v2', 11, 63, definition), [0xB0, 11, 127]);
});

test('getControlsForModel does not send MIDI during fetch/render (integration)', async () => {
    // Verify that simply awaiting getControlsForModel and rendering definitions
    // never emits any [0xB0, cc, value]-shaped MIDI message.
    const controls = await getControlsForModel('modal_craft_synth_v2');

    for (const def of controls) {
        const instr = renderControlDefinition(def);
        // Instructions are pure DOM descriptions — no bytes property.
        assert.equal(instr.bytes, undefined, `no MIDI bytes on ${def.type} control`);
    }

    // Simulate a user interaction that DOES send MIDI via buildMidiCcBytes.
    const mockCard = { id: 'test-card-1' };
    let sentTarget = null;
    let sentPayload = null;

    // Mock the card's sendMidi (the way controller-ui calls it).
    const mockSendMidi = function (target, bytes) {
        sentTarget = target;
        sentPayload = bytes;
    };

    // Simulate user sliding a slider to value 42.
    const sliderDef = controls.find(c => c.cc === 1 && c.type === 'slider');
    assert.ok(sliderDef, 'found the Modulation slider');
    const bytes = buildMidiCcBytes('modal_craft_synth_v2', sliderDef.cc, 42);
    mockSendMidi.call(mockCard, mockCard.id, bytes);

    assert.deepEqual(sentPayload, [0xB0, 1, 42], 'sends correct [0xB0, cc, value] payload');
    assert.equal(sentTarget, 'test-card-1', 'sends to the correct card output id');
});

class TestElement {
    constructor(tagName) {
        this.tagName = tagName;
        this.children = [];
        this.dataset = {};
        this.style = { setProperty() {} };
        this.attributes = {};
        this.listeners = {};
        this.parentNode = null;
        this.textContent = '';
        this.className = '';
        this.type = '';
        this.value = '';
        this.selectedIndex = 0;
    }

    set innerHTML(value) {
        if (value === '') this.replaceChildren();
    }

    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }

    prepend(child) {
        child.parentNode = this;
        this.children.unshift(child);
    }

    append(...children) { for (const child of children) this.appendChild(child); }

    get classList() {
        const names = () => this.className.split(/\s+/).filter(Boolean);
        return {
            add: (...add) => { this.className = [...new Set([...names(), ...add])].join(' '); },
            remove: (...gone) => { this.className = names().filter(name => !gone.includes(name)).join(' '); },
            toggle: (name, on) => { const has = names().includes(name); if (on ?? !has) { if (!has) this.className = [...names(), name].join(' '); } else this.className = names().filter(n => n !== name).join(' '); },
            contains: name => names().includes(name),
        };
    }

    replaceChildren(...children) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        for (const child of children) this.appendChild(child);
    }

    addEventListener(name, callback) {
        this.listeners[name] = callback;
    }

    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }

    async click() {
        return this.listeners.click?.();
    }

    insertBefore(child, before) {
        child.parentNode = this;
        const at = this.children.indexOf(before);
        if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
        return child;
    }

    remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
    }

    contains(target) {
        return this === target || this.children.some(child => child.contains(target));
    }

    querySelector(selector) {
        const className = selector.startsWith('.') ? selector.slice(1) : '';
        for (const child of this.children) {
            if (child.className.split(/\s+/).includes(className)) return child;
            const nested = child.querySelector(selector);
            if (nested) return nested;
        }
        return null;
    }

    // Supports ".class" and "[data-name]" selectors.
    querySelectorAll(selector) {
        const className = selector.startsWith('.') ? selector.slice(1) : null;
        const dataName = selector.match(/^\[data-([a-z-]+)\]$/)?.[1];
        const matches = [];
        const walk = element => {
            for (const child of element.children) {
                if (className ? child.className.split(/\s+/).includes(className) : dataName && child.dataset[dataName.replace(/-./g, c => c[1].toUpperCase())] !== undefined) matches.push(child);
                walk(child);
            }
        };
        walk(this);
        return matches;
    }

    dispatchEvent(event) {
        this.listeners[event.type]?.(event);
        return true;
    }
}

function findAll(element, predicate, result = []) {
    if (predicate(element)) result.push(element);
    for (const child of element.children) findAll(child, predicate, result);
    return result;
}

test('DeviceManager lists devices flat; clicking a name expands its controls and sends CC', async () => {
    const previous = {
        document: globalThis.document,
        window: globalThis.window,
        WebSocket: globalThis.WebSocket,
    };
    const deviceList = new TestElement('div');
    const elements = { 'device-list': deviceList };
    const sent = [];
    globalThis.document = {
        getElementById: id => elements[id] || null,
        createElement: tag => new TestElement(tag),
        createElementNS: (ns, tag) => new TestElement(tag),
        querySelectorAll: selector => findAll(deviceList, el => el.className === selector.slice(1)),
    };
    globalThis.WebSocket = { OPEN: 1 };
    globalThis.window = {
        app: { ws: { readyState: 1, send: value => sent.push(JSON.parse(value)) } },
    };

    try {
        const manager = new DeviceManager();
        manager.setDeviceConfigs(catalog.devices());
        manager.updatePorts(
            [{ id: 'launchkey-in', name: 'Launchkey Mini MK3' }, { id: 'craft-input-2', name: 'Craft Synth' }],
            [
                { id: 'launchkey-out', name: 'Launchkey Mini MK3' },
                { id: 'craft-output-9', name: 'Craft Synth' },
                { id: 'nts-output-4', name: 'NTS-1 digital kit' },
                { id: 'microfreak-output', name: 'Arturia MicroFreak' },
            ],
        );
        assert.equal(sent.length, 0, 'rendering the device list must never transmit MIDI');
        // Flat deduped list: 3 devices, each with a clickable name button.
        assert.equal(deviceList.children.length, 5);
        assert.equal(deviceList.children[4].children[0].textContent, 'Not connected (3)');
        assert.deepEqual(findAll(deviceList.children[4], el => el.className === 'device-config-button').slice(0, 2).map(b => b.textContent), ['Export', 'Remove']);
        const craftItem = deviceList.children.find(el => el.children[0]?.textContent === 'Craft Synth');
        const craftName = craftItem.children[0];
        assert.equal(craftName.className, 'device-item-name');

        // Expand the Craft Synth panel (loads controls from the map file).
        await craftName.click();
        const panel = craftItem.querySelector('.synth-controls');
        assert.ok(panel, 'clicking the device name must open its control panel');
        assert.equal(sent.length, 0, 'loading controls must not transmit MIDI');
        const slider = findAll(panel, el => el.type === 'range' && el.dataset.cc === '1')[0];
        assert.ok(slider, 'the panel must contain at least one slider control');
        slider.value = '42';
        slider.listeners.input();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].type, 'midi-send');
        assert.equal(sent[0].target, 'craft-output-9');
        assert.deepEqual(sent[0].data.bytes, [0xB0, 1, 42]);

        // The filter envelope amount is drawn on the filter curve; the amp envelope amount stays a signed knob.
        assert.ok(findAll(panel, el => el.className === 'synth-widget nrpn-widget uw-widget uw-filter').length >= 1, 'filter response graph');
        const pan = findAll(panel, el => el.type === 'range' && el.dataset.cc === '51')[0];
        assert.equal(pan.value, '0', 'signed knob starts at neutral without transmitting');
        assert.equal(sent.length, 1);
        pan.listeners.input();
        assert.deepEqual(sent[1].data.bytes, [0xB0, 51, 63], 'displayed zero sends the MIDI midpoint');

        // Collapsing removes the panel again.
        await craftName.click();
        assert.equal(craftItem.querySelector('.synth-controls'), null, 'second click must collapse the panel');
        await craftName.click();
        const reopened = findAll(craftItem.querySelector('.synth-controls'), el => el.type === 'range' && el.dataset.cc === '1')[0];
        assert.equal(reopened.value, '42', 'a re-opened panel keeps the values already sent');
        await craftName.click();

        const microItem = deviceList.children.find(el => el.children[0]?.textContent === 'Arturia MicroFreak');
        const beforeOpen = sent.length;
        await microItem.children[0].click();
        const microPanel = microItem.querySelector('.synth-controls');
        assert.ok(microPanel);
        assert.equal(sent.length, beforeOpen, 'opening MicroFreak must not modify the synth');
        // The filter (cutoff, resonance, envelope amount) and both envelopes (the cycling one with its hold) are graphs; the rest stay knobs.
        assert.equal(findAll(microPanel, el => el.className === 'midi-knob').length, 11);
        assert.equal(findAll(microPanel, el => el.type === 'range' && el.dataset.cc === '23').length, 0);
        const pad = findAll(microPanel, el => el.attributes?.class === 'uw-plot' && /^Filter/.test(el.attributes['aria-label']))[0];
        assert.ok(pad, 'filter section must render the filter response graph');
        assert.equal(findAll(microPanel, el => /uw-env$/.test(el.className || '')).length, 2, 'envelope + cycling envelope graphs');
        pad.listeners.keydown({ key: 'ArrowRight', shiftKey: false, preventDefault() {} });
        assert.equal(sent.at(-1).target, 'microfreak-output');
        assert.deepEqual(sent.at(-1).data.bytes, [0xB0, 23, 8]);
        pad.listeners.keydown({ key: 'ArrowUp', shiftKey: true, preventDefault() {} });
        assert.deepEqual(sent.at(-1).data.bytes, [0xB0, 83, 1]);
        assert.equal(findAll(microPanel, el => el.type === 'range' && el.dataset.cc === '26').length, 0, 'the filter envelope amount is on the graph');
        const knob = findAll(microPanel, el => el.type === 'range' && el.dataset.cc)[0];
        knob.value = '96';
        knob.listeners.input();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB0, Number(knob.dataset.cc), 96]);
        const hold = findAll(microPanel, el => el.type === 'checkbox')[0];
        hold.checked = true;
        hold.listeners.change();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB0, 64, 127]);

        const channelSelect = microItem.querySelector('.device-midi-channel');
        assert.equal(channelSelect.children.length, 16);
        assert.equal(channelSelect.value, '1');
        channelSelect.value = '16';
        channelSelect.listeners.change();
        assert.deepEqual(sent.at(-1), { type: 'set-device-channel', target: 'microfreak-output', channel: 16 });
        assert.equal(microItem.querySelector('.device-header-mixer'), null);
        const presetButtons = microItem.querySelector('.device-program-controls').children.flatMap(el => [el, ...(el.children || [])]).filter(el => el.tagName === 'button');
        presetButtons.find(button => button.title.startsWith('Next preset')).listeners.click();
        assert.deepEqual(sent.at(-1), { type: 'select-preset', target: 'microfreak-output', channel: 16, index: 1 });
        const presetName = microItem.querySelector('.device-program-name');
        const optionFor = program => presetName.children.find(option => option.value === String(program));
        assert.equal(presetName.tagName, 'select', 'the preset name is a drop-down');
        assert.equal(presetName.children.length, 513, 'every program of the device, plus the empty entry');
        assert.equal(presetName.value, '1');
        assert.equal(optionFor(1).textContent, '2');
        manager.updatePresetName({ target: 'microfreak-output', channel: 16, program: 1, name: 'Warm Pad' });
        assert.equal(optionFor(1).textContent, '2 · Warm Pad');
        manager.updatePresetName({ target: 'microfreak-output', channel: 16, program: 0, name: 'Stale' });
        assert.equal(optionFor(0).textContent, '1', 'a name for a preset that is not selected is ignored');
        presetName.value = '7';
        presetName.listeners.change();
        assert.deepEqual(sent.at(-1), { type: 'select-preset', target: 'microfreak-output', channel: 16, index: 7 });
        assert.equal(presetName.value, '7', 'picking from the list selects that preset');
        presetButtons.find(button => button.title.startsWith('Next preset')).listeners.click();
        assert.deepEqual(sent.at(-1), { type: 'select-preset', target: 'microfreak-output', channel: 16, index: 8 }, 'the arrows continue from the picked preset');
        presetName.value = '1';
        presetName.listeners.change();
        presetButtons.find(button => button.title.startsWith('Previous preset')).listeners.click();
        assert.deepEqual(sent.at(-1), { type: 'select-preset', target: 'microfreak-output', channel: 16, index: 0 });
        presetButtons.find(button => button.title.startsWith('Previous preset')).listeners.click();
        assert.deepEqual(sent.at(-1), { type: 'select-preset', target: 'microfreak-output', channel: 16, index: 0 }, 'previous preset clamps at zero');
        assert.equal(knob.value, knob.dataset.start, 'a new sound puts the knobs back to their start positions');
        knob.value = '96';
        knob.listeners.input();
        assert.deepEqual(sent.at(-1).data.bytes, [0xBF, Number(knob.dataset.cc), 96], 'open knobs use the new channel immediately');
        hold.checked = false;
        hold.listeners.change();
        assert.deepEqual(sent.at(-1).data.bytes, [0xBF, 64, 0]);
        slider.listeners.input();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB0, 1, 42], 'other devices keep their own channel');

        const { deviceChannelKey } = await import('../frontend/js/device-channels.js');
        const saved = { [deviceChannelKey('Arturia MicroFreak')]: 3 };
        manager.updateChannels(saved);
        assert.equal(channelSelect.value, '3', 'shared settings update the existing selector');
        knob.listeners.input();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB2, Number(knob.dataset.cc), 96], 'settings from another client affect open controls');
        assert.ok(microItem.contains(microPanel), 'settings updates keep controls open');
        const ntsItem = deviceList.children.find(el => el.children[0]?.textContent === 'NTS-1 digital kit');
        await ntsItem.children[0].click();
        const dropdown = findAll(ntsItem, el => el.tagName === 'select' && el.dataset.cc)[0];
        assert.ok(dropdown, 'NTS-1 has parameter selectors');
        manager.updateChannels({ ...saved, [deviceChannelKey('NTS-1 digital kit')]: 8 });
        dropdown.selectedIndex = 1;
        dropdown.listeners.change();
        assert.equal(sent.at(-1).target, 'nts-output-4');
        assert.equal(sent.at(-1).data.bytes[0], 0xB7, 'parameter selectors use the selected channel');
        manager.sendMidi('microfreak-output', [0x90, 60, 100]);
        assert.deepEqual(sent.at(-1).data.bytes, [0x90, 60, 100], 'channel selection applies only to UI CCs');
        const restored = new DeviceManager();
        restored.setDeviceConfigs(catalog.devices());
        restored.updateChannels(saved);
        restored.updatePorts([], [{ id: 'new-output', name: 'Arturia MicroFreak' }]);
        assert.equal(deviceList.children[0].querySelector('.device-midi-channel').value, '3');
    } finally {
        globalThis.document = previous.document;
        globalThis.window = previous.window;
        globalThis.WebSocket = previous.WebSocket;
    }
});

test('Blofeld is one group card with a separate card, channel and controls per part', async () => {
    const previous = { document: globalThis.document, window: globalThis.window, WebSocket: globalThis.WebSocket };
    const deviceList = new TestElement('div');
    const sent = [];
    globalThis.document = {
        getElementById: id => (id === 'device-list' ? deviceList : null),
        createElement: tag => new TestElement(tag),
        createElementNS: (ns, tag) => new TestElement(tag),
        querySelectorAll: selector => findAll(deviceList, el => el.className === selector.slice(1)),
    };
    globalThis.WebSocket = { OPEN: 1 };
    globalThis.window = { app: { ws: { readyState: 1, send: value => sent.push(JSON.parse(value)) } } };
    try {
        const { deviceChannelKey } = await import('../frontend/js/device-channels.js');
        const manager = new DeviceManager();
        manager.setDeviceConfigs(catalog.devices());
        manager.updatePorts([], [{ id: 'blofeld-out', name: 'Waldorf Blofeld' }]);
        let group = deviceList.children[0];
        assert.ok(group.className.includes('device-group'));
        assert.equal(findAll(group, el => el.className === 'device-midi-channel').length, 0, 'no parts yet, so no channel selector');

        // "+ Add part" asks the router for the first free part on the matching channel.
        findAll(group, el => el.className === 'device-part-add')[0].listeners.click();
        assert.deepEqual(sent.at(-1), { type: 'set-device-part', target: 'blofeld-out', part: 1, channel: 1 });

        // The router answers with the saved channels; parts 1 and 3 (on channel 5) appear.
        const key = deviceChannelKey('Waldorf Blofeld');
        manager.updateChannels({ [`${key}#1`]: 1, [`${key}#3`]: 5 });
        group = deviceList.children[0];   // re-rendered with the parts
        const cards = findAll(group, el => el.className === 'device-item device-part connected');
        assert.equal(cards.length, 2);
        assert.deepEqual(cards.map(card => card.children[0].textContent), ['Part 1', 'Part 3']);
        assert.deepEqual(findAll(group, el => el.className === 'device-midi-channel').map(select => select.value), ['1', '5']);
        findAll(group, el => el.className === 'device-part-add')[0].listeners.click();
        assert.equal(sent.at(-1).part, 2, 'the next free part is added');

        // Each part has its own controls; values go out on the part's channel and stay separate.
        await cards[1].children[0].click();
        // The Blofeld's amounts are bars, not knobs.
        const knobs = card => findAll(card, el => el.type === 'range' && el.dataset.cc);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(knobs(cards[1]).map(el => el.attributes['aria-label']), ['Part 3 Part Volume', 'Part 3 Part Pan'], 'only the header has knobs');
        const pan = knobs(cards[1])[1];
        pan.value = '-64';
        pan.listeners.input();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB4, 10, 0], 'pan goes to the channel of the part');
        const bar3 = findAll(cards[1], el => el.className === 'uw-bar-track')[0];
        bar3.listeners.keydown({ key: 'ArrowRight', shiftKey: false, preventDefault() {} });
        assert.equal(sent.at(-1).type, 'midi-send');
        assert.equal(sent.at(-1).data.bytes[0], 0xB4, 'part 3 sends on channel 5');
        assert.equal(sent.at(-1).data.bytes[2], 4);
        await cards[0].children[0].click();
        const bar1 = findAll(cards[0], el => el.className === 'uw-bar-track')[0];
        bar1.listeners.keydown({ key: 'ArrowRight', shiftKey: true, preventDefault() {} });
        assert.equal(sent.at(-1).data.bytes[0], 0xB0, 'part 1 sends on channel 1');
        assert.equal(sent.at(-1).data.bytes[2], 1, 'part 1 keeps its own value');

        // Changing a part's channel is saved for that part only.
        findAll(cards[1], el => el.className === 'device-midi-channel')[0].value = '9';
        findAll(cards[1], el => el.className === 'device-midi-channel')[0].listeners.change();
        assert.deepEqual(sent.at(-1), { type: 'set-device-part', target: 'blofeld-out', part: 3, channel: 9 });

        // A part removed on the router disappears.
        findAll(cards[0], el => el.className === 'device-part-remove')[0].listeners.click();
        assert.deepEqual(sent.at(-1), { type: 'remove-device-part', target: 'blofeld-out', part: 1 });
        manager.updateChannels({ [`${key}#3`]: 9 });
        assert.equal(findAll(deviceList.children[0], el => el.className === 'device-midi-channel').length, 1);
        await new Promise(resolve => setImmediate(resolve));
    } finally {
        globalThis.document = previous.document;
        globalThis.window = previous.window;
        globalThis.WebSocket = previous.WebSocket;
    }
});

test('Blofeld controls are arranged by signal flow without dropping any control', async () => {
    const { buildStages } = await import('../frontend/js/synth-stages.js');
    const controls = await getControlsForModel('waldorf_blofeld');
    // 71 CCs; SysEx effect types, envelope modes and attack levels, and arpeggiator settings; the 16-slot matrix
    // (source, destination, amount) and the 16 arpeggiator steps (two bytes each).
    assert.equal(controls.length, 71 + 2 + 4 + 10 + 48 + 32);
    assert.equal(controls.controlStyle, 'bars');
    assert.ok(controls.layout, 'the map layout travels with the controls');
    const stages = buildStages(controls, controls.layout);
    assert.deepEqual(stages.map(stage => stage.title), ['Sound source', 'Filters', 'Amplifier and effects', 'Envelopes', 'Modulation', 'Arpeggiator']);
    const placed = stages.flatMap(stage => stage.modules.flatMap(module => module.groups.flatMap(group => group.controls)));
    const mixer = stages[0].modules.find(module => module.title === 'Mixer');
    assert.deepEqual(mixer.groups[0].controls.map(c => [c.name, c.cc]), [['Osc 1', 52], ['Osc 2', 56], ['Osc 3', 58], ['Noise', 60]]);
    // Every control appears exactly once (levels only in the mixer).
    const id = c => c.cc ?? `sysex ${c.sndp}`;
    assert.deepEqual(placed.map(id).sort(), controls.map(id).sort());
    assert.equal(placed.length, controls.length);
    const matrix = stages[4].modules.find(module => module.title === 'Matrix');
    assert.equal(matrix.groups[0].controls.length, 48);
    // Each effect's type and mix sit together.
    assert.deepEqual(stages[2].modules.find(module => module.title === 'Effects').groups.map(g => [g.label, g.controls.map(c => c.name)]),
        [['FX 1', ['FX1 Mix', 'FX1 Type']], ['FX 2', ['FX2 Mix', 'FX2 Type']]]);
    const filterEnv = stages[3].modules.find(module => module.title === 'Filter envelope');
    assert.deepEqual(filterEnv.groups[0].controls.map(id), [95, 'sysex 200', 96, 97, 98, 99, 100, 'sysex 196']);
    const osc1 = stages[0].modules[0];
    assert.deepEqual(osc1.groups.map(group => group.label), ['Pitch', 'Tone', 'FM']);
});


test('NTS-1 type dropdowns send the CC value of their zone, and read it back as the same option', async () => {
    const { dropdownRaw, dropdownIndex } = await import(new URL(CATALOG_PATH, import.meta.url).href);
    const controls = await getControlsForModel('korg_nts1');
    const osc = controls.find(control => control.cc === 53);
    assert.deepEqual(osc.options.map((_, i) => dropdownRaw(osc, i)), [0, 25, 50, 75, 115]);
    assert.equal(osc.options[dropdownIndex(osc, 60)], 'Square');
    const filter = controls.find(control => control.cc === 42);
    assert.equal(filter.options[dropdownIndex(filter, dropdownRaw(filter, 6))], 'Off');
    const reverb = controls.find(control => control.cc === 90);
    assert.equal(reverb.options.length, 10);
    for (const control of controls.filter(c => c.type === 'dropdown' && c.values)) {
        assert.equal(control.values.length, control.options.length, `${control.name}: a value for every option`);
        assert.equal(control.max, control.options.length - 1, `${control.name}: max is the last option`);
        control.options.forEach((_, i) => assert.equal(dropdownIndex(control, dropdownRaw(control, i)), i, `${control.name} option ${i}`));
    }
    const plain = { min: 0, options: ['a', 'b'] };
    assert.equal(dropdownRaw(plain, 1), 1);
    assert.equal(dropdownIndex(plain, 1), 1);
});


test('Blofeld modulation matrix: 16 slots of SysEx parameters, drawn as one matrix with one target per slot', async () => {
    const { buildSysexParamBytes } = await import(new URL(CATALOG_PATH, import.meta.url).href);
    const { planNrpnWidgets } = await import('../frontend/js/nrpn-widgets.js');
    const controls = await getControlsForModel('waldorf_blofeld');
    const slot3 = ['Source', 'Destination', 'Amount'].map(part => controls.find(c => c.name === `Mod 3 ${part}`));
    assert.deepEqual(slot3.map(c => c.sndp), [267, 268, 269], 'slot n starts at 261 + 3(n-1)');
    assert.equal(slot3[0].options[16], 'Mod wheel');
    assert.equal(slot3[1].options[20], 'Filter 1 cutoff');
    assert.equal(slot3[2].center, 64);
    // Sound Parameter Change to part 2: F0 3E 13 7F 20 <part> <param high> <param low> <value> F7.
    assert.deepEqual(buildSysexParamBytes(controls.sysex, 268, 20, 1), [0xF0, 0x3E, 0x13, 0x7F, 0x20, 1, 2, 12, 20, 0xF7]);
    const matrixControls = controls.filter(c => c.section === 'matrix');
    const { widgets, used } = planNrpnWidgets(matrixControls, null, []);
    assert.equal(widgets.length, 1);
    assert.equal(widgets[0].kind, 'matrix');
    assert.equal(widgets[0].single, true);
    assert.equal(widgets[0].rows.length, 16);
    assert.equal(used.size, 48, 'no matrix control is left over as a plain knob');
});

test('Blofeld knobs name their place in the sound data; type lists match the synth', async () => {
    const controls = await getControlsForModel('waldorf_blofeld');
    const byCc = cc => controls.find(c => c.cc === cc);
    assert.equal(byCc(69).sndp, 78, 'filter 1 cutoff');
    assert.equal(byCc(90).sndp, 121, 'amp volume');
    assert.equal(byCc(68).options.length, 12, 'twelve filter types');
    assert.deepEqual(byCc(15).options, ['Sine', 'Triangle', 'Square', 'Saw', 'Random', 'S&H']);
    const { dropdownRaw, dropdownIndex } = await import(new URL(CATALOG_PATH, import.meta.url).href);
    const octave = byCc(35);
    assert.equal(dropdownRaw(octave, octave.options.indexOf("8'")), 64, "8' is the middle octave");
    assert.equal(octave.options[dropdownIndex(octave, 52)], "16'");
});

test('SEQTRAK shows its eleven fixed tracks, each with its own controls, channel and sounds', async () => {
    const previous = { document: globalThis.document, window: globalThis.window, WebSocket: globalThis.WebSocket };
    const deviceList = new TestElement('div');
    const sent = [];
    globalThis.document = {
        getElementById: id => (id === 'device-list' ? deviceList : null),
        createElement: tag => new TestElement(tag),
        createElementNS: (ns, tag) => new TestElement(tag),
        querySelectorAll: selector => findAll(deviceList, el => el.className === selector.slice(1)),
    };
    globalThis.WebSocket = { OPEN: 1 };
    globalThis.window = { app: { ws: { readyState: 1, send: value => sent.push(JSON.parse(value)) } } };
    try {
        const manager = new DeviceManager();
        manager.setDeviceConfigs(catalog.devices());
        manager.updatePorts([], [{ id: 'seq', name: 'SEQTRAK:SEQTRAK MIDI 1 40:0' }]);
        manager.updateChannels({});
        const group = deviceList.children[0];
        const cards = findAll(group, el => el.className === 'device-item device-part connected');
        assert.deepEqual(cards.map(card => card.children[0].textContent),
            ['Kick', 'Snare', 'Clap', 'Hat 1', 'Hat 2', 'Perc 1', 'Perc 2', 'Synth 1', 'Synth 2', 'DX', 'Sampler']);
        const channels = findAll(group, el => el.className === 'device-midi-channel');
        assert.deepEqual(channels.map(select => Number(select.value)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        assert.ok(channels.every(select => select.disabled), 'the tracks cannot change channel');
        assert.equal(findAll(group, el => /device-part-(add|remove)/.test(el.className)).length, 0);
        // Tracks 1-7 can be drum or synth tracks: a switch, which asks before it sends.
        const switches = findAll(group, el => el.className === 'device-part-type');
        assert.deepEqual(switches.map(select => select.dataset.part), ['1', '2', '3', '4', '5', '6', '7']);
        assert.deepEqual(switches[0].children.map(option => option.value), ['', 'Drum', 'Synth']);
        globalThis.confirm = () => true;
        switches[1].value = 'Synth';
        switches[1].listeners.change();
        delete globalThis.confirm;
        assert.deepEqual(sent.pop(), { type: 'device-part-type', target: 'seq', part: 2, partType: 'Synth' });

        const open = async n => { await cards[n - 1].children[0].click(); return findAll(cards[n - 1], el => /^uw-bar-track\b/.test(el.className || '')); };
        const name = track => track.attributes['aria-label'];
        const press = track => track.listeners.keydown({ key: 'ArrowRight', shiftKey: true, preventDefault() {} });
        const kick = await open(1), dx = await open(10);
        // Volume and pan sit in the header of every track, opened or not, and only there.
        const headers = cards.map(card => findAll(card, el => el.className === 'device-mix')[0]);
        const knobsOf = n => findAll(headers[n - 1], el => el.type === 'range');
        assert.ok(cards.every((_, i) => knobsOf(i + 1).map(el => el.dataset.cc).join() === '7,10'));
        assert.deepEqual(knobsOf(1).map(el => el.value), ['100', '64']);
        assert.ok(!kick.some(t => /Volume|Pan/.test(name(t))), 'not repeated in the panel');
        knobsOf(2)[0].value = '80';
        knobsOf(2)[0].listeners.input();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB1, 7, 80]);
        const count = sent.length;
        manager.applyRemoteControl({ target: 'seq', channel: 3, cc: 7, value: 55 });
        assert.deepEqual([knobsOf(2)[0].value, knobsOf(3)[0].value], ['80', '55'], 'a change made elsewhere moves the knob of its track');
        manager._discardControls(cards[2], manager.getAllDevices()[0], 3);
        assert.equal(manager._controlValues.get('seq:3:7'), 55, 'a new sound leaves the volume of the track');
        assert.equal(sent.length, count, 'nothing is sent for changes made elsewhere');
        assert.ok(kick.some(t => name(t) === 'Drum Pitch') && !kick.some(t => /Amount|ARP|Portamento/.test(name(t))));
        assert.ok(dx.some(t => name(t) === 'Amount') && !dx.some(t => name(t) === 'Drum Pitch'));

        // Choke: one switch for a pair, left of the type of its tracks, and only while both have the same type.
        const choke = n => findAll(cards[n - 1], el => /device-choke\b/.test(el.className || ''))[0], chokes = of => [4, 5, 6, 7].map(n => of(choke(n)));
        assert.equal(choke(4).hidden, true, 'nothing is known of it yet');
        manager.updatePartTypes({ port: 'seq', types: { 4: 'Drum', 5: 'Drum', 6: 'Drum', 7: 'Synth' } });
        manager.updateChokes({ port: 'seq', chokes: { 4: true, 5: true, 6: false, 7: false }, pairs: [[4, 5], [6, 7]] });
        assert.deepEqual([chokes(c => c.hidden), choke(3).hidden, choke(8).hidden], [[false, false, false, false], true, true]);
        assert.ok(/device-part-type/.test(cards[3].children[cards[3].children.indexOf(choke(4)) + 1].className));
        assert.deepEqual([chokes(c => c.classList.contains('on')), chokes(c => c.disabled)], [[true, true, false, false], [false, false, true, true]]);
        manager.updatePartTypes({ port: 'seq', types: { 4: 'Drum', 5: 'Synth', 6: 'Synth', 7: 'Synth' } });
        assert.deepEqual(chokes(c => c.disabled), [false, false, false, false], 'one that is on can still be switched off');
        choke(6).listeners.click();
        assert.deepEqual(sent.pop(), { type: 'device-choke', target: 'seq', part: 6, on: true });

        // Mute and solo: two circles per track. Solo is the mutes of all the others.
        const circle = (n, kind) => findAll(cards[n - 1], el => new RegExp(`device-${kind}\\b`).test(el.className || '') && el.type === 'button')[0];
        const filled = kind => cards.map((_, i) => circle(i + 1, kind).classList.contains('on') ? i + 1 : 0).filter(Boolean);
        const others = (...playing) => cards.map((_, i) => i + 1).filter(n => !playing.includes(n));
        assert.deepEqual([filled('mute'), filled('solo')], [[], []], 'every track plays at first');
        circle(2, 'mute').listeners.click();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB1, 23, 127]);
        assert.deepEqual(filled('mute'), [2]);
        const from = sent.length;
        circle(2, 'solo').listeners.click();
        assert.deepEqual([filled('mute'), filled('solo')], [others(2), [2]], 'solo unmutes the track and mutes the others');
        assert.deepEqual(sent.slice(from).map(m => m.data.bytes).slice(0, 2), [[0xB1, 23, 0], [0xB0, 23, 127]]);
        assert.equal(sent.length - from, 11);
        circle(8, 'solo').listeners.click();
        assert.deepEqual([filled('mute'), filled('solo')], [others(8), [8]], 'solo on another track moves there');
        manager._discardControls(cards[7], manager.getAllDevices()[0], 8);
        assert.deepEqual(filled('solo'), [8], 'a new sound leaves mute and solo');
        manager.applyRemoteControl({ target: 'seq', channel: 1, cc: 23, value: 0 });
        assert.deepEqual([filled('mute'), filled('solo')], [others(1, 8), []], 'a change made on another page');
        circle(8, 'solo').listeners.click();
        circle(8, 'solo').listeners.click();
        assert.deepEqual([filled('mute'), filled('solo')], [[], []], 'pressed again, all play');
        assert.ok(!kick.some(t => /Mute|Solo/.test(name(t))), 'not repeated in the panel');

        press(dx.find(t => name(t) === 'Amount'));
        assert.deepEqual(sent.at(-1).data.bytes, [0xB9, 117, 65], 'a track control goes to the track');
        // The project's controls are not in the tracks, but once, in an Effects card below them, not folded away in it.
        assert.ok(!dx.some(t => /Master FX|Reverb [123]|Delay [123]/.test(name(t))) && !kick.some(t => /Master FX/.test(name(t))));
        let project = [];
        for (let i = 0; i < 50 && !project.length; i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
            project = findAll(group, el => /\bdevice-project\b/.test(el.className || ''));
        }
        assert.equal(project.length, 1);
        assert.equal(project[0].children[0].textContent, 'Effects');
        assert.equal(findAll(group, el => /\bdevice-part\b/.test(el.className || '')).at(-1), project[0]);
        await project[0].children[0].click();
        assert.equal(findAll(project[0], el => el.tagName === 'details' || el.tagName === 'DETAILS').length, 0);
        assert.deepEqual(findAll(project[0], el => el.tagName === 'h5' || el.tagName === 'H5').map(el => el.textContent), ['Master effects', 'Reverb and delay']);
        const projectBars = findAll(project[0], el => /^uw-bar-track\b/.test(el.className || ''));
        assert.ok(projectBars.some(t => name(t) === 'Reverb 1') && !projectBars.some(t => /Drum Pitch|Track FX/.test(name(t))));
        press(projectBars.find(t => name(t) === 'Master FX 2'));
        assert.deepEqual(sent.at(-1).data.bytes, [0xB0, 105, 1], 'a project control goes to channel 1');

        // Choosing a track effect sends its type to the track (SysEx) and is listed under its group.
        const effect = findAll(cards[7], el => el.dataset.sndp === '0');
        assert.equal(effect.length, 0, 'panel of Synth 1 is closed');
        await open(8);
        const list = findAll(cards[7], el => el.dataset.sndp === '0')[0];
        assert.equal(list.selectedIndex, 86, 'nothing is claimed before something is chosen');
        assert.deepEqual(list.children.filter(el => el.tagName === 'optgroup').map(el => el.label), ['Reverb', 'Delay', 'Filter', 'Compressor', 'Distortion', 'Modulation', 'Other']);
        list.selectedIndex = 1;
        list.listeners.change();
        assert.deepEqual(sent.at(-1).data.bytes, [0xF0, 0x43, 0x10, 0x7F, 0x1C, 0x0C, 0x31, 0x27, 0x00, 0x01, 0x02, 0xF7], 'SPX HALL on track 8');
        const fxKnobs = findAll(cards[7], el => /\buw-knobs\b/.test(el.className || '') && findAll(el, t => t.attributes['aria-label'] === 'Track FX 1').length)[0];
        fxKnobs.listeners['widget-sync']();
        assert.deepEqual(findAll(fxKnobs, el => el.className === 'uw-knob-name').map(el => el.textContent), ['Dry/Wet', 'Reverb Time', 'LPF Cutoff Frequency']);
        const fxKnob = findAll(fxKnobs, el => el.type === 'range')[1];
        fxKnob.value = '33';
        fxKnob.listeners.input();
        assert.deepEqual(sent.at(-1).data.bytes, [0xB7, 108, 33], 'its second knob on track 8');
        // The sends are knobs too, the other sections keep their bars.
        assert.ok(findAll(cards[7], el => /\buw-knobs\b/.test(el.className || '') && findAll(el, t => t.attributes['aria-label'] === 'Reverb Send').length).length);
        assert.ok(findAll(cards[7], el => /^uw-bar-track\b/.test(el.className || '')).some(t => name(t) === 'EQ Low' || name(t) === 'ARP Gate'));
        // An effect without a third slider hides that knob; No Effect hides all three.
        const rows = () => findAll(fxKnobs, el => el.className === 'uw-knob').map(row => row.hidden);
        assert.deepEqual(rows(), [false, false, false]);
        manager.sendSoundParam(manager.getAllDevices()[0], 8, 'yamaha_seqtrak', 0, 1711);
        fxKnobs.listeners['widget-sync']();
        assert.deepEqual(rows(), [false, false, true]);
        manager.sendSoundParam(manager.getAllDevices()[0], 8, 'yamaha_seqtrak', 0, 0);
        fxKnobs.listeners['widget-sync']();
        assert.deepEqual(rows(), [true, true, true]);
        // Insertion B: its own type, sent to the next address block (31 3p 00).
        const typeB = findAll(cards[7], el => el.dataset.sndp === '128')[0];
        typeB.selectedIndex = 1;
        typeB.listeners.change();
        assert.deepEqual(sent.at(-1).data.bytes, [0xF0, 0x43, 0x10, 0x7F, 0x1C, 0x0C, 0x31, 0x37, 0x00, 0x01, 0x02, 0xF7], 'SPX HALL as insertion B of track 8');

        // Each track offers only the sounds of its engine.
        manager.presetCounts.set('seqtrak:seqtrak midi 1 port:0', 2032);
        const select = n => findAll(cards[n - 1], el => el.className === 'device-program-name')[0];
        manager.refreshPresetLabels();
        const numbers = n => select(n).children.slice(1).map(option => Number(option.value) + 1);
        assert.deepEqual([numbers(1)[0], numbers(1).at(-1)], [1, 855]);
        assert.deepEqual([numbers(8)[0], numbers(8).at(-1)], [856, 1932]);
        assert.deepEqual([numbers(10)[0], numbers(10).at(-1)], [1933, 2032]);
        assert.equal(select(8).title, 'Select a preset');
        manager.presetCatalogs.set(select(8).dataset.baseKey, { 1753: 'A name longer than the list is wide' });
        manager.programs.set(`${select(8).dataset.baseKey}:8`, 1752);
        manager.refreshPresetLabels();
        assert.equal(select(8).title, '1753 · A name longer than the list is wide', 'the whole name on hover');
        assert.equal(select(11), undefined, 'the sampler has no presets to pick');

        // The pads of the sampler sit in the card of that track, and stay open when the list is drawn anew.
        const shown = [], panel = new TestElement('div');
        manager.sampler = { panel, show: name => shown.push(name) };
        const holders = () => findAll(deviceList, el => el.className === 'device-item device-part connected').filter(card => card.children.includes(panel)).map(card => card.children[0].textContent);
        const click = n => findAll(deviceList, el => el.className === 'device-item device-part connected')[n - 1].children[0].click();
        manager.render();
        await click(1);
        assert.deepEqual([holders(), shown], [[], []], 'not in another track');
        await click(11);
        assert.deepEqual([holders(), shown], [['Sampler'], ['SEQTRAK:SEQTRAK MIDI 1 40:0']]);
        manager.render();
        assert.deepEqual([holders(), shown.includes(null)], [['Sampler'], false]);
        await click(11);
        assert.deepEqual([holders(), shown.at(-1)], [[], null]);
        await click(11);
        manager.updatePorts([], []);
        assert.equal(shown.at(-1), null, 'the instrument is gone');
    } finally {
        globalThis.document = previous.document;
        globalThis.window = previous.window;
        globalThis.WebSocket = previous.WebSocket;
    }
});

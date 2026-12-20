/**
 * The instruments the router has a configuration for, and how their controls become MIDI. Nothing here knows a
 * particular synth: every instrument comes from a configuration file (DEVICE-CONFIG.md), read by device-catalog.js
 * on the router and sent to the page.
 */

// { id, name, match: [parts of the port name], parts?: count or [{ name, presets }], savedSounds? }; the first that fits a port is used.
let devices = [];

export function registerDevices(list) {
    devices = (Array.isArray(list) ? list : []).filter(d => /^[\w-]+$/.test(d?.id) && Array.isArray(d.match));
}
export const registeredDevices = () => devices;
export const deviceById = id => devices.find(d => d.id === id) ?? null;

/** The instrument behind a port name, or null. */
export function deviceOfPort(name) {
    const look = String(name ?? '').toLowerCase();
    return devices.find(device => device.match.some(part => look.includes(part))) ?? null;
}

/** Fixed tracks of an instrument (part N = MIDI channel N), or null when the user adds its parts. */
export const fixedTracks = id => { const parts = deviceById(id)?.parts; return Array.isArray(parts) ? parts : null; };

/** How many parts a multitimbral instrument has, 0 for the others. */
export const partCount = id => { const parts = deviceById(id)?.parts; return Array.isArray(parts) ? parts.length : parts ?? 0; };

// The type each switchable track of a connected instrument has now (port name -> { part: type name }), as the router last read it.
const partTypes = new Map();
export function setPartTypes(portName, types) {
    partTypes.set(String(portName), { ...partTypes.get(String(portName)), ...types });
}
export const partTypesOf = portName => partTypes.get(String(portName)) ?? {};

/** The fixed track a part is ({ name, presets, types?, type? }), or undefined for parts the user adds and names by number.
 * A track that can change its type plays the presets of the type it has now (`type`); unknown, those of the file. */
export function fixedPart(portName, part) {
    const track = fixedTracks(deviceOfPort(portName)?.id)?.[Number(part) - 1];
    const type = track?.types?.find(t => t.name === partTypesOf(portName)[Number(part)]);
    return type ? { ...track, presets: type.presets, type: type.name } : track;
}

/** The controls one part has: a control may list the `parts` (tracks) it exists on. */
export function controlsForPart(controls, part) {
    return part ? controls.filter(c => !c.parts || c.parts.includes(Number(part))) : controls;
}

// A map lists its controls in `controls`, or split over several `controls_<section>` arrays.
export function flattenControls(map) {
    if (Array.isArray(map?.controls)) return map.controls;
    // Each controls_<section> array keeps its section so a layout can place it.
    return Object.entries(map || {}).filter(([key, value]) => key.startsWith('controls_') && Array.isArray(value))
        .flatMap(([key, value]) => value.map(control => ({ section: key.slice('controls_'.length), ...control })));
}

/**
 * Get the control definitions of an instrument.
 * In the browser this fetches `/device_maps/<id>.json` and returns the
 * `controls` array after checking `response.ok`.  Returns a fresh copy each
 * call (safe to mutate), or `undefined` for an instrument without a configuration.
 *
 * @param {string} model - The id of the configuration.
 * @returns {Promise<Array<object>|undefined>}
 */
export async function getControlsForModel(model) {
    if (!deviceById(model)) return undefined;

    // Browser environment — runtime GET from the server.
    const resp = await fetch(`/device_maps/${model}.json`);
    if (!resp.ok) return [];

    const parsed = await resp.json();
    const controls = flattenControls(parsed);

    // Return a deep copy so callers never share mutation surface.
    const copy = JSON.parse(JSON.stringify(controls));
    // Optional signal-flow layout (map.ui) travels with the controls.
    if (parsed.ui) copy.layout = JSON.parse(JSON.stringify(parsed.ui));
    if (parsed.ui?.controlStyle) copy.controlStyle = parsed.ui.controlStyle;
    // Algorithm wirings (the PreenFM2), for the algorithm picker.
    if (parsed.controls_nrpn?.algorithms) copy.algorithms = JSON.parse(JSON.stringify(parsed.controls_nrpn.algorithms));
    // A control with an NRPN gets what that parameter lists for its values: their names and their pictures.
    const listed = new Map((parsed.controls_nrpn?.parameters ?? []).filter(p => p.options).map(p => [p.nrpn, p]));
    for (const control of copy) {
        const param = control.nrpn !== undefined && listed.get(control.nrpn);
        if (param) Object.assign(control, { choices: param.options }, param.patterns && { patterns: param.patterns }, param.sketches && { sketches: param.sketches });
    }
    // The modulation matrix's source and destination choices exist only as NRPN parameters.
    if (parsed.controls_nrpn?.parameters) copy.nrpnParams = JSON.parse(JSON.stringify(parsed.controls_nrpn.parameters.filter(p => ['matrix', 'arp', 'performance'].includes(p.category))));
    // NRPN-only parameters name their range min / max / scale; the knobs and senders read it as nrpnMin / nrpnMax / nrpnScale.
    for (const param of copy.nrpnParams || []) {
        param.nrpnMin ??= param.min; param.nrpnMax ??= param.max;
        if (param.scale !== undefined) param.nrpnScale ??= param.scale;
    }
    // SysEx sound parameters (the Blofeld): how to send one and where the sound dump holds them. The modulation
    // matrix is kept compact in the map and becomes three controls per slot here.
    if (parsed.sysex) {
        copy.sysex = JSON.parse(JSON.stringify(parsed.sysex));
        copy.push(...matrixControls(parsed.sysex.matrix));
        copy.push(...arpStepControls(parsed.sysex.arp));
    }
    // Controls that exist only as NRPN (Performance 4) still get a knob of their own.
    for (const param of copy.nrpnParams || []) if (param.category === 'performance' && !copy.some(c => c.name === param.name)) copy.push({ ...param, section: 'cc' });
    return copy;
}

// Slot n of a SysEx modulation matrix: "Mod n Source", "Mod n Destination", "Mod n Amount" (64 = none).
export function matrixControls(matrix) {
    if (!matrix?.slots || !Number.isInteger(matrix.first)) return [];
    const controls = [];
    for (let n = 1; n <= matrix.slots; n++) {
        const at = matrix.first + 3 * (n - 1);
        controls.push(
            { section: 'matrix', sndp: at, name: `Mod ${n} Source`, type: 'dropdown', min: 0, max: matrix.sources.length - 1, options: [...matrix.sources], category: 'matrix' },
            { section: 'matrix', sndp: at + 1, name: `Mod ${n} Destination`, type: 'dropdown', min: 0, max: matrix.destinations.length - 1, options: [...matrix.destinations], category: 'matrix' },
            { section: 'matrix', sndp: at + 2, name: `Mod ${n} Amount`, type: 'slider', min: 0, max: 127, center: 64, unit: '%', category: 'matrix' });
    }
    return controls;
}

/** The arpeggiator's user steps (two packed bytes per step) as two SysEx controls per step; the step editor
 * (universal-widgets.js) unpacks their fields. */
export function arpStepControls(arp) {
    if (!arp?.steps || !Number.isInteger(arp.first) || !Number.isInteger(arp.second)) return [];
    const controls = [];
    for (let n = 1; n <= arp.steps; n++) {
        const common = { section: 'arp', type: 'slider', min: 0, max: 127, category: 'arp', step: n, stepFields: arp.fields, stepLength: arp.lengthParam };
        controls.push({ ...common, name: `Arp Step ${n}`, sndp: arp.first + n - 1, stepByte: 0 },
            { ...common, name: `Arp Step ${n} Timing`, sndp: arp.second + n - 1, stepByte: 1 });
    }
    return controls;
}

// The SysEx message that sets one sound parameter: the map's template with the part (location), the
// parameter index (high and low 7 bits) and the value filled in: `value` is one byte, `valueHigh` and
// `valueLow` are the two halves of a 14-bit one. A name may add a number ("location+32").
export function buildSysexParamBytes(sysex, param, value, part = 0) {
    const number = Math.max(0, Math.round(Number(value)) || 0);
    const location = Math.max(0, Math.min(15, part | 0));
    // block: the part's address block, one further per 128 parameter numbers (the SEQTRAK's insertion A at 31 2p, B at 31 3p).
    const fill = { location, block: location + 16 * ((param >> 7) & 127), high: (param >> 7) & 127, low: param & 127, value: Math.max(0, Math.min(127, number)), valueHigh: Math.min(16383, number) >> 7, valueLow: Math.min(16383, number) & 127 };
    return (sysex?.parameterChange || []).map(b => {
        if (typeof b !== 'string') return b;
        const [name, plus] = b.split('+');
        return fill[name] + Number(plus || 0);
    });
}

/**
 * Render a single control definition into a safe DOM instruction object.
 * The instruction describes what the UI should build; it does NOT send MIDI.
 * MIDI is only sent via `buildMidiCcBytes` in response to user events.
 *
 * Label text is always rendered with `textContent` by the consumer — this
 * object structure makes that explicit and guards against innerHTML injection.
 *
 * @param {object} def - A control definition from a device map (`controls[]`).
 * @returns {{tag:string, attrs:Object<string,string>, label:{text:string, useTextContent:true}, options?:Array<string>}}
 */
export function renderControlDefinition(def) {
    const attrs = {};

    // Common attributes present on every control instruction.
    attrs['data-cc'] = String(def.cc);
    if (def.category) attrs['data-category'] = def.category;

    switch (def.type) {
        case 'slider':
            attrs.type = 'range';
            attrs.min = String(def.min != null ? def.min : 0);
            attrs.max = String(def.max != null ? def.max : 127);
            const min = Number(attrs.min);
            const max = Number(attrs.max);
            const initial = def.default ?? def.center ?? (min < 0 && max >= 0 ? 0 : min);
            attrs.value = String(Math.max(min, Math.min(max, Number(initial))));
            if (def.unit) attrs['data-unit'] = def.unit;
            return {
                tag: 'input',
                attrs,
                label: { text: String(def.name), useTextContent: true },
            };

        case 'dropdown':
            attrs.type = 'select';
            // Value semantics for dropdowns: the selected OPTION index.
            if (def.min != null) attrs['data-min'] = String(def.min);
            if (def.max != null) attrs['data-max'] = String(def.max);
            if (Array.isArray(def.values)) attrs['data-values'] = JSON.stringify(def.values);
            return {
                tag: 'select',
                attrs,
                label: { text: String(def.name), useTextContent: true },
                options: Array.isArray(def.options) ? def.options.slice() : [],
            };

        case 'toggle':
            attrs.type = 'checkbox';
            if (def.on_threshold != null) attrs['data-on-threshold'] = String(def.on_threshold);
            return {
                tag: 'input',
                attrs,
                label: { text: String(def.name), useTextContent: true },
            };

        default:
            // Unknown control type — render a labelled spacer, never MIDI.
            attrs['data-unknown'] = String(def.type);
            return {
                tag: 'div',
                attrs,
                label: { text: String(def.name), useTextContent: true },
            };
    }
}

/**
 * Dropdown options and CC values. Most synths take the option number, but some (the NTS-1) spread their
 * types over 0..127; such a control lists the CC value to send for each option in `values`.
 */
export function dropdownRaw(def, index) {
    const value = Array.isArray(def?.values) ? def.values[index] : undefined;
    return Number.isFinite(value) ? value : index + Number(def?.min || 0);
}

// Option shown for a CC value: the option whose value is nearest (the synth takes whole ranges of values).
export function dropdownIndex(def, raw) {
    const values = Array.isArray(def?.values) ? def.values : null;
    if (!values?.length) return raw - Number(def?.min || 0);
    let best = 0;
    values.forEach((value, index) => { if (Math.abs(value - raw) < Math.abs(values[best] - raw)) best = index; });
    return best;
}

/**
 * Build a raw MIDI Continuous Controller message from a control value.
 * Returns a NEW array `[0xB0, cc, value]` — never mutates input and never
 * returns the same reference twice.  Clamps `value` to 0..127 for MIDI safety.
 *
 * This function is pure: it does NOT send anything.  The caller (a change
 * handler on a control element) must invoke `this.sendMidi(card.id, bytes)`
 * with the returned bytes to actually transmit on the correct output port.
 *
 * @param {string} model - The synth model (used for validation only).
 * @param {number} cc    - MIDI CC number from the control definition.
 * @param {number} value - Desired controller value (will be clamped 0..127).
 * @returns {[number, number, number]}
 */
export function buildMidiCcBytes(model, cc, value, definition) {
    // Signed display ranges such as -64..63 map onto unsigned MIDI 0..127.
    const offset = Number(definition?.min) < 0 ? -Number(definition.min) : 0;
    const clamped = Math.max(0, Math.min(127, (Number(value) + offset) | 0));
    return [0xB0, Number(cc) | 0, clamped];
}

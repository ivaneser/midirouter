import { flattenControls } from './frontend/js/synth-catalog.js';
import { buildStages } from './frontend/js/synth-stages.js';
import { SEQUENCERS, samplerProtocols } from './sequencer-drivers.js';

// A device configuration file: everything the router needs to know about one instrument, in one JSON file that
// can be exported, kept in a library and imported on another router. DEVICE-CONFIG.md describes the format.
export const CONFIG_FORMAT = 'midirouter-device';
export const CONFIG_VERSION = 1;
export const MAX_CONFIG_BYTES = 4_000_000;
const MAX_PRESETS = 16384;
const CONTROL_TYPES = ['slider', 'dropdown', 'toggle'];
const SYSEX_TOKENS = ['location', 'block', 'high', 'low', 'value', 'valueHigh', 'valueLow'];

/** Wrong content of a file: `problems` lists every one, so it can be corrected in one go. */
export class DeviceConfigError extends Error {
    constructor(problems) {
        const shown = problems.slice(0, 12);
        super(shown.join('; ') + (problems.length > shown.length ? `; and ${problems.length - shown.length} more` : ''));
        this.problems = problems;
    }
}

/** The import is fine but replaces something: it needs a yes (`replace`). */
export class DeviceConfigConflict extends Error {
    constructor(reasons) { super(reasons.join(' ')); this.reasons = reasons; }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const inRange = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
const isText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
export const slug = text => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');

/** The name a port is matched by: the instrument's own name without the ALSA port and address. */
export function portBaseName(port) {
    const name = String(port ?? '').trim();
    const base = name.split(':')[0].replace(/\s+\d+$/, '').trim();
    return (base.length >= 3 ? base : name).toLowerCase();
}

function checkControl(control, where, sysex, problems) {
    if (!isObject(control)) { problems.push(`${where} must be an object`); return; }
    const at = isText(control.name, 80) ? `${where} "${control.name}"` : where;
    const bad = text => problems.push(`${at}: ${text}`);
    if (!isText(control.name, 80)) bad('name is missing (1-80 characters)');
    if (!CONTROL_TYPES.includes(control.type)) bad(`type must be ${CONTROL_TYPES.join(', ')}`);
    if (control.cc === undefined && control.sndp === undefined) bad('needs cc (or sndp with a sysex template); NRPN-only parameters go to controls_nrpn.parameters');
    if (control.cc !== undefined && !inRange(control.cc, 0, 119)) bad('cc must be 0-119');
    if (control.sndp !== undefined && (!inRange(control.sndp, 0, 16383) || !Array.isArray(sysex?.parameterChange))) bad('sndp must be 0-16383 and needs sysex.parameterChange');
    if (control.nrpn !== undefined && !inRange(control.nrpn, 0, 16383)) bad('nrpn must be 0-16383');
    if (control.channel !== undefined && !inRange(control.channel, 1, 16)) bad('channel must be 1-16');
    if (control.parts !== undefined && !(Array.isArray(control.parts) && control.parts.every(p => inRange(p, 1, 16)))) bad('parts must list part numbers 1-16');
    for (const key of ['min', 'max', 'center', 'default', 'displayScale']) if (control[key] !== undefined && !Number.isFinite(control[key])) bad(`${key} must be a number`);
    if (control.type === 'slider') {
        const min = control.min ?? 0, max = control.max ?? 127;
        if (!(min < max)) bad('min must be below max');
        if (control.nrpn === undefined && (min < -64 || max > 127 || (min < 0 && max > 63))) bad('min/max must be within 0-127, or -64 to 63 for a signed control');
    }
    if (control.type === 'dropdown') {
        const options = control.options;
        if (!Array.isArray(options) || !options.length || options.length > 1024 || !options.every(o => ['string', 'number'].includes(typeof o) && String(o).length <= 80)) bad('options must be a list of 1-1024 labels');
        else {
            for (const key of ['values', 'optionGroups', 'sliders']) if (control[key] !== undefined && control[key]?.length !== options.length) bad(`${key} must have one entry per option (${options.length})`);
            const top = control.sndp !== undefined && control.cc === undefined ? 16383 : 127;
            if (Array.isArray(control.values) ? !control.values.every(v => inRange(v, 0, top)) : (control.min ?? 0) < 0 || (control.min ?? 0) + options.length - 1 > top) bad(`every option must send a value 0-${top}`);
        }
    }
}

function checkPresetName(profile, problems) {
    const bad = text => problems.push(`presetName: ${text}`);
    if (!isObject(profile)) { bad('must be an object'); return; }
    const bytes = (list, tokens = []) => Array.isArray(list) && list.length <= 512 && list.every(b => inRange(b, 0, 255) || tokens.includes(b));
    if (profile.programs !== undefined && !inRange(profile.programs, 1, MAX_PRESETS)) bad(`programs must be 1-${MAX_PRESETS}`);
    if (profile.bankSize !== undefined && !inRange(profile.bankSize, 1, 128)) bad('bankSize must be 1-128');
    if (profile.bankSelectCc !== undefined && !inRange(profile.bankSelectCc, 0, 119)) bad('bankSelectCc must be 0-119');
    if (Math.ceil((profile.programs ?? 1) / (profile.bankSize ?? 128)) > 128) bad('programs need more than 128 banks');
    if (profile.bankSelectPrefix !== undefined && !(Array.isArray(profile.bankSelectPrefix) && profile.bankSelectPrefix.length <= 8 &&
        profile.bankSelectPrefix.every(p => inRange(p?.cc, 0, 119) && inRange(p?.value, 0, 127)))) bad('bankSelectPrefix must be a list of { cc, value }');
    if (profile.request !== undefined && !(bytes(profile.request, ['program', 'bank', 'channel', 'sequence']) && profile.request[0] === 0xF0 && profile.request.at(-1) === 0xF7)) bad('request must be SysEx bytes from 240 to 247 (tokens: program, bank, channel, sequence)');
    for (const key of ['reply', 'dump']) {
        const format = profile[key];
        if (format === undefined) continue;
        if (!isObject(format) || !bytes(format.prefix, [null])) bad(`${key}.prefix must be a list of bytes (null = any)`);
        else for (const [name, value] of Object.entries(format)) if (/(Offset|Length)$/.test(name) && value !== null && !inRange(value, 0, 65535)) bad(`${key}.${name} must be a number`);
    }
    if (isObject(profile.reply) && !Number.isInteger(profile.reply.nameOffset)) bad('reply.nameOffset is missing');
    if (profile.dropSuffix !== undefined) {
        try { if (!isText(profile.dropSuffix, 60)) throw new Error(); new RegExp(profile.dropSuffix); } catch { bad('dropSuffix must be a short valid regular expression'); }
    }
}

/**
 * Check a configuration (object or JSON text) and bring it to the stored form:
 * { id, name, match, parts, savedSounds, map, presetSource, presets, patches, warnings }. A bare control map (manufacturer,
 * model, controls) is accepted too. `port` is the port it is imported for: without `match` in the file
 * the device is recognized by that port's name. Throws DeviceConfigError with every problem found.
 */
export function readDeviceConfig(input, { port } = {}) {
    let config = input;
    if (typeof input === 'string') {
        if (Buffer.byteLength(input) > MAX_CONFIG_BYTES) throw new DeviceConfigError(['the file is larger than 4 MB']);
        try { config = JSON.parse(input); } catch (error) { throw new DeviceConfigError([`not valid JSON (${error.message})`]); }
    }
    if (!isObject(config)) throw new DeviceConfigError(['the file must hold a JSON object']);
    const problems = [], warnings = [];
    if (config.format !== undefined && config.format !== CONFIG_FORMAT) throw new DeviceConfigError([`format is "${config.format}", expected "${CONFIG_FORMAT}"`]);
    if (config.version !== undefined && !(Number.isInteger(config.version) && config.version <= CONFIG_VERSION)) throw new DeviceConfigError([`version ${config.version} is newer than this router supports (${CONFIG_VERSION})`]);
    const source = isObject(config.map) ? config.map : config;
    const map = JSON.parse(JSON.stringify(source));
    if (source === config) for (const key of ['format', 'version', 'id', 'name', 'match', 'parts', 'savedSounds', 'presetSource', 'presets', 'patches']) delete map[key];
    delete map.device;

    const name = config.name ?? [map.manufacturer, map.model].filter(Boolean).join(' ');
    if (!isText(name, 60)) problems.push('name is missing (1-60 characters), or manufacturer and model in the map');
    const id = config.id ?? slug(name);
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) problems.push('id must be 1-48 lowercase letters, digits, "-" and "_"');

    let match = config.match ?? (port ? [portBaseName(port)] : undefined);
    if (typeof match === 'string') match = [match];
    if (!Array.isArray(match) || !match.length || match.length > 16 || !match.every(m => typeof m === 'string' && m.trim().length >= 3 && m.length <= 80)) {
        problems.push('match must list 1-16 parts of the MIDI port name (3-80 characters each), for example ["minilogue"]');
        match = [];
    }
    match = [...new Set(match.map(m => m.trim().toLowerCase()))];

    let parts = config.parts;
    if (parts !== undefined && !inRange(parts, 2, 16)) {
        const range = r => r === undefined || r === null || (Array.isArray(r) && r.length === 2 && inRange(r[0], 1, MAX_PRESETS) && inRange(r[1], r[0], MAX_PRESETS));
        const types = t => t === undefined || (Array.isArray(t) && t.length >= 2 && t.length <= 8 && t.every(x => isText(x?.name, 20) && inRange(x?.value, 0, 127) && range(x.presets))
            && new Set(t.map(x => x.name)).size === t.length);
        if (!Array.isArray(parts) || !parts.length || parts.length > 16 || !parts.every(p => isText(typeof p === 'string' ? p : p?.name, 40) && range(p?.presets) && types(p?.types))) {
            problems.push('parts must be a number 2-16 (parts the user adds) or a list of 1-16 fixed tracks { name, presets: [first, last] or null, types?: [{ name, value, presets }, ...] }');
            parts = undefined;
        } else parts = parts.map(p => typeof p === 'string' ? { name: p } : { name: p.name, ...(p.presets === undefined ? {} : { presets: p.presets }),
            ...(p.types ? { types: p.types.map(({ name, value, presets }) => ({ name, value, presets })) } : {}) });
        if (parts?.some(p => p.types) && !config.map?.sequencer && !config.sequencer) problems.push('track types need the protocol that switches them: sequencer');
    }

    // Controls: `controls`, or sections in controls_<name> lists.
    if (map.controls !== undefined && !Array.isArray(map.controls)) problems.push('map.controls must be a list');
    const controls = flattenControls(map);
    if (!controls.length) problems.push('the map has no controls');
    if (controls.length > 2000) problems.push('more than 2000 controls');
    else controls.forEach((control, i) => checkControl(control, `control ${i + 1}`, map.sysex, problems));
    const nrpn = map.controls_nrpn?.parameters;
    const request = map.controls_nrpn?.patchRequest;
    if (request !== undefined && !(inRange(request?.nrpn, 0, 16383) && inRange(request?.value, 0, 16383))) problems.push('controls_nrpn.patchRequest must be { nrpn, value }, each 0-16383');
    if (nrpn !== undefined) {
        if (!Array.isArray(nrpn) || nrpn.length > 4000) problems.push('controls_nrpn.parameters must be a list');
        else nrpn.forEach((p, i) => {
            if (!isObject(p) || !isText(p.name, 80) || !inRange(p.nrpn, 0, 16383)) problems.push(`NRPN parameter ${i + 1}: needs name and nrpn 0-16383`);
        });
    }
    const mute = controls.find(c => c?.mute !== undefined && !(c.mute === true && c.type === 'toggle' && c.header && inRange(c.cc, 0, 127)));
    if (mute) problems.push(`"${mute.name}": mute must be true, on a toggle with cc and header`);
    if (map.sequencer !== undefined && !SEQUENCERS.includes(map.sequencer)) problems.push(`sequencer must be one of: ${SEQUENCERS.join(', ')}`);
    if (map.samples !== undefined && !(Array.isArray(map.samples) && map.samples.length <= MAX_PRESETS && map.samples.every(s => isText(s?.name, 80) && (s.group === undefined || isText(s.group, 40))))) problems.push('samples must be a list of { name, group? }, the samples of the instrument in the order of their numbers');
    if (map.sampler !== undefined && !samplerProtocols().includes(map.sampler)) problems.push(`sampler must be one of: ${samplerProtocols().join(', ')}`);
    if (map.samples !== undefined && map.sequencer === undefined && map.sampler === undefined) problems.push('samples need the protocol that puts them on the pads: sequencer or sampler');
    if (map.sysex !== undefined) {
        const template = map.sysex?.parameterChange;
        if (!isObject(map.sysex) || !Array.isArray(template) || template.length > 256 || template[0] !== 0xF0 || template.at(-1) !== 0xF7 ||
            !template.slice(1, -1).every(b => inRange(b, 0, 127) || (typeof b === 'string' && SYSEX_TOKENS.includes(b.split('+')[0]) && /^\w+(\+\d{1,3})?$/.test(b)))) {
            problems.push(`sysex.parameterChange must be bytes from 240 to 247 (tokens: ${SYSEX_TOKENS.join(', ')})`);
        }
        for (const [key, count] of [['matrix', 'slots'], ['arp', 'steps']]) if (map.sysex?.[key] !== undefined && !inRange(map.sysex[key]?.[count], 1, 64)) problems.push(`sysex.${key}.${count} must be 1-64`);
    }
    if (map.presetName !== undefined) checkPresetName(map.presetName, problems);

    let presets = isObject(config.presets?.presets) ? config.presets.presets : config.presets;
    if (presets !== undefined) {
        if (Array.isArray(presets)) presets = Object.fromEntries(presets.map((p, i) => [String(p?.number ?? i + 1), p]));
        if (!isObject(presets)) { problems.push('presets must map preset numbers (from 1) to { name, group }'); presets = undefined; }
        else {
            const clean = {};
            for (const [number, preset] of Object.entries(presets)) {
                const value = typeof preset === 'string' ? { name: preset } : preset;
                if (!/^[1-9]\d{0,4}$/.test(number) || Number(number) > MAX_PRESETS || !isText(value?.name, 80)) { problems.push(`preset "${number}": needs a number 1-${MAX_PRESETS} and a name`); continue; }
                clean[number] = { name: value.name, ...(isText(value.group, 32) ? { group: value.group } : {}), ...(isText(value.description, 300) ? { description: value.description } : {}),
                    ...(Array.isArray(value.tags) ? { tags: value.tags.filter(t => isText(t, 40)).slice(0, 12) } : {}) };
            }
            presets = Object.keys(clean).length ? clean : undefined;
            const last = Math.max(0, ...Object.keys(clean).map(Number)), count = map.presetName?.programs ?? 128;
            if (last > count) warnings.push(`presets go up to ${last} but only ${count} can be selected: set presetName.programs and the bank select`);
        }
    }

    const patches = config.patches;
    if (patches !== undefined) {
        const row = list => Array.isArray(list) && list.length === patches.nrpns.length && list.every(v => v === null || inRange(v, 0, 16383));
        if (!isObject(patches) || !Array.isArray(patches.nrpns) || !patches.nrpns.every(n => inRange(n, 0, 16383)) || !isObject(patches.patches) ||
            !Object.entries(patches.patches).every(([number, list]) => /^[1-9]\d{0,4}$/.test(number) && row(list))) problems.push('patches must be { nrpns: [numbers], patches: { "<preset>": [a value 0-16383 or null for each of them] } }');
    }
    if (map.ccFunctions !== undefined && !(isObject(map.ccFunctions) && Object.values(map.ccFunctions).every(cc => inRange(cc, 0, 119)))) problems.push('ccFunctions must map a function (volume, pan, cutoff, resonance) to its cc 0-119');

    if (!problems.length && map.ui !== undefined) {
        // The layout is tried out, so a mistake shows at import and not as an empty panel.
        try {
            if (map.ui.stages !== undefined && !Array.isArray(map.ui.stages)) throw new Error('stages must be a list');
            const key = c => `${c.cc} ${c.sndp}`;
            const placed = new Set(buildStages(controls, map.ui).flatMap(s => s.modules).flatMap(m => m.groups).flatMap(g => g.controls.map(key)));
            const missing = map.ui.stages?.length ? controls.filter(c => !placed.has(key(c)) && !c.header && c.section !== 'matrix' && c.section !== 'arp').map(c => c.name) : [];
            if (missing.length) warnings.push(`not placed by the ui layout: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ` and ${missing.length - 10} more` : ''}`);
        } catch (error) { problems.push(`ui layout: ${error.message}`); }
    }
    const names = controls.map(c => `${c?.section ?? ''} ${String(c?.name).toLowerCase()}`);
    const repeated = [...new Set(controls.filter((c, i) => names.indexOf(names[i]) !== i).map(c => c?.name))];
    if (repeated.length) warnings.push(`control names used more than once: ${repeated.slice(0, 10).join(', ')}`);
    if (problems.length) throw new DeviceConfigError(problems);
    return { id, name: name.trim(), match, parts, savedSounds: config.savedSounds === true || undefined, map, presetSource: isText(config.presetSource, 2000) ? config.presetSource : undefined, presets, patches, warnings };
}

/** What importing `config` would take over, as sentences; `ports` are the connected outputs, `devices` those already configured. */
export function importConflicts(config, { ports = [], devices = [], port } = {}) {
    const hits = (match, text) => match.some(m => String(text).toLowerCase().includes(m));
    const reasons = [];
    if (port && !hits(config.match, port)) reasons.push(`"${config.name}" is made for ports named ${config.match.map(m => `"${m}"`).join(', ')}, not for "${port}".`);
    const same = devices.find(d => d.id === config.id);
    if (same) reasons.push(`It replaces the configuration "${same.name}".`);
    const mine = ports.filter(name => hits(config.match, name));
    const other = devices.find(d => d.id !== config.id && (d.match.some(m => hits(config.match, m)) || config.match.some(m => hits(d.match, m)) || [port, ...mine].some(name => name && hits(d.match, name))));
    if (other) reasons.push(`It is used instead of the configuration "${other.name}" where both fit.`);
    return reasons;
}

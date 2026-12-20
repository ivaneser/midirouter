import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { classifySynthPortName, MAP_FILES, MULTITIMBRAL_PARTS, FIXED_PARTS, SAVED_SOUND_FILES, BUILT_IN_MATCH, registerDevices, importedDevices, flattenControls, dropdownRaw, dropdownIndex } from './frontend/js/synth-catalog.js';
import { CONFIG_FORMAT, CONFIG_VERSION, DeviceConfigConflict, importConflicts, portBaseName, readDeviceConfig } from './device-config.js';

const normalize = text => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Control maps (device_maps/*.json) and optional preset catalogs (device_maps/presets/*.json),
// looked up by output port name. Maps are read once and cached.
export class DeviceCatalog {
    constructor(directory) {
        this.directory = directory;
        this.cache = new Map();
        this.reload();
    }

    // Imported devices are files of their own beside the shipped maps (git-ignored): user_<id>.json is the map with
    // `importedDevice` (name, port names, parts), presets/user_<id>.json its presets. Reads them again.
    reload() {
        this.cache.clear();
        const devices = [];
        for (const name of existsSync(this.directory) ? readdirSync(this.directory) : []) {
            const file = /^(user_[\w-]+)\.json$/.exec(name)?.[1];
            if (!file) continue;
            try {
                const { importedDevice } = this._load(join(this.directory, name));
                if (Array.isArray(importedDevice?.match)) devices.push({ ...importedDevice, model: file, file });
            } catch (error) { console.error(`[DEVICES] ${name} cannot be read: ${error.message}`); }
        }
        registerDevices(devices.sort((a, b) => (b.importedAt ?? 0) - (a.importedAt ?? 0)));
    }

    imported() { return importedDevices(); }

    _write(path, value) {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(`${path}.tmp`, JSON.stringify(value));
        renameSync(`${path}.tmp`, path);
    }

    // Take over a configuration file (object or text, see device-config.js). `port`: for this port, whatever names
    // the file lists. Throws DeviceConfigError, or DeviceConfigConflict unless `replace` is set.
    importDevice(input, { port, replace = false, ports = [] } = {}) {
        const config = readDeviceConfig(input, { port });
        const conflicts = importConflicts(config, { ports, imported: this.imported(), port });
        if (conflicts.length && !replace) throw new DeviceConfigConflict(conflicts);
        if (port && !config.match.some(m => port.toLowerCase().includes(m))) config.match.push(portBaseName(port));
        const { id, name, match, parts, savedSounds, map, presets, warnings } = config;
        const file = `user_${id}`, presetPath = join(this.directory, 'presets', `${file}.json`);
        const newest = Math.max(0, ...this.imported().map(d => d.importedAt ?? 0));
        // Presets first: the map is what makes the device known.
        if (presets) this._write(presetPath, { model: map.model ?? name, presets }); else rmSync(presetPath, { force: true });
        this._write(join(this.directory, `${file}.json`), { ...map, model: map.model ?? name, importedDevice: { id, name, match, parts, savedSounds, importedAt: Math.max(Date.now(), newest + 1) } });
        this.reload();
        return { id, name, match, file, parts: Array.isArray(parts) ? parts.map(p => p.name) : parts ?? null, controls: flattenControls(map).length, presets: Object.keys(presets ?? {}).length,
            connected: ports.filter(p => classifySynthPortName(p).model === file), replaced: conflicts, warnings };
    }

    // Forget an imported device; a built-in configuration for its ports is used again. False when there is none.
    removeDevice(id) {
        const device = this.imported().find(d => d.id === id);
        if (!device) return false;
        rmSync(join(this.directory, `${device.file}.json`), { force: true });
        rmSync(join(this.directory, 'presets', `${device.file}.json`), { force: true });
        this.reload();
        return true;
    }

    // The configuration file of a model (built in or imported) as an object, or null.
    exportDevice(model, { presets = true } = {}) {
        const file = MAP_FILES[model];
        const path = file && join(this.directory, `${file}.json`);
        if (!path || !existsSync(path)) return null;
        const { importedDevice, ...map } = JSON.parse(readFileSync(path, 'utf8'));   // not the cached map: forPort adds to it
        const parts = FIXED_PARTS[model] ?? MULTITIMBRAL_PARTS[model];
        let names;
        if (presets) {
            const learned = this._learned(file);
            names = { ...this._load(join(this.directory, 'presets', `${file}.json`))?.presets };
            for (const number of Object.keys({ ...names, ...learned })) names[number] = this._withInfo(file, number, { ...names[number], ...learned[number] });
            for (const number of Object.keys(names)) if (!names[number].name) delete names[number];
        }
        return {
            format: CONFIG_FORMAT, version: CONFIG_VERSION, id: importedDevice?.id ?? model, name: importedDevice?.name ?? `${map.manufacturer} ${map.model}`,
            match: importedDevice?.match ?? BUILT_IN_MATCH[model], ...(parts ? { parts } : {}), ...(SAVED_SOUND_FILES[model] ? { savedSounds: true } : {}),
            map, ...(names && Object.keys(names).length ? { presets: names } : {}),
        };
    }

    // Preset names this machine learned from the device itself.
    _learned(file) {
        try { return JSON.parse(readFileSync(join(this.directory, 'learned', `${file}.json`), 'utf8')).presets ?? {}; } catch { return {}; }
    }

    _load(path) {
        if (!this.cache.has(path)) {
            this.cache.set(path, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
        }
        return this.cache.get(path);
    }

    // { model, map, presets } for a supported port name, else null.
    forPort(portName) {
        const { supported, model } = classifySynthPortName(portName);
        const file = supported && MAP_FILES[model];
        if (!file) return null;
        const map = this._load(join(this.directory, `${file}.json`));
        if (!map) return null;
        map.controls = flattenControls(map);
        const shipped = this._load(join(this.directory, 'presets', `${file}.json`));
        if (!shipped?.presets || !Object.keys(this._info(file)).length) return { model, map, presets: shipped };
        const presets = Object.fromEntries(Object.entries(shipped.presets).map(([n, p]) => [n, this._info(file)[n] ? this._withInfo(file, n, p) : p]));
        return { model, map, presets: { ...shipped, presets } };
    }

    // The stored patch of a preset (1-based number) as [[nrpn, raw], ...], from device_maps/presets/<file>-patches.json
    // (written by scripts/profile-patches.mjs), or null when it was not profiled.
    storedPatch(portName, number) {
        const { supported, model } = classifySynthPortName(portName);
        const file = supported && MAP_FILES[model];
        const data = file ? this._load(join(this.directory, 'presets', `${file}-patches.json`)) : null;
        const raws = data?.patches?.[String(number)];
        return raws ? data.nrpns.map((nrpn, i) => [nrpn, raws[i]]).filter(([, raw]) => raw !== null) : null;
    }

    // Corrections of descriptions, groups and tags (made through MCP) are per machine and never touch the
    // shipped catalog: they live in `learned/<file>.info.json` (git-ignored) as { presets: { "<n>": { group,
    // description, tags } } }; null removes a shipped value.
    _info(file) {
        const path = join(this.directory, 'learned', `${file}.info.json`);
        if (!this.info) this.info = new Map();
        if (!this.info.has(file)) this.info.set(file, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).presets ?? {} : {});
        return this.info.get(file);
    }

    // The shipped preset with this machine's corrections applied (the favourite tag always stays).
    _withInfo(file, number, preset) {
        const merged = { ...preset };
        for (const [key, value] of Object.entries(this._info(file)[String(number)] ?? {})) {
            if (value === null || (Array.isArray(value) && !value.length)) delete merged[key]; else merged[key] = value;
        }
        if (preset.tags?.includes('favorite') && !merged.tags?.includes('favorite')) merged.tags = [...(merged.tags ?? []), 'favorite'];
        return merged;
    }

    // Corrects the description, sound group and/or tags of one preset (1-based number) of the catalog `file`
    // and saves them for this machine. Each field that is given replaces the shipped one; '' (or [] for tags)
    // removes it. Returns the resulting { name, group, description, tags }, or null when there is no such preset.
    setPresetInfo(file, number, { group, description, tags }) {
        if (!/^[\w-]+$/.test(file)) return null;
        const preset = this._load(join(this.directory, 'presets', `${file}.json`))?.presets?.[String(number)];
        if (!preset) return null;
        const info = this._info(file);
        const entry = { ...info[String(number)] };
        if (group !== undefined) entry.group = group || null;
        if (description !== undefined) entry.description = description || null;
        if (tags !== undefined) entry.tags = tags.length ? tags : null;
        info[String(number)] = entry;
        mkdirSync(join(this.directory, 'learned'), { recursive: true });
        const path = join(this.directory, 'learned', `${file}.info.json`);
        writeFileSync(`${path}.tmp`, JSON.stringify({ presets: info }));
        renameSync(`${path}.tmp`, path);
        const merged = this._withInfo(file, number, preset);
        return { name: merged.name, group: merged.group ?? null, description: merged.description ?? null, tags: merged.tags ?? [] };
    }

    // Favourite presets of a device map are kept per machine in `learned/<file>.favorites.json` (git-ignored) as
    // { numbers: [1-based preset numbers] }. Without that file the shipped catalog's "favorite" tags are used.
    favorites(file) {
        if (!/^[\w-]+$/.test(file)) return [];
        const path = join(this.directory, 'learned', `${file}.favorites.json`);
        if (existsSync(path)) {
            try { return [...new Set(JSON.parse(readFileSync(path, 'utf8')).numbers.filter(Number.isInteger))].sort((a, b) => a - b); } catch { return []; }
        }
        const presets = this._load(join(this.directory, 'presets', `${file}.json`))?.presets;
        return Object.entries(presets ?? {}).filter(([, p]) => p.tags?.includes('favorite')).map(([number]) => Number(number)).sort((a, b) => a - b);
    }

    // Stars or unstars one preset (1-based number); false when there is no such preset. The shipped catalog is not touched.
    setFavorite(file, number, favorite) {
        if (!/^[\w-]+$/.test(file) || !this._load(join(this.directory, 'presets', `${file}.json`))?.presets?.[String(number)]) return false;
        const numbers = new Set(this.favorites(file));
        if (favorite) numbers.add(Number(number)); else numbers.delete(Number(number));
        mkdirSync(join(this.directory, 'learned'), { recursive: true });
        const path = join(this.directory, 'learned', `${file}.favorites.json`);
        writeFileSync(`${path}.tmp`, JSON.stringify({ numbers: [...numbers].sort((a, b) => a - b) }));
        renameSync(`${path}.tmp`, path);
        return true;
    }
}

// Find one output by exact id, exact name, or unique case-insensitive name fragment.
export function resolveOutput(outputs, query) {
    const wanted = String(query ?? '').trim();
    if (!wanted) throw new Error('device is required (use list_devices)');
    const exact = outputs.filter(o => o.id === wanted || o.name === wanted);
    if (exact.length === 1) return exact[0];
    const fragment = normalize(wanted);
    const partial = outputs.filter(o => normalize(o.name).includes(fragment));
    if (partial.length === 1) return partial[0];
    const names = (partial.length ? partial : outputs).map(o => o.name).join('; ');
    throw new Error(partial.length > 1
        ? `device "${wanted}" is ambiguous: ${names}`
        : `no connected output matches "${wanted}". Connected outputs: ${names || 'none'}`);
}

// A control by CC number (or NRPN number with key 'nrpn') or by name ("filter_cutoff",
// "Filter Cutoff" and "cutoff" all match).
export function findControl(controls, ref, key = 'cc') {
    if (typeof ref === 'number' || /^\d+$/.test(String(ref).trim())) {
        const number = Number(ref);
        const control = controls.find(c => c[key] === number);
        if (!control) throw new Error(`no control with ${key.toUpperCase()} ${number}`);
        return control;
    }
    const wanted = normalize(ref);
    const exact = controls.filter(c => normalize(c.name) === wanted);
    if (exact.length === 1) return exact[0];
    const partial = controls.filter(c => normalize(c.name).includes(wanted));
    if (partial.length === 1) return partial[0];
    throw new Error(partial.length > 1
        ? `parameter "${ref}" is ambiguous: ${partial.map(c => c.name).join(', ')}`
        : `unknown parameter "${ref}"`);
}

const offsetOf = control => (Number(control.min) < 0 ? -Number(control.min) : 0);

// Turn a user value into the raw CC byte, exactly as the UI knobs do:
// sliders take display values (signed ranges add an offset), dropdowns an option index or
// label, toggles a boolean.
export function encodeControlValue(control, value) {
    let display;
    if (control.type === 'toggle') {
        if (typeof value === 'boolean') display = value ? 127 : 0;
        else if (typeof value === 'string' && /^(on|off)$/i.test(value)) display = /^on$/i.test(value) ? 127 : 0;
        else display = Number(value);
    } else if (control.type === 'dropdown' && typeof value === 'string' && !/^-?\d+(\.\d+)?$/.test(value.trim())) {
        const index = (control.options || []).findIndex(o => normalize(o) === normalize(value));
        if (index < 0) throw new Error(`"${control.name}" options: ${(control.options || []).join(', ')}`);
        display = index + Number(control.min || 0);
    } else {
        display = Number(value);
    }
    if (!Number.isFinite(display)) throw new Error(`value for "${control.name}" must be a number`);
    const low = control.type === 'toggle' ? 0 : Number(control.min ?? 0);
    const high = control.type === 'toggle' ? 127 : Number(control.max ?? 127);
    const clamped = Math.max(low, Math.min(high, Math.round(display)));
    const raw = control.type === 'dropdown' && Array.isArray(control.values)
        ? dropdownRaw(control, clamped - Number(control.min || 0))
        : Math.max(0, Math.min(127, clamped + offsetOf(control)));
    return { display: clamped, raw };
}

// NRPN parameters of a map (controls_nrpn.parameters entries that carry an nrpn number).
export function nrpnControls(map) {
    return (map?.controls_nrpn?.parameters || []).filter(p => Number.isInteger(p.nrpn));
}

// Turn a user value into NRPN writes [{ nrpn, raw }] (raw is 14-bit). Values are in the synth's
// units: sliders with a scale are sent as (value - min) * scale, other sliders and dropdowns as
// the value itself; text is one character code per consecutive NRPN, padded with spaces.
export function encodeNrpnValue(control, value) {
    if (control.type === 'text') {
        const text = String(value ?? '');
        if (!/^[\x20-\x7E]*$/.test(text)) throw new Error(`"${control.name}" takes plain ASCII text`);
        const display = text.slice(0, control.maxLength).padEnd(control.maxLength, ' ');
        return { display: display.trimEnd(), writes: [...display].map((ch, i) => ({ nrpn: control.nrpn + i, raw: ch.charCodeAt(0) })) };
    }
    let display;
    if (control.type === 'dropdown' && typeof value === 'string' && !/^-?\d+(\.\d+)?$/.test(value.trim())) {
        const index = (control.options || []).findIndex(o => normalize(o) === normalize(value));
        if (index < 0) throw new Error(`"${control.name}" options: ${(control.options || []).join(', ')}`);
        display = index + Number(control.min || 0);
    } else {
        display = Number(value);
    }
    if (!Number.isFinite(display)) throw new Error(`value for "${control.name}" must be a number`);
    const min = Number(control.min ?? 0);
    const clamped = Math.max(min, Math.min(Number(control.max ?? 16383), display));
    const raw = control.scale ? Math.round((clamped - min) * control.scale) : Math.round(clamped);
    if (raw < 0 || raw > 16383) throw new Error(`"${control.name}" value is outside the NRPN range`);
    const shown = control.scale ? Math.round((min + raw / control.scale) * control.scale) / control.scale : raw;
    if (control.type === 'dropdown') return { display: { value: shown, option: control.options?.[shown - min] }, writes: [{ nrpn: control.nrpn, raw }] };
    return { display: shown, writes: [{ nrpn: control.nrpn, raw }] };
}

// Remembered raw NRPN values (Map nrpn -> raw) back to the value encodeNrpnValue displayed.
export function decodeNrpnValue(control, raws) {
    if (control.type === 'text') {
        const codes = Array.from({ length: control.maxLength }, (_, i) => raws.get(control.nrpn + i));
        return codes.some(code => code === undefined) ? undefined : String.fromCharCode(...codes).trimEnd();
    }
    const raw = raws.get(control.nrpn);
    if (raw === undefined) return undefined;
    const min = Number(control.min ?? 0);
    const value = control.scale ? Math.round((min + raw / control.scale) * control.scale) / control.scale : raw;
    return control.type === 'dropdown' ? { value, option: control.options?.[value - min] } : value;
}

// Raw CC byte back to what the UI displays.
export function decodeControlValue(control, raw) {
    if (raw === undefined) return undefined;
    if (control.type === 'toggle') return raw > 0;
    const display = raw - offsetOf(control);
    if (control.type === 'dropdown') {
        const index = dropdownIndex(control, display);
        return { value: index + Number(control.min || 0), option: (control.options || [])[index] };
    }
    return display;
}

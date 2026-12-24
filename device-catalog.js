import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { deviceOfPort, deviceById, registerDevices, registeredDevices, flattenControls, dropdownRaw, dropdownIndex } from './frontend/js/synth-catalog.js';
import { CONFIG_FORMAT, CONFIG_VERSION, DeviceConfigConflict, importConflicts, portBaseName, readDeviceConfig } from './device-config.js';

const normalize = text => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// The instruments this router has a configuration for, one set of files per instrument, named by its id:
//   <id>.json          the control map, with `device` (name, port names, parts) as its header
//   presets/<id>.json  preset names and groups       patches/<id>.json  the NRPN values of every preset
//   learned/<id>.*     what this machine learned from the device, corrections and favourites
// The folder belongs to the machine (not in git). Only the files of instruments in use are kept in memory.
export class DeviceCatalog {
    constructor(directory) {
        this.directory = directory;
        this.cache = new Map();
        this.reload();
    }

    // Read the installed instruments again. The newest import comes first: it is used where several fit a port.
    reload() {
        this.cache.clear();
        this.starred = new Map();
        const found = [];
        for (const name of existsSync(this.directory) ? readdirSync(this.directory).sort() : []) {
            const id = /^([\w-]+)\.json$/.exec(name)?.[1];
            if (!id) continue;
            try {
                const { device, sequencer, samples } = this._read(this._path(id));   // only the header stays in memory
                if (Array.isArray(device?.match)) found.push({ ...device, id, ...(sequencer ? { sequencer } : {}), ...(samples ? { sampler: true } : {}) });
            } catch (error) { console.error(`[DEVICES] ${name} cannot be read: ${error.message}`); }
        }
        registerDevices(found.sort((a, b) => (b.importedAt ?? 0) - (a.importedAt ?? 0)));
    }

    devices() { return registeredDevices(); }

    _path(id, folder = '') { return join(this.directory, folder, `${id}.json`); }

    _write(path, value) {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(`${path}.tmp`, JSON.stringify(value));
        renameSync(`${path}.tmp`, path);
    }

    // Take over a configuration file (object or text, see device-config.js). `port`: for this port, whatever names
    // the file lists. Throws DeviceConfigError, or DeviceConfigConflict unless `replace` is set.
    importDevice(input, { port, replace = false, ports = [] } = {}) {
        const config = readDeviceConfig(input, { port });
        const conflicts = importConflicts(config, { ports, devices: this.devices(), port });
        if (conflicts.length && !replace) throw new DeviceConfigConflict(conflicts);
        if (port && !config.match.some(m => port.toLowerCase().includes(m))) config.match.push(portBaseName(port));
        const newest = Math.max(0, ...this.devices().map(d => d.importedAt ?? 0));
        this._store(config, { importedAt: Math.max(Date.now(), newest + 1) });
        this.reload();
        const { id, name, match, parts, map, presets, warnings } = config;
        return { id, name, match, parts: Array.isArray(parts) ? parts.map(p => p.name) : parts ?? null, controls: flattenControls(map).length, presets: Object.keys(presets ?? {}).length,
            connected: ports.filter(p => deviceOfPort(p)?.id === id), replaced: conflicts, warnings };
    }

    _store({ id, name, match, parts, savedSounds, presetSource, map, presets, patches }, origin) {
        // The map last: it is what makes the device known.
        if (presets) this._write(this._path(id, 'presets'), { source: presetSource, presets }); else rmSync(this._path(id, 'presets'), { force: true });
        if (patches) this._write(this._path(id, 'patches'), patches); else rmSync(this._path(id, 'patches'), { force: true });
        this._write(this._path(id), { ...map, model: map.model ?? name, device: { id, name, match, parts, savedSounds, ...origin } });
    }

    // What the files of the library are for: [{ file, version, id, name, match }]. Read once; the files themselves
    // (names, patches) are not kept in memory.
    _libraryIndex(folder) {
        if (this.library?.folder === folder) return this.library.files;
        const files = [];
        for (const file of existsSync(folder) ? readdirSync(folder).filter(f => f.endsWith('.json')).sort() : []) {
            try {
                const text = readFileSync(join(folder, file), 'utf8');
                const { id, name, match } = readDeviceConfig(text);
                files.push({ file, version: createHash('sha256').update(text).digest('hex').slice(0, 16), id, name, match });
            } catch (error) { console.error(`[DEVICES] ${file} cannot be imported: ${error.message}`); }
        }
        this.library = { folder, files };
        return files;
    }

    // Call whenever the connected ports change. A library file is imported when its instrument is connected for the
    // first time (`ports`: port names; left out: every file). From then on it is a device like any other: replaced it
    // stays so, removed it stays so until it is connected anew, and left as it was it follows its file when that changes. `.library.json` remembers
    // the imported versions. Returns the imported ids.
    importLibrary(folder, ports) {
        const statePath = join(this.directory, '.library.json');
        let saved = {};
        try { saved = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* the first start */ }
        const known = { ...(saved.files ?? saved) };
        const before = JSON.stringify(known), done = [];
        const portsOf = match => ports.filter(port => match.some(m => port.toLowerCase().includes(m)));
        for (const { file, version, id, match } of this._libraryIndex(folder)) {
            const installed = deviceById(id);
            const untouched = installed && installed.library === known[file];
            if (known[file] && !saved.files && untouched && ports && !portsOf(match).length) {
                // Earlier versions imported the whole library at the start: undo it for what is not connected.
                this.removeDevice(id);
                delete known[file];
                continue;
            }
            // Removed here and not connected (any more): the next time it is connected it is new again.
            if (known[file] && !installed && ports && !portsOf(match).length) delete known[file];
            if (known[file] === version) continue;
            // Not connected, or the user has another configuration for that port.
            if (!known[file] && !installed && ports && portsOf(match).every(port => deviceOfPort(port))) continue;
            if (known[file] ? untouched : !installed) {
                try { this._store(readDeviceConfig(readFileSync(join(folder, file), 'utf8')), { importedAt: 0, library: version }); done.push(id); }
                catch (error) { console.error(`[DEVICES] ${file} cannot be imported: ${error.message}`); continue; }
            }
            known[file] = version;
        }
        if (done.length) this.reload(); else this.cache.clear();   // maps of unplugged instruments need not stay in memory
        if (!saved.files || JSON.stringify(known) !== before) this._write(statePath, { files: known });
        return done;
    }

    // Library files without a device here: [{ id, name, match }]. They are imported when the instrument is connected.
    inLibrary() {
        return (this.library?.files ?? []).filter(({ id }) => !deviceById(id)).map(({ id, name, match }) => ({ id, name, match }));
    }

    // Forget a device. What was learned from it stays for a later import. False when there is none.
    removeDevice(id) {
        if (!deviceById(id)) return false;
        for (const folder of ['', 'presets', 'patches']) rmSync(this._path(id, folder), { force: true });
        this.reload();
        return true;
    }

    // The configuration file of a device as an object, or null.
    exportDevice(id) {
        if (!deviceById(id)) return null;
        const { device, ...map } = JSON.parse(readFileSync(this._path(id), 'utf8'));   // not the cached map: forPort adds to it
        const shipped = this._read(this._path(id, 'presets')), patches = this._read(this._path(id, 'patches'));
        const learned = this._learned(id);
        const presets = { ...shipped?.presets };
        for (const number of Object.keys({ ...presets, ...learned })) presets[number] = this._withInfo(id, number, { ...presets[number], ...learned[number] });
        for (const number of Object.keys(presets)) if (!presets[number].name) delete presets[number];
        return {
            format: CONFIG_FORMAT, version: CONFIG_VERSION, id, name: device.name, match: device.match,
            ...(device.parts ? { parts: device.parts } : {}), ...(device.savedSounds ? { savedSounds: true } : {}), map,
            ...(shipped?.source ? { presetSource: shipped.source } : {}), ...(Object.keys(presets).length ? { presets } : {}), ...(patches ? { patches } : {}),
        };
    }

    // Preset names this machine learned from the device itself.
    _learned(file) {
        try { return JSON.parse(readFileSync(join(this.directory, 'learned', `${file}.json`), 'utf8')).presets ?? {}; } catch { return {}; }
    }

    _read(path) { return this.cache.get(path) ?? (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null); }

    _load(path) {
        if (!this.cache.has(path)) this.cache.set(path, this._read(path));
        return this.cache.get(path);
    }

    // The control map alone (`controls` is the list of all its sections): cheap enough for every MIDI message.
    mapFor(portName) {
        const id = deviceOfPort(portName)?.id;
        const map = id ? this._load(this._path(id)) : null;
        if (map && !map.listed) { map.controls = flattenControls(map); Object.defineProperty(map, 'listed', { value: true }); }
        return map;
    }

    // { model (the id), map, presets } for a port name with a configuration, else null.
    forPort(portName) {
        const file = deviceOfPort(portName)?.id;
        const map = this.mapFor(portName);
        if (!map) return null;
        const shipped = this._load(join(this.directory, 'presets', `${file}.json`));
        if (!shipped?.presets || !Object.keys(this._info(file)).length) return { model: file, map, presets: shipped };
        const presets = Object.fromEntries(Object.entries(shipped.presets).map(([n, p]) => [n, this._info(file)[n] ? this._withInfo(file, n, p) : p]));
        return { model: file, map, presets: { ...shipped, presets } };
    }

    // The stored patch of a preset (1-based number) as [[nrpn, raw], ...], from patches/<id>.json
    // (`patches` of the configuration file, see scripts/profile-patches.mjs), or null when it was not profiled.
    storedPatch(portName, number) {
        const file = deviceOfPort(portName)?.id;
        const data = file ? this._load(this._path(file, 'patches')) : null;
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
        if (!this.starred.has(file)) {
            const presets = this._read(this._path(file, 'presets'))?.presets;
            this.starred.set(file, Object.entries(presets ?? {}).filter(([, p]) => p.tags?.includes('favorite')).map(([number]) => Number(number)).sort((a, b) => a - b));
        }
        return this.starred.get(file);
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

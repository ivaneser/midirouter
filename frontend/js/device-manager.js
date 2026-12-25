/* === Device Manager — MIDI device management === */
import { attachMidiKnob } from './midi-knob.js?v=27';
import { planWidgets, createXYPad, createAdsrGraph } from './synth-widgets.js?v=5';
import { planNrpnWidgets, createNrpnWidget } from './nrpn-widgets.js?v=24';
import { planUniversal, createUniversalWidget, createBars, createKnobs, isSlider } from './universal-widgets.js?v=14';
import { connectedDevices, uniquePorts } from './connected-devices.js';
import { groupSynthControls } from './synth-layout.js?v=24';
import { buildStages } from './synth-stages.js?v=5';
import { deviceChannelKey, validMidiChannel } from './device-channels.js';

import {
    buildMidiCcBytes,
    getControlsForModel,
    renderControlDefinition,
    partCount,
    fixedTracks,
    fixedPart,
    controlsForPart,
    dropdownRaw,
    dropdownIndex,
    buildSysexParamBytes,
    deviceOfPort,
    registerDevices,
    registeredDevices,
    partTypesOf,
    setPartTypes,
} from './synth-catalog.js?v=37';
import { configButtons } from './device-config-ui.js?v=4';

// CC knob position (0-127) for a raw 14-bit NRPN value: the parameter's value (min + raw / scale, or raw
// when it has no scale) placed in its range.
function ccFromNrpn({ nrpnMin, nrpnMax, nrpnScale }, raw) {
    const min = Number(nrpnMin), max = Number(nrpnMax), scale = Number(nrpnScale) || 0;
    const value = scale ? min + raw / scale : raw;
    return Math.max(0, Math.min(127, Math.round((value - min) / (max - min) * 127)));
}

// The same value as the parameter's own number (what the synth displays), snapped to the raw step.
function nativeFromNrpn({ nrpnMin, nrpnMax, nrpnScale }, raw) {
    const scale = Number(nrpnScale) || 0;
    return scale ? Number(nrpnMin) + raw / scale : raw;
}

function nativeFromCc({ nrpnMin, nrpnMax, nrpnScale }, cc) {
    const min = Number(nrpnMin), max = Number(nrpnMax), scale = Number(nrpnScale) || 0;
    const value = min + cc / 127 * (max - min);
    return scale ? Math.round(value * scale) / scale : Math.round(value);
}

// Raw 14-bit NRPN value of a parameter-unit value.
function rawFromNative({ nrpnMin, nrpnScale }, value) {
    const scale = Number(nrpnScale) || 0;
    return scale ? Math.round((value - Number(nrpnMin)) * scale) : Math.round(value);
}

// The group with the user's own sounds in the preset lists (no catalog has a group of that name).
const USER_SOUNDS = '@user';

export class DeviceManager {
    constructor() {
        this.inputs = [];   // [{id, name}]
        this.outputs = [];  // [{id, name}]
        this.onStateChange = null;
        this.sampler = null;         // the pads of a sampler track (sampler.js): { panel, show(name) }
        this._samplerCards = new Map();   // instrument -> opens the card of its sampler track
        this._samplerOpen = null;    // the instrument in whose card that panel is
        this._synthControlCache = new Map();
        this._headerKnobs = [];   // the volume, pan and mute controls in the headers of the parts now shown
        // Last value sent per device+CC, so a re-opened panel shows what the synth was set to.
        this._controlValues = new Map();
        this._readPorts = new Set();   // instruments whose knob values the router reads
        // NRPN values (raw, 14-bit) per device+channel+NRPN, from sessions and the MCP server. A knob whose
        // control names an NRPN shows it. _nrpnSeen is the last value the server reported, so a repeated
        // state message does not undo a knob moved since.
        this._nrpnValues = new Map();
        this._nrpnSeen = new Map();
        // SysEx sound parameters (the Blofeld's matrix and effect types) per device+channel+parameter index,
        // from the preset's sound dump and from what this page sent; and each model's SysEx description.
        this._sndpValues = new Map();
        this._sysexByModel = new Map();
        this.channels = {};
        this.programs = new Map();
        this.reportedPrograms = new Map(); // what the router last reported per `${baseKey}:${channel}`
        this.followPresets = new Set();    // keys whose preset changed elsewhere: their lists move to its group
        this.presetNames = new Map();
        this.presetCounts = new Map();
        this.presetFiles = new Map();      // baseKey -> device map file name
        this.userPresets = new Map();      // file -> { id: { name, group, controls } } saved on the router
        this.userPresetChosen = new Map(); // `${target}:${channel}` -> id of the preset last loaded
        this.presetGroups = new Map();     // baseKey -> { number: group } (sound categories), when the catalog has them
        this.favorites = new Map();        // device map file -> Set of starred presets (1-based numbers), kept on the router
        this.favoritesVersion = 0;
        this.ownSounds = new Map();        // baseKey -> [{ preset, name, group, range }]: sounds the user made or loaded into the instrument
        this.presetCatalogs = new Map();   // baseKey -> { number: name } from device_maps/presets, when the device has one
    }

    async loadPresetCount(dev) {
        const model = deviceOfPort(dev.name)?.id;
        const file = model;
        if (!file || this.presetCounts.has(deviceChannelKey(dev.name))) return;
        try {
            const map = await (await fetch(`/device_maps/${file}.json`)).json();
            if (map.presetName?.programs > 128) this.presetCounts.set(deviceChannelKey(dev.name), map.presetName.programs);
        } catch (_) { /* keep 128 presets */ }
    }

    // Factory preset names shipped for a device (device_maps/presets), for the preset drop-down.
    async loadPresetCatalog(dev) {
        const model = deviceOfPort(dev.name)?.id;
        const file = model;
        const key = deviceChannelKey(dev.name);
        if (!file || this.presetCatalogs.has(key)) return;
        this.presetCatalogs.set(key, {});
        this.presetFiles.set(key, file);
        const names = {}, groups = {};
        // Shipped names first, then what this machine learned from the device (which wins).
        for (const url of [`/device_maps/presets/${file}.json`, `/device_maps/learned/${file}.json`, `/device_maps/learned/${file}.info.json`]) {
            try {
                const response = await fetch(url);
                if (!response.ok) continue;
                for (const [number, preset] of Object.entries((await response.json()).presets || {})) {
                    if (preset.name) names[number] = preset.name;
                    if (preset.group) groups[number] = preset.group; else if (preset.group === null) delete groups[number];
                }
            } catch (_) { /* no catalog: numbers and names learned from the device */ }
        }
        if (!Object.keys(names).length) return;
        this.presetCatalogs.set(key, names);
        if (Object.keys(groups).length) this.presetGroups.set(key, groups);
        this.refreshPresetLabels();
    }

    // The user's own sounds that the tracks with the presets `range` can play.
    _ownSoundsOf(baseKey, range) {
        return (this.ownSounds.get(baseKey) || []).filter(sound => !range || String(sound.range) === String(range));
    }

    _presetGroup(baseKey, number) {
        return this.presetGroups.get(baseKey)?.[String(number)] || this.ownSounds.get(baseKey)?.find(sound => sound.preset === number)?.group || '';
    }

    updateOwnSounds({ port, sounds }) {
        this.ownSounds.set(deviceChannelKey(port), sounds || []);
        this._setDeletingSound(null);   // also when its answer was lost with the connection
        this.refreshPresetLabels();
    }

    // The own sounds a track can play, each with a button that deletes it from the instrument. They need not be loaded for it.
    _ownSoundsList(dev, baseKey, range, label) {
        const list = document.createElement('div');
        list.className = 'own-sounds';
        list.setAttribute('aria-label', `${label}: own sounds`);
        list._draw = () => {
            const sounds = this._ownSoundsOf(baseKey, range());
            list.replaceChildren(...sounds.map(sound => {
                const row = document.createElement('div'), name = document.createElement('span'), remove = document.createElement('button');
                const deleting = this._deletingSound === `${dev.id}:${sound.preset}`;
                row.className = 'own-sound';
                name.textContent = `${sound.preset} · ${sound.name} (${sound.group})`;
                remove.type = 'button';
                remove.textContent = deleting ? 'Deleting…' : 'Delete';
                remove.disabled = Boolean(this._deletingSound);   // one at a time
                remove.setAttribute('aria-label', `Delete ${sound.name} from the instrument`);
                remove.addEventListener('click', () => {
                    if (window.app?.ws?.readyState !== WebSocket.OPEN) { window.app?.log?.('Connect to the router to delete a sound.'); return; }
                    if (!confirm(`Delete "${sound.name}" from ${dev.displayName}?\n\nIt cannot be undone. Projects and sessions that use this sound lose it.`)) return;
                    this._setDeletingSound(`${dev.id}:${sound.preset}`);
                    window.app.ws.send(JSON.stringify({ type: 'own-sound-delete', target: dev.id, preset: sound.preset, name: sound.name }));
                });
                row.append(name, remove);
                return row;
            }));
            if (sounds.length) return;
            const none = document.createElement('div');
            none.className = 'own-sound';
            none.textContent = 'No sounds of your own for this track.';
            list.appendChild(none);
        };
        list._draw();
        return list;
    }

    _setDeletingSound(key) {
        this._deletingSound = key;
        globalThis.document?.querySelectorAll?.('.own-sounds').forEach(list => list._draw());
    }

    ownSoundDeleted({ port, preset, name, ok, error }) {
        if (ok) this.ownSounds.set(deviceChannelKey(port), (this.ownSounds.get(deviceChannelKey(port)) || []).filter(sound => sound.preset !== preset));
        this._setDeletingSound(null);
        this.refreshPresetLabels();
        window.app?.log?.(ok ? `"${name}" is deleted from the instrument.` : `"${name}" is not deleted: ${error}`);
        if (!ok) window.alert?.(`"${name}" is not deleted: ${error}`);
    }

    // Presets (0-based programs) of a device that belong to a group; every program for "All" or when groups are unknown.
    // `range` ([first, last] preset numbers) keeps a track to the sounds its engine plays.
    programsInGroup(baseKey, group, count = this.presetCounts.get(baseKey) || 128, favoritesOnly = false, range = null) {
        const groups = this.presetGroups.get(baseKey);
        const own = this._ownSoundsOf(baseKey, range);
        if (group === USER_SOUNDS && !own.length) group = '';
        let list = group === USER_SOUNDS ? [] : Array.from({ length: count }, (_, index) => index);
        if (range) list = list.filter(index => index + 1 >= range[0] && index + 1 <= range[1]);
        if (group && groups) list = list.filter(index => groups[String(index + 1)] === group);
        list.push(...own.filter(sound => !group || !groups || group === USER_SOUNDS || sound.group === group).map(sound => sound.preset - 1));
        const starred = favoritesOnly ? this.favorites.get(this.presetFiles.get(baseKey)) : null;
        return favoritesOnly ? list.filter(index => starred?.has(index + 1)) : list;
    }

    // A preset's sound group was corrected (through MCP): the drop-downs follow.
    updatePresetInfo({ file, number, group }) {
        for (const [key, name] of this.presetFiles) {
            if (name !== file) continue;
            const groups = this.presetGroups.get(key) || {};
            if (group) groups[number] = group; else delete groups[number];
            this.presetGroups.set(key, groups);
        }
        this.refreshPresetLabels();
    }

    // The router sent the starred presets of a device map (on connect, and whenever anyone changes them).
    updateFavorites({ file, numbers }) {
        this.favorites.set(file, new Set(numbers || []));
        this.favoritesVersion++;
        this.refreshPresetLabels();
    }

    // Preset controls of an instrument without presets: group and preset drop-downs over the sounds the user
    // saved (a sound is the CCs touched since it was last cleared), with save, delete and clear buttons.
    _fillUserPresetControls(presets, el, dev, part, label, file) {
        const unitKey = this.unitKey(dev, part);
        const channel = () => this.channelForDevice(dev, part);
        const chosenKey = () => `${dev.id}:${channel()}`;
        const online = () => {
            if (window.app?.ws?.readyState === WebSocket.OPEN) return true;
            window.app?.log?.('Connect to the router to use presets.');
            return false;
        };
        const group = document.createElement('select');
        group.className = 'user-preset-group';
        group.dataset.file = file;
        group.setAttribute('aria-label', `${label} preset group`);
        group.title = 'Show only presets of this group';
        const storage = `user-preset-group:${unitKey}`;
        try { group.dataset.group = localStorage.getItem(storage) || ''; } catch { /* storage unavailable */ }
        const name = document.createElement('select');
        name.className = 'user-preset-name';
        name.dataset.file = file;
        name.setAttribute('aria-label', `${label} preset`);
        name.title = 'Your saved sounds for this instrument';
        name.chosenKey = chosenKey;
        name.dataset.group = group.dataset.group || '';
        group.addEventListener('change', () => {
            group.dataset.group = group.value;
            name.dataset.group = group.value;
            try { localStorage.setItem(storage, group.value); } catch { /* optional */ }
            this.refreshUserPresets();
        });
        name.addEventListener('change', () => {
            if (name.value === '' || !online()) { this.refreshUserPresets(); return; }
            this.userPresetChosen.set(chosenKey(), name.value);
            window.app.ws.send(JSON.stringify({ type: 'user-preset-load', file, target: dev.id, channel: channel(), id: name.value }));
        });
        const button = (text, title, onClick, className = '') => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = text;
            b.title = title;
            if (className) b.className = className;
            b.setAttribute('aria-label', `${label}: ${title}`);
            b.addEventListener('click', onClick);
            return b;
        };
        const current = () => this.userPresets.get(file)?.[this.userPresetChosen.get(chosenKey())];
        const save = button('💾', 'Save the controls you moved as a preset', () => {
            if (!online()) return;
            const presetName = window.prompt('Preset name', current()?.name || '');
            if (!presetName?.trim()) return;
            const presetGroup = window.prompt('Group (for example Pad, Bass, FX)', current()?.group || group.dataset.group || 'Misc');
            if (presetGroup === null) return;
            this._pendingUserPreset = { file, key: chosenKey(), name: presetName.trim().toLowerCase() };
            window.app.ws.send(JSON.stringify({ type: 'user-preset-save', file, target: dev.id, channel: channel(), name: presetName, group: presetGroup }));
        });
        const remove = button('🗑', 'Delete the selected preset', () => {
            const id = this.userPresetChosen.get(chosenKey()) || name.value;
            const preset = this.userPresets.get(file)?.[id];
            if (!preset || !online() || !window.confirm(`Delete preset "${preset.name}"?`)) return;
            this.userPresetChosen.delete(chosenKey());
            window.app.ws.send(JSON.stringify({ type: 'user-preset-delete', file, id }));
        });
        const clear = button('↺', 'Forget the controls moved so far: the next preset you save starts from nothing', () => {
            if (!online()) return;
            window.app.ws.send(JSON.stringify({ type: 'user-preset-clear', target: dev.id, channel: channel() }));
            this._discardControls(el, dev, part);
        }, 'device-program-reset');
        for (const child of [group, name, save, remove, clear]) presets.appendChild(child);
        this.refreshUserPresets();
    }

    // The saved presets of an instrument changed (saved, deleted, or sent on connect).
    updateUserPresets({ file, presets }) {
        this.userPresets.set(file, presets || {});
        const pending = this._pendingUserPreset;
        if (pending?.file === file) {
            const id = Object.keys(presets || {}).find(key => presets[key].name.toLowerCase() === pending.name);
            if (id) this.userPresetChosen.set(pending.key, id);
            this._pendingUserPreset = null;
        }
        this.refreshUserPresets();
    }

    refreshUserPresets() {
        document.querySelectorAll?.('.user-preset-group').forEach(select => {
            const saved = this.userPresets.get(select.dataset.file) || {};
            const groups = [...new Set(Object.values(saved).map(preset => preset.group))].sort((a, b) => a.localeCompare(b));
            if (select.dataset.group && !groups.includes(select.dataset.group)) select.dataset.group = '';
            select.replaceChildren(new Option('All', ''), ...groups.map(groupName => new Option(groupName, groupName)));
            select.value = select.dataset.group || '';
            select.hidden = groups.length === 0;
        });
        document.querySelectorAll?.('.user-preset-name').forEach(select => {
            const saved = this.userPresets.get(select.dataset.file) || {};
            const group = select.dataset.group || '';
            const shown = Object.keys(saved).filter(id => !group || saved[id].group === group)
                .sort((a, b) => saved[a].name.localeCompare(saved[b].name));
            select.replaceChildren(new Option(shown.length ? '—' : 'No saved presets', ''), ...shown.map(id => new Option(saved[id].name, id)));
            const chosen = this.userPresetChosen.get(select.chosenKey?.());
            select.value = chosen && shown.includes(chosen) ? chosen : '';   // a preset outside the shown group is not listed
            select.title = saved[chosen]?.name ?? 'Your saved sounds for this instrument';
        });
    }

    // The device sent a preset name: it replaces what the list showed for that preset.
    updateLearnedPreset({ file, program, name }) {
        if (typeof name !== 'string' || !name) return;
        for (const [key, deviceFile] of this.presetFiles) {
            if (deviceFile !== file) continue;
            (this.presetCatalogs.get(key) || this.presetCatalogs.set(key, {}).get(key))[String(program + 1)] = name;
            for (const entry of [...this.presetNames.keys()]) {
                if (entry.startsWith(`${key}:`) && entry.endsWith(`:${program}`)) this.presetNames.delete(entry);
            }
        }
        this.refreshPresetLabels();
    }

    updatePresetName({ target, channel, program, name }) {
        const device = this.outputs.find(d => d.id === target);
        if (!device || typeof name !== 'string') return;
        const key = `${deviceChannelKey(device.name)}:${channel}`;
        if (this.programs.get(key) !== program) return;
        this.presetNames.set(`${key}:${program}`, name);
        this.refreshPresetLabels();
        // The device answered with its sound too: an open panel of that part shows the preset's values.
        for (const panel of document.querySelectorAll?.('.synth-controls[data-device-id]') || []) {
            if (panel.dataset.deviceId !== target || this.channelForKey(panel.dataset.unitKey, panel.dataset.part) !== channel) continue;
            this.requestSound(device, panel.dataset.part ? Number(panel.dataset.part) : undefined);
        }
    }

    // Controls restored by loading a session: replace the remembered values (raw CC bytes).
    updateDeviceControls(controls, revision) {
        if (revision === this._controlsRevision) return;
        const first = this._controlsRevision === undefined;
        this._controlsRevision = revision;
        // What was read from an instrument stays: a session replaces only the values it has, the rest is read again.
        for (const key of [...this._controlValues.keys()]) if (![...this._readPorts].some(port => key.startsWith(`${port}:`))) this._controlValues.delete(key);
        for (const { target, channel, cc, value } of controls || []) this._controlValues.set(`${target}:${channel}:${cc}`, value);
        this._syncHeaderKnobs();
        if (!first) this.render();   // closes open panels; reopening shows the loaded values
    }

    // NRPN values from the server (saved session, MCP): remember the changed ones and move the matching
    // knobs of open panels without sending any MIDI.
    updateDeviceNrpns(nrpns) {
        for (const { target, channel, nrpn, raw } of nrpns || []) {
            const key = `${target}:${channel}:${nrpn}`;
            if (this._nrpnSeen.get(key) === raw) continue;
            this._nrpnSeen.set(key, raw);
            this._nrpnValues.set(key, raw);
            for (const panel of document.querySelectorAll?.('.synth-controls[data-device-id]') || []) {
                if (panel.dataset.deviceId !== target || this.channelForKey(panel.dataset.unitKey, panel.dataset.part) !== channel) continue;
                for (const input of panel.querySelectorAll(`[data-nrpn="${Number(nrpn)}"]`)) {
                    const display = nativeFromNrpn(input.dataset, raw);
                    if (input.type !== 'range' || input === document.activeElement) continue;
                    input.value = String(display);
                    input.dispatchEvent(new Event('knob-sync'));
                }
                this._syncWidgets(panel, pair => Number(pair.nrpn) === Number(nrpn));
            }
        }
    }

    // The "cc:nrpn" pairs a graph (nrpn-widgets.js) draws.
    _widgetPairs(widget) {
        return (widget.dataset.pairs || '').split(' ').filter(Boolean).map(token => { const [cc, nrpn] = token.split(':'); return { cc: cc === '' ? undefined : cc, nrpn: nrpn === '' ? undefined : nrpn }; });
    }

    // Tell the graphs of a panel that draw a changed parameter to redraw (they send nothing).
    _syncWidgets(panel, matches) {
        for (const widget of panel.querySelectorAll('.nrpn-widget[data-pairs]')) {
            if (this._widgetPairs(widget).some(matches)) widget.dispatchEvent(new Event('widget-sync'));
        }
    }

    // A control changed from elsewhere (another browser or the MCP server): remember the raw
    // value and move the matching widget in an open panel without sending any MIDI.
    applyRemoteControl({ target, channel, cc, value }) {
        this._controlValues.set(`${target}:${channel}:${cc}`, value);
        this._syncHeaderKnobs(document.activeElement);   // not the one the user is dragging
        for (const panel of document.querySelectorAll?.('.synth-controls[data-device-id]') || []) {
            const nrpn = panel.querySelector(`[data-cc="${Number(cc)}"]`)?.dataset.nrpn
                ?? [...panel.querySelectorAll('.nrpn-widget[data-pairs]')].flatMap(widget => this._widgetPairs(widget)).find(pair => Number(pair.cc) === Number(cc))?.nrpn;
            if (nrpn !== undefined) for (const map of [this._nrpnValues, this._nrpnSeen]) map.delete(`${target}:${channel}:${nrpn}`);
        }
        for (const panel of document.querySelectorAll?.('.synth-controls[data-device-id]') || []) {
            if (panel.dataset.deviceId !== target) continue;
            this._syncWidgets(panel, pair => Number(pair.cc) === Number(cc));   // they read their own channel's value again
            const panelChannel = this.channelForKey(panel.dataset.unitKey, panel.dataset.part);
            for (const input of panel.querySelectorAll(`[data-cc="${Number(cc)}"]`)) {
                if (Number(input.dataset.channel || panelChannel) !== channel) continue;
                const min = Number(input.dataset.min || 0);
                const display = input.dataset.nrpn !== undefined ? nativeFromCc(input.dataset, value) : value - (min < 0 ? -min : 0);
                if (input.type === 'range') {
                    if (input === document.activeElement) continue;   // the user is dragging it
                    input.value = String(display);
                    input.dispatchEvent(new Event('knob-sync'));
                } else if (input.type === 'checkbox') input.checked = display > 0;
                else if (input.tagName === 'SELECT') input.selectedIndex = dropdownIndex({ min, values: input.dataset.values ? JSON.parse(input.dataset.values) : null }, display);
            }
        }
    }

    updateDevicePresets(presets) {
        const shown = new Map(this.programs);   // includes a choice just made on this page
        this.programs.clear();
        for (const { target, channel, preset, presetName: name } of presets || []) {
            const program = preset - 1;   // the page's lists are indexed from 0
            const key = `${deviceChannelKey(target)}:${channel}`;
            // Chosen somewhere else (MCP, another page, the synth, a session) or first seen by this page.
            if (this.reportedPrograms.get(key) !== program && shown.get(key) !== program) this.followPresets.add(key);
            this.reportedPrograms.set(key, program);
            this.programs.set(key, program);
            if (name) this.presetNames.set(`${key}:${program}`, name);   // saved with the session
        }
        // A channel the router no longer reports is new again when it comes back.
        for (const key of [...this.reportedPrograms.keys()]) if (!this.programs.has(key)) this.reportedPrograms.delete(key);
        this.refreshPresetLabels();
    }

    // The preset drop-down lists every program of the device; a program shows its name when one is
    // known (factory catalog, or reported by the device / saved with the session).
    // A preset chosen elsewhere must be visible: move the lists of its synth and channel to its group
    // (and out of "favorites only" when it is not a favorite). Waits until the lists and the catalog are there.
    _followPresets() {
        const followed = new Set();
        document.querySelectorAll?.('.device-program-name').forEach(select => {
            const baseKey = select.dataset.baseKey || select.dataset.deviceKey;
            const key = `${baseKey}:${this.channelForKey(select.dataset.deviceKey, select.dataset.part)}`;
            const program = this.programs.get(key);
            const groups = this.presetGroups.get(baseKey);
            if (!this.followPresets.has(key) || program == null || !groups) return;
            followed.add(key);
            const group = this._presetGroup(baseKey, program + 1);
            select.dataset.group = group;
            if (select._groupSelect) {
                select._groupSelect.dataset.group = group;
                select._groupSelect.value = group;   // set again below once its options are filled
            }
            if (select.dataset.favorites === '1' && !this.favorites.get(this.presetFiles.get(baseKey))?.has(program + 1)) select._showFavoritesOnly?.(false);
        });
        for (const key of followed) this.followPresets.delete(key);
    }

    // The controls of the whole instrument (master effects, reverb and delay of the SEQTRAK's project), once, below its tracks.
    // Added when its map has such controls.
    _appendProjectCard(list, dev) {
        const model = deviceOfPort(dev.name)?.id;
        Promise.resolve(this._controlsOf(model)).then(all => {
            if (!all?.some(c => c.channel !== undefined) || list.querySelector('.device-project')) return;
            const card = document.createElement('div');
            card.className = 'device-item device-part device-project connected';
            const name = document.createElement('button');
            name.type = 'button';
            name.className = 'device-item-name';
            name.textContent = 'Effects';
            name.title = `${dev.displayName} · effects of the whole project, for every track`;
            name.setAttribute('aria-expanded', 'false');
            name.addEventListener('click', () => this._toggleDevicePanel(dev, card, name, undefined, 'project'));
            card.appendChild(name);
            list.appendChild(card);
        }).catch(() => {});
    }

    // DRUM / SYNTH switch of a track that can change its type (the first seven tracks of the SEQTRAK). The instrument deletes
    // the track's patterns and loads another sound, so it asks first; the router keeps a copy of the patterns.
    _partTypeSwitch(dev, part, trackName) {
        const select = document.createElement('select');
        select.className = 'device-part-type';
        select.dataset.target = dev.id;
        select.dataset.part = String(part);
        select.setAttribute('aria-label', `${dev.displayName} ${trackName} track type`);
        select.title = 'Track type: the presets offered follow it. Changing it deletes this track\'s patterns on the instrument (the router keeps a copy) and loads a new sound';
        const option = (text, value) => Object.assign(document.createElement('option'), { textContent: text, value });
        const unknown = option('…', '');
        unknown.disabled = true;
        select.append(unknown, ...fixedTracks(deviceOfPort(dev.name)?.id)[part - 1].types.map(t => option(t.name, t.name)));
        select.value = partTypesOf(dev.id)[part] ?? '';
        select.addEventListener('change', () => {
            const wanted = select.value, before = partTypesOf(dev.id)[part] ?? '';
            select.value = before;
            if (window.app?.ws?.readyState !== WebSocket.OPEN) { window.app?.log?.('Connect to the router to change the track type.'); return; }
            if (!confirm(`Make ${trackName} a ${wanted} track?\n\nThe instrument deletes the patterns of this track (the router keeps a copy) and loads a ${wanted} sound.`)) return;
            select.disabled = true;
            window.app.ws.send(JSON.stringify({ type: 'device-part-type', target: dev.id, part, partType: wanted }));
        });
        return select;
    }

    // The router read or changed the type of tracks: the switches show it and each track offers the presets of its type.
    updatePartTypes({ port, types }) {
        setPartTypes(port, types || {});
        document.querySelectorAll('.device-part-type').forEach(select => {
            if (select.dataset.target !== port) return;
            select.value = types?.[select.dataset.part] ?? '';
            select.disabled = false;
        });
        document.querySelectorAll('.device-program-name, .device-program-group').forEach(select => {
            const dev = this.outputs.find(d => d.id === port);
            const part = select.dataset.part ?? select.closest('.device-part')?.querySelector('.device-part-type')?.dataset.part;
            if (!dev || !part || select.closest('.device-part')?.querySelector('.device-part-type')?.dataset.target !== port) return;
            const range = fixedPart(dev.name, part)?.presets;
            if (String(select._range) === String(range)) return;
            select._range = range;
            delete select.dataset.filled;
            select._signature = null;
            if (select.classList.contains('device-program-group')) { select.dataset.group = ''; try { localStorage.removeItem(`preset-group:${this.unitKey(dev, Number(part))}`); } catch { /* storage unavailable */ } }
            else select.dataset.group = '';
        });
        this.refreshPresetLabels();
    }

    partTypeResult(msg) {
        if (msg.ok) return;
        window.app?.log?.(`Track type not changed: ${msg.error}`);
        document.querySelectorAll('.device-part-type').forEach(select => {
            if (select.dataset.target === msg.target && select.dataset.part === String(msg.part)) select.disabled = false;
        });
    }

    refreshPresetLabels() {
        this._followPresets();
        document.querySelectorAll?.('.device-program-group').forEach(select => {
            const groups = this.presetGroups.get(select.dataset.baseKey);
            select.hidden = !groups;
            if (!groups) return;
            const range = select._range, own = this._ownSoundsOf(select.dataset.baseKey, range).length > 0;
            const filled = `${Object.keys(groups).length}${own ? '+' : ''}`;
            if (select.dataset.filled === filled) return;
            select.dataset.filled = filled;
            const names = [...new Set(Object.entries(groups).filter(([number]) => !range || (number >= range[0] && number <= range[1])).map(([, name]) => name))].sort((a, b) => a.localeCompare(b));
            select.replaceChildren(new Option('All', ''), ...names.map(name => new Option(name, name)), ...(own ? [new Option('USER SOUNDS', USER_SOUNDS)] : []));
            select.value = select.dataset.group || '';
            if (!select.value) select.value = '';   // the group is not there (any more): all are listed
        });
        document.querySelectorAll?.('.device-program-name').forEach(select => {
            const baseKey = select.dataset.baseKey || select.dataset.deviceKey;
            const key = `${baseKey}:${this.channelForKey(select.dataset.deviceKey, select.dataset.part)}`;
            const program = this.programs.get(key);
            const count = this.presetCounts.get(baseKey) || 128;
            const groups = this.presetGroups.get(baseKey);
            const group = groups ? select.dataset.group || '' : '';
            const favoritesOnly = select.dataset.favorites === '1';
            const shown = this.programsInGroup(baseKey, group, count, favoritesOnly, select._range);
            const own = this._ownSoundsOf(baseKey, select._range), ownPrograms = new Set(own.map(sound => sound.preset - 1));
            const signature = `${count}|${group}|${favoritesOnly}|${this.favoritesVersion}|${shown.length}|${shown[0]}|${shown[shown.length - 1]}|${own.map(sound => sound.preset)}`;
            if (select._signature !== signature) {
                select._signature = signature;
                select.replaceChildren();
                const none = document.createElement('option');
                none.value = '';
                none.textContent = '—';
                select.appendChild(none);
                select._shown = [];
                let section = null;   // the user's own sounds come last, under a heading
                for (const index of shown) {
                    const option = document.createElement('option');
                    option.value = String(index);
                    if (ownPrograms.has(index) && !section) {
                        section = document.createElement('optgroup');
                        section.label = 'USER SOUNDS';
                        select.appendChild(section);
                    }
                    (section ?? select).appendChild(option);
                    select._shown.push(option);
                }
            }
            const catalog = this.presetCatalogs.get(baseKey) || {};
            const label = index => {
                const name = this.presetNames.get(`${key}:${index}`) || own.find(sound => sound.preset === index + 1)?.name || catalog[String(index + 1)];
                return name ? `${index + 1} · ${name}` : String(index + 1);
            };
            shown.forEach((index, position) => {
                const text = label(index);
                if (select._shown[position].textContent !== text) select._shown[position].textContent = text;
            });
            select.value = program == null || !shown.includes(program) ? '' : String(program);   // a preset outside the shown group is not listed
            if (select._manageOwn) {
                select._manageOwn.hidden = select.dataset.group !== USER_SOUNDS || !own.length;
                if (select._manageOwn.hidden) { select._manageOwn.setAttribute('aria-expanded', 'false'); select.closest?.('.device-item')?.querySelector('.own-sounds')?.remove(); }
            }
            if (select._star) {
                const starred = program != null && this.favorites.get(this.presetFiles.get(baseKey))?.has(program + 1);
                select._star.textContent = starred ? '★' : '☆';
                select._star.className = starred ? 'device-program-star starred' : 'device-program-star';
                select._star.setAttribute('aria-pressed', String(!!starred));
                select._star.title = starred ? 'Remove this preset from favorites' : 'Add this preset to favorites';
            }
            select.title = program == null ? 'Select a preset' : label(program);   // the list is narrow: the whole name on hover
        });
    }

    updateChannels(channels) {
        const parts = obj => Object.keys(obj).filter(key => key.includes('#')).sort().join();
        const partsChanged = parts(this.channels) !== parts(channels);
        this.channels = { ...channels };
        if (partsChanged) this.render();   // a part was added or removed
        document.querySelectorAll?.('.device-midi-channel').forEach(select => {
            select.value = String(this.channelForKey(select.dataset.deviceKey, select.dataset.part));
        });
        this._syncHeaderKnobs();   // a part on another channel has that channel's values
        this.refreshPresetLabels();
    }

    channelForDevice(device, part) {
        if (fixedPart(device.name, part)) return Number(part);   // track N always listens on channel N
        return this.channelForKey(this.unitKey(device, part), part);
    }

    // Channel saved for a device, or for one part of a multitimbral device (default: part N on channel N).
    channelForKey(key, part) {
        const channel = this.channels[key];
        return validMidiChannel(channel) ? channel : (Number(part) || 1);
    }

    unitKey(device, part) {
        return part ? `${deviceChannelKey(device.name)}#${part}` : deviceChannelKey(device.name);
    }

    // The channel a control is sent on: the part's, unless it belongs to the whole instrument (the map names its channel).
    channelOf(device, part, definition) {
        return definition?.channel ?? this.channelForDevice(device, part);
    }

    // Parts that exist for a multitimbral device (those with a saved channel), in order.
    partsOf(device) {
        const fixed = fixedTracks(deviceOfPort(device.name)?.id);
        if (fixed) return fixed.map((_, i) => i + 1);
        const prefix = `${deviceChannelKey(device.name)}#`;
        return Object.keys(this.channels).filter(key => key.startsWith(prefix))
            .map(key => Number(key.slice(prefix.length))).filter(part => part >= 1 && part <= 16).sort((a, b) => a - b);
    }

    /** Refresh the port list */
    updatePorts(inputs, outputs) {
        this.inputs = uniquePorts(inputs);
        this.outputs = uniquePorts(outputs);
        this._notifyChange();
        this.render();
    }

    // The instruments the router has a configuration for. After a change everything read for the old
    // list is forgotten; the cards are drawn again by the port list that follows.
    setDeviceConfigs(devices) {
        const before = JSON.stringify(registeredDevices());
        registerDevices(devices);
        if (JSON.stringify(registeredDevices()) === before) return;
        for (const cache of [this._synthControlCache, this._sysexByModel, this.presetCounts, this.presetCatalogs, this.presetFiles, this.presetGroups]) cache.clear();
        this.render();
    }

    /** Get all devices */
    getAllDevices() {
        return connectedDevices(this.inputs, this.outputs);
    }

    /** Get a device by ID */
    getDeviceById(id) {
        return this.inputs.find(d => d.id === id) || this.outputs.find(d => d.id === id);
    }

    /**
     * Rendering devices: one flat list of all MIDI ports (inputs + outputs).
     * The device name is clickable: a click expands a panel with its parameters
     * (synth controls from device_maps) or a placeholder for unknown devices.
     */
    render() {
        const deviceList = document.getElementById('device-list');
        if (!deviceList) return;

        deviceList.innerHTML = '';
        this._headerKnobs = [];
        const samplerWas = this._samplerOpen;   // stays open when the list is drawn anew: a sample may be on its way
        this._samplerOpen = null;
        this._samplerCards.clear();
        for (const dev of this.getAllDevices()) {

            const el = document.createElement('div');
            el.className = 'device-item connected';

            const nameEl = document.createElement('button');
            nameEl.type = 'button';
            nameEl.className = 'device-item-name';
            nameEl.textContent = dev.displayName;
            nameEl.title = `${dev.name} · ${dev.input && dev.output ? 'Input / Output' : dev.output ? 'Output' : 'Input'}`;
            nameEl.setAttribute('aria-expanded', 'false');
            el.appendChild(nameEl);

            const model = deviceOfPort(dev.name)?.id;
            if (dev.output && partCount(model)) {
                // One card for the instrument; its parts are separate cards with their own controls and channels.
                el.className += ' device-group';
                nameEl.setAttribute('aria-expanded', 'true');
                this._renderParts(el, nameEl, dev, partCount(model));
            } else {
                nameEl.addEventListener('click', () => this._toggleDevicePanel(dev, el, nameEl));
                if (dev.output && model) this._appendUnitControls(el, dev);
                else {
                    const tag = document.createElement('span');
                    tag.className = 'device-controller-tag';
                    tag.textContent = 'Controller';
                    el.appendChild(tag);
                }
                if (dev.output) this._appendConfigButtons(el, dev);
            }
            deviceList.appendChild(el);
        }
        if (samplerWas) (this._samplerCards.get(samplerWas) ?? (() => this.sampler.show(null)))();
        // Instruments that are not plugged in wait in a list of their own: they can be exported or removed there.
        const used = new Set(this.getAllDevices().filter(d => d.output).map(d => deviceOfPort(d.name)?.id));
        const absent = registeredDevices().filter(d => !used.has(d.id));
        if (absent.length) {
            const group = document.createElement('details');
            group.className = 'devices-absent';
            group.open = this._absentOpen === true;
            group.addEventListener('toggle', () => { this._absentOpen = group.open; });
            const title = document.createElement('summary');
            title.textContent = `Not connected (${absent.length})`;
            group.appendChild(title);
            for (const device of absent) {
                const el = document.createElement('div');
                el.className = 'device-item device-absent';
                const name = document.createElement('span');
                name.className = 'device-absent-name';
                name.textContent = device.name;
                name.title = `Used for a port whose name has ${device.match.map(m => `"${m}"`).join(' or ')}`;
                el.appendChild(name);
                el.appendChild(configButtons({ label: device.name, port: null, device }));
                group.appendChild(el);
            }
            deviceList.appendChild(group);
        }
        // New lists start from the group saved on this page: move them to the presets that are selected.
        for (const key of this.programs.keys()) this.followPresets.add(key);
        this.refreshPresetLabels();
    }

    // Import and export of the device's configuration file.
    _appendConfigButtons(el, dev) {
        el.appendChild(configButtons({ label: dev.displayName, port: dev.name, device: deviceOfPort(dev.name) }));
    }

    _renderParts(group, nameEl, dev, maxParts) {
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'device-part-add';
        add.textContent = '+ Add part';
        add.title = `Add a part (up to ${maxParts}); part N starts on MIDI channel N`;
        const list = document.createElement('div');
        list.className = 'device-parts';
        const parts = this.partsOf(dev);
        add.disabled = parts.length >= maxParts;
        add.addEventListener('click', () => {
            if (window.app?.ws?.readyState !== WebSocket.OPEN) {
                window.app?.log?.('Connect to the router to add a part.');
                return;
            }
            const next = Array.from({ length: maxParts }, (_, i) => i + 1).find(part => !this.partsOf(dev).includes(part));
            if (next) window.app.ws.send(JSON.stringify({ type: 'set-device-part', target: dev.id, part: next, channel: next }));
        });
        nameEl.addEventListener('click', () => {
            const open = list.hidden;
            list.hidden = !open;
            nameEl.setAttribute('aria-expanded', String(open));
        });
        const fixed = fixedTracks(deviceOfPort(dev.name)?.id);
        if (!fixed) group.appendChild(add);
        this._appendConfigButtons(group, dev);
        if (!parts.length) {
            const empty = document.createElement('div');
            empty.className = 'synth-controls-message';
            empty.textContent = 'No parts yet. Add one for each part you use; each part has its own MIDI channel, preset and controls.';
            list.appendChild(empty);
        }
        if (fixed) this._appendProjectCard(list, dev);
        for (const part of parts) {
            const card = document.createElement('div');
            card.className = 'device-item device-part connected';
            const partName = document.createElement('button');
            partName.type = 'button';
            partName.className = 'device-item-name';
            const trackName = fixed?.[part - 1].name;
            partName.textContent = trackName ?? `Part ${part}`;
            partName.title = trackName ? `${dev.displayName} · ${trackName}, part ${part}` : `${dev.displayName} · part ${part}`;
            partName.setAttribute('aria-expanded', 'false');
            partName.addEventListener('click', () => this._toggleDevicePanel(dev, card, partName, part));
            card.appendChild(partName);
            if (this._isSampler(dev, part)) this._samplerCards.set(dev.name, () => this._toggleDevicePanel(dev, card, partName, part));
            if (fixed?.[part - 1].types) card.appendChild(this._partTypeSwitch(dev, part, trackName));
            this._appendHeaderKnobs(card, dev, part, partName.textContent);
            this._appendUnitControls(card, dev, part);
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'device-part-remove';
            remove.textContent = '×';
            remove.title = `Remove part ${part}`;
            remove.setAttribute('aria-label', `${dev.displayName}: remove part ${part}`);
            remove.addEventListener('click', () => {
                if (window.app?.ws?.readyState === WebSocket.OPEN) window.app.ws.send(JSON.stringify({ type: 'remove-device-part', target: dev.id, part }));
            });
            if (!fixed) card.appendChild(remove);
            list.appendChild(card);
        }
        group.appendChild(list);
    }

    // The controls of a model, read once.
    _controlsOf(model) {
        let definitions = this._synthControlCache.get(model);
        if (!definitions) {
            definitions = getControlsForModel(model);
            this._synthControlCache.set(model, definitions);
        }
        return definitions;
    }

    // The part's own mixer controls (volume, pan) as small knobs in its header, and mute and solo as
    // circles, when the map marks some with `header` (their short label).
    async _appendHeaderKnobs(card, device, part, partName) {
        const model = deviceOfPort(device.name)?.id;
        const box = document.createElement('div');
        box.className = 'device-mix';
        card.appendChild(box);
        const shown = this._headerKnobs;   // a newer render has its own list
        let controls;
        try { controls = await this._controlsOf(model); } catch (error) { console.error(`Failed to load controls for ${model}:`, error); }
        if (shown !== this._headerKnobs) return;   // the cards were drawn again meanwhile
        if (!controls?.length) { this._synthControlCache.delete(model); return; }
        for (const definition of controlsForPart(controls, part).filter(c => c.header)) {
            if (definition.mute) { box.appendChild(this._createMuteSolo({ device, model, part, definition }, partName)); continue; }
            const row = this._createDeviceControl(device, model, { ...definition, name: definition.header }, part);
            row.title = `${definition.name} (CC ${definition.cc})`;
            const input = row.querySelector('.midi-knob-input') ?? row.querySelector('input') ?? row.querySelector('select');
            input.setAttribute('aria-label', `${partName} ${definition.name}`);
            box.appendChild(row);
            shown.push({ device, part, definition, input });
        }
    }

    // Mute and solo of a part as two circles. Mute is filled while the part is muted. Solo is filled while the part is the
    // only one that plays: it is made of the mutes of all parts, so the circles always agree, on every page.
    _createMuteSolo(entry, partName) {
        const box = document.createElement('div');
        box.className = 'device-mute-solo';
        const circle = (kind, letter, click) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `device-circle device-${kind}`;
            button.setAttribute('aria-label', `${partName} ${kind}`);
            const dot = document.createElement('span');
            dot.className = 'device-circle-dot';
            const text = document.createElement('span');
            text.className = 'device-circle-name';
            text.textContent = letter;
            button.append(dot, text);
            button.addEventListener('click', click);
            box.appendChild(button);
            return button;
        };
        entry.mute = circle('mute', 'M', () => this._setMutes([[entry, !this._isMuted(entry)]]));
        entry.solo = circle('solo', 'S', () => {
            const parts = this._mutesOf(entry.device);
            const off = this._isSolo(entry);
            // The part itself first, so there is no gap when the solo moves to another part.
            this._setMutes([[entry, false], ...parts.filter(p => p !== entry).map(p => [p, !off])]);
        });
        this._headerKnobs.push(entry);
        this._syncMutes();
        return box;
    }

    _mutesOf(device) { return this._headerKnobs.filter(knob => knob.mute && knob.device.id === device.id); }

    _isMuted(entry) { return (this._controlValues.get(this._headerKey(entry)) ?? 0) >= (entry.definition.on_threshold ?? 1); }

    _isSolo(entry) {
        const others = this._mutesOf(entry.device).filter(p => p !== entry);
        return others.length > 0 && !this._isMuted(entry) && others.every(p => this._isMuted(p));
    }

    // [[entry, muted], ...]: sent also when nothing changes here, because a device may not report its own mute buttons.
    _setMutes(list) {
        if (window.app?.ws?.readyState !== WebSocket.OPEN) { window.app?.log?.('Connect to the router to mute a part.'); return; }
        for (const [entry, muted] of list) {
            const { device, model, part, definition } = entry;
            const bytes = buildMidiCcBytes(model, definition.cc, muted ? 127 : 0, definition);
            this._controlValues.set(this._headerKey(entry), bytes[2]);
            this.sendMidi(device.id, bytes, part, definition.channel);
        }
        this._syncMutes();
    }

    _syncMutes() {
        for (const entry of this._headerKnobs.filter(knob => knob.mute)) {
            const muted = this._isMuted(entry), solo = this._isSolo(entry);
            entry.mute.classList.toggle('on', muted);
            entry.mute.setAttribute('aria-pressed', String(muted));
            entry.mute.title = muted ? 'Muted: click to play' : 'Playing: click to mute';
            entry.solo.classList.toggle('on', solo);
            entry.solo.setAttribute('aria-pressed', String(solo));
            entry.solo.title = solo ? 'Solo: click to play all parts' : 'Solo: play only this part';
            entry.solo.hidden = this._mutesOf(entry.device).length < 2;
        }
    }

    _headerKey({ device, part, definition }) {
        return `${device.id}:${this.channelOf(device, part, definition)}:${definition.cc}`;
    }

    // Put the header knobs on the values known for their channels (nothing is sent).
    _syncHeaderKnobs(except) {
        this._syncMutes();
        for (const knob of this._headerKnobs) {
            if (knob.mute) continue;
            if (except && knob.input === except) continue;
            const raw = this._controlValues.get(this._headerKey(knob));
            const value = raw === undefined ? knob.input.dataset.start : String(raw + Math.min(0, Number(knob.definition.min) || 0));
            if (knob.input.value === value) continue;
            knob.input.value = value;
            knob.input.dispatchEvent(new Event('knob-sync'));
        }
    }

    // Preset ‹ › buttons with the preset name, and the MIDI channel selector, for a device
    // or for one part of a multitimbral device.
    // A new or reloaded sound replaces every knob tweak: forget the remembered values and put every
    // control of an open panel back to its start position (nothing is sent to the synth).
    // keepKnobs: leave the knobs where they are (a new preset's values arrive from the synth and move them).
    _discardControls(el, dev, part, keepKnobs = false) {
        const prefix = `${dev.id}:${this.channelForDevice(dev, part)}:`;
        // Volume and pan in the header belong to the part, not to its sound: a new preset leaves them.
        const mixer = new Set(this._headerKnobs.map(knob => this._headerKey(knob)));
        for (const key of [...this._controlValues.keys()]) if (key.startsWith(prefix) && !mixer.has(key)) this._controlValues.delete(key);
        // The router reads the reloaded patch back; its NRPN values must reach the knobs even when they equal the old ones.
        for (const map of [this._nrpnValues, this._nrpnSeen, this._sndpValues]) for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
        const panel = el.querySelector('.synth-controls');
        if (!panel || keepKnobs) return;
        for (const input of [...panel.querySelectorAll('[data-cc]'), ...panel.querySelectorAll('[data-sndp]')]) {
            if (input.type === 'range') {
                input.value = input.dataset.start ?? input.min;
                input.dispatchEvent(new Event('knob-sync'));
            } else if (input.type === 'checkbox') input.checked = false;
            else if (input.tagName === 'SELECT') input.selectedIndex = Number(input.dataset.start ?? 0);
        }
        for (const widget of panel.querySelectorAll('.synth-widget')) widget.dispatchEvent(new Event('widget-sync'));
    }

    _appendUnitControls(el, dev, part) {
        const track = fixedPart(dev.name, part);
        const label = track ? `${dev.displayName} ${track.name}` : part ? `${dev.displayName} part ${part}` : dev.displayName;
        const unitKey = this.unitKey(dev, part);
        const baseKey = deviceChannelKey(dev.name);
        this.loadPresetCount(dev);
        this.loadPresetCatalog(dev);
        const presets = document.createElement('div');
        presets.className = 'device-program-controls';
        const saved = deviceOfPort(dev.name);
        const userPresetFile = saved?.savedSounds ? saved.id : null;
        if (userPresetFile) this._fillUserPresetControls(presets, el, dev, part, label, userPresetFile);
        else if (!track || track.presets) {   // else its sounds are not chosen by preset: the empty place keeps the knobs in line
            const groupSelect = document.createElement('select');
            groupSelect.className = 'device-program-group';
            groupSelect.dataset.baseKey = baseKey;
            groupSelect._range = track?.presets;
            groupSelect.hidden = true;   // shown once the device's catalog has sound groups
            groupSelect.setAttribute('aria-label', `${label} preset group`);
            groupSelect.title = 'Show only presets of this sound group';
            const groupStorage = `preset-group:${unitKey}`;
            try { groupSelect.dataset.group = localStorage.getItem(groupStorage) || ''; } catch { /* storage unavailable */ }
            const presetLabel = document.createElement('select');
            presetLabel.className = 'device-program-name';
            presetLabel.dataset.deviceKey = unitKey;
            presetLabel.dataset.baseKey = baseKey;
            presetLabel._range = track?.presets;
            if (part) presetLabel.dataset.part = String(part);
            presetLabel.setAttribute('aria-label', `${label} preset`);
            const programKey = () => `${baseKey}:${this.channelForDevice(dev, part)}`;
            const selectProgram = program => {
                if (window.app?.ws?.readyState !== WebSocket.OPEN) { this.refreshPresetLabels(); return; }
                const key = programKey();
                window.app.ws.send(JSON.stringify({ type: 'select-preset', target: dev.id, channel: this.channelForDevice(dev, part), index: program }));
                this.programs.set(key, program);
                // Clear cached names until this selection is confirmed by the device.
                this.presetNames.delete(`${key}:${program}`);
                this.refreshPresetLabels();
                this._discardControls(el, dev, part, !!el.querySelector('.synth-controls [data-nrpn]'));
                presets.title = `Last requested preset: ${program + 1}`;
                // A sound already known for this preset shows at once; the device's own answer follows.
                if (el.querySelector('.synth-controls')) this.requestSound(dev, part);
            };
            groupSelect.addEventListener('change', () => {
                groupSelect.dataset.group = groupSelect.value;
                presetLabel.dataset.group = groupSelect.value;
                try { localStorage.setItem(groupStorage, groupSelect.value); } catch { /* optional */ }
                this.refreshPresetLabels();
            });
            presetLabel.dataset.group = groupSelect.dataset.group || '';
            const favoritesStorage = `preset-favorites:${unitKey}`;
            const favoritesOnly = document.createElement('button');
            favoritesOnly.type = 'button';
            favoritesOnly.className = 'device-program-favorites';
            favoritesOnly.setAttribute('aria-label', `${label}: only favorite presets`);
            const showFavoritesOnly = on => {
                presetLabel.dataset.favorites = on ? '1' : '';
                favoritesOnly.textContent = on ? '★' : '☆';
                favoritesOnly.className = on ? 'device-program-favorites starred' : 'device-program-favorites';
                favoritesOnly.setAttribute('aria-pressed', String(on));
                favoritesOnly.title = on ? 'Showing only favorite presets: click to show all' : 'Show only favorite presets in the lists';
            };
            try { showFavoritesOnly(localStorage.getItem(favoritesStorage) === '1'); } catch { showFavoritesOnly(false); }
            favoritesOnly.addEventListener('click', () => {
                const on = presetLabel.dataset.favorites !== '1';
                showFavoritesOnly(on);
                try { localStorage.setItem(favoritesStorage, on ? '1' : '0'); } catch { /* optional */ }
                this.refreshPresetLabels();
            });
            const star = document.createElement('button');
            star.type = 'button';
            star.className = 'device-program-star';
            star.textContent = '☆';
            star.setAttribute('aria-label', `${label}: favorite preset`);
            star.addEventListener('click', () => {
                const program = this.programs.get(programKey());
                const file = this.presetFiles.get(baseKey);
                if (program == null || !file) { window.app?.log?.('Pick a preset first, then star it.'); return; }
                if (this._ownSoundsOf(baseKey).some(sound => sound.preset === program + 1)) { window.app?.log?.('Only factory presets can be favorites: your own sounds are under USER SOUNDS.'); return; }
                if (window.app?.ws?.readyState !== WebSocket.OPEN) { window.app?.log?.('Connect to the router to change favorites.'); return; }
                window.app.ws.send(JSON.stringify({ type: 'favorite-set', file, number: program + 1, favorite: !this.favorites.get(file)?.has(program + 1) }));
            });
            presetLabel._star = star;
            presetLabel._groupSelect = groupSelect;
            presetLabel._showFavoritesOnly = showFavoritesOnly;
            presetLabel.addEventListener('change', () => {
                const program = Number(presetLabel.value);
                if (presetLabel.value !== '' && Number.isInteger(program)) selectProgram(program);
            });
            presets.appendChild(favoritesOnly);
            presets.appendChild(groupSelect);
            const pick = document.createElement('span');   // ‹ name › stay together when the row wraps
            pick.className = 'device-program-pick';
            presets.appendChild(pick);
            for (const [text, step, description] of [['‹', -1, 'Previous preset'], ['›', 1, 'Next preset']]) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = text;
                button.title = `${description} (${step > 0 ? '+1' : '−1'})`;
                button.setAttribute('aria-label', `${label}: ${description}`);
                button.addEventListener('click', () => {
                    if (window.app?.ws?.readyState !== WebSocket.OPEN) return;
                    const list = this.programsInGroup(baseKey, presetLabel.dataset.group, undefined, presetLabel.dataset.favorites === '1', presetLabel._range);
                    const current = this.programs.get(programKey()) ?? 0;
                    const next = (step > 0 ? list.find(index => index > current) : [...list].reverse().find(index => index < current)) ?? (step > 0 ? list.at(-1) : list[0]);
                    if (next != null) selectProgram(next);
                });
                if (step > 0) pick.appendChild(presetLabel);
                pick.appendChild(button);
            }
            const reset = document.createElement('button');
            reset.type = 'button';
            reset.className = 'device-program-reset';
            reset.textContent = '↺';
            reset.title = 'Reload this preset and discard all knob changes';
            reset.setAttribute('aria-label', `${label}: reload preset, discard changes`);
            reset.addEventListener('click', async () => {
                if (window.app?.ws?.readyState !== WebSocket.OPEN) return;
                const channelNumber = this.channelForDevice(dev, part);
                const program = this.programs.get(programKey());
                if (program == null) window.app?.log?.('No preset selected on this channel yet: pick one from the list first, then ↺ can reload it.');
                window.app.ws.send(JSON.stringify({ type: 'select-preset', target: dev.id, channel: channelNumber, index: program ?? 0, reset: true, reloadPreset: program != null }));
                this._discardControls(el, dev, part);
            });
            presets.appendChild(star);
            presets.appendChild(reset);
            const manage = document.createElement('button');
            manage.type = 'button';
            manage.className = 'device-program-own';
            manage.textContent = '🗑';
            manage.title = 'Delete sounds of your own from the instrument';
            manage.setAttribute('aria-label', `${label}: delete own sounds`);
            manage.setAttribute('aria-expanded', 'false');
            manage.hidden = true;   // shown while the group USER SOUNDS is chosen
            manage.addEventListener('click', () => {
                const open = el.querySelector('.own-sounds');
                if (open) open.remove(); else el.appendChild(this._ownSoundsList(dev, baseKey, () => presetLabel._range, label));
                manage.setAttribute('aria-expanded', String(!open));
            });
            presetLabel._manageOwn = manage;
            presets.appendChild(manage);
        }
        el.appendChild(presets);
        const channel = document.createElement('select');
        channel.className = 'device-midi-channel';
        channel.dataset.deviceKey = unitKey;
        if (part) channel.dataset.part = String(part);
        channel.setAttribute('aria-label', `${label} MIDI channel`);
        channel.title = track ? 'This track always listens on this channel' : 'Match the instrument’s MIDI receive channel';
        channel.disabled = !!track;
        for (let number = 1; number <= 16; number++) {
            const option = document.createElement('option');
            option.value = String(number);
            option.textContent = `Ch ${number}`;
            channel.appendChild(option);
        }
        channel.value = String(this.channelForDevice(dev, part));
        channel.addEventListener('change', () => {
            const value = Number(channel.value);
            if (!validMidiChannel(value)) return;
            if (window.app?.ws?.readyState === WebSocket.OPEN) {
                this.channels[unitKey] = value;
                this.refreshPresetLabels();
                window.app.ws.send(JSON.stringify(part
                    ? { type: 'set-device-part', target: dev.id, part, channel: value }
                    : { type: 'set-device-channel', target: dev.id, channel: value }));
            } else {
                channel.value = String(this.channelForDevice(dev, part));
                window.app?.log?.('Connect to the router to save the MIDI channel.');
            }
        });
        el.appendChild(channel);
    }

    // The sampler track of an instrument: the one whose sounds are not chosen by preset.
    _isSampler(device, part) {
        const track = this.sampler && deviceOfPort(device.name)?.sampler ? fixedPart(device.name, part) : null;
        return Boolean(track && !track.presets);
    }

    // scope 'project': only the controls of the whole instrument (those that name their channel); an instrument with fixed
    // tracks shows them in a card of their own, not in every track.
    async _toggleDevicePanel(device, itemElement, nameButton, part, scope) {
        const current = itemElement.querySelector('.synth-controls');
        if (current) {
            current.remove();
            if (this._samplerOpen === device.name && this._isSampler(device, part)) {
                this._samplerOpen = null;
                this.sampler.panel.remove();
                this.sampler.show(null);
            }
            nameButton.setAttribute('aria-expanded', 'false');
            return;
        }

        const model = deviceOfPort(device.name)?.id;
        const panel = document.createElement('div');
        panel.className = 'synth-controls';
        panel.setAttribute('aria-label', `${device.name} controls`);
        panel.dataset.deviceId = device.id;
        panel.dataset.unitKey = this.unitKey(device, part);
        if (part) panel.dataset.part = String(part);
        if (this._isSampler(device, part)) {
            this._samplerOpen = device.name;
            itemElement.appendChild(this.sampler.panel);
            this.sampler.show(device.name);
        }
        itemElement.appendChild(panel);
        nameButton.setAttribute('aria-expanded', 'true');

        if (!model || !device.output) {
            const message = document.createElement('div');
            message.className = 'synth-controls-message';
            message.textContent = !device.output
                ? 'Input-only port. A MIDI output is needed to control this instrument.'
                : 'No parameter controls available for this device.';
            panel.appendChild(message);
            return;
        }

        const loading = document.createElement('div');
        loading.className = 'synth-controls-message';
        loading.textContent = 'Loading controls…';
        panel.appendChild(loading);

        try {
            const all = await this._controlsOf(model);
            // What a part shows in its header is not repeated in its panel.
            const fixed = Boolean(fixedTracks(model));
            const shown = c => (scope === 'project' ? c.channel !== undefined : !(fixed && c.channel !== undefined)) && !(part && c.header);
            const controls = all && Object.assign(controlsForPart(all, part).filter(shown), { layout: all.layout, controlStyle: all.controlStyle, algorithms: all.algorithms, nrpnParams: all.nrpnParams, sysex: all.sysex });
            if (!itemElement.contains(panel)) return;
            if (!controls || controls.length === 0) {
                this._synthControlCache.delete(model);
                throw new Error('Control map is empty or unavailable.');
            }
            panel.replaceChildren();
            if (controls.sysex) this._sysexByModel.set(model, controls.sysex);
            const send = (definition, value) => {
                const bytes = buildMidiCcBytes(model, definition.cc, value, definition);
                this._controlValues.set(`${device.id}:${this.channelOf(device, part, definition)}:${definition.cc}`, bytes[2]);
                if (definition.nrpn !== undefined) for (const map of [this._nrpnValues, this._nrpnSeen]) map.delete(`${device.id}:${this.channelForDevice(device, part)}:${definition.nrpn}`);
                this.sendMidi(device.id, bytes, part, definition.channel);
            };
            const saved = definition => {
                const fromNrpn = this._savedFromNrpn(device.id, this.channelForDevice(device, part), definition);
                if (fromNrpn !== undefined) return fromNrpn;
                const raw = this._controlValues.get(`${device.id}:${this.channelOf(device, part, definition)}:${definition.cc}`);
                return raw === undefined ? undefined : raw - (Number(definition.min) < 0 ? -Number(definition.min) : 0);
            };
            // Values of NRPN parameters in their own units, for the graphs that draw them.
            const changeListeners = new Set();
            const io = {
                get: definition => {
                    const channelNumber = this.channelOf(device, part, definition);
                    if (definition.cc === undefined && definition.sndp !== undefined) return this._sndpValues.get(`${device.id}:${channelNumber}:${definition.sndp}`);
                    const raw = definition.nrpn === undefined ? undefined : this._nrpnValues.get(`${device.id}:${channelNumber}:${definition.nrpn}`);
                    if (raw !== undefined) return nativeFromNrpn(definition, raw);
                    const cc = this._controlValues.get(`${device.id}:${channelNumber}:${definition.cc}`);
                    if (cc === undefined) return undefined;
                    // A signed control (pan) is given in its own range, as `set` takes it.
                    return definition.nrpn === undefined ? cc - (Number(definition.min) < 0 ? -Number(definition.min) : 0) : nativeFromCc(definition, cc);
                },
                // The name of an effect's slider: what it controls in the effect chosen now; null when that effect has no such
                // slider (No Effect has none), and the bar is hidden. Undefined while the effect is not known.
                label: definition => {
                    const effect = definition.sliderOf && controls.find(c => c.name === definition.sliderOf);
                    const type = effect && this._sndpValues.get(`${device.id}:${this.channelForDevice(device, part)}:${effect.sndp}`);
                    const index = type === undefined ? -1 : effect.values.indexOf(type);
                    return index < 0 ? undefined : effect.sliders?.[index]?.[definition.slider - 1] ?? null;
                },
                // A real knob for a control, for graphs that host knobs (the modulation matrix).
                knob: definition => this._createDeviceControl(device, model, definition, part),
                // A control with no NRPN (the carriers' shared envelope) is sent as its CC.
                set: (definition, value) => {
                    if (definition.cc === undefined && definition.sndp !== undefined) this.sendSoundParam(device, part, model, definition.sndp, value);
                    else if (definition.nrpn === undefined) send(definition, value);
                    else this.sendNrpn(device.id, this.channelForDevice(device, part), definition.nrpn, rawFromNative(definition, value));
                    for (const listener of changeListeners) listener(definition, value);
                },
                // Graphs that depend on another control (the operator names on the algorithm) hear about its changes here.
                onChange: listener => { changeListeners.add(listener); },
            };
            // Graphs first, then the remaining controls: amount bars ("controlStyle": "bars" of the map or a module) or knobs;
            // drop-downs and switches stay as they are.
            const bars = controls.controlStyle === 'bars';
            const fill = (grid, widgets, rest, style = controls.controlStyle) => {
                for (const plan of widgets) {
                    if (plan.kind === 'xy') grid.appendChild(createXYPad(plan, send, saved));
                    else if (plan.kind === 'adsr') grid.appendChild(createAdsrGraph(plan, send, saved));
                    else if (plan.kind.startsWith('u-')) grid.appendChild(createUniversalWidget(plan, io));
                    else grid.appendChild(createNrpnWidget(plan, io));
                }
                const sliders = bars ? rest.filter(isSlider) : [];
                // With bars: drop-downs (an effect's type) above its bars or knobs, switches after them.
                const others = rest.filter(definition => !sliders.includes(definition));
                const first = sliders.length ? others.filter(definition => Array.isArray(definition.options) && definition.type !== 'toggle') : others;
                for (const definition of first) grid.appendChild(this._createDeviceControl(device, model, definition, part));
                if (sliders.length) grid.appendChild(style === 'knobs' ? createKnobs(sliders, io) : createBars(sliders, io));
                for (const definition of others) if (!first.includes(definition)) grid.appendChild(this._createDeviceControl(device, model, definition, part));
            };
            const stages = controls.layout ? buildStages(controls, controls.layout) : null;
            if (stages?.length) {
                panel.className += ' synth-staged';
                // The effects of the whole instrument are one stage: they show at once, under the name of their card.
                const plain = scope === 'project' && stages.length === 1;
                stages.forEach((stage, index) => {
                    // Each stage folds away and starts collapsed.
                    const section = document.createElement(plain ? 'div' : 'details');
                    section.className = 'synth-stage';
                    if (!plain) section.open = false;
                    const head = document.createElement('summary');
                    head.className = 'synth-stage-title';
                    head.textContent = `${index + 1} · ${stage.title}`;
                    if (!plain) section.appendChild(head);
                    const modules = document.createElement('div');
                    modules.className = 'synth-modules';
                    section.appendChild(modules);
                    for (const module of stage.modules) {
                        const card = document.createElement('div');
                        card.className = 'synth-module';
                        const title = document.createElement('h5');
                        title.textContent = module.title;
                        card.appendChild(title);
                        const moduleControls = module.groups.flatMap(group => group.controls);
                        const drawn = planNrpnWidgets(moduleControls, controls.algorithms, controls.nrpnParams, controls.find(control => control.name === 'Algorithm'));
                        const basic = planUniversal(moduleControls.filter(control => !drawn.used.has(control)));
                        const widgets = [...drawn.widgets, ...basic.widgets];
                        const rest = basic.rest;
                        // The modulation matrix and the LFO plots (side by side) take the whole width of the section.
                        if (module.full || drawn.widgets.some(plan => plan.kind === 'matrix' || plan.kind === 'lfo-plots')) card.className += ' synth-module-full';
                        if (widgets.length) {
                            const grid = document.createElement('div');
                            grid.className = `synth-control-grid synth-module-widgets${widgets.length ? ' synth-module-widgets-wide' : ''}`;
                            fill(grid, widgets, []);
                            card.appendChild(grid);
                        }
                        for (const group of module.groups) {
                            const own = group.controls.filter(control => rest.includes(control));
                            if (!own.length) continue;
                            const wrap = document.createElement('div');
                            wrap.className = 'synth-group';
                            if (group.label) {
                                const label = document.createElement('span');
                                label.className = 'synth-group-label';
                                label.textContent = group.label;
                                wrap.appendChild(label);
                            }
                            const grid = document.createElement('div');
                            // With bars, drop-downs are rows too (name, then the menu), so a group reads as one list.
                            grid.className = 'synth-control-grid' + (bars && own.some(c => isSlider(c) || (Array.isArray(c.options) && c.type !== 'toggle')) ? ' synth-control-bars' : '');
                            fill(grid, [], own, module.controlStyle);
                            wrap.appendChild(grid);
                            card.appendChild(wrap);
                        }
                        modules.appendChild(card);
                    }
                    panel.appendChild(section);
                });
            } else {
                for (const { label, controls: sectionControls } of groupSynthControls(controls)) {
                    const section = document.createElement('section');
                    section.className = 'synth-control-section';
                    const heading = document.createElement('h5');
                    heading.textContent = label;
                    section.appendChild(heading);
                    const group = document.createElement('div');
                    group.className = 'synth-control-grid';
                    section.appendChild(group);
                    panel.appendChild(section);
                    const { widgets, rest } = planUniversal(sectionControls);
                    if (bars && rest.some(isSlider)) group.className += ' synth-control-bars';
                    fill(group, widgets, rest);
                }
            }
            // The preset's real values (the Blofeld's sound dump) move the knobs and the matrix.
            this.requestSound(device, part);
        } catch (error) {
            this._synthControlCache.delete(model);
            if (!itemElement.contains(panel)) return;
            panel.replaceChildren();
            const message = document.createElement('div');
            message.className = 'synth-controls-message error';
            message.setAttribute('role', 'alert');
            message.textContent = 'Could not load device controls. Try again.';
            panel.appendChild(message);
            console.error(`Failed to load controls for ${model}:`, error);
        }
    }

    // The knob position (CC 0-127) of a control that mirrors an NRPN parameter, from the NRPN value the
    // device was last given; undefined when none is known.
    _savedFromNrpn(deviceId, channel, definition) {
        if (definition.nrpn === undefined) return undefined;
        const raw = this._nrpnValues.get(`${deviceId}:${channel}:${definition.nrpn}`);
        return raw === undefined ? undefined : ccFromNrpn(definition, raw);
    }

    // Knobs of controls that mirror an NRPN run over the parameter's own range and send the NRPN.
    _nrpnKnob(definition, instruction) {
        return definition.nrpn !== undefined && instruction.attrs.type === 'range';
    }

    // One sound parameter by SysEx (Sound Parameter Change), to the part of a multitimbral instrument.
    sendSoundParam(device, part, model, param, value) {
        const sysex = this._sysexByModel.get(model);
        if (!sysex) return;
        this._sndpValues.set(`${device.id}:${this.channelForDevice(device, part)}:${param}`, Math.round(value));
        this.sendMidi(device.id, buildSysexParamBytes(sysex, param, value, part ? part - 1 : 0), part);
        // Graphs that read this parameter (the step editor reads the pattern length, bars the effect's name) redraw; they send nothing.
        const channel = this.channelForDevice(device, part);
        for (const panel of document.querySelectorAll?.('.synth-controls[data-device-id]') || []) {
            if (panel.dataset.deviceId !== device.id || this.channelForKey(panel.dataset.unitKey, panel.dataset.part) !== channel) continue;
            for (const widget of panel.querySelectorAll('.uw-steps-widget, .uw-bars')) widget.dispatchEvent(new Event('widget-sync'));
        }
    }

    // Ask the router for the stored sound of the preset a device part plays (the Blofeld sends its whole sound
    // with the name); the reply (applySoundDump) moves the knobs to the preset's values.
    requestSound(device, part) {
        const model = deviceOfPort(device.name)?.id;
        if (this._sysexByModel.get(model)?.soundOffset === undefined || window.app?.ws?.readyState !== WebSocket.OPEN) return;
        const channel = this.channelForDevice(device, part);
        const program = this.programs.get(`${deviceChannelKey(device.name)}:${channel}`);
        if (program == null) return;
        window.app.ws.send(JSON.stringify({ type: 'preset-dump', file: model, program, target: device.id, channel }));
    }

    // The sound of a preset: every control that names its place in the sound data shows that value (nothing is sent).
    async applySoundDump({ target, channel, program, hex }) {
        const device = this.outputs.find(d => d.id === target);
        if (!device || typeof hex !== 'string' || this.programs.get(`${deviceChannelKey(device.name)}:${channel}`) !== program) return;
        const model = deviceOfPort(device.name)?.id;
        const sysex = this._sysexByModel.get(model);
        const controls = await this._synthControlCache.get(model);
        if (!sysex || !Array.isArray(controls)) return;
        const bytes = hex.match(/../g)?.map(pair => parseInt(pair, 16)) || [];
        const data = bytes.slice(sysex.soundOffset ?? 0, (sysex.soundOffset ?? 0) + (sysex.soundLength ?? bytes.length));
        for (const definition of controls) {
            const value = definition.sndp === undefined ? undefined : data[definition.sndp];
            if (!Number.isInteger(value)) continue;
            if (definition.cc !== undefined) {
                // A signed control (pan) keeps its CC meaning: the sound data holds the same 0-127 value.
                this.applyRemoteControl({ target, channel, cc: definition.cc, value });
                continue;
            }
            this._sndpValues.set(`${target}:${channel}:${definition.sndp}`, value);
        }
        this._showSoundValues(target, channel);
    }

    // What the router read from an instrument: `controls` ({ part: { cc: value } }), the positions of its knobs, and `values`
    // ({ part: { sndp: value } }), the effects of its tracks: the controls show them, and an effect's sliders take the names of that effect.
    updateSoundValues({ port, values, controls }) {
        if (controls) this._readPorts.add(port);
        for (const [channel, ccs] of Object.entries(controls || {})) for (const [cc, value] of Object.entries(ccs)) {
            if (this._controlValues.get(`${port}:${channel}:${cc}`) !== value) this.applyRemoteControl({ target: port, channel: Number(channel), cc: Number(cc), value });
        }
        for (const [channel, sounds] of Object.entries(values || {})) {
            for (const [sndp, value] of Object.entries(sounds || {})) if (Number.isInteger(value)) this._sndpValues.set(`${port}:${channel}:${sndp}`, value);
            this._showSoundValues(port, Number(channel));
        }
    }

    _showSoundValues(target, channel) {
        for (const panel of document.querySelectorAll?.('.synth-controls[data-device-id]') || []) {
            if (panel.dataset.deviceId !== target || this.channelForKey(panel.dataset.unitKey, panel.dataset.part) !== channel) continue;
            for (const input of panel.querySelectorAll('[data-sndp]')) {
                const value = this._sndpValues.get(`${target}:${channel}:${input.dataset.sndp}`);
                if (value === undefined || input === document.activeElement) continue;
                if (input.type === 'range') { input.value = String(value); input.dispatchEvent(new Event('knob-sync')); }
                else if (input.tagName === 'SELECT') input.selectedIndex = dropdownIndex({ min: Number(input.dataset.min || 0), values: input.dataset.values ? JSON.parse(input.dataset.values) : null }, value);
            }
            for (const widget of panel.querySelectorAll('.synth-widget')) widget.dispatchEvent(new Event('widget-sync'));
        }
    }

    sendNrpn(deviceId, channel, nrpn, raw) {
        const key = `${deviceId}:${channel}:${nrpn}`;
        this._nrpnValues.set(key, raw);
        this._nrpnSeen.set(key, raw);
        if (window.app?.ws?.readyState === WebSocket.OPEN) {
            window.app.ws.send(JSON.stringify({ type: 'nrpn-send', target: deviceId, channel, writes: [{ nrpn, raw }] }));
        }
    }

    _createDeviceControl(device, model, definition, part) {
        const instruction = renderControlDefinition(definition);
        const row = document.createElement('label');
        row.className = 'synth-control';
        const title = document.createElement('span');
        title.className = 'synth-control-name';
        title.textContent = instruction.label.text;
        row.appendChild(title);

        let input;
        if (instruction.tag === 'select') {
            input = document.createElement('select');
            let group = null;
            (instruction.options || []).forEach((optionText, i) => {
                const option = document.createElement('option');
                option.textContent = String(optionText);
                const groupName = definition.optionGroups?.[i];
                if (groupName && group?.label !== groupName) {
                    group = document.createElement('optgroup');
                    group.label = groupName;
                    input.appendChild(group);
                }
                (groupName ? group : input).appendChild(option);
            });
            if (definition.placeholder) {
                // Shown until something is chosen: what the synth has now is not known. Last, so option numbers stay.
                const option = document.createElement('option');
                option.textContent = definition.placeholder;
                option.disabled = option.hidden = true;
                input.appendChild(option);
            }
        } else if (instruction.tag === 'input') {
            input = document.createElement('input');
            input.type = instruction.attrs.type;
            if (input.type === 'range') {
                input.min = instruction.attrs.min;
                input.max = instruction.attrs.max;
                input.value = instruction.attrs.value;
            }
        } else {
            return row;
        }

        const sysexOnly = definition.cc === undefined && definition.sndp !== undefined;
        if (sysexOnly) input.dataset.sndp = String(definition.sndp);
        else input.dataset.cc = String(definition.cc);
        if (definition.channel) input.dataset.channel = String(definition.channel);
        if (Array.isArray(definition.values)) input.dataset.values = JSON.stringify(definition.values);
        if (definition.nrpn !== undefined) {
            input.dataset.nrpn = String(definition.nrpn);
            input.dataset.nrpnMin = String(definition.nrpnMin);
            input.dataset.nrpnMax = String(definition.nrpnMax);
            if (definition.nrpnScale) input.dataset.nrpnScale = String(definition.nrpnScale);
            if (this._nrpnKnob(definition, instruction)) {
                input.min = String(definition.nrpnMin);
                input.max = String(definition.nrpnMax);
                input.step = String(definition.nrpnScale ? 1 / definition.nrpnScale : 1);
                input.value = String(definition.nrpnMin);
            }
        }
        input.dataset.min = String(definition.min ?? 0);
        if (input.type === 'range') input.dataset.start = input.value;
        else if (instruction.tag === 'select' && definition.default != null) {
            // A list starts on the value the synth starts with, not on its first option.
            input.dataset.start = String(dropdownIndex(definition, Number(definition.default)));
            input.selectedIndex = Number(input.dataset.start);
        }
        if (definition.placeholder) {
            input.dataset.start = String(definition.options.length);
            input.selectedIndex = definition.options.length;
        }
        input.setAttribute('aria-label', instruction.label.text);
        if (input.type === 'checkbox') {
            input.checked = false;
        }
        const valueKey = () => `${device.id}:${this.channelOf(device, part, definition)}:${definition.cc}`;
        const rawSaved = sysexOnly ? this._sndpValues.get(`${device.id}:${this.channelForDevice(device, part)}:${definition.sndp}`) : this._controlValues.get(valueKey());
        const nrpnKnob = this._nrpnKnob(definition, instruction);
        const rawNrpn = nrpnKnob ? this._nrpnValues.get(`${device.id}:${this.channelForDevice(device, part)}:${definition.nrpn}`) : undefined;
        const savedValue = nrpnKnob
            ? (rawNrpn !== undefined ? nativeFromNrpn(definition, rawNrpn) : rawSaved === undefined ? undefined : nativeFromCc(definition, rawSaved))
            : rawSaved === undefined ? undefined : rawSaved - (Number(definition.min) < 0 ? -Number(definition.min) : 0);
        const sendValue = value => {
            if (sysexOnly) { this.sendSoundParam(device, part, model, definition.sndp, value); return; }
            if (nrpnKnob) {
                this.sendNrpn(device.id, this.channelForDevice(device, part), definition.nrpn, rawFromNative(definition, value));
                return;
            }
            const bytes = buildMidiCcBytes(model, definition.cc, value, definition);
            this._controlValues.set(valueKey(), bytes[2]);
            if (definition.nrpn !== undefined) for (const map of [this._nrpnValues, this._nrpnSeen]) map.delete(`${device.id}:${this.channelForDevice(device, part)}:${definition.nrpn}`);
            this.sendMidi(device.id, bytes, part, definition.channel);
        };
        if (savedValue !== undefined) {
            if (input.type === 'range') input.value = String(savedValue);
            else if (input.type === 'checkbox') input.checked = savedValue > 0;
            else input.selectedIndex = dropdownIndex(definition, savedValue);
        }
        if (input.type === 'range') {
            row.className += ' synth-control-knob';
            const dial = document.createElement('span');
            dial.className = 'midi-knob';
            const face = document.createElement('span');
            face.className = 'midi-knob-face';
            face.setAttribute('aria-hidden', 'true');
            dial.appendChild(face);
            input.className = 'midi-knob-input';
            dial.appendChild(input);
            row.appendChild(dial);
            const readout = document.createElement('output');
            readout.className = 'midi-knob-value';
            row.appendChild(readout);
            const center = definition.center == null ? undefined : Number(definition.center);
            if (center !== undefined || Number(definition.min) < 0) dial.className += ' bipolar';
            attachMidiKnob(input, dial, readout, sendValue, { center, reset: definition.default == null ? undefined : Number(definition.default) });
        } else {
            row.className += input.type === 'checkbox' ? ' synth-control-toggle' : ' synth-control-select';
            input.addEventListener('change', () => {
                const value = input.type === 'checkbox'
                    ? (input.checked ? 127 : 0)
                    : dropdownRaw(definition, input.selectedIndex);
                sendValue(value);
            });
            row.appendChild(input);
        }
        const cc = document.createElement('span');
        cc.className = 'synth-control-cc';
        cc.textContent = sysexOnly ? 'SysEx' : `CC ${definition.cc}`;
        row.appendChild(cc);
        return row;
    }

    /** Notify about a change */
    _notifyChange() {
        if (this.onStateChange) {
            this.onStateChange({
                type: 'devices',
                inputs: this.inputs,
                outputs: this.outputs
            });
        }
    }

    /** Send a MIDI message */
    sendPerformance(targets, bytes) {
        if (window.app?.ws?.readyState === WebSocket.OPEN) {
            // Stamp the event on the router's clock so recordings ignore network latency.
            const at = Math.round(Date.now() + (window.app.clockOffset || 0));
            window.app.ws.send(JSON.stringify({ type: 'midi-performance', targets, bytes, at }));
        }
    }

    sendMidi(targetId, bytes, part, channel) {
        const device = this.outputs.find(port => port.id === targetId);
        if (device && (bytes[0] & 0xF0) === 0xB0) {
            bytes = [0xB0 | ((channel ?? this.channelForDevice(device, part)) - 1), ...bytes.slice(1)];
        }
        if (window.app && window.app.ws && window.app.ws.readyState === WebSocket.OPEN) {
            window.app.ws.send(JSON.stringify({
                type: 'midi-send',
                data: { bytes, timestamp: Date.now() },
                target: targetId
            }));
        }
    }
}

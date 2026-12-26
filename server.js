/* === MIDI Router Server — Node.js + Worker Thread (ALSA) + WebSocket === */
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { join, extname } from 'path';
import { Worker } from 'worker_threads';
import { execFile } from 'child_process';
import { getCaptivePortalRedirect } from './wifi-ap/captive-portal.js';
import { DeviceChannelSettings } from './device-channel-settings.js';
import { UiLayoutSettings } from './ui-layout.js';
import { EventEmitter } from 'events';
import { DeviceCatalog, nrpnControls } from './device-catalog.js';
import { createMcpServer } from './mcp-server.js';
import { devicesFolder, libraryFolder } from './device-folders.js';
import { handleDeviceConfigRequest } from './device-config-http.js';
import { scaleById } from './frontend/js/scales.js';
import { serveLiveAudio } from './audio-capture.js';
import { createAudioThread } from './audio-thread.js';
import { serveRecording } from './audio-record.js';
import { MAX_SECONDS, SampleError, SampleStore, handleSamplesRequest, recordSample, sendAsSound, sendToPads } from './samples.js';
import { samplerDriverFor } from './sequencer-drivers.js';
import { createListenServer, listenOnFirstFree } from './listen-server.js';
import { AudioSettings, PACKING_FRAMES } from './audio-settings.js';
import { listAudioCards, describeCards, isJackCard } from './audio-devices.js';
import { OutputVolume } from './output-volume.js';
import { restDacs } from './dac-rest.js';
import { HomeWifi, McpAccess, mcpAddresses } from './mcp-access.js';
import { serveWebRtcOffer } from './audio-webrtc.js';
import { createUpstream } from './mcp-upstream.js';
import { McpiProcess } from './mcpi-process.js';
import { BluetoothMidi } from './bluetooth-midi.js';
import { SystemStats } from './system-stats.js';
import { ScreenController, screenState } from './screen-controller.js';
import { deviceChannelKey } from './frontend/js/device-channels.js';
import { deviceOfPort, fixedPart, fixedTracks, partTypesOf, setPartTypes } from './frontend/js/synth-catalog.js';
import { effectWrite } from './device-sequencer.js';
import { PresetStore } from './preset-store.js';
import { UserPresetStore } from './user-presets.js';

const PORT = Number(process.env.PORT) || 3000;
const FRONTEND_DIR = join(import.meta.dirname, 'frontend');

// === Worker thread for MIDI routing ===
class MIDIRouterWorker {
    constructor() {
        this.worker = null;
        this.inputs = new Map();   // portId → name
        this.outputs = new Map();  // portId → name
        this.isReady = false;
        this.events = new EventEmitter();
        this.dawState = null;          // last daw_state payload (clips, transport, device presets/controls)
        this.presetStore = new PresetStore(join(devicesFolder(), 'learned'));
        this.presetNames = new Map();  // `${deviceKey}:${channel}:${program}` -> name reported by the device
        this.userPresets = new UserPresetStore(join(import.meta.dirname, 'user_presets'));   // sounds saved for instruments without presets
    }

    async init() {
        console.log('[SERVER] Starting MIDI worker thread...');

        if (this.worker) {
            console.log('[SERVER] Terminating existing worker before restart');
            this.worker.postMessage({ type: 'shutdown' });
            await this.worker.terminate();
            this.isReady = false;
            
            if (this.worker._messageHandler) {
                this.worker.removeListener('message', this.worker._messageHandler);
            }
        }

        this.worker = new Worker(join(import.meta.dirname, 'worker-midi.js'));

        const handleMessage = (msg) => {
            this._handleWorkerMessage(msg);
        };
        this.worker.on('message', handleMessage);
        this.worker._messageHandler = handleMessage;

        this.worker.on('error', (err) => {
            console.error('[SERVER] Worker error:', err);
        });

        this.worker.on('exit', (code) => {
            console.log(`[SERVER] Worker exited with code ${code}`);
            if (this.worker && this.worker._messageHandler) {
                this.worker.removeListener('message', this.worker._messageHandler);
            }
            if (code !== 0) {
                console.log('[SERVER] Restarting worker...');
                setTimeout(() => this.init(), 1000);
            }
        });

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error('Worker init timeout'));
            }, 5000);

            const readyHandler = (msg) => {
                if (msg.type === 'ready') {
                    clearTimeout(timeout);
                    this.isReady = true;
                    console.log('[SERVER] Worker is ready');
                    this.worker.removeListener('message', readyHandler);
                    // The worker saves the parts with each session, so it needs the layout from the start
                    // (also after a worker restart); a session saved without it would remove every part when loaded.
                    if (this.deviceChannels) this.worker.postMessage({ type: 'device_channels', channels: this.deviceChannels.channels });
                    resolve();
                }
            };

            this.worker.on('message', readyHandler);
        });
    }

    // Ask the sequencer inside an instrument; resolves with { ok, ... } or { ok: false, error }.
    sequencer(target, op, args = {}) {
        return new Promise(resolve => {
            const id = `${Date.now()}-${Math.random()}`;
            const done = msg => { clearTimeout(timer); this.events.off('device-sequencer', onResult); const { type, id: _, ...result } = msg; resolve(result);
                if (result.ok && op === 'replace_project') this.controlsRestored?.();   // a new project has settings of its own
            };
            const onResult = msg => { if (msg.id === id) done(msg); };
            // A whole project is every pattern of every track: it takes much longer than a few patterns.
            const timer = setTimeout(() => done({ ok: false, error: 'the instrument did not finish in time' }), ['replace_project', 'import_project', 'sampler_keep', 'sampler_restore'].includes(op) ? 600000 : 180000);
            this.events.on('device-sequencer', onResult);
            this.worker?.postMessage({ type: 'device_sequencer', id, target, op, args });
        });
    }

    _handleWorkerMessage(msg) {
        switch (msg.type) {
            case 'session-device-parts':
                // A loaded session brings back the parts (and their channels) it was saved with.
                if (this.deviceChannels?.replaceParts(msg.parts)) this.publishChannels(this.deviceChannels.channels);
                break;
            case 'preset-name':
                this.presetNames.set(`${deviceChannelKey(msg.target)}:${msg.channel}:${msg.program}`, msg.name);
                this.events.emit('preset-name', msg);
                this._broadcast(msg);
                break;
            case 'device_part_type':
                this.partTypeRead?.(msg.target, { [msg.part]: msg.value });
                break;
            case 'device_part_sound':
                this.partSoundChanged?.(msg.target, msg.part, 'own');
                break;
            case 'device_controls_moved':
                for (const { target, channel, cc, value } of msg.controls) this.showControl(target, channel, cc, value);
                break;
            case 'device_sequencer_result':
                this.events.emit('device-sequencer', msg);
                break;
            case 'nrpn_read_result':
                this.events.emit('nrpn-read', msg);
                break;
            case 'preset-learned':
                // A name or sound a device sent: keep it, and let the open pages show the new name.
                if (this.presetStore?.learn(msg) && msg.name) this._broadcast({ type: 'preset-learned', file: msg.file, program: msg.program, name: msg.name });
                break;
            case 'ports-enumerated':
                this.inputs.clear();
                this.outputs.clear();
                msg.inputs.forEach(i => this.inputs.set(i.id, i.name));
                msg.outputs.forEach(o => this.outputs.set(o.id, o.name));
                try { this.portsChanged?.(); } catch (error) { console.error('[DEVICES] library import failed:', error.message); }

                // Notify clients about the available ports
                this._broadcast({
                    type: 'devices',
                    inputs: [...this.inputs.entries()].map(([id, name]) => ({ id, name })),
                    outputs: [...this.outputs.entries()].map(([id, name]) => ({ id, name }))
                });

                console.log('[SERVER] Ports enumerated:', {
                    inputs: msg.inputs.length,
                    outputs: msg.outputs.length
                });
                break;

            case 'ready':
                console.log('[SERVER] Worker ready — auto-connect all to all');
                // Send panic note-off to release held notes
                if (this.worker) {
                    this.worker.postMessage({ type: 'panic_note_off' });
                    // MCP reads the DAW state too: have it before any page asks (after a start or a worker restart).
                    this.worker.postMessage({ type: 'daw_state_request' });
                }
                break;

            case 'config_reloaded':
                console.log('[SERVER] Config reloaded — mappings applied');
                this._broadcast({ type: 'config_reloaded' });
                break;

            case 'daw_midi':
                // DAW events for visualization (recording/playing notes) in the UI
                this._broadcast({ type: 'daw_event', payload: msg.data });
                break;

            case 'daw_state':
                this._broadcast({ type: 'daw_state', payload: msg.state });
                // The message leaves out the note events of clips that did not change: keep them for new pages.
                msg.state.tracks?.forEach((track, t) => track.clips?.forEach((clip, s) => {
                    const before = this.dawState?.tracks?.[t]?.clips?.[s];
                    if (!clip.events && before?.sig === clip.sig) clip.events = before.events;
                }));
                const restored = this.dawState && this.dawState.deviceControlsRev !== msg.state.deviceControlsRev;
                this.dawState = msg.state;
                if (restored) this.controlsRestored?.();
                break;

            case 'daw_progress':
                this._broadcast({ type: 'daw_progress', payload: msg.payload });
                break;

            case 'daw_visual_event':
                this._broadcast({ type: 'daw_visual_event', event: msg.event });
                break;

            case 'session_pads':
                this.sessionPads = { type: 'session-pads', session: msg.session, kept: msg.kept };
                this._broadcast({ ...msg, type: 'session-pads' });
                break;
            case 'daw_session_result':
                this.events.emit('session-result', msg);
                break;
            case 'daw_session_list':
                this.events.emit('session-list', msg.sessions);
                // falls through
            case 'daw_session_error':
                this._broadcast({
                    type: msg.type,
                    sessions: msg.sessions,
                    recent: msg.recent,
                    name: msg.name,
                    error: msg.error,
                });
                break;

            case 'daw_pad_map_list':
                // Pad map update — forward to the frontend
                this._broadcast({ type: 'daw_pad_map_list', map: msg.map, learnMode: msg.learnMode });
                break;

            case 'hotplug':
                // Rebuild mappings on a hot-plug event
                if (this.worker) {
                    this.worker.postMessage({ type: 'rebuild_mappings' });
                }
                break;

            case 'hotplug-detected':
                // Notify about a newly detected device
                console.log('[SERVER] Hot-plug detected:', msg.deviceName);
                this._broadcast({
                    type: 'hotplug-notification',
                    deviceName: msg.deviceName,
                    action: msg.action
                });
                break;
        }
    }

    // Request the DAW state from the worker (promise resolves on daw_state)
    _requestDawState() {
        return new Promise((resolve) => {
            const handler = (msg) => {
                if (msg.type === 'daw_state') {
                    this.worker.removeListener('message', handler);
                    resolve(msg.state);
                }
            };
            this.worker.on('message', handler);
            this.worker.postMessage({ type: 'daw_request_state' });
        });
    }

    _applyDawState(state) {
        this.worker.postMessage({ type: 'daw_apply_state', state });
    }

    // Get the list of ports
    getPorts() {
        return {
            inputs: [...this.inputs.entries()].map(([id, name]) => ({ id, name })),
            outputs: [...this.outputs.entries()].map(([id, name]) => ({ id, name }))
        };
    }

    // Send a message to all WS clients
    _broadcast(message, except) {
        if (!wss || wss.clients.size === 0) return;

        const data = JSON.stringify(message);
        wss.clients.forEach(client => {
            if (client !== except && client.readyState === WebSocket.OPEN) {
                client.send(data);
            }
        });
    }

    // ---- DAW: save/load configuration to disk ----
    _configPath(name) {
        return join(import.meta.dirname, 'device_maps', `daw_${name}.json`);
    }

    async _saveConfig(name) {
        try {
            const path = this._configPath(name);
            const state = await this._requestDawState();
            await writeFileSync(path, JSON.stringify(state, null, 2));
            this._broadcastPresets();
            console.log(`[SERVER] DAW config saved -> ${name}`);
        } catch (e) {
            console.error('[SERVER] Save failed:', e.message);
        }
    }

    _listDawPresets() {
        const dir = join(import.meta.dirname, 'device_maps');
        let files = [];
        try { files = readdirSync(dir); } catch (e) {}
        return files.filter(f => f.startsWith('daw_') && f.endsWith('.json'))
            .map(f => f.replace(/^daw_/, '').replace(/\.json$/, ''));
    }

    _broadcastPresets() {
        this._broadcast({ type: 'daw-presets', names: this._listDawPresets() });
    }

    async _loadConfig(name) {
        try {
            const path = this._configPath(name);
            if (!existsSync(path)) {
                this._broadcast({ type: 'daw_error', message: `No preset '${name}'` });
                return;
            }
            const state = JSON.parse(readFileSync(path, 'utf8'));
            await this._applyDawState(state);
            console.log(`[SERVER] DAW config loaded <- ${name}`);
        } catch (e) {
            console.error('[SERVER] Load failed:', e.message);
        }
    }

    // Send a raw MIDI message to the target output
    _sendMidiToTarget(bytes, targetId) {
        if (!this.worker) {
            console.warn('[SERVER] Worker not available');
            return;
        }
        this.worker.postMessage({
            type: 'midi_send_to_target',
            bytes: bytes,
            target: targetId
        });
    }

    // Tell every browser the MIDI channel / part layout and give the worker a copy to save in sessions.
    publishChannels(channels) {
        this._broadcast({ type: 'device-channels', channels });
        this.worker?.postMessage({ type: 'device_channels', channels });
    }

    // Remember a CC sent to an instrument and tell every browser, so open knobs follow.
    noteControl(target, channel, cc, value) {
        const state = this.dawState ??= {};
        const controls = state.deviceControls ??= [];
        const key = deviceChannelKey(target);
        const known = controls.find(c => deviceChannelKey(c.target) === key && c.channel === channel && c.cc === cc);
        if (known) known.value = value;
        else controls.push({ target, channel, cc, value });
        // A CC on a parameter that also has an NRPN makes that NRPN value stale (the worker forgets it too).
        const nrpn = deviceCatalog.forPort(target)?.map.controls_cc?.find(c => c.cc === cc && c.nrpn !== undefined)?.nrpn;
        if (nrpn !== undefined && state.deviceNrpns) state.deviceNrpns = state.deviceNrpns.filter(n => !(deviceChannelKey(n.target) === key && n.channel === channel && n.nrpn === nrpn));
        this.showControl(target, channel, cc, value);
    }

    // A value an instrument has now, for the pages: one that was set from here keeps up with it, no other is remembered.
    showControl(target, channel, cc, value) {
        const known = this.touchedControls(target, channel).find(c => c.cc === cc);
        if (known) known.value = value;
        this._broadcast({ type: 'device-control', target, channel, cc, value });
        this.controlNoted?.(target, channel, cc, value);
    }

    // NRPN writes [{ nrpn, raw }] to one instrument channel. The worker sends and remembers them for the
    // session; the copy here keeps get_device_state current until the worker's next state arrives.
    sendNrpn(target, channel, writes) {
        this.worker?.postMessage({ type: 'nrpn_send', target, channel, writes });
        const state = this.dawState ??= {};
        const nrpns = state.deviceNrpns ??= [];
        const key = deviceChannelKey(target);
        for (const { nrpn, raw } of writes) {
            const known = nrpns.find(n => deviceChannelKey(n.target) === key && n.channel === channel && n.nrpn === nrpn);
            if (known) known.raw = raw;
            else nrpns.push({ target, channel, nrpn, raw });
        }
    }

    // The CC values set on one instrument channel since it was last cleared (knobs, graphs, pads, the MCP server).
    touchedControls(target, channel) {
        const key = deviceChannelKey(target);
        return (this.dawState?.deviceControls || []).filter(c => deviceChannelKey(c.target) === key && c.channel === channel);
    }

    forgetControls(target, channel) {
        const key = deviceChannelKey(target);
        if (this.dawState?.deviceControls) this.dawState.deviceControls = this.dawState.deviceControls.filter(c => !(deviceChannelKey(c.target) === key && c.channel === channel));
        this.worker?.postMessage({ type: 'forget_controls', target, channel });
    }

    // Save the CCs touched on this channel as a named preset. Returns the preset id, or null when nothing was touched.
    saveUserPreset({ file, target, channel, name, group }) {
        const controls = this.touchedControls(target, channel).map(({ cc, value }) => ({ cc, value }));
        const id = this.userPresets.save(file, { name, group, controls });
        if (id) this._broadcast({ type: 'user-presets', file, presets: this.userPresets.list(file) });
        return id;
    }

    // Send a saved preset's CCs. What was touched before is forgotten, so the next save starts from this sound.
    loadUserPreset({ file, target, channel, id }) {
        const preset = this.userPresets.get(file, id);
        if (!preset || !Number.isInteger(channel) || channel < 1 || channel > 16) return false;
        this.forgetControls(target, channel);
        for (const { cc, value } of preset.controls) {
            this._sendMidiToTarget([0xB0 | (channel - 1), cc, value], target);
            this.noteControl(target, channel, cc, value);
        }
        return true;
    }

    // Cleanup on close
    cleanup() {
        console.log('[SERVER] Shutting down worker...');
        if (this.worker) {
            // Send panic note-off before shutting down
            this.worker.postMessage({ type: 'panic_note_off' });
            this.worker.postMessage({ type: 'shutdown' });
            // Wait for worker to exit, then terminate if needed
            setTimeout(() => {
                if (this.worker && !this.worker.isTerminated && this.worker.exitCode === null) {
                    console.log('[SERVER] Worker did not exit gracefully — terminating');
                    this.worker.terminate();
                } else {
                    console.log('[SERVER] Worker exited cleanly');
                }
            }, 2000);
        }
    }
}

// === HTTP + WebSocket Server ===
let wss;
let keyboardInputOwner = null;
const router = new MIDIRouterWorker();
// The router owns the audio interface: the browser listens to it and mcpi gets its audio from here.
// MIDIROUTER_AUDIO=off leaves the device alone (for another program that needs it).
const audioSettings = new AudioSettings(join(import.meta.dirname, 'audio-settings.json'), process.env.MIDIROUTER_AUDIO_FILTER);
// Capture and HTTP stay here; the noise filter, Opus encoder and WebRTC run on an audio thread of their own.
const { capture: audioCapture, opus: opusBroadcast } = createAudioThread({ filter: audioSettings.filter, quality: audioSettings.quality, input: audioSettings.input, onDemand: true });
opusBroadcast.packing = PACKING_FRAMES[audioSettings.packing];
// The sound cards for the page's Input and Output lists, with the state of the capture. They are polled (from /proc,
// no process to start), so a card that is plugged in or out shows up within a few seconds.
let audioCards = [];
let audioDevicesSent = '';
function audioDevicesMessage() {
    const { state, device, error } = audioCapture.status();
    return { type: 'audio-devices', cards: describeCards(audioCards), input: audioSettings.input, inputState: { state, device, error } };
}
function pollAudioDevices() {
    const cards = listAudioCards();
    const changed = JSON.stringify(cards) !== JSON.stringify(audioCards);
    audioCards = cards;
    if (process.env.MIDIROUTER_AUDIO !== 'off') restDacs(cards);
    if (changed) router.worker?.postMessage({ type: 'audio_cards_changed' });   // a chosen output that came back is used again
    const message = audioDevicesMessage();
    const text = JSON.stringify(message);
    if (text !== audioDevicesSent) {
        audioDevicesSent = text;
        router._broadcast(message);
    }
}
let listenServer = null;
const deviceChannels = new DeviceChannelSettings(join(import.meta.dirname, 'device-channels.json'));
router.deviceChannels = deviceChannels;
const uiLayout = new UiLayoutSettings(join(import.meta.dirname, 'ui-layout.json'));
// Audio capture/analysis tools come from mcpi (Python) and are forwarded through the same /mcp.
// MCPI_URL="" disables forwarding.
const deviceCatalog = new DeviceCatalog(devicesFolder());

// The user's own samples, and the way to the pads of a sampler track. A change of the pads is told to every page (but `except`).
const sampleStore = new SampleStore(join(import.meta.dirname, 'samples'));
const samplesChanged = () => router._broadcast({ type: 'samples', samples: sampleStore.list() });
const tellPads = (target, op, result, except) => { if (result.ok) router._broadcast({ type: 'device-sampler', op, target, ...result }, except); };
const samplesToPads = (target, what, progress) => sendToPads({ store: sampleStore, sequencer: (...request) => router.sequencer(...request) }, target, samplerDriverFor(deviceCatalog.mapFor(target))?.sampler, what, progress);
const sampleToSound = (target, what) => sendAsSound({ store: sampleStore, sequencer: (...request) => router.sequencer(...request) }, target, samplerDriverFor(deviceCatalog.mapFor(target))?.sounds, what)
    .finally(() => readOwnSounds(target));   // also after a failure: the sound may be there
// One of the instrument's own sounds is deleted there for good.
const deleteOwnSound = (target, { preset, name }) => router.sequencer(target, 'sound_delete', { preset, name }).finally(() => readOwnSounds(target));
// A preset's profiled patch becomes the remembered NRPN values of the channel: the knobs show it without asking the synth.
function storePatch(target, channel, index) {
    const values = deviceCatalog.storedPatch(target, index + 1);
    if (values) router.worker?.postMessage({ type: 'remember_nrpn_patch', target, channel, values });
}
const portNames = () => router.getPorts().outputs.map(o => o.name);

// Tracks that can change their type (a drum track of the SEQTRAK becoming a synth track): the router reads the type of each
// when the instrument is connected, hears changes made on its panel, and every page learns them (the presets offered follow).
const switchableParts = name => (fixedTracks(deviceOfPort(name)?.id) ?? []).flatMap((track, i) => (track.types ? [i + 1] : []));
const partTypeMessage = port => ({ type: 'device-part-types', port, types: partTypesOf(port) });
router.partTypeRead = (port, values) => {
    const tracks = fixedTracks(deviceOfPort(port)?.id) ?? [];
    const names = Object.fromEntries(Object.entries(values).map(([part, value]) => [part, tracks[part - 1]?.types?.find(t => t.value === value)?.name ?? null]));
    setPartTypes(port, names);
    router._broadcast(partTypeMessage(port));
};
const typesAsked = new Set();
function readPartTypes() {
    const ports = portNames();
    for (const port of [...typesAsked]) if (!ports.includes(port)) { typesAsked.delete(port); trackStates.delete(port); ownSounds.delete(port); }
    for (const port of ports) {
        const parts = switchableParts(port);
        if (!parts.length || typesAsked.has(port)) continue;
        typesAsked.add(port);
        // The worker opens a new port only after this message: give it a moment.
        setTimeout(() => router.sequencer(port, 'part_types', { parts }).then(result => {
            if (result.ok) router.partTypeRead(port, result.types);
            else { typesAsked.delete(port); console.log(`[DEVICES] Track types of ${port} unknown: ${result.error}`); }
            if (result.ok) { readTrackState(port, trackParts(port)); readOwnSounds(port); }
        }), 2000);
    }
}

// The sounds the user made or loaded into an instrument: presets that are in no catalog. Read when it is connected, after the
// router sent it one, and when the number of its free sounds changes. Every page gets them for its preset lists.
const ownSounds = new Map();   // port -> [{ preset, name, type, group, range }]
const ownSoundsMessage = port => ({ type: 'device-own-sounds', port, sounds: ownSounds.get(port) ?? [] });
function readOwnSounds(port, tries = 3) {
    if (!samplerDriverFor(deviceCatalog.mapFor(port))?.sounds?.list) return;
    router.sequencer(port, 'own_sounds').then(result => {
        if (result.ok) { ownSounds.set(port, result.sounds); router._broadcast(ownSoundsMessage(port)); }
        else if (tries > 1) setTimeout(() => readOwnSounds(port, tries - 1), 1500);
        else console.log(`[DEVICES] Own sounds of ${port} unknown: ${result.error}`);
    });
}

// The settings of the instrument's tracks: their effects, the values of their knobs and their presets. Read when it is
// connected, after a track gets another sound and after its project changed; noted when the router sets one or a knob is moved
// on the instrument. Every page gets them, so the knobs stand where the instrument has them.
const trackStates = new Map();   // port -> { values: { part: { sndp: value } }, controls: { part: { cc: value } }, project }
const trackParts = port => (fixedTracks(deviceOfPort(port)?.id) ?? []).map((_, i) => i + 1);
const soundValuesMessage = port => ({ type: 'device-sound-values', port, values: trackStates.get(port)?.values ?? {}, controls: trackStates.get(port)?.controls ?? {} });
function noteTrackState(port, { values = {}, controls = {} }) {
    const known = trackStates.get(port) ?? { values: {}, controls: {} };
    trackStates.set(port, known);
    for (const [kept, news] of [[known.values, values], [known.controls, controls]]) for (const [part, of] of Object.entries(news)) kept[part] = { ...kept[part], ...of };
    router._broadcast({ type: 'device-sound-values', port, values, controls });
}
// The tracks of an instrument that can cut each other off (two hats): { part: on }. Asked for with the mutes, or just switched.
const chokesMessage = port => ({ type: 'device-chokes', port, chokes: trackStates.get(port)?.chokes ?? {}, pairs: trackStates.get(port)?.chokePairs ?? [] });
function noteChokes(port, chokes) {
    const known = trackStates.get(port);
    if (!known || Object.entries(chokes).every(([part, on]) => known.chokes?.[part] === on)) return;
    known.chokes = { ...known.chokes, ...chokes };
    router._broadcast(chokesMessage(port));
}
async function setChoke(port, part, on) {
    const result = await router.sequencer(port, 'track_choke', { part, on });
    if (result.ok) noteChokes(port, result.chokes);
    return result;
}
function readTrackState(port, parts, { keepSounds = false, sent = false, tries = 3 } = {}) {
    router.sequencer(port, 'track_state', { parts, keepSounds, sent }).then(result => {
        if (result.ok) noteTrackState(port, result);
        // Busy with another request (a pattern written, a type read): later.
        else if (tries > 1) setTimeout(() => readTrackState(port, parts, { keepSounds, sent, tries: tries - 1 }), 1500);
        else console.log(`[DEVICES] Track settings of ${port} unknown: ${result.error}`);
    });
}
// A new sound brings its own settings: read them once the instrument has loaded it (several changes share one read).
// `by`: 'own': it was chosen on the instrument, so its preset is read as well; 'session': a loaded one sent it with its knob values.
const stateRereads = new Map();
router.partSoundChanged = (port, part, by = 'chosen') => {
    if (!trackStates.has(port)) return;   // never read: the instrument cannot answer
    const waiting = stateRereads.get(port) ?? { own: new Set(), session: new Set(), chosen: new Set() };
    waiting[by].add(part);
    clearTimeout(waiting.timer);
    waiting.timer = setTimeout(() => {
        stateRereads.delete(port);
        const { own, session, chosen } = waiting;
        for (const [parts, how] of [[[...own].filter(p => !session.has(p) && !chosen.has(p)), {}], [[...session].filter(p => !chosen.has(p)), { keepSounds: true, sent: true }], [[...chosen], { keepSounds: true }]]) {
            if (parts.length) readTrackState(port, parts.sort((a, b) => a - b), how);
        }
    }, 700);
    stateRereads.set(port, waiting);
};
// A control set by the router or moved on the instrument, for the pages opened later and the tools.
router.controlNoted = (target, channel, cc, value) => {
    for (const [port, { controls }] of trackStates) if (deviceChannelKey(port) === deviceChannelKey(target)) controls[channel] = { ...controls[channel], [cc]: value };
};
// A loaded session sent its own knob values and presets: the others are as the instrument has them.
router.controlsRestored = () => { for (const port of trackStates.keys()) if (portNames().includes(port)) for (const part of trackParts(port)) router.partSoundChanged(port, part, 'session'); };
// Mutes and the project are never told by the instrument: they are asked for while a page is open, and rarely when the answers
// take long (Bluetooth), so that the notes keep their time.
const QUIET_MS = 3000;
async function pollQuietState() {
    let next = QUIET_MS;
    for (const port of wss?.clients?.size ? [...trackStates.keys()].filter(port => portNames().includes(port)) : []) {
        const start = performance.now(), known = trackStates.get(port);
        const result = await router.sequencer(port, 'quiet_state', { parts: trackParts(port) });
        next = Math.max(next, (performance.now() - start) * 20);
        if (!result.ok) continue;
        const changed = Object.fromEntries(Object.entries(result.controls).filter(([part, values]) => Object.entries(values).some(([cc, value]) => known.controls[part]?.[cc] !== value)));
        if (Object.keys(changed).length) noteTrackState(port, { controls: changed });
        known.chokePairs = result.chokePairs;
        noteChokes(port, result.chokes);
        if (known.project !== undefined && known.project !== result.project) readTrackState(port, trackParts(port));
        known.project = result.project;
        if (known.freeSounds !== undefined && known.freeSounds !== result.freeSounds) readOwnSounds(port);
        known.freeSounds = result.freeSounds;
    }
    setTimeout(pollQuietState, Math.min(next, 60000)).unref();
}
setTimeout(pollQuietState, QUIET_MS).unref();
// MIDI the router sends to an instrument: an effect type it sets is noted.
function noteSentMidi(port, bytes) {
    if (bytes?.[0] !== 0xf0 || !trackStates.has(port)) return;
    const write = effectWrite(bytes);
    if (!write) return;
    noteTrackState(port, { values: { [write.track + 1]: { [write.sndp]: write.value } } });
    router.partSoundChanged(port, write.track + 1);   // another effect has other amounts
}
// Change a track's type: the instrument loses its patterns there (a copy is kept) and gets the first preset of the new type.
async function changePartType(port, part, name) {
    const type = fixedPart(port, part)?.types?.find(t => t.name === name);
    if (!type) return { ok: false, error: `track ${part} of "${port}" cannot become "${name}"` };
    const result = await router.sequencer(port, 'set_part_type', { part, value: type.value });
    if (!result.ok) return result;
    router.partTypeRead(port, { [part]: type.value });
    if (type.presets) selectPresetOn(port, part, type.presets[0] - 1);
    const { value, ...rest } = result;
    return { ...rest, type: name, preset: type.presets?.[0] ?? null };
}
function selectPresetOn(target, channel, index) {
    router.partSoundChanged(target, channel);
    router.presetNames.delete(`${deviceChannelKey(target)}:${channel}:${index}`);
    router.worker?.postMessage({ type: 'select_preset', target, channel, index });
    storePatch(target, channel, index);
}
// An instrument that is connected for the first time gets its configuration from the library.
router.portsChanged = () => {
    const before = deviceCatalog.devices();
    const imported = deviceCatalog.importLibrary(libraryFolder(), portNames());
    if (imported.length) console.log(`[DEVICES] Imported from the library: ${imported.join(', ')}`);
    if (deviceCatalog.devices() !== before) reloadDevices();
    readPartTypes();
};
// A device was imported or removed: the MIDI worker and every open page read the list again.
function devicesChanged(result) {
    console.log(result ? `[DEVICES] Imported "${result.name}" (${result.controls} controls, ${result.presets} presets)` : '[DEVICES] Device removed');
    if (!result) deviceCatalog.importLibrary(libraryFolder(), portNames());   // notes the removal: connected anew, it is imported again
    reloadDevices();
    router._broadcast({ type: 'devices', ...router.getPorts() });
}
function reloadDevices() {
    router.worker?.postMessage({ type: 'reload_devices' });
    router._broadcast({ type: 'device-configs', devices: deviceCatalog.devices() });
    for (const message of deviceLists()) router._broadcast(message);
    readPartTypes();   // a file that gives tracks their types may just have arrived
}
// Starred presets and the user's own sounds, per configuration file.
function deviceLists() {
    const devices = deviceCatalog.devices();
    return [...devices.map(({ id: file }) => ({ type: 'favorites', file, numbers: deviceCatalog.favorites(file) })),
        ...devices.filter(d => d.savedSounds).map(({ id: file }) => ({ type: 'user-presets', file, presets: router.userPresets.list(file) }))];
}
// Bluetooth MIDI instruments (the page's Devices section): the open pages hear of every change.
const bluetooth = new BluetoothMidi({ changed: async () => router._broadcast(await bluetoothMessage()) });
const bluetoothMessage = async () => ({ type: 'bluetooth', ...await bluetooth.status(portNames()) });
if (process.platform === 'linux') bluetooth.start();
let calibrating = false;   // one latency calibration at a time
const mcpiUrl = process.env.MCPI_URL ?? 'http://127.0.0.1:8000/mcp';
const mcpiDir = process.env.MCPI_DIR || join(import.meta.dirname, '..', 'mcpi');
const upstream = createUpstream({
    url: mcpiUrl,
    token: process.env.MCPI_TOKEN,
    toolsPath: join(import.meta.dirname, 'mcpi-tools.json'),
    process: mcpiUrl && McpiProcess.available(mcpiDir, mcpiUrl)
        ? new McpiProcess({ dir: mcpiDir, url: mcpiUrl, idleMs: (Number(process.env.MCPI_IDLE_MINUTES) || 10) * 60_000 }) : null,
});
const mcp = createMcpServer({
    upstream,
    catalog: deviceCatalog,
    devicesChanged,
    presetInfoChanged: (file, number, info) => router._broadcast({ type: 'preset-info', file, number, group: info.group }),
    getOutputs: () => router.getPorts().outputs,
    getChannel: (name, part) => fixedPart(name, part) ? Number(part) : deviceChannels.channels[part ? `${deviceChannelKey(name)}#${part}` : deviceChannelKey(name)] || part || 1,
    getParts: name => {
        const fixed = fixedTracks(deviceOfPort(name)?.id);
        if (fixed) return fixed.map((track, i) => ({ part: i + 1, channel: i + 1, track: track.name }));
        const prefix = `${deviceChannelKey(name)}#`;
        return Object.entries(deviceChannels.channels).filter(([key]) => key.startsWith(prefix))
            .map(([key, channel]) => ({ part: Number(key.slice(prefix.length)), channel })).sort((a, b) => a.part - b.part);
    },
    setChannel: (name, channel, part) => {
        if (!(part ? deviceChannels.setPart(name, part, channel) : deviceChannels.set(name, channel))) return false;
        router.publishChannels(deviceChannels.channels);
        return true;
    },
    getDawState: () => router.dawState,
    // What was read from an instrument for one channel: { cc: value }.
    readControls: (target, channel) => Object.entries(Object.fromEntries(trackStates)).find(([port]) => deviceChannelKey(port) === deviceChannelKey(target))?.[1].controls[channel] ?? null,
    audio: { status: () => audioCapture.status(), snapshot: seconds => audioCapture.snapshot(seconds), hold: () => audioCapture.hold(), ready: () => audioCapture.ready() },
    // The sound card the router records from (the page's Audio panel Input): what every recording tool hears.
    audioInput: {
        get: () => ({ ...audioDevicesMessage(), cards: describeCards(listAudioCards()) }),
        set: choice => {
            const input = audioSettings.setInput(choice);
            if (!input) return null;
            audioCapture.setInput(input);
            pollAudioDevices();   // every page shows the new choice
            return input;
        },
    },
    setPart: (name, part, channel, remove) => {
        if (!(remove ? deviceChannels.removePart(name, part) : deviceChannels.setPart(name, part, channel))) return false;
        router.publishChannels(deviceChannels.channels);
        return true;
    },
    sendMidi: (target, bytes) => { router._sendMidiToTarget(bytes, target); noteSentMidi(target, bytes); },
    sendNrpn: (target, channel, writes) => router.sendNrpn(target, channel, writes),
    // The device's current patch as [[nrpn, raw], ...] (empty when it did not answer).
    readNrpnPatch: (target, channel) => new Promise(resolve => {
        const id = `${Date.now()}-${Math.random()}`;
        const done = msg => { clearTimeout(timer); router.events.off('nrpn-read', onResult); resolve(msg?.values || []); };
        const onResult = msg => { if (msg.id === id) done(msg); };
        const timer = setTimeout(() => done(null), 10000);
        router.events.on('nrpn-read', onResult);
        router.worker?.postMessage({ type: 'nrpn_read', id, target, channel });
    }),
    sequencer: (target, op, args) => router.sequencer(target, op, args),
    samples: sampleStore, samplesChanged,
    sampleUrl: name => `http://${mcpAddresses(PORT)[0]?.address ?? 'localhost'}:${PORT}/samples?name=${encodeURIComponent(name)}`,
    sendToPads: (target, what) => samplesToPads(target, what, result => tellPads(target, 'sampler_send', result)),
    sendAsSound: sampleToSound,
    padsChanged: (target, op, result) => tellPads(target, op, result),
    recordSample: (name, options) => recordSample(sampleStore, audioCapture, name, options).then(kept => { samplesChanged(); return kept; }),
    noteControl: (target, channel, cc, value) => router.noteControl(target, channel, cc, value),
    selectPreset: selectPresetOn,
    ownSounds: name => ownSounds.get(name) ?? [],
    deleteOwnSound,
    changePartType,
    setChoke,
    presetName: (target, channel, program) => router.presetNames.get(`${deviceChannelKey(target)}:${channel}:${program}`) ?? null,
    waitPresetName: (target, channel, program, ms) => new Promise(resolve => {
        const key = `${deviceChannelKey(target)}:${channel}:${program}`;
        const done = name => { clearTimeout(timer); router.events.off('preset-name', onName); resolve(name); };
        const onName = msg => { if (`${deviceChannelKey(msg.target)}:${msg.channel}:${msg.program}` === key) done(msg.name); };
        const timer = setTimeout(() => done(null), ms);
        router.events.on('preset-name', onName);
    }),
    sendPerformance: (targets, bytes) => router.worker?.postMessage({ type: 'midi_performance', targets, bytes, at: Date.now() }),
    daw: message => router.worker?.postMessage(message),
    // Save, load or delete a session and wait for what happened.
    sessionAction: (type, name) => new Promise(resolve => {
        const id = `${Date.now()}-${Math.random()}`;
        const done = msg => { clearTimeout(timer); router.events.off('session-result', onResult); resolve(msg); };
        const onResult = msg => { if (msg.id === id) done(msg); };
        const timer = setTimeout(() => done({ ok: false, error: 'the router did not answer in time' }), 5000);
        router.events.on('session-result', onResult);
        router.worker?.postMessage({ type, name, id });
    }),
    listSessions: () => new Promise(resolve => {
        const done = sessions => { clearTimeout(timer); router.events.off('session-list', done); resolve({ sessions }); };
        const timer = setTimeout(() => done([]), 1500);
        router.events.on('session-list', done);
        router.worker?.postMessage({ type: 'daw_list_sessions' });
    }),
    panic: () => router.worker?.postMessage({ type: 'panic_note_off', immediate: true }),
    later: (ms, fn) => setTimeout(fn, ms),
});

// MCP over Streamable HTTP. A token (made on the page, or MIDIROUTER_MCP_TOKEN) requires "Authorization: Bearer <token>".
function handleMcpRequest(req, res) {
    const send = (status, body) => {
        res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' });
        res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method !== 'POST') return send(405, { error: 'POST JSON-RPC to /mcp' });
    const origin = req.headers.origin;
    if (origin) {
        let host = null;
        try { host = new URL(origin).host; } catch (_) {}
        if (host !== req.headers.host) return send(403, { error: 'Cross-origin requests are not allowed' });
    }
    if (!mcpAccess.allows(req.headers.authorization)) return send(401, { error: 'Unauthorized' });
    let raw = '';
    req.on('data', chunk => {
        raw += chunk;
        // A device configuration may have 4 MB.
        if (raw.length > 4_500_000) { send(413, { error: 'Request too large' }); req.destroy(); }
    });
    req.on('end', async () => {
        if (res.writableEnded) return;
        const { status, body } = await mcp.handlePost(raw, { compact: new URL(req.url, 'http://localhost').searchParams.get('profile') === 'compact' });
        send(status, body);
    });
}

// The page's MCP section: where the MCP server is reached, a port of its own, and the home Wi-Fi of the Pi.
const homeWifi = new HomeWifi();
const mcpAccess = new McpAccess({ path: join(import.meta.dirname, 'mcp-settings.json'), pagePort: PORT, handle: handleMcpRequest, fixedToken: process.env.MIDIROUTER_MCP_TOKEN });
const mcpStatusMessage = () => ({
    type: 'mcp-status', port: mcpAccess.port ?? PORT, pagePort: PORT, error: mcpAccess.error,
    token: mcpAccess.token, tokenFixed: Boolean(mcpAccess.fixedToken), addresses: mcpAddresses(mcpAccess.port ?? PORT), wifi: homeWifi.status(),
});

function startServer() {
    mcpAccess.start();
    // HTTP server for the frontend — no caching of JS/CSS
    const server = createServer((req, res) => {
        const captivePortalRedirect = getCaptivePortalRedirect({
            host: req.headers.host,
            remoteAddress: req.socket.remoteAddress
        });
        if (captivePortalRedirect) {
            res.writeHead(captivePortalRedirect.statusCode, {
                Location: captivePortalRedirect.location
            });
            res.end();
            return;
        }

        // Strip query string (e.g. /css/style.css?v=3 → /css/style.css)
        const cleanUrl = req.url.split('?')[0];

        if (cleanUrl === '/mcp') {
            handleMcpRequest(req, res);
            return;
        }

        if (cleanUrl === '/devices/config') {
            handleDeviceConfigRequest(req, res, { catalog: deviceCatalog, ports: portNames, changed: devicesChanged });
            return;
        }

        if (cleanUrl === '/samples') {
            handleSamplesRequest(req, res, { store: sampleStore, changed: samplesChanged });
            return;
        }

        if (cleanUrl === '/audio/status') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(audioCapture.status()));
            return;
        }
        if (cleanUrl === '/audio/webrtc' && req.method === 'POST') {
            serveWebRtcOffer(audioCapture, opusBroadcast, req, res);
            return;
        }
        if (cleanUrl === '/audio/live') {
            serveLiveAudio(audioCapture, req, res, opusBroadcast);
            return;
        }
        if (cleanUrl === '/audio/record') {
            serveRecording(audioCapture, req, res);
            return;
        }

        // Captive portal: OS connectivity probes hit arbitrary paths (via the
        // AP's DNS hijack + iptables port-80 redirect). Serve the UI for them
        // so the browser opens the web interface right after WiFi connect.
        const captivePortalPaths = new Set([
            '/captive.apple.com', '/apple.com', '/hotspot-detect.html',
            '/generate_204', '/generictest', '/ncsi.txt', '/__ping',
            '/connectivitycheck', '/connectivitycheck.gstatic.com',
            '/root/login-portal.html', '/safari',
        ]);

        let filePath;

        if (cleanUrl.startsWith('/device_maps/')) {
            // Only the devices' own files: no other path, no hidden file.
            const name = /^\/device_maps\/((?:(?:presets|learned)\/)?\w[\w.-]*\.json)$/.exec(cleanUrl)?.[1];
            filePath = join(devicesFolder(), name ?? 'none');
        } else if (captivePortalPaths.has(cleanUrl)) {
            filePath = join(FRONTEND_DIR, 'index.html');
        } else {
            filePath = join(FRONTEND_DIR, cleanUrl === '/' ? 'index.html' : cleanUrl);
        }

        const ext = extname(filePath);
        const mimeTypes = {
            '.html': 'text/html',
            '.css': 'text/css',
            '.js': 'application/javascript',
            '.json': 'application/json'
        };

        try {
            const data = readFileSync(filePath);
            if (ext === '.js' || ext === '.css' || cleanUrl.startsWith('/device_maps/')) {
                res.setHeader('Cache-Control', 'no-cache, no-store');
            }
            res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
            res.end(data);
        } catch (e) {
            // Unknown path without a file extension in the REQUESTED URL →
            // serve the UI (SPA / captive portal fallback) so any redirected
            // probe URL still opens the app. Probe paths like
            // /captive.apple.com end in ".com" but are not real assets.
            if (!cleanUrl.startsWith('/device_maps/') && extname(cleanUrl) === '') {
                const data = readFileSync(join(FRONTEND_DIR, 'index.html'));
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(data);
                return;
            }
            res.writeHead(404);
            res.end('Not found');
        }
    });

    // WebSocket server
    wss = new WebSocketServer({ server });

    wss.on('connection', (ws, req) => {
        req.socket.setNoDelay(true);   // send each message at once: Nagle's wait is jitter on a Wi-Fi link
        console.log('[SERVER] Client connected from', req.socket.remoteAddress);

        // Send the port list on connection
        ws.send(JSON.stringify({ type: 'device-channels', channels: deviceChannels.channels }));
        ws.send(JSON.stringify({ type: 'ui-layout', order: uiLayout.order }));
        ws.send(JSON.stringify({ type: 'audio-filter', level: audioSettings.filter }));
        ws.send(JSON.stringify(audioDevicesMessage()));
        ws.send(JSON.stringify({ type: 'device-configs', devices: deviceCatalog.devices() }));
        for (const message of deviceLists()) ws.send(JSON.stringify(message));
        for (const port of portNames()) if (switchableParts(port).length) ws.send(JSON.stringify(partTypeMessage(port)));
        for (const port of portNames()) if (trackStates.has(port)) ws.send(JSON.stringify(soundValuesMessage(port)));
        if (router.sessionPads) ws.send(JSON.stringify(router.sessionPads));
        for (const port of portNames()) if (trackStates.get(port)?.chokes) ws.send(JSON.stringify(chokesMessage(port)));
        for (const port of portNames()) if (ownSounds.has(port)) ws.send(JSON.stringify(ownSoundsMessage(port)));
        ws.send(JSON.stringify({ type: 'audio-quality', quality: audioSettings.quality }));
        ws.send(JSON.stringify({ type: 'audio-packing', packing: audioSettings.packing }));
        ws.send(JSON.stringify({ type: 'devices', ...router.getPorts() }));

        ws.on('error', (err) => {
            console.error('[SERVER] WS error:', err.message);
        });

        ws.on('message', (data) => {
            try {
                const message = JSON.parse(data.toString());

                switch (message.type) {
                    case 'ui-keyboard-input':
                        if (Number.isInteger(message.channel) && message.channel >= 1 && message.channel <= 16 &&
                            (message.active === true || keyboardInputOwner === ws)) {
                            keyboardInputOwner = message.active === true ? ws : null;
                            router.worker?.postMessage({ type: 'ui_keyboard_input', active: message.active === true, channel: message.channel });
                        }
                        break;
                    case 'time-sync':
                        // Lets the browser estimate its clock offset to the router.
                        ws.send(JSON.stringify({ type: 'time-sync', t0: message.t0, ts: Date.now() }));
                        break;
                    case 'calibrate-latency': {
                        // The same measurement as the calibrate_latency tool, started from the Clock section's button.
                        if (calibrating) break;
                        calibrating = true;
                        router._broadcast({ type: 'calibration-run', running: true, device: String(message.device ?? '') });
                        mcp.callTool('calibrate_latency', { device: String(message.device ?? '') }).then(result => {
                            calibrating = false;
                            router._broadcast({ type: 'calibration-run', running: false, error: result.isError ? result.content?.[0]?.text || 'failed' : null });
                        }, error => {
                            calibrating = false;
                            router._broadcast({ type: 'calibration-run', running: false, error: error.message });
                        });
                        break;
                    }
                    case 'net-smoothing':
                        // Hold live notes from Wi-Fi clients back so network jitter does not reach the sound: off | auto | ms.
                        if (message.mode === 'off' || message.mode === 'auto' || (Number(message.mode) > 0 && Number(message.mode) <= 160)) {
                            router.worker?.postMessage({ type: 'net_smoothing', mode: message.mode });
                        }
                        break;

                    case 'midi-performance':
                        router.worker?.postMessage({ type: 'midi_performance', targets: message.targets, bytes: message.bytes, at: message.at });
                        break;
                    case 'midi-panic':
                        router.worker?.postMessage({ type: 'panic_note_off', immediate: true });
                        break;
                    case 'set-ui-layout':
                        try {
                            router._broadcast({ type: 'ui-layout', order: uiLayout.set(message.order) });
                        } catch (error) {
                            console.error('[SERVER] Could not save UI layout:', error.message);
                        }
                        break;
                    case 'set-device-channel': {
                        const name = router.outputs.get(message.target);
                        try {
                            if (!name || !deviceChannels.set(name, message.channel)) {
                                throw new Error('Choose a connected output and a channel from 1 to 16.');
                            }
                            router.publishChannels(deviceChannels.channels);
                        } catch (error) {
                            ws.send(JSON.stringify({ type: 'device-channels', channels: deviceChannels.channels }));
                            ws.send(JSON.stringify({ type: 'device-channel-error', message: error.message }));
                        }
                        break;
                    }
                    case 'set-device-part':
                    case 'remove-device-part': {
                        const name = router.outputs.get(message.target);
                        try {
                            const ok = message.type === 'set-device-part'
                                ? deviceChannels.setPart(name, message.part, message.channel)
                                : deviceChannels.removePart(name, message.part);
                            if (!ok) throw new Error('Choose a connected output, a part from 1 to 16 and a channel from 1 to 16.');
                            router.publishChannels(deviceChannels.channels);
                        } catch (error) {
                            ws.send(JSON.stringify({ type: 'device-channels', channels: deviceChannels.channels }));
                            ws.send(JSON.stringify({ type: 'device-channel-error', message: error.message }));
                        }
                        break;
                    }
                    case 'get-devices':
                        // Device request from the client — reply with the current ones
                        ws.send(JSON.stringify({ type: 'devices', ...router.getPorts() }));
                        break;

                    case 'daw-get':
                        // request the current DAW state from the worker
                        router.worker.postMessage({ type: 'daw_request_state' });
                        // list of available presets
                        router._broadcastPresets();
                        break;

                    case 'daw-set-tempo':
                        router.worker.postMessage({ type: 'daw_set_tempo', bpm: message.bpm });
                        break;

                    case 'daw-tap-tempo':
                        router.worker.postMessage({ type: 'daw_tap_tempo' });
                        break;

                    case 'daw-set-record-mode':
                        router.worker.postMessage({ type: 'daw_set_record_mode', mode: message.mode });
                        break;

                    case 'daw-set-slots':
                        router.worker.postMessage({ type: 'daw_set_slots', n: message.n });
                        break;

                    case 'daw-set-master-loop-bars':
                        router.worker.postMessage({ type: 'daw_set_master_loop_bars', bars: message.bars });
                        break;

                    case 'daw-metronome-toggle':
                        router.worker.postMessage({ type: 'daw_metronome_toggle' });
                        break;

                    case 'daw-metronome-on':
                        router.worker.postMessage({ type: 'daw_metronome_on' });
                        break;

                    case 'daw-metronome-off':
                        router.worker.postMessage({ type: 'daw_metronome_off' });
                        break;

                    case 'daw-metronome-note':
                        router.worker.postMessage({ type: 'daw_metronome_note', note: message.note });
                        break;

                    case 'daw-metronome-beats-per-measure':
                        router.worker.postMessage({ type: 'daw_metronome_beats_per_measure', bpm: message.bpm });
                        break;

                    // Audio latency offset (ms) for clip playback.
                    case 'daw-audio-offset':
                        router.worker.postMessage({ type: 'daw_audio_offset', ms: message.ms });
                        break;

                    // Click latency compensation (ms) for the audio metronome.
                    case 'daw-click-offset':
                        router.worker.postMessage({ type: 'daw_click_offset', ms: message.ms });
                        break;

                    // Where the metronome clicks and Pi out play: auto or card:<id> (jack | usb | hdmi still work).
                    case 'daw-metronome-output':
                        router.worker.postMessage({ type: 'daw_metronome_output', output: message.output });
                        break;

                    // Quantization grid (beats) for recorded notes.
                    case 'daw-quantize-grid':
                        router.worker.postMessage({ type: 'daw_quantize_grid', beats: message.beats });
                        break;

                    // ---- MIDI Clock (MTC) ----
                    case 'daw-midi-clock-toggle':
                        router.worker.postMessage({ type: 'daw_midi_clock_toggle' });
                        break;

                    case 'daw-midi-clock-on':
                        router.worker.postMessage({ type: 'daw_midi_clock_on' });
                        break;

                    case 'daw-midi-clock-off':
                        router.worker.postMessage({ type: 'daw_midi_clock_off' });
                        break;

                    // ---- Clock master selection (MIDI Clock source) ----
                    case 'device-sequencer':
                        // From a button of the page: only the page that asked gets the answer.
                        if (['send_tracks', 'replace_project', 'import_tracks', 'import_project', 'restore', 'enable_replies'].includes(message.op)) {
                            router.sequencer(message.target, message.op, message.args)
                                .then(result => ws.send(JSON.stringify({ type: 'device-sequencer-result', op: message.op, target: message.target, args: message.args, ...result })))
                                .catch(error => console.error('[SEQUENCER]', error.message));
                        }
                        break;
                    case 'own-sound-delete': {
                        const { target, preset, name } = message;
                        deleteOwnSound(target, { preset, name })
                            .then(({ ok, error }) => ws.send(JSON.stringify({ type: 'own-sound-deleted', port: target, preset, name, ok, error })))
                            .catch(error => console.error('[SOUNDS]', error.message));
                        break;
                    }
                    case 'device-sampler': {
                        // The pads of a sampler track: a change is told to every page, a refusal only to the one that asked.
                        const { op, target, args = {} } = message;
                        const answer = result => ws.send(JSON.stringify({ type: 'device-sampler', op, target, ...result, mine: true }));
                        if (op === 'sampler_send') {
                            const { name, slices, pad } = args;
                            samplesToPads(target, { name, slices, pad }, (result, done, all) => { if (done < all) answer({ ...result, done, all }); tellPads(target, op, result, ws); })
                                .then(result => answer({ ok: true, ...result }), error => { if (!(error instanceof SampleError)) console.error('[SAMPLER]', error); answer({ ok: false, error: error.message }); });
                        } else if (op === 'sound_send') {
                            const { name, slice, type, category, title, note } = args;
                            sampleToSound(target, { name, slice, type, category, title, note })
                                .then(result => answer({ ok: true, ...result }), error => { if (!(error instanceof SampleError)) console.error('[SAMPLER]', error); answer({ ok: false, error: error.message }); });
                        } else if (['sampler_read', 'sampler_wave', 'sampler_set', 'sampler_mute', 'sampler_load', 'sampler_undo', 'sampler_keep', 'sampler_restore'].includes(op)) {
                            router.sequencer(target, op, args).then(result => {
                                answer(result);
                                if (op !== 'sampler_read' && op !== 'sampler_wave') tellPads(target, op, result, ws);
                            }).catch(error => console.error('[SAMPLER]', error.message));
                        }
                        break;
                    }
                    case 'sample-record': {
                        // One recording for a page; the same message without a name ends it.
                        if (!message.name) { ws.sampleRecording?.abort(); break; }
                        if (ws.sampleRecording) break;
                        const { signal } = ws.sampleRecording = new AbortController();
                        recordSample(sampleStore, audioCapture, message.name, { maxSeconds: MAX_SECONDS, signal })
                            .then(kept => { samplesChanged(); return { ok: true, ...kept }; }, error => ({ ok: false, error: error.message }))
                            .then(result => { ws.sampleRecording = null; ws.send(JSON.stringify({ type: 'sample-recorded', ...result })); })
                            .catch(error => console.error('[SAMPLES]', error.message));
                        break;
                    }
                    case 'device-part-type':
                        // From the type switch of a track header: only the page that asked gets the answer, every page the new type.
                        if (typeof message.target === 'string' && Number.isInteger(message.part) && typeof message.partType === 'string') {
                            changePartType(message.target, message.part, message.partType)
                                .then(result => ws.send(JSON.stringify({ type: 'device-part-type-result', target: message.target, part: message.part, ...result })))
                                .catch(error => console.error('[SEQUENCER]', error.message));
                        }
                        break;
                    case 'device-choke':
                        // From the C of a track header: every page gets the new state, the one that asked also why it did not work.
                        if (typeof message.target === 'string' && Number.isInteger(message.part) && typeof message.on === 'boolean') {
                            setChoke(message.target, message.part, message.on)
                                .then(result => ws.send(JSON.stringify(result.ok ? chokesMessage(message.target) : { ...chokesMessage(message.target), error: result.error })))
                                .catch(error => console.error('[SEQUENCER]', error.message));
                        }
                        break;
                    case 'daw-set-clip-steps':
                        if (Number.isInteger(message.trackIdx) && Number.isInteger(message.slot) && (message.steps === null || Number.isInteger(message.steps))) {
                            router.worker.postMessage({ type: 'daw_set_clip_steps', trackIdx: message.trackIdx, slot: message.slot, steps: message.steps });
                        }
                        break;
                    case 'daw-set-track-channel':
                        if (Number.isInteger(message.trackIdx) && (message.channel === null || (Number.isInteger(message.channel) && message.channel >= 1 && message.channel <= 16))) {
                            router.worker.postMessage({ type: 'daw_set_track_channel', trackIdx: message.trackIdx, channel: message.channel });
                        }
                        break;
                    case 'daw-track-from-device':
                        if (Number.isInteger(message.trackIdx)) router.worker.postMessage({ type: 'daw_track_from_device', trackIdx: message.trackIdx });
                        break;
                    case 'clock-source-select':
                        router.worker.postMessage({
                            type: 'clock_source_select',
                            kind: message.kind,       // 'internal' | 'external'
                            portName: message.portName,
                        });
                        break;

                    case 'clock-source-explicit-exclusions':
                        router.worker.postMessage({
                            type: 'clock_source_explicit_exclusions',
                            exclusions: message.exclusions || [],
                        });
                        break;

                    case 'daw-pad-learn':
                        router.worker.postMessage({ type: 'daw_pad_learn', on: !!message.on });
                        break;

                    case 'daw-pad-map':
                        // the user maps a note -> (trackIdx, slot) manually
                        router.worker.postMessage({
                            type: 'daw_pad_map',
                            note: message.note,
                            trackIdx: message.trackIdx,
                            slot: message.slot,
                        });
                        break;

                    case 'daw-save':
                        router._saveConfig(message.name);
                        ws.send(JSON.stringify({ type: 'daw_saved', name: message.name }));
                        break;

                    case 'daw-pad-trigger':
                        // simulate a pad press from the web UI (for testing without a controller)
                        router.worker.postMessage({ type: 'daw_pad_trigger', trackIdx: message.trackIdx, slot: message.slot });
                        break;

                    case 'daw-load':
                        router._loadConfig(message.name);
                        break;

                    // Sessions: save/load recordings (DAW clips) to/from disk
                    case 'daw-save-session':
                        router.worker.postMessage({ type: 'daw_save_session', name: message.name });
                        break;

                    case 'daw-load-session':
                        router.worker.postMessage({ type: 'daw_load_session', name: message.name });
                        break;

                    case 'daw-delete-session':
                        router.worker.postMessage({ type: 'daw_delete_session', name: message.name });
                        break;

                    case 'daw-list-sessions':
                        router.worker.postMessage({ type: 'daw_list_sessions' });
                        break;

                    // Transport controls
                    case 'daw-play':
                        router.worker.postMessage({ type: 'daw_start_transport' });
                        break;

                    case 'daw-pause':
                        router.worker.postMessage({ type: 'daw_pause_transport' });
                        break;

                    // Rec from stopped state: two-bar count-in, then the
                    // master loop runs (recording starts on pad press).
                    case 'daw-start-with-countin':
                        router.worker.postMessage({ type: 'daw_start_with_countin' });
                        break;

                    case 'daw-stop':
                        router.worker.postMessage({ type: 'daw_stop_transport' });
                        break;

                    case 'daw-rec-arm-toggle':
                        // Reset: clear all clips to zero and return Mode = Play
                        // — a new recording from scratch.
                        router.worker.postMessage({ type: 'daw_reset_arm_record' });
                        this._sendToAll({ type: 'daw_rec_arm_toggle' });
                        break;

                    // Track controls
                    case 'daw-clear-clip':
                        // long-press on a recorded pad: erase that clip only
                        router.worker.postMessage({ type: 'daw_clear_clip', trackIdx: message.trackIdx, slot: message.slot });
                        break;

                    case 'daw-edit-clip': {
                        // Piano roll edit: the clip's complete note list, written back at its current length.
                        const { trackIdx, slot, notes } = message;
                        if (!Number.isInteger(trackIdx) || !Number.isInteger(slot) || !Array.isArray(notes) || notes.length > 1024) break;
                        const clean = [];
                        for (const n of notes) {
                            if (!Number.isInteger(n?.note) || n.note < 0 || n.note > 127 || !(n.start >= 0) || !(n.dur > 0)) continue;
                            const velocity = Number.isInteger(n.velocity) ? Math.max(1, Math.min(127, n.velocity)) : 100;
                            const note = { note: n.note, start: n.start, dur: n.dur, velocity };
                            if (Number.isInteger(n.channel) && n.channel >= 1 && n.channel <= 16) note.channel = n.channel;
                            if (Number.isInteger(n.chance) && n.chance >= 1 && n.chance < 100) note.chance = n.chance;
                            clean.push(note);
                        }
                        router.worker.postMessage({ type: 'daw_set_clip', trackIdx, slot, notes: clean, keepLength: true });
                        break;
                    }

                    case 'bluetooth-get':
                        bluetoothMessage().then(status => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(status)); });
                        break;
                    case 'bluetooth-scan':
                        bluetooth.startScan();
                        break;
                    case 'bluetooth-connect':
                        bluetooth.connect(String(message.id));
                        break;
                    case 'bluetooth-disconnect':
                        bluetooth.disconnect(String(message.id));
                        break;
                    case 'bluetooth-forget':
                        bluetooth.forget(String(message.id));
                        break;

                    case 'mcp-get':
                        ws.send(JSON.stringify(mcpStatusMessage()));
                        break;
                    case 'mcp-port':
                        mcpAccess.setPort(message.port).then(() => router._broadcast(mcpStatusMessage()));
                        break;
                    case 'mcp-token':
                        mcpAccess.setToken(message.on === true);
                        router._broadcast(mcpStatusMessage());
                        break;
                    case 'mcp-wifi': {   // set (with ssid, password, ap), keep, off, ap-off, ap-on, retry or name (ssid)
                        // The answer names what went wrong, never the password.
                        const answer = result => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'mcp-wifi-result', ...result })); };
                        homeWifi.run(message.action, message).then(() => answer({ ok: true, action: message.action }), error => answer({ ok: false, error: error.message }))
                            .then(() => router._broadcast(mcpStatusMessage()));
                        break;
                    }

                    case 'audio-monitor':
                        // Play the live audio input on the Pi's headphone output (with the metronome).
                        router.worker.postMessage({ type: 'daw_audio_monitor', on: message.on === true });
                        break;

                    case 'audio-input': {
                        // The card the audio is recorded from, for everyone (auto or card:<id>); chosen on this UI only.
                        const input = audioSettings.setInput(message.input);
                        if (input) {
                            audioCapture.setInput(input);
                            pollAudioDevices();
                        }
                        break;
                    }

                    case 'audio-filter': {
                        // The noise filter of the incoming audio (shared by every listener); chosen on this UI only.
                        const level = audioSettings.setFilter(message.level);
                        if (level) {
                            audioCapture.setFilterLevel(level);
                            router._broadcast({ type: 'audio-filter', level });
                        }
                        break;
                    }

                    case 'user-preset-save': {
                        if (typeof message.target !== 'string' || !router.saveUserPreset(message)) {
                            ws.send(JSON.stringify({ type: 'user-preset-error', message: 'Nothing to save: move a control first, and give the preset a name.' }));
                        }
                        break;
                    }
                    case 'user-preset-load':
                        if (typeof message.target === 'string') router.loadUserPreset(message);
                        break;
                    case 'user-preset-delete':
                        if (router.userPresets.remove(message.file, String(message.id))) router._broadcast({ type: 'user-presets', file: message.file, presets: router.userPresets.list(message.file) });
                        break;
                    case 'favorite-set':
                        if (deviceCatalog.setFavorite(message.file, message.number, message.favorite === true)) router._broadcast({ type: 'favorites', file: message.file, numbers: deviceCatalog.favorites(message.file) });
                        break;
                    case 'user-preset-clear':
                        if (typeof message.target === 'string' && Number.isInteger(message.channel)) router.forgetControls(message.target, message.channel);
                        break;
                    case 'audio-quality': {
                        // How the audio travels to listeners (raw PCM or Opus at a bitrate), for everyone who listens.
                        const quality = audioSettings.setQuality(message.quality);
                        if (quality) {
                            opusBroadcast.setQuality(quality);
                            router._broadcast({ type: 'audio-quality', quality });
                        }
                        break;
                    }
                    case 'audio-packing': {
                        // Frames per network write: less delay, or fewer Wi-Fi packets (for everyone who listens).
                        const packing = audioSettings.setPacking(message.packing);
                        if (packing) {
                            opusBroadcast.packing = PACKING_FRAMES[packing];
                            router._broadcast({ type: 'audio-packing', packing });
                        }
                        break;
                    }
                    case 'audio-monitor-gain':
                        if (Number.isFinite(message.gain)) router.worker.postMessage({ type: 'daw_audio_monitor_gain', gain: message.gain });
                        break;

                    case 'daw-set-scale':
                        // Session scale: all clips are refitted and incoming controller notes corrected.
                        if (!Number.isInteger(message.root) || message.root < 0 || message.root > 11) break;
                        if (message.scale != null && !scaleById(message.scale)) break;
                        router.worker.postMessage({ type: 'daw_set_scale', root: message.root, scale: message.scale ?? null });
                        break;

                    case 'daw-track-arm':
                        router.worker.postMessage({ type: 'daw_arm_track', trackIdx: message.trackIdx });
                        break;

                    case 'daw-track-mute':
                        router.worker.postMessage({ type: 'daw_mute_track', trackIdx: message.trackIdx });
                        break;

                    case 'daw-track-solo':
                        router.worker.postMessage({ type: 'daw_solo_track', trackIdx: message.trackIdx });
                        break;

                    case 'daw-add-clip':
                        router.worker.postMessage({ type: 'daw_add_clip', trackIdx: message.trackIdx });
                        break;

                    case 'daw-add-track':
                        router.worker.postMessage({ type: 'daw_add_track' });
                        break;

                    case 'daw-song':
                        router.worker.postMessage({ type: 'daw_song', trackIdx: message.trackIdx, action: ['clear', 'pause'].includes(message.action) ? message.action : 'toggle' });
                        break;

                    case 'daw-scenes':
                        if (Array.isArray(message.scenes)) router.worker.postMessage({ type: 'daw_scenes', scenes: message.scenes });
                        break;

                    case 'daw-scene-song':
                        router.worker.postMessage({ type: 'daw_scene_song', on: message.on === true });
                        break;

                    case 'daw-launch-scene':
                        if (Number.isInteger(message.scene)) router.worker.postMessage({ type: 'daw_launch_scene', scene: message.scene });
                        break;

                    case 'daw-remove-track':
                        if (Number.isInteger(message.trackIdx)) router.worker.postMessage({ type: 'daw_remove_track', trackIdx: message.trackIdx });
                        break;

                    case 'daw-remove-clip':
                        router.worker.postMessage({ type: 'daw_remove_clip', trackIdx: message.trackIdx, slot: Number.isInteger(message.slot) ? message.slot : undefined });
                        break;

                    case 'select-preset':
                        if (router.worker && typeof message.target === 'string') {
                            // `preset` counts from 1 like everywhere else; the page's own lists send the 0-based `index`.
                            if (Number.isInteger(message.preset)) message.index = message.preset - 1;
                            router.worker.postMessage({ type: 'select_preset', target: message.target, channel: message.channel, index: message.index, reset: message.reset === true, reloadPreset: message.reloadPreset === true, factory: (fixedPart(message.target, message.channel)?.presets?.[0] ?? 1) - 1 });
                            if (Number.isInteger(message.channel)) router.partSoundChanged(message.target, message.channel);
                            if (Number.isInteger(message.channel) && Number.isInteger(message.index) && (message.reset !== true || message.reloadPreset === true)) storePatch(message.target, message.channel, message.index);
                        }
                        break;

                    case 'midi-send':
                        // Send a raw MIDI message to the specified output
                        if (message.data && message.target) {
                            const bytes = Array.isArray(message.data) ? message.data : (message.data.bytes || Array.from(message.data));
                            router._sendMidiToTarget(bytes, message.target);
                            noteSentMidi(message.target, bytes);
                            if ((bytes[0] & 0xf0) === 0xb0 && bytes.length === 3 && bytes[1] > 0 && bytes[1] !== 32 && bytes[1] < 120) {
                                router.noteControl(message.target, (bytes[0] & 15) + 1, bytes[1], bytes[2]);
                            }
                        }
                        break;

                    case 'preset-dump':
                        // The stored sound of a preset (the Blofeld sends it with the name): the page shows its values.
                        if (Number.isInteger(message.channel) && typeof message.target === 'string') {
                            const hex = router.presetStore?.dump(message.file, message.program);
                            if (hex) ws.send(JSON.stringify({ type: 'preset-dump', target: message.target, channel: message.channel, program: message.program, hex }));
                        }
                        break;

                    case 'nrpn-send':
                        // NRPN writes from a UI knob: [{ nrpn, raw }] to one channel of an output
                        if (typeof message.target === 'string' && Number.isInteger(message.channel) && message.channel >= 1 && message.channel <= 16 &&
                            Array.isArray(message.writes)) {
                            const writes = message.writes.filter(w => Number.isInteger(w?.nrpn) && w.nrpn >= 0 && w.nrpn <= 16383 && Number.isInteger(w.raw) && w.raw >= 0 && w.raw <= 16383);
                            if (writes.length) router.sendNrpn(message.target, message.channel, writes);
                        }
                        break;

                    case 'reload-config':
                        // Reload the configuration from config.json
                        if (router.worker) {
                            router.worker.postMessage({ type: 'reload_config' });
                        }
                        break;

                    case 'get-config':
                        // Get the current configuration
                        try {
                            const configPath = join(import.meta.dirname, 'config.json');
                            if (existsSync(configPath)) {
                                const config = JSON.parse(readFileSync(configPath, 'utf8'));
                                ws.send(JSON.stringify({ type: 'config', config }));
                            } else {
                                ws.send(JSON.stringify({ type: 'config', config: null }));
                            }
                        } catch (e) {
                            console.error('[SERVER] Get config error:', e.message);
                            ws.send(JSON.stringify({ type: 'config_error', message: e.message }));
                        }
                        break;

                    case 'save-config':
                        // Save the configuration to config.json
                        try {
                            const configPath = join(import.meta.dirname, 'config.json');
                            writeFileSync(configPath, JSON.stringify(message.config, null, 2));
                            ws.send(JSON.stringify({ type: 'config_saved' }));
                            // Reload the configuration
                            if (router.worker) {
                                router.worker.postMessage({ type: 'reload_config' });
                            }
                        } catch (e) {
                            console.error('[SERVER] Save config error:', e.message);
                            ws.send(JSON.stringify({ type: 'config_error', message: e.message }));
                        }
                        break;

                    case 'shut-down':
                        // UI requested a graceful server shutdown.
                        if (typeof performShutdown === 'function') {
                            if (isShuttingDown) {
                                try { ws.send(JSON.stringify({ type: 'shutdown_status', status: 'already_shutting_down' })); } catch (_) {}
                                break;
                            }
                            console.log('[SERVER] Shutdown request received from web UI');
                            try { ws.send(JSON.stringify({ type: 'shutdown_status', status: 'shutting_down' })); } catch (_) {}
                            performShutdown().catch((err) => {
                                console.error('[SERVER] Error during shutdown:', err.message);
                                process.exit(1);
                            });
                        }
                        break;

                    default:
                        console.warn('[SERVER] Unknown message:', message.type);
                }
            } catch (e) {
                console.error('[SERVER] Message error:', e.message);
            }
        });

        ws.on('close', (code, reason) => {
            ws.sampleRecording?.abort();
            if (keyboardInputOwner === ws) {
                keyboardInputOwner = null;
                router.worker?.postMessage({ type: 'ui_keyboard_input', active: false, channel: 1 });
            }
            console.log('[SERVER] Client disconnected:', code, reason.toString());
        });
    });

    if (process.env.MIDIROUTER_AUDIO !== 'off') audioCapture.start();
    pollAudioDevices();
    setInterval(pollAudioDevices, 2000).unref();
    // A separate listen-only page for many devices: port 80 (LISTEN_PORT overrides, "off" disables).
    // Without the permission to open port 80 it falls back to 8080.
    if (process.env.LISTEN_PORT !== 'off') {
        listenServer = createListenServer({ capture: audioCapture, opus: opusBroadcast });
        const wanted = process.env.LISTEN_PORT ? [Number(process.env.LISTEN_PORT)] : [80, 8080];
        listenOnFirstFree(listenServer, wanted).then(port => {
            if (!port) console.warn(`[LISTEN] Could not open ${wanted.join(' or ')} for the listen page`);
            else if (wanted[0] === 80 && port !== 80) console.warn(`[LISTEN] Listen page on port ${port}: port 80 needs permission (see README: Listen page)`);
            else console.log(`[LISTEN] Listen page on port ${port}`);
        });
    }
    const systemStats = new SystemStats();
    setInterval(() => {
        if (wss?.clients.size) router._broadcast({ type: 'system-stats', stats: systemStats.sample() });
    }, 3000).unref();
    // The small screen on the Pi's header, when one is fitted (its own stats: a CPU sample counts from the one before).
    const screenStats = new SystemStats();
    // Its two buttons turn the volume of the card the router plays on.
    const volume = new OutputVolume({
        card: () => (router.dawState ? router.dawState.audioOutputCard ?? audioCards.find(isJackCard)?.id ?? null : null),
        saved: { get: card => audioSettings.volumes[card], set: (card, percent) => audioSettings.setVolume(card, percent) },
    });
    setInterval(() => volume.sync(), 3000).unref();
    const screen = new ScreenController({
        read: () => screenState(router.dawState, screenStats.sample()),
        onButton: button => volume.step(button === 'up' ? 1 : -1).then(percent => screen.showVolume(percent)),
    });
    screen.start();

    server.listen(PORT, '0.0.0.0', () => {
        console.log('\n========================================');
        console.log('  MIDI Router Server');
        console.log(`  HTTP/WS: http://localhost:${PORT}`);
        console.log('  Worker: ALSA routing (all→all)');
        console.log('========================================\n');
    });

    // Graceful shutdown
    let isShuttingDown = false;
    const SHUTDOWN_TIMEOUT_MS = 3000;

    /** Close every active WebSocket client, then destroy the server. */
    function closeClients() {
        if (!wss) return Promise.resolve();
        return new Promise(resolve => {
            const clients = wss.clients && [...wss.clients];
            if (clients.length === 0) {
                resolve();
                return;
            }
            let remaining = clients.length;
            const done = () => {
                if (--remaining === 0) resolve();
            };
            for (const client of clients) {
                const onClientClose = () => {
                    done();
                };
                // Register the 'close' listener *before* calling `client.close()`
                // so a client that closes synchronously never misses the event.
                client.once('close', onClientClose);

                // Guard against a client that never emits 'close'.
                let fallbackTimer = setTimeout(() => {
                    client.removeListener('close', onClientClose);
                    client.terminate();
                    done();
                }, SHUTDOWN_TIMEOUT_MS);

                client.on('close', () => {
                    clearTimeout(fallbackTimer);
                });

                // `close` is safe to call repeatedly and idempotent.
                try { client.close(1001, 'server shutdown'); } catch (_) {}
            }
        });
    }

    /** Perform a graceful server shutdown (used by both SIGINT and UI shutdown button). */
    async function performShutdown() {
        if (isShuttingDown) return;
        isShuttingDown = true;
        console.log('\n[SERVER] Shutting down...');
        router.cleanup();
        screen.stop();
        audioCapture.stop();
        listenServer?.closeAllConnections();   // its audio streams are long-lived
        listenServer?.close();
        mcpAccess.stop();
        upstream?.stop();

        // Wait for clients to close, then fall back to a bounded force-exit.
        try {
            await Promise.race([
                closeClients(),
                new Promise(resolve => {
                    setTimeout(() => resolve('timeout'), SHUTDOWN_TIMEOUT_MS);
                })
            ]);
        } catch (err) {
            console.error('[SERVER] Error closing clients:', err.message);
        }

        // If the server socket is still holding the process open, force it.
        if (server && server.listening) {
            try { await server.closeAsync(); } catch (_) {
                server.close();
            }
        }

        // MIDIROUTER_NO_POWEROFF=1 exits without powering off the host (used by tests).
        if (process.env.MIDIROUTER_NO_POWEROFF === '1') {
            console.log('[SERVER] Exiting (power-off disabled).');
            process.exit(0);
        }

        // Power off the Raspberry Pi via systemd shutdown.
        console.log('[SERVER] Initiating Raspberry Pi power-off...');
        const SHUTDOWN_EXEC_TIMEOUT_MS = 4000;
        await new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                console.error('[SERVER] Shutdown command timed out — exiting without power-off.');
                resolve();
            }, SHUTDOWN_EXEC_TIMEOUT_MS);

            execFile('sudo', ['/sbin/shutdown', '-h', 'now'], (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) {
                    console.error('[SERVER] Failed to initiate shutdown:', err.message);
                    console.error('[SERVER] Make sure the pi user can run shutdown via sudo:');
                    console.error('[SERVER]   echo \'pi ALL=(ALL) NOPASSWD: /sbin/shutdown, /usr/sbin/shutdown, /usr/bin/systemctl poweroff\' | sudo tee /etc/sudoers.d/midirouter');
                    console.error('[SERVER]   sudo visudo -c');
                } else {
                    console.log('[SERVER] System shutdown initiated — powering off.');
                }
                resolve();
            });
        });

        // Give systemd a moment to pick up the shutdown request, then exit.
        await new Promise(resolve => setTimeout(resolve, 1500));
        console.log('[SERVER] Exiting.');
        process.exit(0);
    }

    // Wire up SIGINT to use the same shutdown path as the UI button.
    process.on('SIGINT', () => { performShutdown(); });
}

async function main() {
    // Start the HTTP/WS server FIRST so :3000 is always reachable, even if the
    // MIDI worker fails to initialise (e.g. ALSA /dev/snd issues in a sandbox).
    startServer();

    // Initialise the worker in the background — a failure must NOT take the web
    // server down. The worker's own 'exit' handler retries on crash.
    router.init().catch((e) => {
        console.error('[SERVER] Worker init failed (web UI still running):', e.message);
    });
}

main();

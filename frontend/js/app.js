/* === MIDI Router — auto-connect all to all === */

import { DeviceManager } from './device-manager.js?v=139';
import { DAWUI } from './daw-ui.js?v=105';
import { ConfigEditor } from './config-editor.js';
import { PianoRoll } from './piano-roll.js?v=61';
import { AudioListener, sliderToGain } from './audio-listener.js?v=15';
import { attachMidiKnob } from './midi-knob.js?v=27';
import { MidiKeyboard } from './midi-keyboard.js?v=58';
import { SectionOrder } from './section-order.js?v=7';
import { setupBluetooth } from './bluetooth.js?v=4';
import { setupScenes } from './scenes.js?v=4';
import { setupSampler } from './sampler.js?v=13';
import { setupOwnSamples } from './own-samples.js?v=9';
import { deviceOfPort } from './synth-catalog.js?v=37';
import { setupMcp } from './mcp.js?v=5';

// Auto-detect WebSocket URL from current page location
(function autoDetectWsUrl() {
    const wsUrlInput = document.getElementById('ws-url');
    })();

// Auto-detect WebSocket URL from page location
function getWsUrl() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${location.host}`;
}

const connectBtn = document.getElementById('btn-connect');
// The connection state is the colour of the Connect button: red offline, amber connecting, green connected.
function showConnection(state) {
    const labels = { offline: 'Connect', connecting: 'Connecting…', connected: 'Disconnect' };
    const titles = { offline: 'Not connected: click to connect', connecting: 'Connecting…', connected: 'Connected: click to disconnect', error: 'Connection error: click to try again' };
    connectBtn.classList.remove('is-offline', 'is-connecting', 'is-connected');
    connectBtn.classList.add(`is-${state === 'error' ? 'offline' : state}`);
    connectBtn.textContent = labels[state] ?? labels.offline;
    connectBtn.title = titles[state];
    connectBtn.setAttribute('aria-pressed', String(state === 'connected'));
}
const logsDiv = document.getElementById('logs');

let ws = null;



// Initialize managers
const deviceManager = new DeviceManager();
const pianoRoll = new PianoRoll();
const audioListener = new AudioListener(document.getElementById('btn-listen'), { log, retry: true });
const midiKeyboard = new MidiKeyboard(deviceManager);
const dawUI = new DAWUI(deviceManager);
dawUI.onClipSelect = (track, slot) => pianoRoll.selectClip(track, slot);
pianoRoll.onEdit = msg => dawUI._send(msg);
const configEditor = new ConfigEditor({
    deviceManager,
    ws: null, // will be set after connection
    log
});

// Draggable page sections; the router keeps their order between restarts.
const bluetooth = setupBluetooth({ send: message => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); } });
const mcpSection = setupMcp({ send: message => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); }, restarting: reconnectLater });
const scenes = setupScenes({ trackName: channel => dawUI._channelTrackName(channel), send: message => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); } });
let ownSamples = null, dawTempo = 120;
const sampler = setupSampler({
    send: message => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); },
    onChange: () => ownSamples?.render(),
    samplesOf: async name => (await (await fetch(`/device_maps/${deviceOfPort(name)?.id}.json`)).json()).samples ?? [],
    play: (name, channel, note, on) => {
        const ids = deviceManager.outputs.filter(o => o.name === name).map(o => o.id);
        if (ids.length) deviceManager.sendPerformance(ids, [(on ? 0x90 : 0x80) | channel - 1, note, on ? 100 : 0]);
    },
});
ownSamples = setupOwnSamples({ sampler, tempo: () => dawTempo, send: message => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); } });
deviceManager.sampler = sampler;
const showSamplers = () => sampler.devices(deviceManager.outputs.map(o => o.name).filter(name => deviceOfPort(name)?.sampler));
const sectionOrder = new SectionOrder(document.getElementById('app'), order => send({ type: 'set-ui-layout', order }));

// Global references for other modules
window.app = {
    deviceManager,
    dawUI,
    pianoRoll,
    configEditor,
    ws: null,
    log
};

// === WebSocket ===

let lastMessage = 0;   // when the router was heard last

function connect() {
    const url = getWsUrl();

    log('Connecting to ' + url + '...');
    showConnection('connecting');

    ws = new WebSocket(url);
    window.app.ws = ws;

    ws.onopen = () => {
        midiKeyboard.syncRecordingInput();
        bestSyncRtt = Infinity;
        window.app.clockOffset = 0;
        for (let i = 0; i < 8; i++) setTimeout(syncClock, i * 120);
        showConnection('connected');
        log('Connected');
        
        // Request devices after connecting
        send({ type: 'get-devices' });
        mcpSection.connected();
        scenes.connected(true);
        sampler.connected(true);
        ownSamples.refresh();
        // Request configuration
        send({ type: 'get-config' });
        // Request DAW state (clips, grid) — must be AFTER WS connection
        send({ type: 'daw-get' });
        window.app.dawUI?.sendNetSmoothing?.();
        // Saved sessions list (for the Load picker)
        send({ type: 'daw-list-sessions' });
    };

    ws.onclose = () => {
        midiKeyboard.releaseAll();
        showConnection('offline');
        mcpSection.disconnected();
        scenes.connected(false);
        sampler.connected(false);
        ownSamples.disconnected();
        log('Disconnected');
        window.app.ws = null;
    };

    ws.onerror = () => {
        log('WS error — check URL and that server is running');
        showConnection('error');
    };

    ws.onmessage = (event) => {
        lastMessage = Date.now();
        try {
            const msg = JSON.parse(event.data);
            handleMessage(msg);
        } catch (e) {
            log('Parse error: ' + e.message);
        }
    };
}

/** The Pi's Wi-Fi is about to restart: the connection dies without a word, so it is made anew until it works. */
let reconnecting = null;
function reconnectLater() {
    clearInterval(reconnecting);
    const until = Date.now() + 5 * 60_000;
    let tried = Date.now();
    reconnecting = setInterval(() => {
        const now = Date.now();
        if (now > until) { clearInterval(reconnecting); return; }
        // The router is heard every 3 seconds at least; an attempt gets 9 seconds.
        if (now - Math.max(tried, lastMessage) < 9000) return;
        tried = now;
        if (ws) { ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null; ws.close(); }
        midiKeyboard.releaseAll();
        mcpSection.disconnected();
        scenes.connected(false);
        sampler.connected(false);
        ownSamples.disconnected();
        connect();
    }, 1000);
}

connectBtn.addEventListener('click', () => {
    clearInterval(reconnecting);   // from here on it is as the user wants it
    if (ws && ws.readyState === WebSocket.OPEN) {
        midiKeyboard.releaseAll();
        ws.close();
    } else {
        connect();
    }
});

// === Shutdown ===
document.getElementById('btn-panic')?.addEventListener('click', () => {
    midiKeyboard.releaseAll();
    if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'midi-panic' }));
        log('Panic: releasing notes on all MIDI outputs.');
    }
});

const shutdownBtn = document.getElementById('btn-shutdown');
if (shutdownBtn) {
    shutdownBtn.addEventListener('click', () => {
        if (!confirm('Shut down the MIDI Router server? All clips and sessions will be lost.')) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'shut-down' }));
            log('Shutdown command sent — closing connection...');
            ws.close();
        }
    });
}

// === Server messages ===

// Clock offset to the router (router Date.now() − browser Date.now()). The sample with
// the smallest round trip is the most accurate, so only that one is kept.
let bestSyncRtt = Infinity;
function syncClock() {
    if (ws?.readyState === WebSocket.OPEN) send({ type: 'time-sync', t0: Date.now() });
}
function handleTimeSync(msg) {
    const t1 = Date.now();
    const rtt = t1 - msg.t0;
    if (!Number.isFinite(rtt) || rtt < 0 || rtt >= bestSyncRtt) return;
    bestSyncRtt = rtt;
    window.app.clockOffset = msg.ts - (msg.t0 + t1) / 2;
}
setInterval(() => { bestSyncRtt *= 1.5; syncClock(); }, 15000);

function showSystemStats(stats) {
    const footer = document.getElementById('system-stats');
    if (!footer || !stats) return;
    const text = {
        temp: stats.tempC != null && `${stats.tempC.toFixed(0)}°C`,
        cpu: stats.cpu != null && `CPU ${stats.cpu}%`,
        mem: stats.mem && `RAM ${stats.mem.usedPercent}%`,
        disk: stats.disk && `Disk ${stats.disk.usedPercent}% (${stats.disk.freeGb} GB free)`,
    };
    for (const [key, value] of Object.entries(text)) {
        const el = footer.querySelector(`[data-stat="${key}"]`);
        el.hidden = !value;
        el.textContent = value || '';
    }
    // Pi throttles from about 80 C: warn from 70, critical from 80.
    const level = stats.tempC >= 80 ? 'critical' : stats.tempC >= 70 ? 'warm' : 'ok';
    if (level === 'critical' && footer.dataset.level !== 'critical') {
        log(`Raspberry Pi is at ${stats.tempC.toFixed(0)}°C: it will throttle the CPU and MIDI timing may suffer. Improve cooling.`);
    }
    footer.dataset.level = level;
    footer.title = level === 'critical' ? 'Critical temperature: the Pi is throttling or about to' : '';
    footer.hidden = !Object.values(text).some(Boolean);
}

// "Pi out": the live audio input also plays on the Pi's headphone jack, with the metronome.
const monitorButton = document.getElementById('btn-monitor');
let audioMonitor = false;
monitorButton?.addEventListener('click', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'audio-monitor', on: !audioMonitor }));
});
// The knob position is the gain on the same scale as the listen page's volume (middle = as it is, right = +24 dB).
const gainControl = document.getElementById('monitor-gain-control');
const monitorGain = document.getElementById('monitor-gain');
const gainReadout = document.getElementById('monitor-gain-value');
const gainToKnob = gain => (gain <= 1 ? gain / 2 : 0.5 + (gain - 1) / 30) * 100;
const gainText = gain => {
    const dB = Math.round(20 * Math.log10(gain));
    return gain <= 0 ? 'off' : dB === 0 ? '0 dB' : `${dB > 0 ? '+' : '−'}${Math.abs(dB)} dB`;
};
if (monitorGain) {
    attachMidiKnob(monitorGain, document.getElementById('monitor-gain-dial'), gainReadout, position => {
        const gain = sliderToGain(position / 100);
        gainReadout.textContent = gainText(gain);
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'audio-monitor-gain', gain }));
    }, { reset: 50 });
    gainReadout.textContent = gainText(sliderToGain(monitorGain.value / 100));
}
// The stream format and quality: one central setting for every listener, chosen here.
const audioQuality = document.getElementById('audio-quality');
audioQuality?.addEventListener('change', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'audio-quality', quality: audioQuality.value }));
});
const audioPacking = document.getElementById('audio-packing');
audioPacking?.addEventListener('change', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'audio-packing', packing: audioPacking.value }));
});
// The listening buffer belongs to this browser (its Wi-Fi), so it is remembered here and not on the Pi.
const audioBuffer = document.getElementById('audio-buffer');
if (audioBuffer) {
    try { audioBuffer.value = localStorage.getItem('audio-buffer') || 'auto'; } catch { /* storage unavailable */ }
    if (!audioBuffer.value) audioBuffer.value = 'auto';
    audioListener.setBuffer(audioBuffer.value);
    audioBuffer.addEventListener('change', () => {
        audioListener.setBuffer(audioBuffer.value);
        try { localStorage.setItem('audio-buffer', audioBuffer.value); } catch { /* optional */ }
    });
}
// The sound cards: Input is what the Pi records from (for everyone), Output plays Pi out (the metronome has the Pi's headphone jack).
const audioInput = document.getElementById('audio-input');
const audioOutput = document.getElementById('audio-output');
const audioInputState = document.getElementById('audio-input-state');
const audioOutputState = document.getElementById('audio-output-state');
let audioCards = [];
let audioOutputChoice = 'auto';
let audioOutputPresent = true;
audioInput?.addEventListener('change', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'audio-input', input: audioInput.value }));
});
audioOutput?.addEventListener('change', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'daw-metronome-output', output: audioOutput.value }));
});
const OLD_OUTPUTS = { jack: 'Headphone jack', usb: 'USB audio device', hdmi: 'HDMI' };
function cardLabel(card) {
    if (/headphones|bcm2835/i.test(`${card.id} ${card.name}`)) return 'Headphone jack';
    if (card.dac) return 'DAC (RCA, line out)';
    const hdmi = card.id.match(/^vc4hdmi(\d+)$/);
    if (hdmi) return `HDMI ${Number(hdmi[1]) + 1}`;
    return card.instrument ? `${card.name} (instrument)` : card.name;
}
// Fill a list with Auto, the cards that can do `kind`, and the chosen card even when it is not connected.
function fillCardSelect(select, kind, chosen, autoLabel) {
    if (!select || document.activeElement === select) return;
    const options = [{ value: 'auto', label: autoLabel }];
    for (const card of audioCards) if (card[kind]) options.push({ value: `card:${card.id}`, label: cardLabel(card) });
    if (!options.some(o => o.value === chosen)) {
        options.push({ value: chosen, label: OLD_OUTPUTS[chosen] || `${chosen.replace(/^card:/, '')} (not connected)` });
    }
    const signature = JSON.stringify(options);
    if (select.dataset.options !== signature) {
        select.replaceChildren(...options.map(o => new Option(o.label, o.value)));
        select.dataset.options = signature;
    }
    select.value = chosen;
}
function showAudioDevices(msg) {
    audioCards = msg.cards || [];
    const { state, device, error } = msg.inputState || {};
    const autoCard = msg.input === 'auto' && device ? (device.match(/CARD=([^,]+)/) || [])[1] : null;
    const autoName = autoCard ? cardLabel(audioCards.find(c => c.id === autoCard) || { id: autoCard, name: autoCard }) : null;
    fillCardSelect(audioInput, 'capture', msg.input || 'auto', autoName ? `Auto (${autoName})` : 'Auto');
    if (audioInputState) {
        const chosenHere = audioCards.some(c => `card:${c.id}` === msg.input && c.capture);
        audioInputState.textContent = state === 'live' ? ''
            : state === 'no-device' ? (msg.input === 'auto' ? 'no interface' : chosenHere ? 'cannot record' : 'not connected')
            : state === 'waiting' ? 'starting…' : '';
        audioInputState.title = state === 'live' ? '' : error || '';
    }
    showAudioOutput();
}
function showAudioOutput() {
    const auto = audioCards.some(c => c.dac) ? 'DAC' : 'headphone jack';   // what Auto takes
    fillCardSelect(audioOutput, 'playback', audioOutputChoice, `Auto (${auto})`);
    if (audioOutputState) audioOutputState.textContent = audioOutputChoice === 'auto' || audioOutputPresent ? '' : `not connected: the ${auto === 'DAC' ? 'DAC' : 'jack'} plays`;
}

// The noise filter of the Pi's audio input: one central setting, chosen here (the listen page has no controls).
const audioFilter = document.getElementById('audio-filter');
audioFilter?.addEventListener('change', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'audio-filter', level: audioFilter.value }));
});
function showAudioMonitor(state) {
    if (audioOutput) {
        audioOutput.disabled = state.audioOutAvailable === false;
        if (state.metronomeOutput && (state.metronomeOutput !== audioOutputChoice || state.metronomeOutputPresent !== audioOutputPresent)) {
            audioOutputChoice = state.metronomeOutput;
            audioOutputPresent = state.metronomeOutputPresent !== false;
            showAudioOutput();
        }
    }
    if (!monitorButton) return;
    if (gainControl) {
        gainControl.hidden = state.audioOutAvailable === false;
        if (Number.isFinite(state.audioMonitorGain) && document.activeElement !== monitorGain) {
            monitorGain.value = String(Math.round(gainToKnob(state.audioMonitorGain)));
            monitorGain.dispatchEvent(new Event('knob-sync'));   // redraw the dial without sending anything
            gainReadout.textContent = gainText(state.audioMonitorGain);
        }
    }
    audioMonitor = !!state.audioMonitor;
    monitorButton.hidden = state.audioOutAvailable === false;
    monitorButton.classList.toggle('active', audioMonitor);
    monitorButton.setAttribute('aria-pressed', String(audioMonitor));
}

// The router leaves the note events of unchanged clips out of a state message; they are kept here by clip.
const clipEvents = new Map();
function restoreClipEvents(state) {
    let missing = false;
    state.tracks?.forEach((track, t) => track.clips?.forEach((clip, s) => {
        const key = `${t}:${s}`;
        if (clip.events) clipEvents.set(key, { sig: clip.sig, events: clip.events });
        else if (clipEvents.get(key)?.sig === clip.sig) clip.events = clipEvents.get(key).events;
        else { clip.events = []; if (clip.notes > 0) missing = true; }
    }));
    if (missing && window.app?.ws?.readyState === 1) window.app.ws.send(JSON.stringify({ type: 'daw-get' }));
}

function handleMessage(msg) {
    if (msg.type === 'daw_state' && msg.payload) restoreClipEvents(msg.payload);
    if (msg.type === 'time-sync') return handleTimeSync(msg);
    if (msg.type === 'audio-filter' && audioFilter) audioFilter.value = msg.level;
    if (msg.type === 'audio-devices') showAudioDevices(msg);
    if (msg.type === 'audio-quality' && audioQuality) audioQuality.value = msg.quality;
    if (msg.type === 'audio-packing' && audioPacking) audioPacking.value = msg.packing;
    if (msg.type === 'daw_state' && msg.payload) showAudioMonitor(msg.payload);
    if (msg.type === 'daw_state') pianoRoll.update(msg.payload);
    if (msg.type === 'daw_state') scenes.update(msg.payload);
    if (msg.type === 'device-sampler') return sampler.handle(msg);
    if (msg.type === 'session-pads') { const news = sampler.sessionPads(msg); if (news) dawUI.sessionNews(news.text, news.bad); return; }
    if (msg.type === 'samples') return ownSamples.update(msg.samples);
    if (msg.type === 'sample-recorded') return ownSamples.recorded(msg);
    if (msg.type === 'daw_state') { sampler.playing(!!msg.payload?.playing); dawTempo = msg.payload?.tempo ?? dawTempo; }
    if (msg.type === 'daw_state' && msg.payload?.deviceControls) deviceManager.updateDeviceControls(msg.payload.deviceControls, msg.payload.deviceControlsRev);
    if (msg.type === 'daw_state' && msg.payload?.deviceNrpns) deviceManager.updateDeviceNrpns(msg.payload.deviceNrpns);
    if (msg.type === 'daw_state' && msg.payload?.devicePresets) deviceManager.updateDevicePresets(msg.payload.devicePresets);
    if (msg.type === 'daw_progress') pianoRoll.updateProgress(msg.payload?.playing === false && !msg.payload.paused ? [] : msg.payload?.clipProgress || [], !!msg.payload?.paused);
    switch (msg.type) {
        case 'system-stats':
            showSystemStats(msg.stats);
            break;
        case 'bluetooth':
            bluetooth.show(msg);
            break;
        case 'mcp-status':
            mcpSection.show(msg);
            break;
        case 'mcp-wifi-result':
            mcpSection.result(msg);
            break;
        case 'ui-layout':
            sectionOrder.apply(msg.order);
            break;
        case 'preset-name':
            deviceManager.updatePresetName(msg);
            break;
        case 'preset-learned':
            deviceManager.updateLearnedPreset(msg);
            break;
        case 'preset-dump':
            deviceManager.applySoundDump(msg);
            break;
        case 'favorites':
            deviceManager.updateFavorites(msg);
            break;
        case 'preset-info':
            deviceManager.updatePresetInfo(msg);
            break;
        case 'user-presets':
            deviceManager.updateUserPresets(msg);
            break;
        case 'user-preset-error':
            log(msg.message);
            break;
        case 'device-control':
            deviceManager.applyRemoteControl(msg);
            break;
        case 'device-channels':
            deviceManager.updateChannels(msg.channels || {});
            break;
        case 'device-channel-error':
            log('Could not save MIDI channel: ' + msg.message);
            break;
        case 'device-part-types':
            deviceManager.updatePartTypes(msg);
            break;
        case 'own-sound-deleted':
            ownSamples.soundDeleted(msg);
            break;
        case 'device-own-sounds':
            deviceManager.updateOwnSounds(msg);
            ownSamples.updateSounds(msg);
            break;
        case 'device-sound-values':
            deviceManager.updateSoundValues(msg);
            break;
        case 'device-chokes':
            deviceManager.updateChokes(msg);
            break;
        case 'device-part-type-result':
            deviceManager.partTypeResult(msg);
            break;
        case 'device-configs':
            deviceManager.setDeviceConfigs(msg.devices || []);
            showSamplers();
            break;
        case 'devices':
            deviceManager.updatePorts(msg.inputs || [], msg.outputs || []);
            showSamplers();
            midiKeyboard.updatePorts();
            // Refresh the clock source dropdown so hot-plugged inputs appear.
            dawUI.refreshClockSourceSelect();
            dawUI.setCalibrationDevices(msg.outputs || []);
            log(`Devices: ${msg.inputs?.length || 0} input, ${msg.outputs?.length || 0} output`);
            break;

        case 'calibration-run':
            dawUI.calibrationRun(msg);
            break;

        case 'daw_state':
        case 'daw_pad_map_list':
        case 'daw-presets':
        case 'daw_event':
        case 'daw_progress':
        case 'daw_visual_event':
        case 'daw_session_list':
        case 'daw_session_error':
        case 'device-sequencer-result':
            if (msg.op === 'replace_project' && msg.ok) sampler.refresh();
            dawUI.handleMessage(msg);
            break;

        case 'config':
            if (msg.config) {
                configEditor.loadConfig(msg.config);
                log('📋 Configuration loaded');
            }
            break;

        case 'config_saved':
            configEditor.handleConfigSaved();
            break;

        case 'config_reloaded':
            log('✅ Configuration applied — routes active');
            break;

        case 'config_error':
            log('Configuration error: ' + msg.message);
            break;

        case 'hotplug-notification':
            // Re-fetch full device list so the Devices panel stays in sync
            send({ type: 'get-devices' });
            if (configEditor && configEditor._handleHotplugEvent) {
                configEditor._handleHotplug(msg);
            }
            log(`🔌 ${msg.deviceName} (${msg.direction}) — ${msg.action === 'added' ? 'connected' : 'disconnected'}`);
            break;

        default:
            log('Message: ' + msg.type);
    }
}

// === Render devices ===

function renderDevices() {
    deviceManager.render();
}

// === Send to server ===

function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
    }
}

// === Logs ===

function log(msg) {
    if (!logsDiv) return;
    const time = new Date().toLocaleTimeString();
    const entry = document.createElement('div');
    entry.textContent = '[' + time + '] ' + msg;
    logsDiv.appendChild(entry);
    logsDiv.scrollTop = logsDiv.scrollHeight;
}

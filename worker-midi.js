/* === MIDI Router — all-to-all passthrough + DAW / Clip mode === */
import midi from '@julusian/midi';
import { DeviceCatalog } from './device-catalog.js';
import { parentPort } from 'worker_threads';
import { DAWEngine, MAX_SONG_STEPS, SONG_REST, songSteps, clipSignature, loopBridgedNotes, noteOn, noteOff } from './daw.js';
import { portIndex, PortRecord } from './port-index.js';
import { ChannelFilter, VelocityFilter, MessageTypeFilter } from './filters.js';
import { CCMapper } from './cc-mapper.js';
import { devicesFolder } from './device-folders.js';
import { PresetNames, bankSelectMessages, presetPosition, presetExists } from './preset-names.js';
import { NetworkSmoother } from './network-smoother.js';
import { deviceChannelKey } from './frontend/js/device-channels.js';
import { withoutCableTwins } from './bluetooth-midi.js';
import { computeRoutingStep } from './route-midi.js';
import { EchoFilter } from './echo-filter.js';
import { ControllerEngine, matches } from './controller-engine.js';
import { ExternalMidiClock } from './external-midi-clock.js';
import { ClockMaster, clockOutputsFor, stablePortKey } from './clock-master.js';
import { createAudioOutputs } from './metronome-controller.js';
import { isCardChoice, cardOfDevice } from './audio-devices.js';
import { aconnectPortDisplayName, isInputSubscribed } from './alsa-subscriptions.js';
import * as fs from 'fs';
import { deviceOfPort } from './frontend/js/synth-catalog.js';
import * as path from 'path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'url';
import { DeviceSequencers, deviceName } from './device-sequencers.js';
import { PadAudio, keptIn } from './kept-pads.js';
import { SequencerError, driverFor } from './sequencer-drivers.js';

// A note's length in clock ticks (24 a beat), cut at the end of a clip `loopTicks` long.
const cutAtLoopEnd = (note, loopTicks) => {
    const startTick = ((Math.round(note.start * 24) % loopTicks) + loopTicks) % loopTicks;
    return Math.max(1, Math.min(Math.round((note.dur || 0.25) * 24), loopTicks - startTick));
};

// A note with a chance below 100 % plays on each pass only that often.
const skipByChance = note => note.chance > 0 && note.chance < 100 && Math.random() * 100 >= note.chance;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Per-message MIDI logging is very verbose (clock ticks alone can be 100s/sec).
// Opt in explicitly: MIDI_DEBUG=1 systemctl restart midirouter
const MIDI_DEBUG = process.env.MIDI_DEBUG === '1';
// Test-only switch: MIDIR_NO_HARDWARE=1 skips real MIDI port enumeration, hot-plug
// and the audio metronome, so the worker can run in tests without devices.
// Pause between the sounds of a restored session so a busy synth does not drop one.
const PRESET_RESTORE_GAP_MS = 300;
const CONTROL_GAP_MS = 40;   // between the values of a knob that is turned on an instrument
const WRITES_PROJECT = new Set(['replace_project', 'send_scenes', 'restore_scenes', 'sampler_restore']);   // not in the song mode of the instrument
const SCENE_LEAD_MS = 700;    // the next scene of the scenes' song is queued this long before the one that plays ends
const PATTERN_LEAD_MS = 20;   // an instrument's pattern change goes this long before the clip switch (_queueDevicePattern)
// A patch dump of ~1000 CCs takes about 2.5 s; it is complete once the synth has been quiet this long.
const NRPN_READ_QUIET_MS = 400;
const NRPN_READ_TIMEOUT_MS = 8000;
// NRPN writes per burst and the pause between bursts (a whole patch can be 200 writes).
const NRPN_BURST = 16;
const NRPN_GAP_MS = 10;
const NO_HARDWARE = process.env.MIDIR_NO_HARDWARE === '1';

class MIDIRouterWorker {
    constructor() {
        this.netSmoother = new NetworkSmoother(process.env.MIDIROUTER_NET_SMOOTHING || 'auto');
        this.inputs = new Map();   // deviceName -> RtMidiIn instance
        this.outputs = new Map();  // deviceName -> RtMidiOut instance

        // DAW events reach the UI; transport clock also reaches synth outputs.
        this.daw = new DAWEngine();
        this.daw._onProgress = (beat, progress, cues = {}) => {
            if (parentPort) parentPort?.postMessage({
                type: 'daw_progress',
                payload: { beat, progress, loopLenBeats: this.daw.loopLenBeats, ...cues, paused: !!this._pausedClips && !this.daw.playing,
                    clipProgress: this._clipPlaybackProgress() },
            });
        };
        this._clockSenders = new Set();   // input ports seen sending MIDI clock (0xF8)
        this._transportPlaying = false;
        this._externalClockActive = false;
        this._externalTransportState = null;
        this._externalClockTimeout = null;
        this._lastExternalClockAt = 0;
        this._lastExternalTempoAt = 0;      // throttle live tempo/phase broadcasts to UI
        this._lastLoggedClockAt = 0;      // throttle [MIDI RX] clock-tick logging (first tick only)

        // External MIDI Clock slave — pure timestamp handling + BPM estimation.
        // The same `ExternalMidiClock` class is imported by unit tests, so the
        // production worker and the test share one source of truth.  (The old
        // `_externalClockTick / _externalClockHistory / _externalTempo` fields
        // were moved into that class during extraction.)
        this._externalMidiClock = new ExternalMidiClock({
            now: () => performance.now(),
            onActivate: () => this._activateExternalClock(performance.now()),
            setTempo: (bpm) => this.daw.setTempo(bpm),
        });


        // Explicit clock source selection — exactly one master at a time.
        this._clockMaster = new ClockMaster();

        // Metronome clicks use the Raspberry Pi's own headphone jack, completely separate from
        // MIDI note and MIDI clock routing. Pi out (the live audio input) has the output chosen on
        // the page; without a jack the two are one and the same.
        ({ clicks: this.metronomeCtrl, output: this.outputCtrl } = createAudioOutputs());
        this._audioMetronomeAvailable = process.platform === 'linux' && !NO_HARDWARE
            && this.metronomeCtrl.isAvailable();
        if (this._audioMetronomeAvailable) {
            this.metronomeCtrl.start().catch((error) => {
                console.warn(`[METRONOME] Audio process unavailable: ${error.message}`);
                this._audioMetronomeAvailable = false;
            });
            if (this.outputCtrl !== this.metronomeCtrl) {
                this.outputCtrl.start().catch((error) => console.warn(`[METRONOME] Pi out unavailable: ${error.message}`));
            }
        }
        this.daw._onMetronomeStart = (bpm, beats) => {
            if (!this._audioMetronomeAvailable) return;
            this.metronomeCtrl.setBpm(bpm);
            this.metronomeCtrl.setBeats(beats);
            this.metronomeCtrl.play().catch((error) => {
                console.warn(`[METRONOME] Audio output unavailable: ${error.message}`);
            });
        };
        this.daw._onMetronomeStop = () => {
            if (this._audioMetronomeAvailable) {
                this.metronomeCtrl.stop();
                this.metronomeCtrl.resetBeatIndex();
            }
        };
        this.daw._onMetronomeTempo = (bpm) => {
            if (this._audioMetronomeAvailable) this.metronomeCtrl.setBpm(bpm);
        };
        this.daw._onMetronomeMeter = (beats) => {
            if (this._audioMetronomeAvailable) this.metronomeCtrl.setBeats(beats);
        };
        // Per-beat audio click: every authoritative DAW beat triggers a real
        // audio click through the Python metronome.  No independent timer —
        // clicks only happen when the DAW says so (internal or external clock).
        this.daw._onAudioBeat = (isAccent) => {
            if (!this._audioMetronomeAvailable) return;
            this.metronomeCtrl.triggerBeat(isAccent);
            this.metronomeCtrl.advanceBeat();
        };
        // External clock: the click for the predicted next beat, scheduled early so it
        // sounds on the beat (the metronome process compensates its audio latency).
        this.daw._onAudioBeatAhead = (isAccent, periodMs) => {
            if (!this._audioMetronomeAvailable) return;
            this.metronomeCtrl.triggerBeatIn(isAccent, periodMs);
        };

        const origSetTempo = this.daw.setTempo.bind(this.daw);
        this.daw.setTempo = (bpm) => {
            const before = this.daw.tempo;
            origSetTempo(bpm);
            if (Math.abs(this.daw.tempo - before) > 0.01) this._retempoPlayingClips();
        };

        // Keep the click audible through the full two-bar count-in. Individual
        // click note-offs are managed by DAWEngine.
        this.daw._onRecordingStarted = () => {};
        // Overdub: each finished note is added to the clip's live loop (see _scheduleOverdubNote).
        this.daw._onNoteRecorded = (trackIdx, slot, note) => this._scheduleOverdubNote(trackIdx, slot, note);
        // Recording compensates the audio offset: a key pressed in time with the
        // clip the performer hears is stored at the grid position that played it.
        this.daw.getAudioOffsetMs = () => this.audioOffsetMs;

        // Two-bar count-in: after transport starts on first empty-clip trigger,
        // start actual recording once the count-in completes. The recording state
        // already exists from armRecording — we just advance startTime to "now" so
        // recordEvent() will accept incoming notes immediately.  If the user stops
        // during the count-in, daw.stopTransport() cancels the timer and clears
        // _countInRunning, so this callback is never invoked for that take.
        const self = this;
        this.daw._onCountInComplete = () => { self._handleCountInComplete(); };

        this.daw._onEvent = (evt) => {
            const bytes = evt.data;
            const status = bytes[0];

            // Internal DAW MidiClock path: when the internal source is selected,
            // its 24 PPQN clock + Start/Continue/Stop must reach all allowed
            // outputs exactly once. When an external master is active we keep the
            // clock *internal* to avoid duplicating ticks (external source owns
            // fanout; do NOT re-emit internal ticks back out).
            if (this._clockMaster.source.kind === 'internal') {
                if (status === 0xf8 || status === 0xfa || status === 0xfb || status === 0xfc) {
                    this._sendMidiClockOutputs(bytes);
                }
            }

            // Generated clock/transport also reaches the UI for timing listeners.
            if (parentPort) {
                parentPort?.postMessage({ type: 'daw_midi', data: bytes });
            }
        };

        // track playback timers (loop): trackIdx -> { interval, timeouts, active }
        this._trackPlayTimers = new Map();
        this._recordingStopTimer = null;
        // LED state per active track: trackIdx -> { slot, state }
        this._ledGlow = new Map();
        this._padLedSent = new Map();   // "trackIdx:slot" -> last sent LED state
        this._lastActivated = null;      // { trackIdx, slot } — last activated clip (blinks)
        this._padClockTimer = null;      // MTC tickers only on the controller's DAW port
        this._padClockPhase = 0;

        // controller input ports whose notes drive DAW trigger/recording
        this.controllerInputs = new Set();

        // Unconfigured controllers can still learn pad assignments by note.
        this.autoAssign = true;
        this._learnCursor = 0;

        // Audio latency offset (ms) applied to clip note-on scheduling in the
        // non-external-clock path so notes fire earlier, compensating for audio
        // output latency. Clamped to 0..300 on set.
        // Calibration offsets (ms), tuned by ear: negative = earlier, positive = later.
        this.audioOffsetMs = -30;  // clip notes
        // Click latency compensation (ms) for the audio metronome, tuned by ear.
        this._audioMonitorGain = 1;   // Pi out starts at 0 dB, the input as it is; the knob's setting is not kept over a restart
        this.clickOffsetMs = 0;    // metronome clicks
        this._metronomeOutput = 'auto';   // where clicks go: auto | card:<id> (older: jack | usb | hdmi)

        // Quantization grid (beats, quarter note = 1) applied by quantizeClip;
        // one of the allowed values (0 = Off), default 0.5 (1/8 note).
        this.quantizeGrid = 0.5;

        // Hot-plug back-off state (exponential back-off on ALSA failures)
        this._hotplugBackoffMs = 5000;   // default interval between checks
        this._consecutiveHotplugFailures = 0;
        this.padMap = new Map();   // note(number) -> { trackIdx, slot }

        // CC Mapper — translates controller commands into synth commands
        this.ccMapper = new CCMapper({
            functionOf: (input, cc) => this.controllerEngine?.ccFunction(input, cc) ?? null,
            ccFor: (output, name) => this._deviceCatalog().mapFor(output)?.ccFunctions?.[name] ?? null,
        });

        this.controllerEngine = ControllerEngine.fromDirectory(path.join(__dirname, 'controller_profiles'));

        // Configuration
        this._config = null;
        this._mappings = new Map(); // name -> { inputs: [], outputs: [], filters: [] }
        this._hotplug = true;
        this._ignoreDevices = ['Midi Through', 'loopback', 'timer', 'announce'];
        
        // Hot-plug detection. Name sets track identity; index Maps remember the
        // ALSA port index per name so an index-only change (device replugged at a
        // different slot) is detected even when the name set is unchanged.
        this._lastInputNames = new Set();
        this._lastOutputNames = new Set();
        this._lastInputPorts = new Map();   // name -> ALSA port index
        this._lastOutputPorts = new Map();   // name -> ALSA port index
        this._hotplugCheckInterval = null;
        this._autoRouteOnHotplug = true;
    }

    // ---- Calibration settings (saved between sessions; settings.json) ----
    _settingsPath() {
        return path.join(__dirname, 'settings.json');
    }

    _loadSettings() {
        try {
            if (!fs.existsSync(this._settingsPath())) return;
            const s = JSON.parse(fs.readFileSync(this._settingsPath(), 'utf8'));
            const clamp = (v, d) => (Number.isFinite(+v) ? Math.max(-200, Math.min(200, Math.round(+v))) : d);
            this.audioOffsetMs = clamp(s.audioOffsetMs, this.audioOffsetMs);
            this.clickOffsetMs = clamp(s.clickOffsetMs, this.clickOffsetMs);
            if (s.calibration && Number.isFinite(+s.calibration.at)) this._calibration = s.calibration;
            if (['auto', 'jack', 'usb', 'hdmi'].includes(s.metronomeOutput) || isCardChoice(s.metronomeOutput)) this._metronomeOutput = s.metronomeOutput;
            const cs = s.clockSource;
            if (cs?.kind === 'internal') this._savedClockSource = { kind: 'internal' };
            else if (cs?.kind === 'external' && typeof cs.portName === 'string' && cs.portName) {
                this._savedClockSource = { kind: 'external', portName: cs.portName };
            }
            console.log(`[WORKER] Calibration loaded: audio ${this.audioOffsetMs} ms, click ${this.clickOffsetMs} ms`);
        } catch (e) {
            console.error('[WORKER] Settings load failed:', e.message);
        }
    }

    _saveSettings() {
        try {
            fs.writeFileSync(this._settingsPath(), JSON.stringify({
                audioOffsetMs: this.audioOffsetMs,
                clickOffsetMs: this.clickOffsetMs,
                metronomeOutput: this._metronomeOutput,
                calibration: this._calibration || undefined,
                clockSource: this._savedClockSource || undefined,
            }, null, 2) + '\n');
        } catch (e) {
            console.error('[WORKER] Settings save failed:', e.message);
        }
    }

    init() {
        try {
            console.log('[WORKER] MIDI initializing...');
            this._loadConfig();
            this._loadSettings();
            this.metronomeCtrl.setClickOffset(this.clickOffsetMs);
            this.outputCtrl.setMonitorGain(this._audioMonitorGain);
            if (this._metronomeOutput !== 'auto') {
                this.outputCtrl.setOutput(this._metronomeOutput).then((ok) => {
                    if (!ok) console.warn(`[WORKER] Saved metronome output '${this._metronomeOutput}' not present; using auto`);
                    this._broadcastState();
                });
            }
            if (NO_HARDWARE) {
                console.log('[WORKER] MIDIR_NO_HARDWARE=1: skipping port enumeration and hot-plug');
            } else {
                this._enumeratePorts();
            }
            this._selectDefaultClockSource();
            if (!NO_HARDWARE) this._startHotplugDetection();
        } catch (e) {
            console.error('[WORKER] MIDI init failed:', e.message);
            process.exit(1);
        }
    }
    
    /**
     * The default MIDI clock source is the first controller from the profiles
     * (Launchkey Mini MK3). Called after _enumeratePorts, when the real
     * port names are known.
     */
    _selectDefaultClockSource() {
        // A source chosen in an earlier session wins over the controller default.
        const saved = this._savedClockSource;
        if (saved?.kind === 'internal') {
            this.daw.setMidiClock(true);
            console.log('[WORKER] Clock source restored: internal');
            return;
        }
        if (saved?.kind === 'external') {
            const key = stablePortKey(saved.portName);
            const live = [...this.inputs.keys()].find((n) => n === saved.portName || stablePortKey(n) === key);
            if (!live) {
                // The saved source is not connected: run on the internal clock (the saved choice is kept
                // for the next start, when the device may be back).
                this._fallbackToInternalClock(`saved source ${saved.portName} not found`);
                return;
            }
            this._clockMaster.selectExternal(live);
            this.daw.setMidiClock(false);
            console.log(`[WORKER] Clock source restored: external (${live})`);
            return;
        }
        const profile = this.controllerEngine.profiles[0];
        if (!profile) return;
        // Find the real input port that matches the profile matcher.
        let portName = null;
        for (const name of this.inputs.keys()) {
            if (matches(name, profile.input)) { portName = name; break; }
        }
        if (!portName) return;
        this._clockMaster.selectExternal(portName);
        this.daw.setMidiClock(true); // MTC on by default: clock goes out to all gear
        console.log(`[WORKER] Default clock source: external (${portName})`);
    }

    // The external clock source cannot be found: use the internal clock instead of waiting for it.
    _fallbackToInternalClock(reason) {
        this._clockMaster.selectInternal();
        this._externalMidiClock?.reset();
        this._externalClockActive = false;
        this._externalTransportState = null;
        this.daw.setMidiClock(true);
        console.log(`[WORKER] Clock source: internal (${reason})`);
    }

    /**
     * Keep the external clock master bound to its device across re-plugs.
     * The master is matched by stable name (no ALSA address).
     */
    _rebindClockMaster() {
        const source = this._clockMaster.source;
        if (source.kind !== 'external' || !source.masterPortName) return;
        if (this.inputs.has(source.masterPortName)) return;
        const key = stablePortKey(source.masterPortName);
        const match = [...this.inputs.keys()].find((name) => stablePortKey(name) === key);
        if (!match) {
            this._fallbackToInternalClock(`clock master ${source.masterPortName} disconnected`);
            this._broadcastState();
            return;
        }
        this._clockMaster.selectExternal(match);
        console.log(`[WORKER] Clock master re-bound: ${match}`);
        this._broadcastState();
    }

    _startHotplugDetection() {
        // Use recursive setTimeout with back-off instead of fixed interval.
        // Back-off range: 5s (healthy) -> 30s (after repeated ALSA failures).
        this._hotplugCheckLoop();
        console.log('[WORKER] Hot-plug detection started (back-off: 5-30s)');
    }

    _hotplugCheckLoop() {
        this._checkHotplug().then(async (success) => {
            try { await this._verifyOutputConnections(); } catch (_) {}
            try { await this._verifyInputConnections(); } catch (_) {}
            if (success) {
                // Healthy: back off to 5s quickly
                this._consecutiveHotplugFailures = 0;
                this._hotplugBackoffMs = 5000;
            } else {
                // ALSA failure: exponential back-off up to 30s
                this._consecutiveHotplugFailures++;
                const maxBackoff = 30000;
                this._hotplugBackoffMs = Math.min(maxBackoff, 5000 * Math.pow(2, this._consecutiveHotplugFailures - 1));
                console.log(`[WORKER] Hot-plug back-off: ${this._hotplugBackoffMs / 1000}s (failures: ${this._consecutiveHotplugFailures})`);
            }
        }).catch((e) => {
            console.error('[WORKER] Hot-plug check loop error:', e.message);
            this._consecutiveHotplugFailures++;
            this._hotplugBackoffMs = Math.min(30000, 5000 * Math.pow(2, this._consecutiveHotplugFailures - 1));
        });

        setTimeout(() => this._hotplugCheckLoop(), this._hotplugBackoffMs);
    }
    
    // ALSA quirk: kernel rawmidi ports lose their sequencer subscription
    // ("Connected From:" in `aconnect -l`) without the device itself
    // disappearing. In that state sendMessage() writes into a dangling port
    // and the device receives nothing ("routing is broken" while the log
    // shows the TX). Every hotplug tick we re-check all open outputs and
    // reopen any that lost the subscription.
    // Input-side twin of _verifyOutputConnections. When a device is re-plugged the
    // kernel drops the subscription from its port to our RtMidi input, and the
    // input then receives nothing (the clock master goes silent). Every open
    // input can supply notes or clock, independently of controller pad mappings.
    _verifyInputConnections() {
        if (!this.inputs || this.inputs.size === 0) return Promise.resolve();
        if (this._aconnectInputProbeInFlight) return this._aconnectInputProbeInFlight;

        const probe = new Promise((resolve) => {
            execFile('aconnect', ['-l'], { encoding: 'utf8', timeout: 5000 }, (error, stdout) => {
                if (error) { resolve(); return; }
                const listing = String(stdout ?? '');
                for (const [name, input] of this.inputs) {
                    if (isInputSubscribed(listing, aconnectPortDisplayName(name)) !== false) continue;
                    if (input._index == null) continue;
                    console.warn(`[WORKER] Input lost ALSA subscription: ${name} — reopening`);
                    this._reopenInput(name, input._index);
                }
                resolve();
            });
        }).finally(() => { this._aconnectInputProbeInFlight = null; });

        this._aconnectInputProbeInFlight = probe;
        return probe;
    }

    // Open a fresh RtMidi input on the same port (RtMidi subscribes only at openPort)
    // and swap it in for the stale one, keeping the same message handler semantics.
    _reopenInput(name, index) {
        try {
            const fresh = new midi.Input();
            fresh.openPort(index, 'midirouter-in');
            fresh.ignoreTypes(false, false, true);
            const handler = (deltaTime, message) => this._onIncomingMessage(name, deltaTime, Array.from(message));
            fresh.on('message', handler);
            fresh._handler = handler;
            fresh._index = index;
            const stale = this.inputs.get(name);
            if (stale) {
                if (stale._handler) stale.off('message', stale._handler);
                try { stale.closePort(); } catch (_) {}
            }
            this.inputs.set(name, fresh);
            console.log(`[WORKER] Input reopened: ${name} (index: ${index})`);
        } catch (error) {
            console.error(`[WORKER] Failed to reopen input ${name}:`, error.message);
        }
    }

    _verifyOutputConnections() {
        if (!this.outputs || this.outputs.size === 0) return Promise.resolve();
        if (this._aconnectProbeInFlight) return this._aconnectProbeInFlight;

        const probe = new Promise((resolve, reject) => {
            execFile('aconnect', ['-l'], { encoding: 'utf8', timeout: 5000 }, (error, stdout) => {
                if (error) {
                    // no aconnect / failure — skip this tick
                    resolve();
                    return;
                }
                let listing = String(stdout ?? '');

                try {
                    let currentPorts = [];
                    try { if (this._enumOut) currentPorts = this._filterPorts(this._enumOut, 'out'); } catch (_) {}

                    for (const [name, output] of this.outputs) {
                        // "Device:Port NN:NN" -> "Port" (display name aconnect shows)
                        const portDisplay = name.split(':').slice(1).join(':').replace(/ \d+:\d+$/, '');
                        const portIdx = listing.indexOf(`'${portDisplay}'`);
                        if (portIdx === -1) continue; // gone at kernel level — hotplug handles it
                        const blockEnd = listing.indexOf('\nclient ', portIdx);
                        const block = listing.slice(portIdx, blockEnd === -1 ? undefined : blockEnd);
                        if (block.includes('Connected From:')) continue; // subscription healthy

                        const current = currentPorts.find((p) => p.name === name);
                        const index = current ? current.index : output._index;
                        if (index == null) continue;
                        console.warn(`[WORKER] Output lost ALSA subscription: ${name} — reopening`);
                        try {
                            output.closePort();
                            output.openPort(index, 'midirouter-out');
                            output._index = index;
                            console.log(`[WORKER] Output reopened: ${name} (index: ${index})`);
                        } catch (error) {
                            console.error(`[WORKER] Failed to reopen output ${name}:`, error.message);
                        }
                    }

                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        }).finally(() => { this._aconnectProbeInFlight = null; });

        this._aconnectProbeInFlight = probe;
        return probe;
    }

    async _checkHotplug() {
        try {
            // Re-use persistent enumeration objects (do NOT create new ALSA clients every tick)
            if (!this._enumIn) this._enumIn = new midi.Input();
            if (!this._enumOut) this._enumOut = new midi.Output();

            const currentInputPorts = new Map();   // name -> index
            const currentOutputPorts = new Map();  // name -> index

            try {
                for (const p of this._filterPorts(this._enumIn, 'in')) {
                    if (!currentInputPorts.has(p.name)) currentInputPorts.set(p.name, p.index);
                }
            } catch(e) {}

            try {
                for (const p of this._filterPorts(this._enumOut, 'out')) {
                    if (!currentOutputPorts.has(p.name)) currentOutputPorts.set(p.name, p.index);
                }
            } catch(e) {}

            const addedInputs = [];
            const removedInputs = [];
            const movedInputs = [];   // name whose ALSA index changed (name unchanged)
            const addedOutputs = [];
            const removedOutputs = [];
            const movedOutputs = [];  // name whose ALSA index changed (name unchanged)

            for (const [name, index] of currentInputPorts) {
                if (!this._lastInputPorts.has(name)) addedInputs.push(name);
                else if (this._lastInputPorts.get(name) !== index) movedInputs.push(name);
            }
            for (const name of this._lastInputPorts.keys()) {
                if (!currentInputPorts.has(name)) removedInputs.push(name);
            }
            for (const [name, index] of currentOutputPorts) {
                if (!this._lastOutputPorts.has(name)) addedOutputs.push(name);
                else if (this._lastOutputPorts.get(name) !== index) movedOutputs.push(name);
            }
            for (const name of this._lastOutputPorts.keys()) {
                if (!currentOutputPorts.has(name)) removedOutputs.push(name);
            }

            const changed = addedInputs.length || removedInputs.length
                || addedOutputs.length || removedOutputs.length
                || movedInputs.length || movedOutputs.length;

            // If anything changed, re-enumerate ports. Snapshots are only
            // committed AFTER a successful re-enumeration so a failed attempt
            // leaves the previous state in place and the next poll retries.
            if (changed) {
                console.log(`[WORKER] HOT-PLUG: changes detected. +in:${addedInputs.length} -in:${removedInputs.length} ~in:${movedInputs.length} +out:${addedOutputs.length} -out:${removedOutputs.length} ~out:${movedOutputs.length}`);
                for (const name of addedInputs) {
                    console.log(`[WORKER] HOT-PLUG: New input: ${name}`);
                    parentPort?.postMessage({ type: 'hotplug-detected', deviceName: name, action: 'added', direction: 'input' });
                }
                for (const name of removedInputs) {
                    console.log(`[WORKER] HOT-PLUG: Input removed: ${name}`);
                    parentPort?.postMessage({ type: 'hotplug-detected', deviceName: name, action: 'removed', direction: 'input' });
                }
                for (const name of movedInputs) {
                    console.log(`[WORKER] HOT-PLUG: Input index changed: ${name} (${this._lastInputPorts.get(name)} -> ${currentInputPorts.get(name)})`);
                }
                for (const name of addedOutputs) {
                    console.log(`[WORKER] HOT-PLUG: New output: ${name}`);
                    parentPort?.postMessage({ type: 'hotplug-detected', deviceName: name, action: 'added', direction: 'output' });
                }
                for (const name of removedOutputs) {
                    console.log(`[WORKER] HOT-PLUG: Output removed: ${name}`);
                    parentPort?.postMessage({ type: 'hotplug-detected', deviceName: name, action: 'removed', direction: 'output' });
                }
                for (const name of movedOutputs) {
                    console.log(`[WORKER] HOT-PLUG: Output index changed: ${name} (${this._lastOutputPorts.get(name)} -> ${currentOutputPorts.get(name)})`);
                }

                // FULL re-enumeration to open/close actual RtMidi ports.
                if (this._enumeratePorts()) {
                    this._lastInputNames = new Set(currentInputPorts.keys());
                    this._lastOutputNames = new Set(currentOutputPorts.keys());
                    this._lastInputPorts = currentInputPorts;
                    this._lastOutputPorts = currentOutputPorts;
                    if (this._autoRouteOnHotplug) {
                        this._rebuildMappings();
                    }
                    return true; // success
                }
                console.error('[WORKER] HOT-PLUG re-enumeration failed; snapshots unchanged, will retry');
                return false;
            } else {
                this._lastInputNames = new Set(currentInputPorts.keys());
                this._lastOutputNames = new Set(currentOutputPorts.keys());
                this._lastInputPorts = currentInputPorts;
                this._lastOutputPorts = currentOutputPorts;
                return true; // no changes = healthy
            }
        } catch (e) {
            console.error('[WORKER] Hot-plug check failed:', e.message);
            return false;
        }
    }
    
    _rebuildMappings() {
        // Rebuild mappings when devices change
        if (this._config && this._config.mappings) {
            this._mappings.clear();
            for (const [name, mapping] of Object.entries(this._config.mappings)) {
                this._buildMapping(name, mapping);
            }
            console.log('[WORKER] Mappings rebuilt due to hot-plug');
        }
    }
    
    _loadConfig() {
        const configPath = path.join(__dirname, 'config.json');
        try {
            if (fs.existsSync(configPath)) {
                const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
                this._config = config;
                this._ignoreDevices = config.ignore || this._ignoreDevices;
                console.log('[WORKER] Config loaded:', configPath);
                
                // Populate PortIndex from config
                if (config.devices) {
                    for (const [nickname, device] of Object.entries(config.devices)) {
                        portIndex.put(nickname, new PortRecord(device.name, device.port, nickname));
                    }
                }
                
                // Build mappings from config
                if (config.mappings) {
                    const mappingNames = Object.keys(config.mappings);
                    console.log(`[WORKER] Loading ${mappingNames.length} mappings: ${mappingNames.join(', ')}`);
                    for (const [name, mapping] of Object.entries(config.mappings)) {
                        this._buildMapping(name, mapping);
                    }
                }
            } else {
                console.log('[WORKER] No config.json found, using defaults');
            }
        } catch (e) {
            console.error('[WORKER] Config load failed:', e.message);
        }
    }
    
    _buildMapping(name, mapping) {
        const inputs = [];
        const outputs = [];
        const filters = [];
        
        // Helper: extract port name from string or object
        const extractName = (item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') return item.name;
            return null;
        };
        
        // Helper: find port record by name (exact match or partial match on device prefix)
        const findPortByName = (portName, portMap) => {
            // Try exact match first
            if (portMap.has(portName)) {
                return [{ name: portName }];
            }
            // Try partial match: "Craft Synth 2.0" matches "Craft Synth 2.0:Craft Synth 2.0 MIDI 1 20:0"
            const prefix = portName.split(':')[0].trim();
            for (const [key] of portMap) {
                if (key.startsWith(prefix + ':') || key === prefix) {
                    return [{ name: key }];
                }
            }
            // Try nickname lookup from portIndex
            const records = portIndex.find(portName);
            if (records.length > 0) {
                return records.map(r => ({ name: r.name }));
            }
            // Fallback: try matching by device name (first part before colon)
            const deviceName = portName.split(':')[0].trim();
            for (const [key] of portMap) {
                if (key.includes(deviceName)) {
                    return [{ name: key }];
                }
            }
            return [];
        };
        
        // Inputs
        if (mapping.inputs && mapping.inputs.length > 0) {
            for (const inputItem of mapping.inputs) {
                const inputName = extractName(inputItem);
                if (inputName) {
                    const records = findPortByName(inputName, this.inputs);
                    inputs.push(...records);
                    // Store channel filter if present
                    if (inputItem && inputItem.channels !== null && inputItem.channels !== undefined) {
                        filters.push(new ChannelFilter(inputItem.channels));
                    }
                }
            }
        }
        
        // Outputs
        if (mapping.outputs && mapping.outputs.length > 0) {
            for (const outputItem of mapping.outputs) {
                const outputName = extractName(outputItem);
                if (outputName) {
                    const records = findPortByName(outputName, this.outputs);
                    outputs.push(...records);
                }
            }
        }
        
        // Filters
        if (mapping.filters) {
            if (mapping.filters.channels) {
                filters.push(new ChannelFilter(mapping.filters.channels));
            }
            if (mapping.filters.velocity) {
                filters.push(new VelocityFilter(mapping.filters.velocity));
            }
        }
        
        this._mappings.set(name, { inputs, outputs, filters });
        console.log(`[WORKER] Mapping built: ${name} (inputs: ${inputs.length}, outputs: ${outputs.length}, filters: ${filters.length})`);
    }

    // ---- DAW: play/stop a clip in loop ----
    _startTrackPlayback(trackIdx, slot, now = performance.now(), { immediate = false, resumeBeat = null } = {}) {
        this._stopTrackPlayback(trackIdx);
        const clip = this.daw.tracks[trackIdx].clips[slot];
        if (!clip || clip.notes.length === 0) return;
        this._selectSongPattern(trackIdx, slot);
        this.daw.tracks[trackIdx].sceneSilent = false;
        this._muteOnDevice(this.daw.tracks[trackIdx], trackIdx, false);

        // The song's next clip was scheduled a little before the boundary: it only has to be taken over now.
        const ready = this._preparedNext?.get(trackIdx);
        this._preparedNext?.delete(trackIdx);
        if (ready && ready.slot === slot && !this._externalClockActive && this._preparedFits(ready, clip)) {
            this._ledGlow.set(trackIdx, { slot, state: 'playing' });
            this._refreshPadLeds(trackIdx, slot);
            this._trackPlayTimers.set(trackIdx, ready);
            this._queueSongStep(trackIdx, ready);
            this._armLivePasses(trackIdx, ready);
            return;
        }
        if (ready) this._dropPrepared(ready);

        const msPerBeat = this.daw._secondsPerBeat() * 1000;
        // Each clip loops on ITS OWN length (a whole number of bars), but stays
        // phase-synchronized with the shared transport cycle (tempo + tick grid).
        const loopBeats = Math.max(0.25, Number(clip.length) || this.daw.loopLenBeats);
        const loopMs = loopBeats * msPerBeat;
        const playback = { slot, interval: null, timeouts: new Set(), active: new Map() };
        playback.noteOnTimers = new Set();   // pending note-ons: re-timed when the tempo changes
        const schedule = (fn, delay, isNoteOn = false) => {
            const timer = setTimeout(() => {
                playback.timeouts.delete(timer);
                playback.noteOnTimers.delete(timer);
                fn();
            }, Math.max(0, delay));
            playback.timeouts.add(timer);
            if (isNoteOn) playback.noteOnTimers.add(timer);
        };

        this._ledGlow.set(trackIdx, { slot, state: 'playing' });
        this._refreshPadLeds(trackIdx, slot);

        if (this._externalClockActive) {
            playback.externalClock = true;
            playback.loopTicks = Math.max(6, Math.round(loopBeats * 24));
            const currentTick = this._externalMidiClock.tickCount;
            // Immediate start (take just recorded) or next cycle start (manual launch).
            const cycleTicks = Math.max(24, Math.round(this.daw.loopLenBeats * 24));
            const sinceOrigin = currentTick - this.daw._externalCycleOriginTick;
            const untilCycle = immediate ? 0 : ((-sinceOrigin % cycleTicks) + cycleTicks) % cycleTicks;
            playback.startTick = immediate
                ? currentTick + Math.round((now - performance.now()) / msPerBeat * 24)
                : currentTick + untilCycle;
            const offsetTicks = Math.round((this.audioOffsetMs || 0) / msPerBeat * 24);
            playback.noteEvents = clip.notes.filter(note => note.start < playback.loopTicks / 24).map(note => ({
                ...note,
                startTick: ((Math.round(note.start * 24) % playback.loopTicks) + playback.loopTicks) % playback.loopTicks,
                durationTicks: cutAtLoopEnd(note, playback.loopTicks),
                // Clamp only the first occurrence: a finished take cannot send
                // its opening note into the past. Later passes keep the shift.
                nextOnTick: Math.max(currentTick, playback.startTick
                    + ((Math.round(note.start * 24) % playback.loopTicks) + playback.loopTicks) % playback.loopTicks
                    + offsetTicks),
            }));
            const bridged = loopBridgedNotes(clip.notes, loopBeats);
            clip.notes.forEach((note, index) => { if (bridged.has(note)) playback.noteEvents[index].bridged = true; });
            playback.pendingNoteOffs = new Map();
            this._trackPlayTimers.set(trackIdx, playback);
            this._queueSongStep(trackIdx, playback);
            this._tickExternalClipPlayback(currentTick);
            return;
        }

        // Legato launch: a filled clip launched mid-bar waits for the nearest
        // upcoming transport cycle start, then plays every event from its own beat 0.
        // Immediate start (take just recorded) or next cycle start (manual launch).
        const barDelay = immediate ? 0 : this.daw.msUntilPhase(0, now);
        // After a pause the clip goes on from the beat it stopped at: `now` is wall time then.
        playback.originMs = resumeBeat != null ? this.daw._pressTime(now) - resumeBeat * msPerBeat : now + barDelay;   // time of beat 0 of this loop
        playback.audioOffsetMs = this.audioOffsetMs || 0;
        playback.loopBeats = loopBeats;
        playback.msPerBeat = msPerBeat;

        playback.schedule = schedule;
        this._scheduleClipNotes(playback, clip, trackIdx, resumeBeat != null ? performance.now() : null);

        this._trackPlayTimers.set(trackIdx, playback);
        this._queueSongStep(trackIdx, playback);
        this._armLivePasses(trackIdx, playback);
    }

    // ---- Seamless clip switches: the next clip of a song is scheduled shortly BEFORE the boundary ----

    _preparedFits(playback, clip) {
        return playback.msPerBeat === this.daw._secondsPerBeat() * 1000 && playback.audioOffsetMs === (this.audioOffsetMs || 0)
            && playback.sig === clipSignature(clip) && playback.loopBeats === Math.max(0.25, Number(clip.length) || this.daw.loopLenBeats);
    }

    _dropPrepared(playback) {
        if (!playback) return;
        for (const timer of playback.timeouts) clearTimeout(timer);
        playback.timeouts.clear();
        // A note it already started has lost its note-off with the timers: end it.
        for (const key of new Set([...(playback.active?.keys() ?? []), ...(playback.held || [])])) {
            const [channel, note] = key.split(':').map(Number);
            this._sendToSynthOutputs(noteOff(channel - 1, note));
        }
        playback.active?.clear();
        playback.held?.clear();
    }

    // Builds the playback of clip `slot` that begins at the boundary `stopAtMs` of the playing clip: every note is
    // scheduled now, so at the boundary nothing is left to compute.
    _prepareNext(trackIdx, playback) {
        playback.prepareTimer = null;
        const next = playback.nextClip;
        if (!next || this._trackPlayTimers.get(trackIdx) !== playback || playback.stopAtMs == null || playback.externalClock) return;
        const clip = this.daw.tracks[trackIdx]?.clips[next.slot];
        if (!clip || clip.notes.length === 0) return;
        const msPerBeat = this.daw._secondsPerBeat() * 1000;
        const loopBeats = Math.max(0.25, Number(clip.length) || this.daw.loopLenBeats);
        const fresh = { slot: next.slot, interval: null, timeouts: new Set(), active: new Map(), noteOnTimers: new Set() };
        fresh.schedule = (fn, delay, isNoteOn = false) => {
            const timer = setTimeout(() => {
                fresh.timeouts.delete(timer);
                fresh.noteOnTimers.delete(timer);
                fn();
            }, Math.max(0, delay));
            fresh.timeouts.add(timer);
            if (isNoteOn) fresh.noteOnTimers.add(timer);
        };
        fresh.originMs = this.daw._pressTime(playback.stopAtMs);   // the same origin a boundary switch would get
        fresh.audioOffsetMs = this.audioOffsetMs || 0;
        fresh.loopBeats = loopBeats;
        fresh.msPerBeat = msPerBeat;
        fresh.sig = clipSignature(clip);
        this._scheduleClipNotes(fresh, clip, trackIdx);
        this._dropPrepared(playback.prepared);
        playback.prepared = fresh;
    }

    // Schedule every note of the clip against the playback's origin and tempo. `from` is a time
    // (performance.now()) and the first pass of each note is the first one at or after it; a fresh
    // launch passes null and starts every note at its first occurrence.
    _scheduleClipNotes(playback, clip, trackIdx, from = null) {
        const { originMs, loopBeats, msPerBeat, schedule } = playback;
        const audioOffset = playback.audioOffsetMs || 0;
        const loopMs = loopBeats * msPerBeat;
        const bridged = loopBridgedNotes(clip.notes, loopBeats);
        for (const note of clip.notes) {
            if (note.start >= loopBeats) continue;   // past the end of a clip made shorter: kept, not played
            // Each event is stored relative to the clip's own beat 0, repeats every clip.length.
            const eventOffset = ((note.start % loopBeats) + loopBeats) % loopBeats;
            const channel = Math.max(1, note.channel || 1);
            const key = `${channel}:${note.note}`;
            const first = originMs + eventOffset * msPerBeat + audioOffset;   // note-on of pass 0 (earlier by the audio offset)
            const pass = from == null ? 0 : Math.max(0, Math.ceil((from - first) / loopMs));
            let nextAt = first + pass * loopMs;
            const fire = () => {
                if (playback.stopAtMs != null && nextAt >= playback.stopAtMs) return;
                // This pass leaves the note out, or the instrument plays the track itself (no note-on and no note-off from here:
                // an off could end the instrument's own note of the same pitch). The clip runs on for its progress.
                if (this._instrumentPlays(trackIdx) || (!bridged.has(note) && skipByChance(note))) {
                    nextAt += loopMs;
                    schedule(fire, nextAt - performance.now(), true);
                    return;
                }
                // The same note still sounds (it ends right here, its off is not sent yet, or it runs over the loop end):
                // end it first. A synth that gives every note-on a voice of its own would keep the first one ringing.
                if (playback.active.has(key) || playback.held?.has(key)) this._sendToSynthOutputs(noteOff(channel - 1, note.note));
                this._sendToSynthOutputs(noteOn(channel - 1, note.note, note.velocity > 0 ? note.velocity : 80));
                if (bridged.has(note)) {
                    // Its note-off would land on the next pass's note-on of the same note: leave it out.
                    (playback.held ??= new Set()).add(key);   // still sounding: a stop must release it
                    nextAt += loopMs;
                    schedule(fire, nextAt - performance.now(), true);
                    return;
                }
                playback.active.set(key, (playback.active.get(key) || 0) + 1);
                // A note that ends where the same note starts again: timers of the same millisecond fire in any order.
                // An off that comes after the next on was already sent before it (above): only the newest on of a key may end it.
                const generations = playback.generations ??= new Map();
                const generation = (generations.get(key) || 0) + 1;
                generations.set(key, generation);
                schedule(() => {
                    if (generations.get(key) === generation) this._sendToSynthOutputs(noteOff(channel - 1, note.note));
                    const count = playback.active.get(key) || 0;
                    if (count <= 1) playback.active.delete(key);
                    else playback.active.set(key, count - 1);
                }, Math.min(note.dur || 0.25, loopBeats - eventOffset) * playback.msPerBeat, false);   // the clip's end cuts a longer note

                // Schedule against the ideal absolute cycle boundary, avoiding
                // cumulative drift from repeatedly adding timer callback latency.
                nextAt += loopMs;
                schedule(fire, nextAt - performance.now(), true);
            };
            schedule(fire, nextAt - performance.now(), true);
        }
    }

    // The clip's notes were edited while it plays: re-schedule its pending note-ons from the beat it is at,
    // so it neither stops nor jumps. Sounding notes finish on their own note-offs. Returns false when the
    // clip needs a full restart instead (external clock, nothing left to play, or not playing).
    _refreshPlayingClip(trackIdx, slot, now = performance.now()) {
        const playback = this._trackPlayTimers?.get(trackIdx);
        const clip = this.daw.tracks[trackIdx]?.clips[slot];
        if (!playback || playback.slot !== slot || playback.externalClock || playback.originMs == null || !clip || clip.notes.length === 0) return false;
        for (const timer of playback.noteOnTimers || []) {
            clearTimeout(timer);
            playback.timeouts.delete(timer);
        }
        playback.noteOnTimers?.clear();
        playback.loopBeats = Math.max(0.25, Number(clip.length) || this.daw.loopLenBeats);
        this._scheduleClipNotes(playback, clip, trackIdx, now);
        return true;
    }

    // A tempo change applies to the clips that are playing right now: each keeps its beat position
    // and carries on at the new speed, instead of waiting for the next cycle start.
    _retempoPlayingClips(now = performance.now()) {
        if (!this.daw.playing || this._externalClockActive) return;
        const msPerBeat = this.daw._secondsPerBeat() * 1000;
        for (const [trackIdx, playback] of this._trackPlayTimers || []) {
            if (playback.externalClock || playback.originMs == null || !(playback.msPerBeat > 0)) continue;
            if (Math.abs(playback.msPerBeat - msPerBeat) < 1e-6) continue;
            const clip = playback.rest ? { notes: [] } : this.daw.tracks[trackIdx]?.clips[playback.slot];
            if (!clip) continue;
            // Beat position of the clip right now (negative while a queued launch has not started).
            const beat = (now - playback.originMs) / playback.msPerBeat;
            for (const timer of playback.noteOnTimers || []) {
                clearTimeout(timer);
                playback.timeouts.delete(timer);
            }
            playback.noteOnTimers?.clear();
            if (playback.stopAtMs != null) {
                playback.stopAtMs = now + (playback.stopAtMs - now) / playback.msPerBeat * msPerBeat;
                clearTimeout(playback.stopTimer);
                playback.stopTimer = setTimeout(() => this._finishClipStop(trackIdx, playback), Math.max(0, playback.stopAtMs - now));
            }
            playback.originMs = now - beat * msPerBeat;
            playback.msPerBeat = msPerBeat;
            this._scheduleClipNotes(playback, clip, trackIdx, now);
        }
        this._retempoScenes(now);
    }

    // Overdub: the existing layers keep looping while the new take is recorded.
    // Starts the clip (from the next cycle start) when it was not already playing.
    _startOverdubPlayback(trackIdx, slot, now) {
        const clip = this.daw.tracks[trackIdx]?.clips[slot];
        if (!clip || clip.notes.length === 0) return;
        this.daw.clipState[trackIdx] = slot;
        const delayMs = this.daw.playing ? this.daw.msUntilPhase(0, now) : 0;
        if (delayMs > 5) this._schedulePendingStart(trackIdx, slot, now + delayMs, delayMs);
        else this._startTrackPlayback(trackIdx, slot, now, { immediate: true });
    }

    // Overdub: a note finished while the clip is looping. Add it to the live playback
    // so it sounds from the next loop pass onward; the other layers keep playing.
    _scheduleOverdubNote(trackIdx, slot, note) {
        const playback = this._trackPlayTimers.get(trackIdx);
        if (!playback || this.daw.clipState[trackIdx] !== slot) return;
        if (playback.externalClock) {
            const loopTicks = playback.loopTicks;
            playback.noteEvents.push({
                ...note,
                startTick: ((Math.round(note.start * 24) % loopTicks) + loopTicks) % loopTicks,
                durationTicks: cutAtLoopEnd(note, loopTicks),
            });
            return;
        }
        if (playback.originMs == null) return;
        // Same scheduling as the clip's own notes, so a later tempo change re-times it with them.
        this._scheduleClipNotes(playback, { notes: [note] }, trackIdx, performance.now() + 1);
    }

    // A clip launched mid-bar waits for the next cycle start. The wait is kept
    // in its own map so that stop/reset can cancel it (otherwise the clip would
    // start after the transport was already stopped).
    _schedulePendingStart(trackIdx, slot, startAt, delayMs) {
        this._cancelPendingStart(trackIdx);
        if (!this._pendingClipStarts) this._pendingClipStarts = new Map();
        const timer = setTimeout(() => {
            this._pendingClipStarts.delete(trackIdx);
            // Start at the boundary we waited for, not at the (possibly late) timer
            // time, so a few ms of timer lateness is not read as a missed cycle.
            this._startTrackPlayback(trackIdx, slot, startAt, { immediate: true });
        }, Math.max(0, delayMs + Math.min(0, this.audioOffsetMs || 0)));
        this._pendingClipStarts.set(trackIdx, timer);
    }

    _cancelPendingStart(trackIdx) {
        const timer = this._pendingClipStarts?.get(trackIdx);
        if (timer) {
            clearTimeout(timer);
            this._pendingClipStarts.delete(trackIdx);
        }
    }

    // Stops every clip that is playing or waiting to start.
    _stopAllClipPlayback() {
        for (const timer of this._liveRestTimers?.values() ?? []) clearTimeout(timer);
        this._liveRestTimers?.clear();
        const tracks = new Set([...this._trackPlayTimers.keys(), ...(this._pendingClipStarts?.keys() ?? [])]);
        for (const trackIdx of tracks) this._stopTrackPlayback(trackIdx);
    }

    _finishClipStop(trackIdx, playback) {
        if (this._trackPlayTimers.get(trackIdx) !== playback) return;
        this.daw.clipState[trackIdx] = -1;
        const next = playback.nextClip;
        const song = this.daw.tracks?.[trackIdx]?.song;
        if (next?.song && song?.mode === 'play') song.pos = next.songPos;
        if (playback.prepared && next) (this._preparedNext ??= new Map()).set(trackIdx, playback.prepared);
        else this._dropPrepared(playback.prepared);
        playback.prepared = null;
        this._stopTrackPlayback(trackIdx);
        if (next?.slot === SONG_REST) {
            this._startRest(trackIdx, playback.stopAtMs != null ? this.daw._pressTime(playback.stopAtMs) : null, next.songPos);
            this._refreshPadLeds();
            this._broadcastStateLater();
            return;
        }
        if (next) {
            this._triggerPad(trackIdx, next.slot, playback.stopAtMs ?? performance.now(), { boundarySwitch: true });
            return;
        }
        // A clip stopped while its track's song is recorded live: from here on each bar of silence is a pause in it.
        if (this._liveSong(trackIdx)) this._startLiveRests(trackIdx, playback.stopAtMs ?? performance.now());
        this._refreshPadLeds();
        this._broadcastStateLater();
    }

    // ---- Song: a track plays the clips of its order one after another, round and round ----

    // The clip that plays is followed by the next step: queue the switch at the end of the clip. A
    // one-clip song just keeps looping; steps whose clip has been emptied are skipped.
    _queueSongStep(trackIdx, playback) {
        const song = this.daw.tracks?.[trackIdx]?.song;
        if (!song || song.mode !== 'play' || song.steps.length < 2 || song.steps[song.pos] !== playback.slot) return;
        const clips = this.daw.tracks[trackIdx].clips;
        if (!song.steps.some(step => clips[step]?.notes.length > 0)) return;   // pauses alone: nothing to go on to
        for (let offset = 1; offset <= song.steps.length; offset++) {
            const pos = (song.pos + offset) % song.steps.length;
            if (song.steps[pos] === SONG_REST || clips[song.steps[pos]]?.notes.length > 0) {
                playback.nextClip = { slot: song.steps[pos], song: true, songPos: pos };
                this._queueClipStop(trackIdx, performance.now());
                return;
            }
        }
    }

    // A pause of a song (step SONG_REST): the track plays nothing for one bar from `originMs` (on the beat grid; null: now),
    // then the song goes on (_queueSongStep, as after a clip). The playback has no notes; clipState shows no clip.
    _startRest(trackIdx, originMs, songPos, { resumeBeat = null } = {}) {
        const song = this.daw.tracks[trackIdx]?.song;
        if (!song) return;
        this._stopTrackPlayback(trackIdx);
        this._ledGlow.delete(trackIdx);
        song.pos = songPos;
        this.daw.clipState[trackIdx] = SONG_REST;
        const beats = Math.max(1, this.daw._metronomeBeatsPerMeasure || 4);
        const playback = { slot: SONG_REST, rest: true, interval: null, timeouts: new Set(), active: new Map(), noteOnTimers: new Set() };
        if (this._externalClockActive) {
            Object.assign(playback, { externalClock: true, loopTicks: beats * 24, startTick: this._externalMidiClock.tickCount, noteEvents: [], pendingNoteOffs: new Map() });
        } else {
            const msPerBeat = this.daw._secondsPerBeat() * 1000;
            const now = this.daw._pressTime(performance.now());
            playback.originMs = resumeBeat != null ? now - resumeBeat * msPerBeat : (originMs ?? now);
            Object.assign(playback, { audioOffsetMs: this.audioOffsetMs || 0, loopBeats: beats, msPerBeat, schedule: () => {} });
        }
        this._trackPlayTimers.set(trackIdx, playback);
        this._queueSongStep(trackIdx, playback);
    }

    // ---- Live song: a track's song is filled while the transport plays, so what the track plays is written into it ----

    // The song of the track when it is recorded live, else null. (Not with an external clock: its passes are counted in ticks.)
    _liveSong(trackIdx) {
        const song = this.daw.tracks?.[trackIdx]?.song;
        return song?.mode === 'fill' && this.daw.playing && !this.daw.paused && !this._externalClockActive ? song : null;
    }

    _barMs() { return Math.max(1, this.daw._metronomeBeatsPerMeasure || 4) * this.daw._secondsPerBeat() * 1000; }

    // Every pass of the clip that plays adds it to the live song once, as it begins (the first pass too when it is still to come).
    _armLivePasses(trackIdx, playback) {
        if (!this._liveSong(trackIdx) || playback.rest || playback.externalClock || !playback.schedule || playback.originMs == null || playback.livePasses) return;
        playback.livePasses = true;
        const nextPass = after => {
            const loopMs = playback.loopBeats * playback.msPerBeat;
            const first = playback.originMs + (playback.audioOffsetMs || 0);
            return first + Math.max(0, Math.ceil((after - first) / loopMs)) * loopMs;
        };
        const pass = at => () => {
            if (this._trackPlayTimers.get(trackIdx) !== playback) return;
            if (playback.stopAtMs != null && at >= playback.stopAtMs - 1) return;   // the clip ends here: no new pass
            const song = this._liveSong(trackIdx);
            if (!song) { playback.livePasses = false; return; }
            if (song.steps.length < MAX_SONG_STEPS) { song.steps.push(playback.slot); this._broadcastStateLater(); }
            const next = nextPass(at + 1);
            playback.schedule(pass(next), next - performance.now());
        };
        const at = nextPass(performance.now() - 5);   // a pass that began this instant still counts
        playback.schedule(pass(at), at - performance.now());
    }

    // Silence while the song is recorded live: a pause (00) for each bar that begins with nothing playing on the track,
    // from the bar line `fromMs` (wall time) on, until a clip plays again or the recording ends.
    _startLiveRests(trackIdx, fromMs) {
        const timers = this._liveRestTimers ??= new Map();
        clearTimeout(timers.get(trackIdx));
        const tick = at => {
            // Just after the bar line: a clip that starts on it has begun by then, and that bar is no pause.
            timers.set(trackIdx, setTimeout(() => {
                const song = this._liveSong(trackIdx);
                if (!song || this._trackPlayTimers.has(trackIdx) || this._pendingClipStarts?.has(trackIdx) || this.daw.clipState[trackIdx] >= 0) {
                    timers.delete(trackIdx);
                    return;
                }
                if (song.steps.length < MAX_SONG_STEPS) { song.steps.push(SONG_REST); this._broadcastState(); }
                tick(at + this._barMs());
            }, Math.max(0, at - performance.now() + 15)));
        };
        tick(fromMs);
    }

    // The song stops following its order; the clip that plays now keeps looping.
    _leaveSong(trackIdx) {
        const song = this.daw.tracks[trackIdx]?.song;
        if (!song) return;
        song.mode = 'off';
        const playback = this._trackPlayTimers.get(trackIdx);
        if (playback?.rest) { this._stopTrackPlayback(trackIdx); return; }   // a pause has nothing to go on with
        if (playback?.nextClip?.song) this._unqueueClip(playback);
    }

    // The clip that plays goes on: whatever was to follow it, or its stop, is off.
    _unqueueClip(playback) {
        delete playback.nextClip;
        clearTimeout(playback.prepareTimer);
        clearTimeout(playback.patternTimer);
        this._dropPrepared(playback.prepared);
        playback.prepared = null;
        clearTimeout(playback.stopTimer);
        delete playback.stopTimer; delete playback.stopAtMs; delete playback.stopAtTick;
    }

    // ---- Scenes: every track changes to its clip of the scene at the same moment ----

    // Tracks that play a song of their own, or are being recorded, are left alone. While something plays, the moment is the
    // end of the longest clip that is to change (shorter ones end there too), else the next bar; `end` (as _clipEnd): the
    // moment the scene before it ends, in the song of the scenes.
    _launchScene(index, end = null) {
        const scene = this.daw.scenes[index];
        if (!scene || this.daw._countInRunning) return;
        if (!this.daw.playing && !this._externalClockActive) { this._chooseScene(index); this._broadcastState(); return; }
        const now = performance.now(), changes = [], same = [], fixed = end != null;
        this._eachSceneTrack(scene, (track, trackIdx, slot) => {
            const playback = this._trackPlayTimers.get(trackIdx);
            this._cancelPendingStart(trackIdx);
            if (playback) this._unqueueClip(playback);
            track.sceneSilent = slot < 0;
            (!playback || this.daw.clipState[trackIdx] !== slot ? changes : same).push({ track, trackIdx, slot, playback });
        });
        // Launched again while all of it plays: its clips begin together once more.
        const again = !changes.some(({ slot, playback }) => slot >= 0 || playback);
        const playing = (again ? same : changes).filter(change => change.playback);
        if (!fixed && playing.length) end = Math.max(...playing.map(({ playback }) => this._clipEnd(playback, now)));
        // The same clip goes on, unless its pass is cut by the end of the scene: then it begins anew with the scene.
        if (fixed || again) changes.push(...same.filter(({ playback }) => !this._endsAt(playback, end)));
        const ticks = this._externalClockActive ? this._externalMidiClock.tickCount : null, msPerTick = this.daw._secondsPerBeat() * 1000 / 24;
        // The moment as a time; and on the beat grid, as _startTrackPlayback wants it.
        const grid = this.daw._pressTime(now);
        const at = end == null ? this.daw._gridToWall(grid + this.daw.msUntilNextBar(grid)) : ticks != null ? now + Math.max(0, end - ticks) * msPerTick : end;
        const startAt = this.daw._pressTime(at);
        for (const { trackIdx, slot, playback } of changes) {
            if (playback) {
                if (slot >= 0) playback.nextClip = { slot };
                this._queueClipStop(trackIdx, now, end);
            } else {
                this.daw.clipState[trackIdx] = slot;
                if (slot >= 0) this._schedulePendingStart(trackIdx, slot, startAt, startAt - now);
            }
        }
        clearTimeout(this._sceneTimer);
        this._sceneTimer = setTimeout(() => {
            for (const { track, trackIdx, slot, playback } of changes) {
                if (slot >= 0 && !playback) this._selectDevicePattern(trackIdx, this._devicePattern(trackIdx, slot));
                this._muteOnDevice(track, trackIdx, track.sceneSilent);
            }
            Object.assign(this.daw.sceneSong, { pos: index, next: null });
            this._broadcastStateLater();
        }, Math.max(0, at - Math.max(0, this.audioOffsetMs || 0) - PATTERN_LEAD_MS - now));
        this.daw.sceneSong.next = index;
        this._runScene(index, ticks != null ? (end ?? ticks + Math.round((at - now) / msPerTick)) : at);
        this._refreshPadLeds();
        this._broadcastState();
    }

    // The tracks a scene leads, each with its clip (-1: none).
    _eachSceneTrack(scene, act) {
        this.daw.tracks.forEach((track, trackIdx) => {
            if (track.song.mode === 'play' || this.daw.recording?.track === trackIdx) return;
            const slot = scene.clips[trackIdx] ?? -1;
            act(track, trackIdx, track.clips[slot]?.notes.length > 0 ? slot : -1);
        });
    }

    // With the transport stopped the clips of a scene are queued for Play.
    _chooseScene(index) {
        this._endScene();
        this._eachSceneTrack(this.daw.scenes[index], (track, trackIdx, slot) => {
            this._stopTrackPlayback(trackIdx);
            track.sceneSilent = slot < 0;
            this.daw.clipState[trackIdx] = slot;
        });
        this.daw.sceneSong.pos = index;
        this._refreshPadLeds();
    }

    _endsAt(playback, end) {
        const [origin, length, near] = playback.externalClock ? [playback.startTick + Math.round((this.audioOffsetMs || 0) / this.daw._secondsPerBeatMs() * 24), playback.loopTicks, 1]
            : [playback.originMs + (playback.audioOffsetMs || 0), playback.loopBeats * playback.msPerBeat, 8];
        const over = (((end - origin) % length) + length) % length;
        return Math.min(over, length - over) <= near;
    }

    // ---- The song of the scenes: one after another, round and round, each as long as sceneBeats() says ----

    // Scene `index` begins at `start` (a time, or a tick of the external clock). With the song on, the next one is queued a
    // little before this one ends (SCENE_LEAD_MS: time to prepare its notes), but not before this one has begun.
    _runScene(index, start) {
        clearTimeout(this._sceneRun?.timer);
        const before = this._sceneRun;
        const run = this._sceneRun = { index, start, before: before && { ...before, before: null }, beats: this.daw.sceneBeats(this.daw.scenes[index]), ticks: this._externalClockActive, msPerBeat: this.daw._secondsPerBeat() * 1000 };
        if (!this.daw.sceneSong.on || run.ticks) return;   // with an external clock its ticks count (_tickSceneSong)
        const end = start + run.beats * run.msPerBeat;
        run.timer = setTimeout(() => this._nextScene(run, end), Math.max(start + 20, end - SCENE_LEAD_MS) - performance.now());
    }

    _nextScene(run, end) {
        if (this._sceneRun !== run || !this.daw.sceneSong.on || !this.daw.scenes.length) return;
        this._launchScene((run.index + 1) % this.daw.scenes.length, end);
    }

    // What the page shows as next: the scene queued, or the one the song goes on to (it is queued only shortly before).
    _sceneAhead() {
        const { on, next } = this.daw.sceneSong, count = this.daw.scenes.length;
        if (next != null) return next;
        return on && this._sceneRun && count ? (this._sceneRun.index + 1) % count : null;
    }

    // Shown with it: the clips of that scene, on the tracks where another clip plays now, or none.
    _showSceneAhead(state) {
        const index = this._sceneAhead(), queued = this.daw.sceneSong.next != null;
        state.sceneSong = { ...state.sceneSong, next: index };
        if (!this.daw.scenes[index]) return;
        this._eachSceneTrack(this.daw.scenes[index], (_, trackIdx, slot) => {
            const track = state.tracks[trackIdx], playback = this._trackPlayTimers.get(trackIdx);
            if (queued && !playback && this._pendingClipStarts?.has(trackIdx)) track.playing = false;   // begins with the scene
            else if (track.pendingSlot != null || (playback && !playback.rest && playback.slot === slot)) return;
            track.pendingSlot = slot < 0 ? null : slot;
        });
    }

    _tickSceneSong(tick) {
        const run = this._sceneRun;
        if (!run?.ticks || !this.daw.sceneSong.on || tick <= run.start) return;
        const end = run.start + Math.max(1, Math.round(run.beats * 24));
        if (tick >= end - 12) this._nextScene(run, end);
    }

    // The list was changed (moved, doubled, deleted): the scene that plays is followed to its new place.
    _changeScenes(scenes) {
        const daw = this.daw, before = daw.scenes, song = daw.sceneSong;
        daw.setScenes(scenes);
        const key = scene => JSON.stringify(scene?.clips);
        const moved = index => {
            if (!before[index] || key(daw.scenes[index]) === key(before[index])) return index;
            const to = daw.scenes.findIndex(scene => key(scene) === key(before[index]));
            return to >= 0 ? to : Math.min(index, Math.max(0, daw.scenes.length - 1));   // its clips were changed, or it was deleted
        };
        song.pos = moved(song.pos);
        if (song.next != null) song.next = moved(song.next);
        for (const run of [this._sceneRun, this._sceneRun?.before]) if (run) run.index = moved(run.index);
    }

    // The Song button of the scenes. On: goes on from the scene that plays, else begins with the first one. Off: the scene
    // that plays goes on until another one (or a clip) is started by hand.
    _setSceneSong(on) {
        const song = this.daw.sceneSong;
        if (on === song.on || (on && !this.daw.scenes.length)) return;
        clearTimeout(this._sceneRun?.timer);
        if (on) this._holdSongs();
        else this._dropNextScene();
        song.on = on;
        if (!on) this._returnSongs();
        if (on && !this.daw.playing && !this._externalClockActive) { if (!this.daw.paused) this._chooseScene(0); }
        else if (on) {
            const run = this._sceneRun, scene = this.daw.scenes[run?.index];
            let plays = Boolean(scene) && run.ticks === this._externalClockActive;
            if (plays) this._eachSceneTrack(scene, (track, trackIdx, slot) => { if (Math.max(-1, this.daw.clipState[trackIdx]) !== slot) plays = false; });
            if (plays) {
                // It has gone round since: its present round is the one that counts.
                const now = run.ticks ? this._externalMidiClock.tickCount : performance.now(), length = run.beats * (run.ticks ? 24 : run.msPerBeat);
                this._runScene(run.index, run.start + Math.max(0, Math.floor((now + (run.ticks ? 1 : 50) - run.start) / length)) * length);
            } else this._launchScene(0);
        }
        this._broadcastState();
    }

    // While the scenes play their song the tracks have none of their own; those that had one get it back afterwards.
    _holdSongs() {
        this._songsWaiting = null;
        this.daw.tracks.forEach((track, trackIdx) => {
            const mode = track.song.mode;
            if (mode === 'off') return;
            this._leaveSong(trackIdx);
            track.song.held = mode;
        });
    }

    // Together from their first steps, when the scene that plays ends.
    _returnSongs() {
        const start = [];
        this.daw.tracks.forEach((track, trackIdx) => {
            const { song } = track, mode = song.held;
            delete song.held;
            if (!mode || song.mode !== 'off') return;
            if (mode === 'fill') {
                song.mode = 'fill';
                const playback = this._trackPlayTimers.get(trackIdx);
                if (playback) this._armLivePasses(trackIdx, playback);
            } else if (song.steps.length) start.push(trackIdx);
        });
        if (this.daw.paused) { this._songsWaiting = start; for (const trackIdx of start) this.daw.tracks[trackIdx].song.mode = 'play'; }
        else this._startSongs(start);
    }

    _startSongs(tracks) {
        if (!tracks.length) return;
        const running = this.daw.playing || this._externalClockActive, now = performance.now();
        const run = this._sceneRun, clock = this._externalClockActive ? this._externalMidiClock.tickCount : now;
        const playing = tracks.map(trackIdx => this._trackPlayTimers.get(trackIdx)).filter(playback => playback && !playback.rest);
        let end = null;
        if (run && Boolean(run.ticks) === Boolean(this._externalClockActive)) {
            const length = run.beats * (run.ticks ? 24 : run.msPerBeat);
            end = run.start + Math.max(1, Math.floor((clock - run.start) / length) + 1) * length;
        } else if (playing.length) end = Math.max(...playing.map(playback => this._clipEnd(playback, now)));
        const grid = this.daw._pressTime(now);
        const startAt = end == null ? grid + this.daw.msUntilNextBar(grid) : this.daw._pressTime(this._externalClockActive ? now + (end - clock) * this.daw._secondsPerBeat() * 1000 / 24 : end);
        for (const trackIdx of tracks) {
            const track = this.daw.tracks[trackIdx], first = track.song.steps[0], playback = this._trackPlayTimers.get(trackIdx);
            Object.assign(track.song, { mode: 'play', pos: 0 });
            this._cancelPendingStart(trackIdx);
            if (!running) {
                this._stopTrackPlayback(trackIdx);
                track.sceneSilent = false;
                this.daw.clipState[trackIdx] = first;   // waits for Play
            } else if (playback) {
                this._unqueueClip(playback);
                playback.nextClip = { slot: first, song: true, songPos: 0 };
                this._queueClipStop(trackIdx, now, end);
            } else if (first === SONG_REST) this._startRest(trackIdx, startAt, 0);
            else {
                this.daw.clipState[trackIdx] = first;
                this._schedulePendingStart(trackIdx, first, startAt, startAt - now);
            }
        }
        this._refreshPadLeds();
    }

    // The song is switched off while its next scene is queued already: it does not begin, the scene that plays goes on.
    _dropNextScene() {
        const run = this._sceneRun, scene = this.daw.scenes[run?.before?.index];
        if (!scene || !(run.start > (run.ticks ? this._externalMidiClock.tickCount : performance.now() + PATTERN_LEAD_MS))) return;
        clearTimeout(this._sceneTimer);
        this._eachSceneTrack(scene, (track, trackIdx, slot) => {
            const playback = this._trackPlayTimers.get(trackIdx);
            if (playback) this._unqueueClip(playback);
            else if (this._pendingClipStarts?.has(trackIdx)) { this._cancelPendingStart(trackIdx); this.daw.clipState[trackIdx] = -1; }
            track.sceneSilent = slot < 0;
        });
        this._sceneRun = run.before;
        this.daw.sceneSong.next = null;
    }

    // The tempo changed: what is left of the scene takes as many beats as before.
    _retempoScenes(now) {
        const run = this._sceneRun, msPerBeat = this.daw._secondsPerBeat() * 1000;
        if (!run || run.ticks || Math.abs(run.msPerBeat - msPerBeat) < 1e-6) return;
        const start = now + (run.start - now) / run.msPerBeat * msPerBeat;
        if (start > now && this.daw.sceneSong.on) this._launchScene(run.index, start);   // queued already
        else this._runScene(run.index, start);
    }

    _pauseScenes(now) {
        const run = this._sceneRun;
        if (!run || run.ticks) return;
        clearTimeout(run.timer);
        clearTimeout(this._sceneTimer);
        run.beat = (now - run.start) / run.msPerBeat;
        if (run.beat < 0) for (const trackIdx of this._pendingClipStarts?.keys() ?? []) this.daw.clipState[trackIdx] = -1;   // had not begun yet
    }

    _resumeScenes() {
        const run = this._sceneRun;
        if (run?.beat === undefined) return;
        const start = performance.now() - run.beat * this.daw._secondsPerBeat() * 1000;
        if (run.beat < 0) this._launchScene(run.index, start);
        else this._runScene(run.index, start);
    }

    // A track the instrument plays itself is silenced there: the router sends none of its notes that could stop.
    _muteOnDevice(track, trackIdx, on) {
        if (on ? !track.onDevice || track.mutedOnDevice || !this._instrumentPlays(trackIdx) : !track.mutedOnDevice) return;
        const target = on ? this._sequencerHub().instrument([...this.outputs.keys()], track.onDeviceName) : [...this.outputs.keys()].find(port => port === track.mutedOnDevice.target);
        const channel = on ? track.channel : track.mutedOnDevice.channel;
        track.mutedOnDevice = on && target ? { target, channel } : null;
        try { if (target) this._sequencerHub().muteTrack(target, channel, on); } catch (error) { console.error('[SEQUENCER] mute failed:', error.message); }
    }

    // What a scene silenced on an instrument sounds again (Stop, another session).
    _endScene() {
        clearTimeout(this._sceneTimer);
        clearTimeout(this._sceneRun?.timer);
        this._sceneRun = null;
        this._songsWaiting = null;
        this.daw.sceneSong.next = null;
        this.daw.tracks.forEach((track, trackIdx) => { track.sceneSilent = false; this._muteOnDevice(track, trackIdx, false); });
    }

    // The track plays its order from the first step: when that clip already plays the order follows from it,
    // otherwise the first clip is launched (at the next bar, or when the clip that plays now ends).
    _startSong(trackIdx) {
        const song = this.daw.tracks[trackIdx].song;
        song.mode = 'play';
        song.pos = 0;
        const first = song.steps[0];
        const playback = this._trackPlayTimers.get(trackIdx);
        if (first === SONG_REST) {
            // A song that begins with a pause: after the clip that plays now, at the next bar, or with Play.
            if (playback && !playback.rest) {
                playback.nextClip = { slot: SONG_REST, song: true, songPos: 0 };
                this._queueClipStop(trackIdx, performance.now());
            } else if (this.daw.playing) {
                const gridNow = this.daw._pressTime(performance.now());
                this._startRest(trackIdx, gridNow + this.daw.msUntilNextBar(gridNow), 0);
            } else {
                this._stopTrackPlayback(trackIdx);
                this.daw.clipState[trackIdx] = SONG_REST;
            }
            return;
        }
        if (playback && this.daw.clipState[trackIdx] === first) {
            this._selectSongPattern(trackIdx, first);
            this._queueSongStep(trackIdx, playback);
        } else {
            this._triggerPad(trackIdx, first, performance.now(), { fromSong: true });
            const queued = this._trackPlayTimers.get(trackIdx)?.nextClip;
            if (queued?.slot === first) Object.assign(queued, { song: true, songPos: 0 });
        }
    }

    // MCP: the order of a track as a whole (clips with notes only); play starts it.
    _setSong(trackIdx, steps, play) {
        const track = this.daw.tracks[trackIdx];
        if (!track) return;
        this._leaveSong(trackIdx);
        delete track.song.held;
        if (play) this._setSceneSong(false);
        track.song.steps = songSteps(steps, track.clips);
        track.song.pos = 0;
        if (play && track.song.steps.length) this._startSong(trackIdx);
        this._broadcastState();
    }

    // The "Song" button: off (empty order) or play (an order is kept); fill -> play; play -> off.
    // "clear" (the cross after the order) forgets the order.
    _songAction(trackIdx, action) {
        const song = this.daw.tracks[trackIdx]?.song;
        if (!song) return;
        if (action === 'clear') delete song.held;
        else if (action !== 'pause' && this.daw.sceneSong.on) {
            // Either the scenes have a song or the tracks have theirs: this ends the one of the scenes, and the others come back too.
            const had = Boolean(song.held);
            this._setSceneSong(false);
            if (had) return;
        }
        if (action === 'pause') {
            if (this._liveSong(trackIdx)) {
                // Recorded live: the clip that plays stops at its end, then every bar of silence is a pause.
                this._cancelPendingStart(trackIdx);
                const playback = this._trackPlayTimers.get(trackIdx);
                if (playback && !playback.rest) {
                    delete playback.nextClip;
                    clearTimeout(playback.prepareTimer);
                    this._dropPrepared(playback.prepared);
                    playback.prepared = null;
                    this._queueClipStop(trackIdx, performance.now());
                } else if (!this._liveRestTimers?.has(trackIdx)) {
                    const now = performance.now();
                    this.daw.clipState[trackIdx] = -1;
                    this._startLiveRests(trackIdx, now + this.daw.msUntilNextBar(this.daw._pressTime(now)));
                }
            } else if (song.mode === 'fill' && song.steps.length < MAX_SONG_STEPS) {
                // The Pause button while the order is filled by hand: one more bar of silence (pressed again, one more bar).
                song.steps.push(SONG_REST);
            }
        } else if (action === 'clear') {
            this._leaveSong(trackIdx);
            song.steps = [];
            song.pos = 0;
        } else if (song.mode === 'play') {
            this._leaveSong(trackIdx);
        } else if (song.steps.length && !song.steps.some(step => step !== SONG_REST)) {
            song.steps = [];   // only pauses: no song
            song.mode = 'off';
        } else if (song.steps.length) {
            this._startSong(trackIdx);
        } else {
            song.mode = song.mode === 'fill' ? 'off' : 'fill';
            // Filled while the transport plays: the clip that plays now counts from its next pass.
            const playback = this._trackPlayTimers.get(trackIdx);
            if (song.mode === 'fill' && playback) this._armLivePasses(trackIdx, playback);
        }
        this._broadcastState();
    }

    // Where the pass that plays at `now` ends: a time, or a tick of the external clock.
    _clipEnd(playback, now) {
        if (playback.externalClock) {
            const offset = Math.round((this.audioOffsetMs || 0) / this.daw._secondsPerBeatMs() * 24);
            const origin = playback.startTick + offset;
            return origin + Math.max(1, Math.floor((this._externalMidiClock.tickCount - origin) / playback.loopTicks) + 1) * playback.loopTicks;
        }
        const origin = playback.originMs + (playback.audioOffsetMs || 0), length = playback.loopBeats * playback.msPerBeat;
        return origin + Math.max(1, Math.floor((now - origin) / length) + 1) * length;
    }

    // `end` (as _clipEnd): another moment than the end of its own pass.
    _queueClipStop(trackIdx, now, end = null) {
        const playback = this._trackPlayTimers.get(trackIdx);
        if (!playback || playback.stopAtMs != null || playback.stopAtTick != null) return;
        if (playback.externalClock) {
            playback.stopAtTick = end ?? this._clipEnd(playback, now);
        } else {
            playback.stopAtMs = end ?? this._clipEnd(playback, now);
            // 2 ms early when a clip follows: the old notes are released before the new ones sound.
            playback.stopTimer = setTimeout(() => this._finishClipStop(trackIdx, playback), Math.max(0, playback.stopAtMs - performance.now() - (playback.nextClip ? 2 : 0)));
            if (playback.nextClip) playback.prepareTimer = setTimeout(() => this._prepareNext(trackIdx, playback), Math.max(0, playback.stopAtMs - performance.now() - 600));
            if (playback.nextClip) this._queueDevicePattern(trackIdx, playback);
        }
        this._broadcastStateLater();
    }

    // ---- Tracks the instrument plays itself (device-sequencers.js): its patterns follow the DAW's clips ----

    // The pattern (from 0) of the instrument that holds a clip of a track it plays: its clips with notes are patterns 1, 2, ...
    _devicePattern(trackIdx, slot) {
        const track = this.daw.tracks[trackIdx];
        if (!track?.onDevice || !track.clips[slot]?.notes.length) return null;
        const pattern = track.clips.slice(0, slot).filter(clip => clip.notes.length > 0).length;
        return pattern < track.onDevice.length ? pattern : null;
    }

    _selectDevicePattern(trackIdx, pattern) {
        const track = this.daw.tracks[trackIdx];
        const target = this._sequencerHub().instrument([...this.outputs.keys()], track?.onDeviceName);
        if (!target || pattern == null || !track) return;
        try {
            const sent = this._sequencerHub().selectPattern(target, track.channel, pattern, { song: track.song?.mode === 'play' });
            this._deviceSelected ??= new Map();   // track -> the pattern the router chose last, null when a scene of the instrument did
            this._deviceSelected.set(trackIdx, sent ? pattern : null);
            if (sent) console.log(`[SEQUENCER] ${target}: track ${track.channel} -> pattern ${pattern + 1}`);
        } catch (error) { console.error('[SEQUENCER] pattern select failed:', error.message); }
    }

    // The clip of a song begins: the instrument has its pattern already, unless nothing led up to this clip (the song was
    // just switched on, or the passes are counted by an external clock).
    _selectSongPattern(trackIdx, slot) {
        const track = this.daw.tracks[trackIdx];
        if (!track?.onDevice || track.song?.mode !== 'play') return;
        const pattern = this._devicePattern(trackIdx, slot);
        if (pattern != null && this._deviceSelected?.get(trackIdx) !== pattern) this._selectDevicePattern(trackIdx, pattern);
    }

    // The instrument plays its own song and began a scene, which chose the pattern of every track: the tracks with a song
    // of the DAW get theirs back.
    _sceneChanged(target) {
        this.daw.tracks.forEach((track, trackIdx) => {
            if (!track.onDevice || this._sequencerHub().instrument([...this.outputs.keys()], track.onDeviceName) !== target) return;
            const pattern = this._deviceSelected?.get(trackIdx);
            this._deviceSelected?.set(trackIdx, null);
            if (this.daw.playing && track.song?.mode === 'play' && pattern != null) this._selectDevicePattern(trackIdx, pattern);
        });
    }

    // The instrument left its song mode: every track it has follows the DAW again, from the clip that plays now.
    _songModeLeft(target) {
        if (!this.daw.playing) return;   // Play chooses the patterns
        this.daw.tracks.forEach((track, trackIdx) => {
            const slot = this.daw.clipState[trackIdx];
            if (!track.onDevice || !(slot >= 0) || this._sequencerHub().instrument([...this.outputs.keys()], track.onDeviceName) !== target) return;
            this._selectDevicePattern(trackIdx, this._devicePattern(trackIdx, slot));
        });
    }

    // A clip switch on such a track happens at the end of the clip that plays (_queueClipStop): the instrument changes its
    // pattern at the same moment, a little before it (its next step comes with the router's clock, which is not shifted by
    // the audio offset).
    _queueDevicePattern(trackIdx, playback) {
        const pattern = this._devicePattern(trackIdx, playback.nextClip.slot);
        if (pattern == null) return;
        const at = playback.stopAtMs - Math.max(0, this.audioOffsetMs || 0) - PATTERN_LEAD_MS;
        playback.patternTimer = setTimeout(() => this._selectDevicePattern(trackIdx, pattern), Math.max(0, at - performance.now()));
    }

    // Before Play: every such track starts on the pattern of the clip it starts with. Started on an instrument, the
    // instrument plays all its tracks, so a track written into it with no clip chosen follows with its first clip;
    // with the DAW's Play only the clips chosen (queued) start.
    _selectDevicePatternsForStart() {
        if (this._ledBy) this.daw.followDeviceTracks();
        this.daw.tracks.forEach((track, trackIdx) => {
            const slot = this.daw.clipState[trackIdx];
            if (track.onDevice && slot >= 0) this._selectDevicePattern(trackIdx, this._devicePattern(trackIdx, slot));
            if (track.sceneSilent) this._muteOnDevice(track, trackIdx, true);
        });
    }


    _stopTrackPlayback(trackIdx) {
        this._cancelPendingStart(trackIdx);
        const playback = this._trackPlayTimers.get(trackIdx);
        if (playback) {
            clearTimeout(playback.stopTimer);
            clearTimeout(playback.patternTimer);
            clearTimeout(playback.prepareTimer);
            this._dropPrepared(playback.prepared);
            playback.prepared = null;
            clearInterval(playback.interval);
            for (const timer of playback.timeouts) clearTimeout(timer);
            for (const key of new Set([...playback.active.keys(), ...(playback.held || [])])) {
                const [channel, note] = key.split(':').map(Number);
                this._sendToSynthOutputs(noteOff(channel - 1, note));
            }
            this._trackPlayTimers.delete(trackIdx);
        }
        const glow = this._ledGlow.get(trackIdx);
        if (glow) {
            // A pad may stay lit as "idle" (pulsing) if the clip
            // has a recording — the state is computed from the DAW, not hardcoded.
            this._refreshPadLeds(trackIdx, glow.slot);
            this._ledGlow.delete(trackIdx);
        }
    }

    _syncActiveClipsToExternalClock() {
        for (const [trackIdx, slot] of this.daw.clipState.entries()) {
            if (slot >= 0) this._startTrackPlayback(trackIdx, slot);
        }
    }

    _tickExternalClipPlayback(tick) {
        this._tickSceneSong(tick);
        for (const [trackIdx, playback] of this._trackPlayTimers) {
            if (!playback.externalClock) continue;
            if (playback.stopAtTick != null && tick >= playback.stopAtTick) {
                this._finishClipStop(trackIdx, playback);
                continue;
            }

            // Release every pending note-off whose scheduled tick is at or
            // before the current tick (handles skipped / late F8 ticks),
            // releasing each exactly once, while preserving future offs.
            const dueOffs = [];
            for (const [offTick, list] of playback.pendingNoteOffs) {
                if (offTick <= tick) {
                    dueOffs.push(...list);
                    playback.pendingNoteOffs.delete(offTick);
                }
            }
            for (const { key, channel, note } of dueOffs) {
                this._sendToSynthOutputs(noteOff(channel - 1, note));
                const count = playback.active.get(key) || 0;
                if (count <= 1) playback.active.delete(key);
                else playback.active.set(key, count - 1);
            }

            const msPerBeat = this.daw._secondsPerBeat() * 1000;
            const offsetTicks = Math.round((this.audioOffsetMs || 0) / msPerBeat * 24);
            for (const event of playback.noteEvents) {
                // Live overdub notes are added after their first pass. Find the
                // next shifted occurrence without wrapping an early beat-0 to
                // the end of the first loop.
                if (event.nextOnTick == null) {
                    const first = playback.startTick + event.startTick + offsetTicks;
                    event.nextOnTick = first + Math.max(0, Math.ceil((tick - first) / playback.loopTicks)) * playback.loopTicks;
                }
                if (tick < event.nextOnTick) continue;
                const first = playback.startTick + event.startTick + offsetTicks;
                event.nextOnTick = first + (Math.floor((tick - first) / playback.loopTicks) + 1) * playback.loopTicks;
                if (this._instrumentPlays(trackIdx)) continue;   // the instrument plays it: neither on nor off from here
                if (!event.bridged && skipByChance(event)) continue;   // this pass leaves the note out
                const channel = Math.max(1, event.channel || 1);
                const key = `${channel}:${event.note}`;
                // Still sounding (run over the loop end, or a longer note of the same pitch): end it before it starts again.
                if (playback.held?.has(key) || playback.active.has(key)) {
                    this._sendToSynthOutputs(noteOff(channel - 1, event.note));
                    // Its own off, still to come, would end the new one: it was sent now.
                    for (const [offTick, list] of playback.pendingNoteOffs) {
                        const kept = list.filter(off => off.key !== key);
                        if (kept.length) playback.pendingNoteOffs.set(offTick, kept); else playback.pendingNoteOffs.delete(offTick);
                    }
                    playback.active.delete(key);
                }
                this._sendToSynthOutputs(noteOn(channel - 1, event.note, event.velocity > 0 ? event.velocity : 80));
                if (event.bridged) { (playback.held ??= new Set()).add(key); continue; }   // no note-off at the loop end: the next pass retriggers it
                playback.active.set(key, (playback.active.get(key) || 0) + 1);
                const offTick = tick + event.durationTicks;
                const scheduled = playback.pendingNoteOffs.get(offTick) || [];
                scheduled.push({ key, channel, note: event.note });
                playback.pendingNoteOffs.set(offTick, scheduled);
            }
        }
    }

    _activateExternalClock(now) {
        const newlyActive = !this._externalClockActive;
        this._externalClockActive = true;
        this._lastExternalClockAt = now;
        this.daw.setExternalClock(true);
        if (newlyActive) this._syncActiveClipsToExternalClock();
        this._scheduleExternalClockTimeout();
    }

    _scheduleExternalClockTimeout() {
        if (this._externalClockTimeout) clearTimeout(this._externalClockTimeout);
        this._externalClockTimeout = setTimeout(() => {
            this._externalClockTimeout = null;
            const silentFor = performance.now() - this._lastExternalClockAt;
            if (silentFor < 750 || !this._externalClockActive) return;

            console.warn('[MIDI CLOCK] External clock lost; returning to the internal clock');
            this._externalClockActive = false;
            this._externalTransportState = null;
            // Mirror the reset that `_handleExternalTransport` does for a hard
            // stop: hand the instance its own reset so state stays coherent.
            this._externalMidiClock.reset();
            this.daw.setExternalClock(false);
            if (this.daw.playing) this._syncActiveClipsToInternalClock();
        }, 750);
    }

    _syncActiveClipsToInternalClock() {
        for (const [trackIdx, slot] of this.daw.clipState.entries()) {
            if (slot >= 0) this._startTrackPlayback(trackIdx, slot);
        }
    }

    _handleExternalTransport(statusByte, now, sourcePortName = null) {
        // Internal master: only Start / Stop pressed on an instrument with its own sequencer count. The DAW starts and stops
        // with it (and shows its progress), keeping its own clock, which the instrument follows.
        if (this._clockMaster.source.kind === 'internal') {
            this._followInstrumentTransport(statusByte, sourcePortName);
            return;
        }

        // External master — only the selected master port affects sync.
        if (this._clockMaster.masterPortName !== sourcePortName) {
            return; // ignore non-master transport events
        }

        if (statusByte === 0xfa) {
            // A fresh MIDI Start re-syncs the slave clock's phase.
            this._externalMidiClock.reset();
        }
        const wasExternalClockActive = this._externalClockActive;
        this._activateExternalClock(now);
        if (statusByte === 0xfa) {
            this._externalTransportState = true;
            if (this.daw.playing) this.daw.stopTransport();
            this.daw.startTransport();
            this._transportPlaying = true;
            this.daw._playAnchorTime = now;
            this.daw._currentBeat = 0;
            this.daw._externalCycleOriginTick = this._externalMidiClock.tickCount;
            if (wasExternalClockActive) this._syncActiveClipsToExternalClock();
            // Fan out the Start message to all allowed outputs (excl. master).
            this._sendMidiClockOutputs([0xfa]);
            this._broadcastState();
        } else if (statusByte === 0xfb) {
            this._externalTransportState = true;
            if (!this.daw.playing) {
                this.daw.startTransport();
                this._transportPlaying = true;
            }
            if (wasExternalClockActive) this._syncActiveClipsToExternalClock();
            // Fan out the Continue message to all allowed outputs.
            this._sendMidiClockOutputs([0xfb]);
            this._broadcastState();
        } else if (statusByte === 0xfc) {
            this._externalTransportState = false;
            if (this._transportPlaying) this.handleDawControl({ type: 'daw_stop_transport' });
            // Fan out the Stop message to all allowed outputs.
            this._sendMidiClockOutputs([0xfc]);
            this._broadcastState();
        }
    }

    // Keep control-surface feedback outputs out of instrument routing.
    _sendToSynthOutputs(bytes, label = '') {
        let sent = 0;
        for (const [name, midiOut] of this.outputs) {
            if (this.controllerEngine.isExcludedOutput(name)) continue;
            try {
                midiOut.sendMessage(Buffer.from(bytes));
                sent++;
            } catch (e) {
                console.warn(`[WORKER] Failed to send ${label} to ${name}: ${e.message}`);
            }
        }
        return sent;
    }

    _sendMidiClockOutputs(bytes, excludePortName = null) {
        // Use the ClockMaster's computed output set — excludes master port and
        // user-configured explicit exclusions; applies controller policy too.
        const dests = clockOutputsFor(this._clockMaster, (port) => {
            // Separate note-routing policy from clock policy: a port excluded
            // from ordinary MIDI output is still allowed as a clock destination
            // when the profile explicitly marks it via midiClockOutput.
            return this.controllerEngine.isAllowedClockDestination(port.name);
        });

        for (const port of dests) {
            // Safety: never send back to the physical master input.
            if (excludePortName && port.name === excludePortName) continue;
            // The DAW's Play starts no device: they keep the clock and sound what the DAW sends. A session started on a
            // device (_followInstrumentTransport) sends Start to all the others, so they play their own patterns. Stop goes to all.
            if ((bytes[0] === 0xfa || bytes[0] === 0xfb) && (!this._ledBy || port.name.split(':')[0] === this._ledBy)) continue;
            try { port.send(bytes); }
            catch (error) { console.warn(`[WORKER] Failed to send MIDI clock to ${port.name}: ${error.message}`); }
        }
    }

    // Start / Continue / Stop from any connected device starts / stops the whole session: the DAW starts with it, gives
    // the clock to all, sends Start to the other devices (they play their own patterns too) and switches clips; it stays
    // silent on the tracks of the devices that play their own patterns (_instrumentPlays). Pressed while the DAW already
    // plays, that device takes its tracks over from then on.
    _followInstrumentTransport(statusByte, sourcePortName) {
        if (!sourcePortName || !this.outputs) return;
        const device = sourcePortName.split(':')[0];
        if (statusByte === 0xfa || statusByte === 0xfb) {
            (this._transportSenders ??= new Set()).add(device);   // it has a sequencer of its own
            if (this._transportPlaying) { if (!this._ledBy) { this._ledBy = device; this._broadcastState(); } return; }
            this._startedByInstrument = device;
            try { this.handleDawControl({ type: 'daw_start_transport' }); }
            finally { this._startedByInstrument = null; }
        } else if (statusByte === 0xfc) {
            if (this._transportPlaying) this.handleDawControl({ type: 'daw_stop_transport' });
            this._ledBy = null;
        }
    }

    // Whether a connected device plays the DAW track from its own patterns: the session was started on a device, and a
    // device with a sequencer of its own (a known one, or one that sent Start) listens on the track's channel. Exported
    // or not: the DAW leaves the track to it. A session started with the DAW's Play plays every track from the DAW.
    _instrumentPlays(trackIdx) {
        const track = this.daw?.tracks[trackIdx];
        if (!track || !this._ledBy || !this.outputs) return false;
        return this._ownPatternChannels().has(track.channel);
    }

    // The MIDI channels of the connected devices that play patterns of their own.
    _ownPatternChannels() {
        const channels = new Set();
        for (const port of this.outputs.keys()) {
            const map = this._deviceCatalog?.()?.mapFor(port);
            if (!map?.sequencer && !this._transportSenders?.has(port.split(':')[0])) continue;
            for (const channel of this._channelsOf(port, map)) channels.add(channel);
        }
        return channels;
    }

    // The channels a device listens on: track N on channel N for an instrument with fixed tracks, else the channels set
    // for it and its parts (channel 1 when none is set).
    _channelsOf(port, map) {
        const parts = map?.device?.parts;
        if (Array.isArray(parts)) return parts.map((_, i) => i + 1);
        const key = deviceChannelKey(port), all = this._deviceChannels || {};
        const own = Object.entries(all).filter(([k]) => k.startsWith(`${key}#`)).map(([, channel]) => channel);
        return own.length ? own : [all[key] || 1];
    }

    // --- Pad clock: MTC strictly on the controller's DAW port (clock-synced LED) ---
    // While at least one clip is active or a recording is running, the DAW port
    // of the controller (the profile's midiClockOutput section) receives MIDI clock
    // independently of the global MTC switch and the transport state — the pad LED
    // blinking is synced to it (LKM3: ch2 = blink, 1 bar).
    // Not started if the global clocks already tick to these ports
    // (transport + MTC enabled, internal master), to avoid duplicates.
    _padClockNeeded() {
        const active = this.daw.clipState?.some(s => s >= 0) || this.daw.recording != null;
        if (!active) return false;
        // The external master ticks by itself; a missing _clockMaster (test stubs) — no ticking.
        if (this._clockMaster?.source?.kind !== 'internal') return false;
        if (this.daw.playing && this.daw._midiClockEnabled) return false; // global MTC already ticks
        return true;
    }

    _sendPadClockOutputs(bytes) {
        for (const [name, output] of this.outputs) {
            if (!this.controllerEngine.isMidiClockOutput(name)) continue;
            try { output.sendMessage(Buffer.from(bytes)); }
            catch (error) { console.warn(`[DAW] Pad clock → ${name} failed: ${error.message}`); }
        }
    }

    _startPadClock() {
        if (this._padClockTimer) return;
        this._padClockPhase = performance.now();
        this._sendPadClockOutputs([0xfa]); // MIDI Start
        this._padClockTimer = setInterval(() => {
            const tick = (this.daw._secondsPerBeat() * 1000) / 24;
            const now = performance.now();
            const ticks = Math.floor((now - this._padClockPhase) / tick);
            if (ticks <= 0) return;
            this._padClockPhase += ticks * tick;
            if (ticks > 24) { this._padClockPhase = now; return; } // no burst race
            this._sendPadClockOutputs([0xf8]);
        }, Math.max(4, Math.round((this.daw._secondsPerBeat() * 1000) / 24)));
        console.log('[DAW] Pad clock started: MIDI clock → DAW controller port(s)');
    }

    _stopPadClock() {
        if (!this._padClockTimer) return;
        clearInterval(this._padClockTimer);
        this._padClockTimer = null;
        this._sendPadClockOutputs([0xfc]); // MIDI Stop
        console.log('[DAW] Pad clock stopped');
    }

    _syncPadClock() {
        if (this._padClockNeeded()) this._startPadClock();
        else this._stopPadClock();
    }

    _sendFeedback(trackIdx, slot, state) {
        for (const [name, output] of this.outputs) {
            for (const bytes of (this.controllerEngine.feedbackMessagesFor?.(name, trackIdx, slot, state)) || []) {
                try { output.sendMessage(Buffer.from(bytes)); }
                catch (error) { console.warn(`[CONTROLLER] Feedback to ${name} failed: ${error.message}`); }
            }
        }
    }

    // Desired LED state of a pad based on the actual DAW state:
    //   recording — this pad is being recorded right now;
    //   playing   — the LAST activated clip that is playing now (the only one that blinks);
    //   active    — another playing clip (lit continuously);
    //   idle      — inactive but filled (has a take, clip stopped)
    //               — pulsates;
    //   off       — empty clip with no recording.
    
    _padLedStateFor(trackIdx, slot) {
        // Count-in takes priority over recording LED while pending.
        if (this.daw.recording && this.daw.recording.track === trackIdx && this.daw.recording.slot === slot) {
            if (this.daw._countInRunning) return 'count-in';
            return 'recording';
        }
        const playing = this.daw.clipState[trackIdx] === slot;
        const clip = this.daw.tracks[trackIdx]?.clips?.[slot];
        if (playing) {
            const last = this._lastActivated;
            return (last && last.trackIdx === trackIdx && last.slot === slot) ? 'playing' : 'active';
        }
        if (clip && clip.notes.length > 0) return 'idle';
        return 'off';
    }

    // Production count-in completion handler — called via daw._onCountInComplete.
    // Extracted from the constructor closure so test fixtures can invoke it
    // directly (makeWorker wires the callback to this same method).
    _handleCountInComplete() {
        if (this.daw.recording == null) return;  // stale: recording was stopped during count-in
        console.log('[DAW] Count-in complete — starting actual recording');
        // Keep the scheduled grid boundary. Replacing it with callback wall
        // time would discard the manual shift and add timer jitter to the take.
        const now = this.daw.recording.startTime;
        // The first take defines the global cycle: beat 0 of the cycle is the start of
        // the recording (the two-bar count-in is before it). Until a cycle is locked,
        // move the transport anchor here so the take's stop boundary and the cycle use
        // the same clock.
        if (!this.daw._globalCycleLocked && this.daw.playing) {
            this.daw._playAnchorTime = now;
            if (this.daw._externalClock && this._externalMidiClock) {
                this.daw._externalCycleOriginTick = this._externalMidiClock.tickCount;
                this.daw.recording.liveBaseBeat = 0; // recording start = cycle origin
            }
        }
        // Resend the physical LED feedback for this track/slot so the pad
        // transitions from orange (count-in) to red (recording).
        this._refreshPadLeds(this.daw.recording.track, this.daw.recording.slot);
        // Broadcast so the web UI leaves the red-blink "pending" state and
        // shows solid red (or orange for overdub) immediately.
        this._broadcastState();
    }

    // Updates the LED for one pad (trackIdx/slot) or for all pads of the profile.
    // Messages are sent only when the desired state changes, so the controller
    // is not flooded with identical messages. The pad feedback MIDI bytes on all outputs (for state comparison).
    
    _padLedMessagesFor(t, s, state) {
        return [...this.outputs.keys()].flatMap(name =>
            this.controllerEngine.feedbackMessagesFor?.(name, t, s, state) || []);
    }

    _refreshPadLeds(trackIdx, slot) {
        if (!this._padLedSent) this._padLedSent = new Map();
        const targets = (trackIdx != null && slot != null)
            ? [{ trackIdx, slot }]
            : (this.controllerEngine.padMappings?.() || []);
        for (const { trackIdx: t, slot: s } of targets) {
            if (s == null || !this.daw.tracks[t]?.clips?.[s]) continue;
            const key = `${t}:${s}`;
            const state = this._padLedStateFor(t, s);
            const prev = this._padLedSent.get(key);
            if (prev === state) continue;
            this._padLedSent.set(key, state);
            // playing/recorded may have IDENTICAL bytes (same color). Re-sending the same
            // noteOn makes the Launchkey LED flash again (blink) — so skip sending on identical bytes.
            
            if (prev && JSON.stringify(this._padLedMessagesFor(t, s, prev))
                === JSON.stringify(this._padLedMessagesFor(t, s, state))) continue;
            this._sendFeedback(t, s, state);
        }
    }

    _armLed(trackIdx, slot) {
        const prevSlot = this._ledGlow.get(trackIdx)?.slot;
        this._ledGlow.set(trackIdx, { trackIdx, slot, state: 'recording' });
        // A neighbouring pad of the same track (was playing/recorded) is recalculated at once
        // to its actual state — idle pulse for a non-empty clip.
        if (prevSlot != null && prevSlot !== slot) this._refreshPadLeds(trackIdx, prevSlot);
        this._refreshPadLeds(trackIdx, slot);
    }

    _clearStaleRecordingFeedback() {
        for (const [t, glow] of this._ledGlow) {
            if (glow.state !== 'recording') continue;
            if (this.daw.recording?.track === t && this.daw.recording?.slot === glow.slot) continue;
            this._refreshPadLeds(t, glow.slot);
            this._ledGlow.delete(t);
        }
    }

    // A new clip recorded under a loop length set by hand ends by itself when that many bars are full.
    _scheduleAutoRecordingStop() {
        const recording = this.daw.recording;
        if (!recording || !recording.clipWasEmpty || this.daw.masterLoopBars == null) return false;
        const boundaryTime = recording.startTime + this.daw.loopLenBeats * this.daw._secondsPerBeat() * 1000;
        return this._scheduleRecordingStop({ boundaryTime });
    }

    _scheduleRecordingStop({ stopTransport = false, now = performance.now(), boundaryTime: fixedBoundary = null } = {}) {
        const recording = this.daw.recording;
        if (!recording) return false;
        if (this._recordingStopTimer) clearTimeout(this._recordingStopTimer);

        const bar = Math.max(1, this.daw._metronomeBeatsPerMeasure || 4);
        const spb = this.daw._secondsPerBeat();
        // Bar line in beat-grid time; the performer hears it audioOffsetMs later.
        const gridNow = this.daw._pressTime(now);
        let boundaryTime = gridNow + bar * spb * 1000;
        if (fixedBoundary != null) boundaryTime = fixedBoundary;
        else if (this.daw.playing) {
            const currentBeat = Math.max(0, ((gridNow - this.daw._playAnchorTime) / 1000) / spb);
            const nextBar = Math.ceil((currentBeat - 1e-9) / bar) * bar;
            let delayMs = (nextBar - currentBeat) * spb * 1000;
            if (delayMs <= 5) delayMs = 0;
            boundaryTime = gridNow + delayMs;
        }

        this._recordingStopTimer = setTimeout(() => {
            this._recordingStopTimer = null;
            if (this.daw.recording !== recording) return;

            const { track, slot, mode } = recording;
            const clip = this.daw.tracks[track]?.clips[slot];
            const endBeat = this.daw._beatAt(boundaryTime);
            // Overdub: the initial take ends at the bar line and the clip enters the
            // overdub status (keeps looping and records a new layer). A layer ends
            // at the bar line and the clip moves to Play.
            // Post-record Overdub (selected at stop time): the finished take keeps
            // looping and the next press starts a layer.
            const enterOverdub = !stopTransport && this.daw.recordMode === 'overdub' && recording.clipWasEmpty && clip?.notes.length > 0;
            this.daw._stopRecording(endBeat, true);
            this.daw.quantizeClip(track, slot, this.quantizeGrid ?? 0.5);
            // The take was refitted to the scale: a clip that is already playing re-times to its final notes.
            if (this.daw._scaleId) this._refreshPlayingClip(track, slot);

            if (stopTransport) {
                this.daw.stopTransport();
                this._transportPlaying = false;
                this._stopAllClipPlayback();
                this.daw.clipState.fill(-1);
                // Panic: mute everything on all outputs.
                this.sendPanicNoteOff();
            } else if (enterOverdub) {
                this.daw.clipState[track] = slot;
                this._lastActivated = { trackIdx: track, slot };
                this._startTrackPlayback(track, slot, boundaryTime, { immediate: true });
                this.daw.beginOverdubLayer(track, slot, boundaryTime, endBeat);
            } else if (clip?.notes.length) {
                // Play, or the end of an overdub layer: the clip loops from its beat 0.
                this.daw.clipState[track] = slot;
                this._lastActivated = { trackIdx: track, slot };
                if (mode !== 'overdub' || !this._trackPlayTimers.has(track)) {
                    this._startTrackPlayback(track, slot, boundaryTime, { immediate: true });
                }
            } else {
                this.daw.clipState[track] = -1;
                this._stopTrackPlayback(track);
            }

            this._syncPadClock();
            this._clearStaleRecordingFeedback();
            this._refreshPadLeds();
            this._broadcastState();
        }, Math.max(0, this.daw._gridToWall(boundaryTime) - performance.now()));
        return true;
    }

    _triggerPad(trackIdx, slot, now, { countIn = false, boundarySwitch = false, fromSong = false } = {}) {
        // During an active count-in, ignore pad presses (except stop via transport).
        if (this.daw._countInRunning) {
            return { action: 'count-in', track: trackIdx, slot };
        }

        // Song: while the order is being filled a press adds the clip to it; a press by hand while the song
        // plays leaves the song (the order is kept).
        const song = this.daw.tracks?.[trackIdx]?.song;
        if (song && !boundarySwitch && !fromSong) {
            if (song.mode === 'fill' && this._liveSong(trackIdx)) {
                // Recorded live: the clip is launched, switched or stopped as usual; its passes write the song.
                // An empty clip does nothing here (no take is recorded into the song).
                if (!(this.daw.tracks[trackIdx].clips[slot]?.notes.length > 0)) return { action: 'song-step', track: trackIdx, slot };
                clearTimeout(this._liveRestTimers?.get(trackIdx));
                this._liveRestTimers?.delete(trackIdx);
            } else if (song.mode === 'fill') {
                if (this.daw.tracks[trackIdx].clips[slot]?.notes.length > 0 && song.steps.length < MAX_SONG_STEPS) song.steps.push(slot);
                this._broadcastState();
                return { action: 'song-step', track: trackIdx, slot };
            }
            if (song.mode === 'play') this._leaveSong(trackIdx);
        }
        // A repeated press requests a stop at the next bar, keeping any held
        // notes recordable until the musical boundary is reached.
        if (this.daw.recording?.track === trackIdx && this.daw.recording?.slot === slot
            && this.daw.playing) {
            this._scheduleRecordingStop({ now });
            return { action: 'record-stop-pending', track: trackIdx, slot };
        }
        // Requirement 1: capture the "empty project" state BEFORE triggerPad —
        // the first clip in an empty project starts the global cycle from this
        // very moment (the transport starts below).
        const current = this._trackPlayTimers.get(trackIdx);
        if (!boundarySwitch && current && this.daw.clipState[trackIdx] === current.slot &&
            slot !== current.slot && !this.daw.recording && this.daw.tracks[trackIdx]?.clips[slot]) {
            current.nextClip = { slot };
            this._queueClipStop(trackIdx, now);
            this._broadcastState();
            return { action: 'switch-pending', track: trackIdx, slot };
        }
        if (this.daw.recordMode !== 'overdub' && this.daw.clipState[trackIdx] === slot &&
            !this.daw.recording && this._trackPlayTimers.has(trackIdx)) {
            delete current.nextClip;
            this._queueClipStop(trackIdx, now);
            return { action: 'stop-pending', track: trackIdx, slot };
        }
        const wasEmptyProject = this.daw.isEmptyProject();
        const result = this.daw.triggerPad(trackIdx, slot, now, { countIn, immediate: boundarySwitch });
        // Playback and the transport anchor live on the beat grid; the press is
        // a wall-clock time. Convert it once for everything scheduled below.
        const gridNow = this.daw._pressTime(now);
        let visualEvent = null;
        if (['play', 'record-stop', 'record', 'overdub'].includes(result.action)) {
            visualEvent = {
                kind: result.action === 'record' || result.action === 'overdub' ? 'record-start' : 'clip-start',
                trackIdx,
                slot,
                mode: this.daw.recordMode,
            };
        }
        // The pad whose glow/recording is removed must immediately recalculate
        // to its actual state (idle pulse for a non-empty clip, etc.),
        // rather than wait for the general _refreshPadLeds() — otherwise the previous pad stays
        // lit without switching to pulsing.
        const prevTrackIdx = this._ledGlow.get(trackIdx)?.trackIdx;
        this._clearStaleRecordingFeedback();
        if (prevTrackIdx === trackIdx) this._refreshPadLeds(trackIdx, slot);
        if (result.action === 'play' || result.action === 'record-stop') {
            // record-stop: start playback only if the take has notes.
            // If there is time left until the start of the new bar, wait for it so as not to
            // play the tail of the previous cycle (notes from the middle of a bar).
            const hasNotes = this.daw.tracks?.[trackIdx]?.clips?.[slot]?.notes?.length > 0;
            if (result.action === 'record-stop' && !hasNotes) {
                this._stopTrackPlayback(trackIdx);
            } else if (result.action === 'play' && !this.daw.playing && !boundarySwitch && !this._externalClockActive) {
                // Transport stopped (and no external clock running): the clip is only queued; Play starts every queued clip together.
                this._cancelPendingStart(trackIdx);
                this._stopTrackPlayback(trackIdx);
                this._lastActivated = { trackIdx, slot };
            } else {
                // A take that was just recorded plays at once from its own beat 0.
                // A manual launch of a stored clip waits for the next bar line, not the end of the whole loop.
                const immediate = boundarySwitch || result.action === 'record-stop';
                const delayMs = immediate || !this.daw.playing ? 0 : this.daw.msUntilNextBar(gridNow);
                this._lastActivated = { trackIdx, slot };
                if (delayMs > 5) {
                    this._schedulePendingStart(trackIdx, slot, gridNow + delayMs, delayMs);
                } else {
                    this._startTrackPlayback(trackIdx, slot, gridNow, { immediate });
                }
            }
        } else if (result.action === 'stop') {
            // Play mode: the playing clip stops
            this._stopTrackPlayback(trackIdx);
            this.daw.clipState[trackIdx] = -1;
        } else if (result.action === 'record' || result.action === 'overdub') {
            // Overdub keeps the clip looping under the new layer. A plain record clears
            // playback first so _stopTrackPlayback refreshes the old clip as idle (pulse).
            if (!(result.action === 'overdub' && this.daw.clipState[trackIdx] === slot)) {
                this.daw.clipState[trackIdx] = -1;
                this._stopTrackPlayback(trackIdx);
            }
            // Requirement 1: the first clip in an empty project starts the global
            // cycle (transport + MIDI clock) exactly at the press —
            // the recording is already anchored to beat 0 of this cycle.
            if (!this.daw.playing && wasEmptyProject && this.daw.adoptPreRecordCount()) {
                // The pre-record metronome (after Reset) already counted in; it is the
                // count-in, so no second count-in is started.
                this._transportPlaying = true;
            } else if (!this.daw.playing && (countIn || wasEmptyProject)) {
                this.daw.setMetronome(true);
                // Flag count-in BEFORE startTransport so the bar-delayed timer
                // fires inside startTransport (which stops/restarts metronome).
                this.daw.startTransport();
                this._transportPlaying = true;

            } else {
                this.daw.startTransport();
                this._transportPlaying = true;
            }
            // The recording was armed before the transport anchor was set, a few ms
            // later. Shift its start by the same amount so beat 0 of the take lines up
            // with the transport beat grid (otherwise the stop boundary is off by that gap).
            const anchorDrift = this.daw._playAnchorTime - gridNow;
            if (this.daw.recording && anchorDrift > 0) this.daw.recording.startTime += anchorDrift;
            if (result.action === 'record') this._scheduleAutoRecordingStop();
            if (result.action === 'overdub' && this.daw.clipState[trackIdx] !== slot) {
                this._startOverdubPlayback(trackIdx, slot, gridNow);
            }
            this._armLed(trackIdx, slot);
        } else if (result.action === 'invalid') {
            console.warn(`[DAW] Invalid pad target track ${trackIdx}, slot ${slot}`);
        }
        this._syncPadClock();
        if (boundarySwitch) this._broadcastStateLater(); else this._broadcastState();
        if (visualEvent) this._emitVisualEvent(visualEvent);
        return result;
    }

    // Pause: the transport and every playing clip stop where they are (the clips stay chosen, the song keeps its place);
    // Play carries on from the same beat. Not while recording or when an external clock drives the transport.
    _pauseTransport() {
        const daw = this.daw;
        if (!this._transportPlaying || !daw.playing || daw.recording || daw._countInRunning || this._externalClockActive) return;
        const now = performance.now();
        const saved = [];
        for (const [trackIdx, playback] of this._trackPlayTimers) {
            if (playback.externalClock || playback.originMs == null || !(playback.msPerBeat > 0)) continue;
            const beat = (now - playback.originMs - (playback.audioOffsetMs || 0)) / playback.msPerBeat;
            const at = ((beat % playback.loopBeats) + playback.loopBeats) % playback.loopBeats;
            if (playback.rest) { saved.push({ trackIdx, slot: SONG_REST, rest: true, beat: at, songPos: this.daw.tracks[trackIdx]?.song?.pos ?? 0 }); continue; }
            saved.push({ trackIdx, slot: playback.slot, beat: at, progress: at / playback.loopBeats, nextClip: playback.nextClip && !playback.nextClip.song ? playback.nextClip : null });
        }
        this._pausedClips = saved;
        this._pauseScenes(now);
        this._stopAllClipPlayback();
        daw.pauseTransport();
        this._transportPlaying = false;
        this.sendPanicNoteOff();
        this._refreshPadLeds();
        this._syncPadClock();
        this._broadcastState();
    }

    // Play after a pause: each clip goes on from the beat it stopped at (a clip chosen meanwhile starts from its beat 0).
    _resumeClips() {
        const saved = this._pausedClips || [];
        this._pausedClips = null;
        const now = performance.now();
        this._broadcastHeld = true;
        try {
            for (const { trackIdx, slot, beat, nextClip, rest, songPos } of saved) {
                if (this.daw.clipState[trackIdx] !== slot || this._trackPlayTimers.has(trackIdx)) continue;
                if (rest) {
                    if (this.daw.tracks[trackIdx]?.song?.mode === 'play') this._startRest(trackIdx, null, songPos, { resumeBeat: beat });
                    continue;
                }
                this._startTrackPlayback(trackIdx, slot, now, { immediate: true, resumeBeat: beat });
                const playback = this._trackPlayTimers.get(trackIdx);
                if (playback && nextClip) { playback.nextClip = nextClip; this._queueClipStop(trackIdx, now); }
            }
        } finally {
            this._broadcastHeld = false;
            if (this._broadcastDirty) { this._broadcastDirty = false; this._broadcastState(); }
        }
    }

    // Play: every clip queued while the transport was stopped starts now, all from their beat 0 together.
    _startQueuedClips() {
        if (this._ledBy) this.daw.followDeviceTracks();   // see _selectDevicePatternsForStart
        const gridNow = this.daw._pressTime(performance.now());
        this._broadcastHeld = true;
        try {
            this.daw.tracks.forEach((track, trackIdx) => {
                const slot = this.daw.clipState[trackIdx];
                if (slot === SONG_REST && track.song.mode === 'play' && track.song.steps[track.song.pos] === SONG_REST && !this._trackPlayTimers.has(trackIdx)) {
                    this._startRest(trackIdx, gridNow, track.song.pos);   // the song begins with a pause
                    return;
                }
                if (slot < 0 || this._trackPlayTimers.has(trackIdx) || this._pendingClipStarts?.has(trackIdx)) return;
                if (this.daw.recording?.track === trackIdx) return;
                this._startTrackPlayback(trackIdx, slot, gridNow, { immediate: true });
            });
        } finally {
            this._broadcastHeld = false;
            if (this._broadcastDirty) { this._broadcastDirty = false; this._broadcastState(); }
        }
    }

    _emitVisualEvent(event) {
        if (parentPort) parentPort?.postMessage({ type: 'daw_visual_event', event });
    }

    _handleMappedPad(mapping, velocity, now) {
        // Clips toggle on a press. Releasing a pad must not end recording.
        if (mapping && velocity > 0) this._triggerPad(mapping.trackIdx, mapping.slot, now, { countIn: true });
    }

    // ---- External MIDI Clock slave (delegates to ExternalMidiClock) ----
    _handleMidiClock(now, excludePortName = null) {
        // The selected external input port is now the *only* master for clock.
        // Every 0xF8 tick from that source drives the slave clock and is
        // retransmitted to all allowed outputs (excluding the master itself).
        const masterSource = this._clockMaster.source;

        if (masterSource.kind === 'external') {
            // Only the chosen master's ticks are processed — ticks from other
            // input ports are ignored for sync/fanout (handled at the caller).
            if (masterSource.masterPortName !== excludePortName) return;

            // No throttling: ExternalMidiClock needs every tick for correct BPM/phase.
            this._lastExternalClockAt = now;
            this._scheduleExternalClockTimeout();

            if (this._externalTransportState == null) {
                this._externalTransportState = true;
            }
            if (this._externalTransportState !== false && !this._transportPlaying) {
                this.handleDawControl({ type: 'daw_start_transport' });
            }

            // Hand the tick to the shared slave clock — it activates, tracks phase,
            // estimates BPM and calls back into `daw.setTempo`.
            const tempoBefore = this.daw.tempo;
            this._externalMidiClock.tick(now);

            if (this._externalMidiClock.externalClockActive) {
                this._externalClockActive = true;
                // Beats since the cycle origin, counted without wrapping: a take that
                // crosses a loop boundary must keep its timing (see daw.js).
                const beats = (this._externalMidiClock.tickCount - this.daw._externalCycleOriginTick) / 24;
                this.daw._playAnchorTime = now - beats * this.daw._secondsPerBeat() * 1000;
                const loopLen = Math.max(1, this.daw.loopLenBeats);
                this.daw._currentBeat = ((beats % loopLen) + loopLen) % loopLen;
                // Drive the metronome directly from each F8 tick so it stays
                // perfectly locked to the external clock source.
                if (this.daw._metronomeEnabled) {
                    this.daw._metronomeTick();
                }
                this._tickExternalClipPlayback(this._externalMidiClock.tickCount);

                // Publish live tempo/phase to UI when the external master
                // materially changed it — but NOT every tick (throttled to
                // downbeat boundaries so ~4 broadcasts/sec at 120 BPM).
                if (this.daw.tempo !== tempoBefore) {
                    this._lastExternalTempoAt = this._lastExternalTempoAt || 0;
                    const nowMs = performance.now();
                    if (nowMs - this._lastExternalTempoAt > 125) {
                        this._broadcastState();
                        this._lastExternalTempoAt = nowMs;
                    }
                }
            }

            // Emit the incoming clock to UI timing listeners.
            parentPort?.postMessage({ type: 'daw_midi', data: [0xf8] });

            // Retransmit the master tick to all allowed outputs (excluding master).
            this._sendMidiClockOutputs([0xf8]);
        } else {
            // Internal source — nothing to do here; the DAW engine's MidiClock
            // drives the allowed outputs directly via its own emit path.
        }
    }

    // Controller transport actions are defined by each profile.
    _handleProfileTransport(action, pressed = true) {
        if (!pressed) return;   // the release of a button does nothing
        if (action === 'play') {
            // Play on Launchkey — toggle: if playback is running, a press
            // stops it (transport + all clips).
            if (this._transportPlaying || this.daw.playing) {
                this.handleDawControl({ type: 'daw_stop_transport' });
            } else {
                this.handleDawControl({ type: 'daw_start_transport' });
            }
        }
        else if (action === 'stop') this.handleDawControl({ type: 'daw_stop_transport' });
        else if (action === 'loop') this.handleDawControl({ type: 'daw_toggle_loop' });
        else if (action === 'record') {
            // Session Record toggles recording without clearing existing clips.
            this.handleDawControl({ type: 'daw_toggle_session_record' });
        }
    }

    // ---- ENUMERATE PORTS (two-phase: open new first, then close old) ----
    _enumeratePorts() {
        try {
            // Use one persistent RtMidi object for enumeration to avoid ALSA client leak
            if (!this._enumIn) { this._enumIn = new midi.Input(); }
            if (!this._enumOut) { this._enumOut = new midi.Output(); }

            const realInputs = this._filterPorts(this._enumIn, 'in');
            const realOutputs = this._filterPorts(this._enumOut, 'out');
            const newInputNames = new Set(realInputs.map(r => r.name));
            const newOutputNames = new Set(realOutputs.map(r => r.name));

            // PHASE 1: Determine what to add / remove / reopen
            const inputsToOpen = [];     // { name, index }
            const inputsToRemove = [];     // name
            const inputsToReopen = [];     // { name, oldPort, newIndex }

            for (const [deviceName, input] of this.inputs) {
                if (!newInputNames.has(deviceName)) {
                    inputsToRemove.push(deviceName);
                } else {
                    const newPort = realInputs.find(r => r.name === deviceName);
                    if (newPort && input._index !== undefined && input._index !== newPort.index) {
                        inputsToReopen.push({ name: deviceName, oldPort: input, newIndex: newPort.index });
                    }
                }
            }
            for (const newPort of realInputs) {
                if (!this.inputs.has(newPort.name)) {
                    inputsToOpen.push({ name: newPort.name, index: newPort.index });
                }
            }

            const outputsToOpen = [];     // { name, index }
            const outputsToRemove = [];   // name
            const outputsToReopen = [];   // { name, oldPort, newIndex }
            for (const [deviceName, output] of this.outputs) {
                if (!newOutputNames.has(deviceName)) {
                    outputsToRemove.push(deviceName);
                } else {
                    const newPort = realOutputs.find(r => r.name === deviceName);
                    if (newPort && output._index !== undefined && output._index !== newPort.index) {
                        outputsToReopen.push({ name: deviceName, oldPort: output, newIndex: newPort.index });
                    }
                }
            }
            for (const newPort of realOutputs) {
                if (!this.outputs.has(newPort.name)) {
                    outputsToOpen.push({ name: newPort.name, index: newPort.index });
                }
            }

            // PHASE 2: Open new inputs (if ANY fails, abort — don't touch existing)
            const openedInputs = new Map();
            for (const { name, index } of inputsToOpen) {
                try {
                    const midiIn = new midi.Input();
                    midiIn.openPort(index, 'midirouter-in');
                    // RtMidi ignores SysEx and timing messages unless enabled.
                    midiIn.ignoreTypes(false, false, true);
                    const self = this;
                    const handler = (deltaTime, message) => self._onIncomingMessage(name, deltaTime, Array.from(message));
                    midiIn.on('message', handler);
                    midiIn._handler = handler;
                    midiIn._index = index;
                    openedInputs.set(name, midiIn);
                    console.log(`[WORKER] Input opened: ${name} (index: ${index})`);
                } catch (e) {
                    console.error(`[WORKER] Failed to open input ${name}:`, e.message);
                    // Close any already-opened inputs to avoid partial state
                    for (const [, inp] of openedInputs) {
                        try { inp.off('message', inp._handler); inp.closePort(); } catch (_) {}
                    }
                    console.warn('[WORKER] _enumeratePorts aborted: input open failed');
                    return false; // Keep existing inputs untouched
                }
            }

            // PHASE 3: Open new outputs
            const openedOutputs = new Map();
            for (const { name, index } of outputsToOpen) {
                try {
                    const out = new midi.Output();
                    out.openPort(index, 'midirouter-out');
                    out._index = index;
                    this._rememberSends(name, out);
                    openedOutputs.set(name, out);
                    console.log(`[WORKER] Output opened: ${name} (index: ${index})`);
                } catch (e) {
                    console.error(`[WORKER] Failed to open output ${name}:`, e.message);
                    for (const [, inp] of openedInputs) {
                        try { inp.off('message', inp._handler); inp.closePort(); } catch (_) {}
                    }
                    for (const [, out] of openedOutputs) {
                        try { out.closePort(); } catch (_) {}
                    }
                    console.warn('[WORKER] _enumeratePorts aborted: output open failed');
                    return false;
                }
            }

            // PHASE 4: Close removed inputs
            for (const deviceName of inputsToRemove) {
                const input = this.inputs.get(deviceName);
                if (input) {
                    console.log(`[WORKER] Input removed: ${deviceName}`);
                    if (input._handler) input.off('message', input._handler);
                    try { input.closePort(); } catch (_) {}
                    this.inputs.delete(deviceName);
                    this.controllerInputs.delete(deviceName);
                }
            }

            // PHASE 5: Reopen moved inputs (close old, swap in new)
            let inputReopenFailed = false;
            for (const { name, oldPort, newIndex } of inputsToReopen) {
                try {
                    if (oldPort._handler) oldPort.off('message', oldPort._handler);
                    try { oldPort.closePort(); } catch (_) {}
                    const midiIn = new midi.Input();
                    midiIn.openPort(newIndex, 'midirouter-in');
                    midiIn.ignoreTypes(false, false, true);
                    const self = this;
                    const handler = (deltaTime, message) => self._onIncomingMessage(name, deltaTime, Array.from(message));
                    midiIn.on('message', handler);
                    midiIn._handler = handler;
                    midiIn._index = newIndex;
                    this.inputs.set(name, midiIn);
                    console.log(`[WORKER] Input reopened: ${name} (index: ${newIndex})`);
                } catch (e) {
                    console.error(`[WORKER] Failed to reopen input ${name}:`, e.message);
                    inputReopenFailed = true;
                }
            }

            // PHASE 6: Close removed outputs (sync deregistration with ClockMaster)
            for (const deviceName of outputsToRemove) {
                const output = this.outputs.get(deviceName);
                if (output) {
                    console.log(`[WORKER] Output removed: ${deviceName}`);
                    try { output.closePort(); } catch (_) {}
                    // Tell ClockMaster so activeOutputs/candidates stay coherent.
                    this._clockMaster.deregisterOutput(deviceName);
                    this._echoFilter?.forget(deviceName);
                    this.outputs.delete(deviceName);
                }
            }

            // PHASE 7: Commit newly opened ports
            for (const [name, input] of openedInputs) {
                this.inputs.set(name, input);
            }
            // A re-plugged device gets a new ALSA address, so its full name changes.
            // Re-bind the clock master to the device's new name instead of losing it.
            this._rebindClockMaster();
            for (const [name, output] of openedOutputs) {
                this.outputs.set(name, output);
                this._initializeControllerOutput(name, output);
                // Register the real RtMidiOut instance with ClockMaster so its
                // outputs/candidates/activeOutputs stay in sync and send() routes
                // through .sendMessage(Buffer) on the physical port.
                const outName = name;
                this._clockMaster.registerOutput(outName, (bytes) => {
                    output.sendMessage(Buffer.from(bytes));
                });
            }

            let outputReopenFailed = false;
            for (const { name, oldPort, newIndex } of outputsToReopen) {
                try {
                    oldPort.closePort();
                    const output = new midi.Output();
                    output.openPort(newIndex, 'midirouter-out');
                    output._index = newIndex;
                    this._rememberSends(name, output);
                    this.outputs.set(name, output);
                    this._initializeControllerOutput(name, output);
                    // Re-register the swapped-in physical port with ClockMaster.
                    this._clockMaster.registerOutput(name, (bytes) => {
                        output.sendMessage(Buffer.from(bytes));
                    });
                    console.log(`[WORKER] Output reopened: ${name} (index: ${newIndex})`);
                } catch (error) {
                    this.outputs.delete(name);
                    console.error(`[WORKER] Failed to reopen output ${name}: ${error.message}`);
                    outputReopenFailed = true;
                }
            }

            for (const name of newInputNames) this.controllerInputs.add(name);
            this._broadcastPadMap();

            // Send panic only on initial startup or when an input was removed.
            // Do NOT send panic on output add (causes clicks in synths).
            const hadInputsBefore = this.inputs.size > 0;
            if (!hadInputsBefore) {
                // Initial startup — send panic to silence any stuck notes
                this.sendPanicNoteOff();
            } else if (inputsToRemove.length > 0) {
                // An input was removed — send panic on remaining outputs
                this.sendPanicNoteOff();
            }

            const inputList = [...this.inputs.entries()].map(([id]) => ({ id, name: id }));
            const outputList = [...this.outputs.entries()].map(([id]) => ({ id, name: id }));

            // A moved-port reopen failure must abort BEFORE any snapshot is
            // committed: if the inventory (or a physical port) changed, the
            // hot-plug poll needs to retry with the stale snapshot intact.
            // Committing here would make the next poll see no diff and never
            // re-enumerate.
            if (inputReopenFailed || outputReopenFailed) {
                console.warn('[WORKER] _enumeratePorts finished with reopen failures; reporting failure so hot-plug does not commit the snapshot');
                return false;
            }

            parentPort?.postMessage({ type: 'ports-enumerated', inputs: inputList, outputs: outputList });
            parentPort?.postMessage({ type: 'ready' });

            this._lastInputNames = new Set(realInputs.map(r => r.name));
            this._lastOutputNames = new Set(realOutputs.map(r => r.name));
            // Synchronize the index snapshots too (startup and hot-plug both
            // call _enumeratePorts): without these, a first hot-plug poll after
            // init sees every existing port as newly added.
            this._lastInputPorts = new Map(realInputs.map(r => [r.name, r.index]));
            this._lastOutputPorts = new Map(realOutputs.map(r => [r.name, r.index]));

            return true; // full success
        } catch (e) {
            console.error('[WORKER] Enumerate failed:', e.message);
            return false;
        }
    }

    _filterPorts(device, direction = 'in') {
        const count = device.getPortCount();
        const real = [];
        // Always ignore our own ALSA client names and generic RtMidi virtual clients
        const selfPorts = ['midirouter', 'aseqdump', 'rtmidi output client', 'rtmidi input client', 'rtmidi client'];
        for (let i = 0; i < count; i++) {
            const name = device.getPortName(i);
            const lower = name.toLowerCase();
            const isIgnored = this._ignoreDevices.some(ignore => lower.includes(ignore.toLowerCase()));
            const isSelf = selfPorts.some(s => lower.includes(s));
            if (!isIgnored && !isSelf) {
                real.push({ index: i, name });
            }
        }
        return withoutCableTwins(real);
    }

    // Moves an incoming controller note into the session scale. A note-off always releases the note its
    // note-on actually sounded, even if the scale changed while the key was held.
    _correctIncomingNote(deviceName, channel, note, isNoteOn) {
        const held = this._heldNoteMap ||= new Map();
        const key = `${deviceName}:${channel}:${note}`;
        if (!isNoteOn) {
            const sounding = held.get(key);
            held.delete(key);
            return sounding ?? note;
        }
        const corrected = this.daw.correctNote(note);
        held.set(key, corrected);
        return corrected;
    }

    _recordPerformanceEvent(status, note, velocity, time, source = 'midi') {
        const recording = this.daw.recording;
        if (recording) {
            if (!recording.input && this._uiKeyboardInput?.active) {
                recording.input = { source: 'ui', channel: this._uiKeyboardInput.channel };
            }
            if (!recording.input && source === 'ui') recording.input = { source, channel: (status & 15) + 1 };
            if (recording.input && (recording.input.source !== source || recording.input.channel !== (status & 15) + 1)) return false;
            const assignedTrack = this.daw.tracks[recording.track];
            if (source === 'ui' && assignedTrack.channelAssigned && assignedTrack.channel !== (status & 15) + 1) return false;
        }
        const track = this.daw.tracks[this.daw.recording?.track];
        const wasAssigned = !!track?.channelAssigned;
        const recorded = this.daw.recordEvent(status, note, velocity, time);
        // Publish the first-note assignment immediately so headers update during the take.
        if (!wasAssigned && track?.channelAssigned) this._broadcastState();
        return recorded;
    }

    _handleUiPerformance(msg) {
        const bytes = msg.bytes;
        if (!Array.isArray(bytes) || bytes.length !== 3 ||
            !bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ||
            ![0x80, 0x90].includes(bytes[0] & 0xF0) || bytes[1] > 127 || bytes[2] > 127) return;
        // One performance event may have many output destinations, but is recorded once.
        // `at` is the key press time on the router's wall clock (browser time plus its
        // measured offset). Using it removes WebSocket/HTTP delay and jitter from takes.
        let time = performance.now();
        if (Number.isFinite(msg.at)) {
            const age = Date.now() - msg.at;
            if (age >= 0 && age <= 2000) time -= age;
        }
        this._recordPerformanceEvent(bytes[0], bytes[1], bytes[2], time, 'ui');
        // Wi-Fi delivers events with uneven delays; holding each one back by what it gained over the
        // fastest ones makes them all sound the same time after the key press (see network-smoother.js).
        const wait = this.netSmoother?.delay(msg.at, Date.now()) ?? 0;
        const send = () => {
            for (const target of new Set(Array.isArray(msg.targets) ? msg.targets : [])) {
                const output = this.outputs.get(target);
                if (!output) continue;
                try { output.sendMessage(Buffer.from(bytes)); }
                catch (error) { console.error(`[MIDI] Keyboard send failed: ${target}:`, error.message); }
            }
        };
        if (wait >= 1) setTimeout(send, wait);
        else send();
    }

    // Everything sent to a port goes through its sendMessage, whoever sends it: note it there,
    // so that a device sending it back (see echo-filter.js) is recognised.
    _rememberSends(name, output) {
        this._echoFilter ??= new EchoFilter();
        const send = output.sendMessage.bind(output);
        output.sendMessage = (bytes) => {
            this._echoFilter.sent(name, bytes, performance.now());
            return send(bytes);
        };
    }

    _isEcho(deviceName, bytes) {
        if (!this._echoFilter) return false;
        const known = this._echoFilter.echoes(deviceName);
        const echo = this._echoFilter.isEcho(deviceName, bytes, performance.now());
        if (echo && !known) console.log(`[WORKER] ${deviceName} sends back what it receives: its echoes are dropped`);
        return echo;
    }

    _onIncomingMessage(deviceName, deltaTime, bytes) {
        if (bytes[0] === 0xf0 && this._sequencerHub().receive(deviceName, bytes)) return;
        if (bytes[0] === 0xf0 && bytes.length > 6) console.log(`[SYSEX] in from ${deviceName} (${bytes.length} bytes): ${bytes.map(x => x.toString(16).padStart(2, '0')).join(' ')}`);
        if (bytes[0] === 0xf0) {
            this._presetNames ??= new PresetNames(devicesFolder());
            const learned = this._presetNames.learn(deviceName, bytes);
            if (learned) parentPort?.postMessage({ type: 'preset-learned', ...learned });
        }
        if (bytes[0] === 0xf0 && this._presetNames) {
            const preset = this._presetNames.receive(deviceName, bytes);
            if (preset) {
                this._noteDevicePresetName(preset);
                parentPort?.postMessage({ type: 'preset-name', ...preset });
            }
        }
        if (this._takeNrpnReadMessage(deviceName, bytes)) return;
        if (this._isEcho(deviceName, bytes)) return;
        const status = bytes[0];
        const type = (status & 0xf0) >> 4;
        const channel = type >= 8 ? (status & 0x0f) + 1 : 1;
        // Changed on the panel of an instrument whose settings are read: a knob (CC), or another sound (Program Change).
        if (type === 11 && this._sequencerHub().driver(deviceName)?.trackState) this._deviceMoved(deviceName, channel, bytes[1], bytes[2]);
        else if (type === 12 && this._sequencerHub().driver(deviceName)?.trackState) parentPort?.postMessage({ type: 'device_part_sound', target: deviceName, part: channel });

        const label = {
            '9': `noteOn   ch${channel} n${bytes[1]} v${bytes[2]}`,
            '8': `noteOff  ch${channel} n${bytes[1]}`,
            '11': `CC       ch${channel} cc${bytes[1]} val${bytes[2]}`,
            '10': `polyAfter ch${channel} n${bytes[1]} v${bytes[2]}`,
            '12': `progCh   ch${channel} ${bytes[1]}`,
            '13': `chanPr   ch${channel} ${bytes[1]}`,
        }[String(type)];
        const name = label || (type >= 8 ? `sys  ${bytes[0] === 0xf8 ? 'timing clock' : bytes[0] === 0xfa ? 'start' : bytes[0] === 0xfb ? 'continue' : bytes[0] === 0xfc ? 'stop' : bytes[0] === 0xfe ? 'active sensing' : 'unknown sys'}` : `raw#${bytes.join(',')}`);

        // Debug: log every single MIDI message received (critical for diagnosis).
        // Clock ticks are extremely frequent (100s/sec), so only log the first
        // tick of a new burst (after 1.5s silence) to keep logs readable.
        if (MIDI_DEBUG) {
            const isRepeatedClock = name.includes('timing clock') &&
                this._lastLoggedClockAt &&
                (performance.now() - this._lastLoggedClockAt) < 1500;
            if (!isRepeatedClock) {
                console.log(`[MIDI RX] ${deviceName}: ${name}`);
                if (name.includes('timing clock')) this._lastLoggedClockAt = performance.now();
            }
        }

        // Skip loopback/timer/Midi Through ports to prevent feedback loops
        const isLoopback = deviceName.toLowerCase().includes('loopback') ||
                           deviceName.toLowerCase().includes('timer') ||
                           deviceName.toLowerCase().includes('midi through');
        const isSysEx = bytes[0] === 0xf0;
        const statusByte = bytes[0];
        const isSysRealTime = statusByte >= 0xF8 && statusByte <= 0xFF;

        if (isLoopback) {
            if (MIDI_DEBUG) console.log(`[MIDI] [LOOPBACK] Ignoring: ${name}`);
            return;
        }

        // === System Real-Time (MIDI Clock / Start / Stop) ===
        // Only the selected clock master's 0xF8/Start/Continue/Stop drive sync.
        if (isSysRealTime) {
            const now = performance.now();
            if (statusByte === 0xf8) {
                // Remember which inputs send clock at all: only those are offered as clock sources.
                const senders = this._clockSenders ||= new Set();
                if (!senders.has(deviceName)) {
                    senders.add(deviceName);
                    this._broadcastState();
                }
                // Gate external clock ticks to the single selected master port only.
                if (this._clockMaster.source.kind === 'external' &&
                    this._clockMaster.masterPortName !== deviceName) {
                    return; // ignore non-master source ticks for sync/fanout
                }
                this._handleMidiClock(now, deviceName);
            } else if ([0xfa, 0xfb, 0xfc].includes(statusByte)) {
                this._handleExternalTransport(statusByte, now, deviceName);
            } else {
                this._sendToSynthOutputs(bytes, 'external real-time MIDI');
            }
            return;
        }

        const control = this.controllerEngine.inputEvent(deviceName, bytes);

        // Note messages consumed by the controller profile must still reach
        // recordEvent so that DAW recording captures them.  Only return early
        // for consumed non-note events (CC, program change, etc.).
        const isNoteOff = type === 8 && bytes.length >= 3;
        const isNoteOn2 = type === 9 && bytes.length >= 3;
        if ((control?.consume && !isNoteOn2 && !isNoteOff && control?.kind !== 'transport') || isSysEx) return;

        if (control?.kind === 'pad') {
            const eventTime = performance.now();
            // A clip pad only launches or stops clips: pressing it must not also be recorded as a note.
            this._handleMappedPad(control.pad, control.pressed ? 127 : 0, eventTime);
            return;
        } else if (control?.kind === 'transport') {
            this._handleProfileTransport(control.action, control.pressed);
        }

        // === Controller note handling (MIDI Port keybed, nanoPAD, etc.) ===

        if (isNoteOff || isNoteOn2) {
            const n = bytes[1];
            const vel = bytes[2] || 0;
            const isMappedPad = this.padMap.has(n);

            // Learn pad controllers while leaving keyboard notes on the synth route.
            const isPadController = /pad/i.test(deviceName) && !this.controllerEngine.profileForInput(deviceName);

            if (isPadController && this.autoAssign && isNoteOn2 && vel > 0 && !isMappedPad && this.controllerInputs.has(deviceName)) {
                const trackIdx = this._learnCursor % 8;
                const slot = Math.floor(this._learnCursor / 8) % 2;
                this.padMap.set(n, { trackIdx, slot });
                this._learnCursor++;
                this._broadcastPadMap();
                console.log(`[WORKER] Auto-mapped note ${n} -> track ${trackIdx}, slot ${slot}`);
            }

            if (isPadController && this.padMap.has(n) && this.controllerInputs.has(deviceName)) {
                this._handleMappedPad(this.padMap.get(n), isNoteOff ? 0 : vel, performance.now());
                return;
            }

            // The session scale corrects the note before it is recorded or routed on.
            bytes[1] = this._correctIncomingNote(deviceName, channel, n, isNoteOn2 && vel > 0);

            // Every incoming performance note can be recorded, including notes
            // from a synth selected as clock master. controllerInputs tracks pad
            // learning; it must not gate recording during port enumeration/rebind.
            if (this.daw.recording) {
                const sb = isNoteOff ? (0x80 | ((channel - 1) & 0x0f)) : (0x90 | ((channel - 1) & 0x0f));
                this._recordPerformanceEvent(sb, bytes[1], vel, performance.now());
            }
        }

        // === ALL-TO-ALL ROUTING (the default path) ===
        if (this._mappings.size === 0) {
            const allToAllResult = computeRoutingStep(bytes, deviceName, {
                outputs: this.outputs,
                mappings: new Map(),
                ccMapper: this.ccMapper,
            });
            let sent = 0;
            for (const delivered of allToAllResult.delivered) {
                const outName = delivered.output;
                if (this.controllerEngine.isExcludedOutput(outName)) continue;
                try {
                    // Deliver the bytes computed by the shared routing decision path.
                    this.outputs.get(outName).sendMessage(Buffer.from(delivered.bytes));
                    sent++;
                    if (MIDI_DEBUG) console.log(`[MIDI TX] ${deviceName} -> ${outName}: ${name}`);
                } catch (e) {
                    console.warn(`[MIDI TX] FAIL ${deviceName} -> ${outName}: ${e.message}`);
                }
            }
            if (sent === 0 && !this.outputs.has(deviceName)) {
                console.warn(`[MIDI TX] NO OUTPUTS for ${deviceName}: ${name} — check synth connections!`);
            }
        } else {
            // === ROUTED PATH — honour configured routes: filters + CC transform per route ===
            const routedResult = computeRoutingStep(bytes, deviceName, {
                outputs: this.outputs,
                mappings: this._mappings,
                ccMapper: this.ccMapper,
            });
            let sent = 0;
            for (const delivered of routedResult.delivered) {
                const outName = delivered.output;
                if (!this.controllerEngine.isExcludedOutput(outName)) {
                    try {
                        this.outputs.get(outName).sendMessage(Buffer.from(delivered.bytes));
                        sent++;
                        if (MIDI_DEBUG) console.log(`[MIDI TX] ${deviceName} -> ${outName}: ${name}`);
                    } catch (e) {
                        console.warn(`[MIDI TX] FAIL ${deviceName} -> ${outName}: ${e.message}`);
                    }
                }
            }
            if (sent === 0) {
                console.warn(`[MIDI TX] NO ROUTE for ${deviceName}: ${name} — check route config!`);
            }
        }
    }

    // ---- DAW control from server ----
    handleDawControl(msg) {
        const daw = this.daw;
        switch (msg.type) {

            case 'daw_request_state':
                // Send the current DAW state when the frontend requests it
                this._broadcastState(true);
                break;
            case 'daw_set_tempo':
                // daw.setTempo re-times the clips that are playing (see the wrapper in the constructor): no restart.
                daw.setTempo(msg.bpm);
                this._broadcastState();
                break;
            case 'daw_tap_tempo':
                if (!this._tapTimes) this._tapTimes = [];
                const now = performance.now();
                this._tapTimes.push(now);
                if (this._tapTimes.length > 4) this._tapTimes.shift();
                if (this._tapTimes.length >= 2) {
                    const iv = (this._tapTimes[this._tapTimes.length - 1] - this._tapTimes[this._tapTimes.length - 2]) / 1000;
                    daw.setTempo(Math.max(20, Math.min(300, 60 / iv)));
                }
                this._broadcastState();
                break;
            case 'daw_set_record_mode':
                daw.setRecordMode(msg.mode);
                this._clearStaleRecordingFeedback();
                this._broadcastState();
                break;
            case 'daw_reset_arm_record': {
                this._sessionName = null;
                this._setKeptPads([]);
                // Reset: all clips to zero, default track/clip counts + ready for a new recording.
                // First stop playback (note-offs) and the transport,
                // then erase the clips; the default Mode is Play ('none').
                this._stopAllClipPlayback();
                if (this._transportPlaying || daw.playing) {
                    daw.stopTransport();
                    this._transportPlaying = false;
                }
                // resetAllClips itself starts the metronome for exactly two bars
                // (requirement 4): before the first recording or until the end of the bar.
                daw.resetAllClips();
                // Reset also restores the default track count and clips per track.
                daw.resetLayoutToDefaults();
                daw.setRecordMode('none');
                this._clearStaleRecordingFeedback();
                this._refreshPadLeds();
                console.log('[DAW] Reset: all clips cleared, track channels unassigned, Play mode armed');
                this._syncPadClock();
                this._broadcastState();
                break;
            }
            case 'daw_clear_clip': {
                const { trackIdx, slot } = msg;
                if (trackIdx == null || slot == null) break;
                if (daw.clipState[trackIdx] === slot) this._stopTrackPlayback(trackIdx);
                if (daw.clearClip(trackIdx, slot)) {
                    this._clearStaleRecordingFeedback();
                    // Refresh this pad explicitly (idle -> off) so its controller LED goes dark,
                    // including learned pads that the profile-wide refresh does not cover.
                    this._refreshPadLeds(trackIdx, slot);
                    this._broadcastState();
                }
                break;
            }
            case 'daw_toggle_session_record': {
                if (daw.sessionRecording || daw.recording) {
                    daw.sessionRecording = false;
                    if (daw.recording && daw.playing) {
                        this._scheduleRecordingStop({ stopTransport: false });
                    } else if (daw.recording) {
                        const recording = daw.recording;
                        daw._stopRecording(daw._beatAt(performance.now()), true);
                        daw.quantizeClip(recording.track, recording.slot, this.quantizeGrid ?? 0.5);
                        this._clearStaleRecordingFeedback();
                        this._refreshPadLeds();
                    }
                } else {
                    daw.sessionRecording = true;
                    daw.setMetronome(true);
                    if (!daw.playing) {
                        daw._recStartedTransport = true;
                        daw.startTransport();
                        this._transportPlaying = true;
                    }
                }
                this._syncPadClock();
                this._broadcastState();
                break;
            }
            case 'daw_set_slots':
                daw.setSlotsPerTrack(msg.n);
                this._broadcastState();
                break;
            case 'daw_set_master_loop_bars':
                if (Number.isInteger(msg.bars)) {
                    const ok = daw.setMasterLoopBars(msg.bars);
                    console.log(`[WORKER] Master loop bars: ${ok ? msg.bars : `rejected (${msg.bars})`}`);
                }
                this._broadcastState();
                break;
            case 'daw_pad_learn':
                this.autoAssign = !!msg.on;
                if (this.autoAssign) this._learnCursor = 0;
                this._broadcastPadMap();
                break;
            case 'daw_pad_map':
                if (msg.note != null && msg.trackIdx != null && msg.slot != null) {
                    this.padMap.set(msg.note, { trackIdx: msg.trackIdx, slot: msg.slot });
                    this._broadcastPadMap();
                }
                break;
            case 'daw_pad_trigger':
                this._triggerPad(msg.trackIdx, msg.slot, performance.now(), { countIn: true });
                break;
            case 'daw_apply_state':
                if (msg.state.tempo != null) daw.setTempo(msg.state.tempo);
                if (msg.state.recordMode != null) daw.setRecordMode(msg.state.recordMode);
                this._clearStaleRecordingFeedback();
                if (msg.state.slotsPerTrack != null) daw.setSlotsPerTrack(msg.state.slotsPerTrack);
                if (msg.state.metronomeEnabled != null) daw.setMetronome(msg.state.metronomeEnabled);
                this._broadcastState();
                break;
            case 'daw_metronome_toggle':
                daw.setMetronome(!daw._metronomeEnabled);
                this._broadcastState();
                break;
            case 'daw_metronome_on':
                daw.setMetronome(true);
                this._broadcastState();
                break;
            case 'daw_metronome_off':
                daw.setMetronome(false);
                this._broadcastState();
                break;
            case 'daw_metronome_note':
                if (msg.note != null) daw.setMetronomeNote(msg.note);
                break;
            // A client that has no state yet (the router restarted and nothing changed since) asks for it.
            case 'daw_state_request':
                this._broadcastState(true);
                break;
            case 'daw_metronome_beats_per_measure':
                if (msg.bpm != null) daw.setMetronomeBeatsPerMeasure(msg.bpm);
                this._broadcastState();
                break;
            // Audio offset (ms): negative = clip notes earlier, positive = later.
            case 'daw_audio_offset': {
                const ms = Math.round(Number.isFinite(+msg.ms) ? +msg.ms : 0);
                this.audioOffsetMs = Math.max(-200, Math.min(200, ms));
                this._saveSettings();
                this._broadcastState();
                break;
            }
            // What the latency calibration measured, shown next to the offset sliders.
            case 'daw_calibration_result': {
                const r = msg.result || {};
                this._calibration = { at: Date.now(), audioOffsetMs: Math.round(+r.audioOffsetMs) || 0, clickOffsetMs: this.clickOffsetMs, lagMs: Number.isFinite(+r.lagMs) ? +r.lagMs : null,
                    jitterMs: Number.isFinite(+r.jitterMs) ? +r.jitterMs : null, finalOffsetMs: this.audioOffsetMs, applied: r.applied === true, device: typeof r.device === 'string' ? r.device : null };
                this._saveSettings();
                this._broadcastState();
                break;
            }
            // Click level 0..1 (the latency calibration raises it for a moment so the click stands out in the recording).
            case 'daw_metronome_volume':
                if (Number.isFinite(+msg.volume)) this.metronomeCtrl?.setVolume(+msg.volume);
                this._broadcastState();
                break;
            // Click offset (ms): negative = clicks earlier, positive = later.
            case 'daw_click_offset': {
                const ms = Math.round(Number.isFinite(+msg.ms) ? +msg.ms : 0);
                this.clickOffsetMs = Math.max(-200, Math.min(200, ms));
                this.metronomeCtrl?.setClickOffset(this.clickOffsetMs);
                this._saveSettings();
                this._broadcastState();
                break;
            }
            // Where Pi out plays: a sound card, or auto. (The metronome clicks have the headphone jack.)
            case 'daw_metronome_output': {
                if (this._audioMetronomeAvailable && this.outputCtrl) {
                    this.outputCtrl.setOutput(msg.output).then((ok) => {
                        if (ok) {
                            this._metronomeOutput = msg.output;
                            this._saveSettings();
                        } else {
                            console.warn(`[WORKER] Metronome output '${msg.output}' not available`);
                        }
                        this._broadcastState();
                    });
                }
                break;
            }
            case 'audio_cards_changed': {
                // A card was plugged in or out: the chosen output plays again once it is back.
                if (this._audioMetronomeAvailable && this.outputCtrl) {
                    this.outputCtrl.refreshOutput().then(() => this._broadcastState(), () => {});
                }
                break;
            }

            // Pi out: the live audio input on the chosen output.
            case 'daw_audio_monitor': {
                this._audioMonitor = !!msg.on && this._audioMetronomeAvailable;
                this.outputCtrl?.setMonitor(this._audioMonitor);
                this._broadcastState();
                break;
            }
            // Gain of that monitored input (1 = as it is): a quiet input needs a boost to be heard next to the clicks.
            case 'daw_audio_monitor_gain': {
                this._audioMonitorGain = Math.max(0, Math.min(32, Number.isFinite(+msg.gain) ? +msg.gain : 1));
                this.outputCtrl?.setMonitorGain(this._audioMonitorGain);
                this._broadcastState();
                break;
            }
            // Quantization grid (beats): accept only the allowed values; 0 = Off.
            case 'daw_quantize_grid': {
                const beats = +msg.beats;
                if ([0, 0.125, 0.25, 0.5, 1, 2].includes(beats)) {
                    this.quantizeGrid = beats;
                    // DAW keeps its own copy: quantizeClip is called with it as gridSize.
                    this.daw.quantizeGrid = beats;
                }
                this._broadcastState();
                break;
            }
            // ---- MIDI Clock (MTC) ----
            case 'daw_midi_clock_toggle':
                daw.setMidiClock(!daw.getMidiClockState());
                this._broadcastState();
                break;
            case 'daw_midi_clock_on':
                daw.setMidiClock(true);
                this._broadcastState();
                break;
            case 'daw_midi_clock_off':
                daw.setMidiClock(false);
                this._broadcastState();
                break;
            case 'daw_pause_transport':
                this._pauseTransport();
                break;
            case 'daw_start_transport': {
                const starting = !this._transportPlaying;
                const resuming = starting && daw.paused;
                // Who started the session: an instrument's own Play (it then plays the tracks written into it), or the DAW.
                if (starting && !resuming) this._ledBy = this._startedByInstrument ?? null;
                if (starting && !resuming) this._selectDevicePatternsForStart();
                if (starting) {
                    daw.startTransport();
                    this._transportPlaying = true;
                }
                if (this._externalClockActive) this._externalTransportState = true;
                if (resuming) this._resumeClips();
                if (starting) this._startQueuedClips();
                if (resuming) this._resumeScenes();
                if (resuming && this._songsWaiting) { const waiting = this._songsWaiting; this._songsWaiting = null; this._startSongs(waiting.filter(t => daw.tracks[t]?.song.mode === 'play')); }
                if (resuming && daw.sceneSong.on && !this._sceneRun) this._launchScene(0);   // switched on while it was paused
                else if (starting && daw.sceneSong.on && daw.scenes[daw.sceneSong.pos]) this._runScene(daw.sceneSong.pos, this._externalClockActive ? this._externalMidiClock.tickCount : performance.now());
                this._syncPadClock();
                this._broadcastState();
                break;
            }
            case 'daw_start_with_countin':
                // "Rec" from stopped state: start transport immediately (no
                // count-in). Pressing a pad then starts the take at the next bar.
                if (!this._transportPlaying) {
                    daw._recStartedTransport = true;
                    daw.startTransport();
                    this._transportPlaying = true;
                }
                if (this._externalClockActive) this._externalTransportState = true;
                this._syncPadClock();
                this._broadcastState();
                break;
            case 'daw_stop_transport':
                if (daw.recording && daw.playing) {
                    // During a count-in, skip the bar-boundary deferred stop so
                    // that pressing Play immediately halts transport (and the
                    // audio metronome / count-in timer).  Active-recording stops
                    // still defer to the nearest bar boundary.
                    if (daw._countInRunning) {
                        daw.stopTransport();
                        this._transportPlaying = false;
                        // Panic: mute everything on all outputs.
                        this.sendPanicNoteOff();
                        break;
                    }
                    if (this._externalClockActive) this._externalTransportState = false;
                    this._scheduleRecordingStop({ stopTransport: true });
                    break;
                }
                if (this._externalClockActive) this._externalTransportState = false;
                if (this._transportPlaying) {
                    daw.stopTransport();
                    this._transportPlaying = false;
                }
                daw.paused = false;
                this._pausedClips = null;
                // Panic: mute everything on all outputs so no held/sustained
                // notes survive the stop.
                this.sendPanicNoteOff();
                if (daw.recording) daw._stopRecording(daw._beatAt(performance.now()));
                this._stopAllClipPlayback();
                this._endScene();
                daw.clipState.fill(-1);
                // A song that was playing waits for Play again, from its first step.
                daw.tracks.forEach((track, trackIdx) => {
                    if (track.song.mode === 'play' && track.song.steps.length) { daw.clipState[trackIdx] = track.song.steps[0]; track.song.pos = 0; }
                    else if (track.song.mode === 'play') track.song.mode = 'off';
                });
                if (daw.sceneSong.on) this._chooseScene(0);   // and so does the song of the scenes
                this._refreshPadLeds();
                this._syncPadClock();
                this._broadcastState();
                break;
            case 'daw_save_session':
                this._answerSession(msg.id, this._saveSession(msg.name));
                break;
            case 'daw_load_session':
                this._answerSession(msg.id, this._loadSession(msg.name));
                break;
            case 'daw_delete_session':
                this._answerSession(msg.id, this._deleteSession(msg.name));
                break;
            case 'daw_list_sessions':
                this._listSessions();
                break;
            case 'daw_toggle_loop':
                // Toggle loop mode: toggle loopLenBeats between 16 and 4
                daw.loopLenBeats = daw.loopLenBeats === 16 ? 4 : 16;
                this._broadcastState();
                console.log(`[WORKER] Loop toggled to ${daw.loopLenBeats} beats`);
                break;
            case 'daw_arm_track':
                if (msg.trackIdx != null) {
                    daw.armTrack(msg.trackIdx);
                    this._broadcastState();
                }
                break;
            case 'daw_mute_track':
                if (msg.trackIdx != null) {
                    daw.muteTrack(msg.trackIdx);
                    this._broadcastState();
                }
                break;
            case 'daw_solo_track':
                if (msg.trackIdx != null) {
                    daw.soloTrack(msg.trackIdx);
                    this._broadcastState();
                }
                break;
            // The router plays the track again (it goes to the instrument through a sequencer request).
            case 'daw_track_from_device':
                daw.setOnDevice(msg.trackIdx, null);
                this._broadcastState();
                break;
            case 'daw_add_clip':
                if (Number.isInteger(msg.trackIdx)) {
                    daw.addClip(msg.trackIdx);
                    this._broadcastState();
                }
                break;
            case 'daw_add_track':
                daw.addTrack();
                this._broadcastState();
                break;
            case 'daw_scenes':
                this._changeScenes(msg.scenes);
                if (!daw.scenes.length) this._setSceneSong(false);
                this._broadcastState();
                break;
            case 'daw_scene_song':
                this._setSceneSong(msg.on === true);
                break;
            case 'daw_launch_scene':
                this._launchScene(msg.scene);
                break;
            case 'daw_set_song':
                if (Number.isInteger(msg.trackIdx) && Array.isArray(msg.steps)) this._setSong(msg.trackIdx, msg.steps, msg.play === true);
                break;
            case 'daw_song':
                if (Number.isInteger(msg.trackIdx)) this._songAction(msg.trackIdx, msg.action);
                break;
            case 'daw_remove_clip':
                if (Number.isInteger(msg.trackIdx)) {
                    this._removeClipOrTrack(msg.trackIdx, msg.slot);
                    this._broadcastState();
                }
                break;
            // ---- Authoring (MCP): build sessions without recording ----
            case 'daw_set_layout': {
                // Track and clips-per-track counts; stops playback first because track indexes shift.
                this._stopAllClipPlayback();
                if (Number.isInteger(msg.tracks)) daw._setTrackCount(msg.tracks);
                if (Number.isInteger(msg.slots)) daw.setSlotsPerTrack(msg.slots);
                this._refreshPadLeds();
                this._broadcastState();
                break;
            }
            case 'daw_set_clip': {
                const { trackIdx, slot } = msg;
                const wasPlaying = daw.clipState[trackIdx] === slot && daw.playing;
                const track = daw.tracks[trackIdx];
                // keepLength: an edit of an existing clip (piano roll) must not shrink it.
                const keep = msg.keepLength ? track?.clips[slot]?.length || 0 : 0;
                const channel = msg.channel ?? (track?.channelAssigned ? track.channel : msg.notes?.[0]?.channel ?? track?.channel);
                if (!daw.setClipNotes(trackIdx, slot, msg.notes, channel, msg.bars, keep, msg.steps)) break;
                // A playing clip picks up the new notes: an edit keeps its beat position, any other write
                // replays the clip from its start.
                if (wasPlaying && !(msg.keepLength && this._refreshPlayingClip(trackIdx, slot))) this._startTrackPlayback(trackIdx, slot);
                this._refreshPadLeds(trackIdx, slot);
                this._broadcastState();
                break;
            }
            // The clip's own length in 16th steps (null: whole bars). A playing clip carries on at the new length.
            case 'daw_set_clip_steps': {
                const { trackIdx, slot } = msg;
                if (!daw.setClipSteps(trackIdx, slot, msg.steps ?? null)) break;
                if (daw.playing && daw.clipState[trackIdx] === slot) this._startTrackPlayback(trackIdx, slot);
                this._refreshPadLeds(trackIdx, slot);
                this._broadcastState();
                break;
            }
            // A new session starts without remembered sounds: it saves only what is chosen for it.
            case 'daw_forget_sounds':
                this._devicePrograms = new Map();
                this._deviceControls = new Map();
                this._deviceNrpns = new Map();
                this._broadcastState();
                break;
            case 'daw_set_track_channel': {
                const { trackIdx } = msg;
                // Auto: the next recording takes the channel of its notes.
                if (msg.channel === null) { if (daw.tracks[trackIdx]) daw.tracks[trackIdx].channelAssigned = false; this._broadcastState(); break; }
                if (!daw.setTrackChannel(trackIdx, msg.channel)) break;
                // A playing clip carries on from its beat position on the new channel; sounding notes end on the old one.
                const slot = daw.clipState[trackIdx];
                if (slot >= 0 && daw.playing && !this._refreshPlayingClip(trackIdx, slot)) this._startTrackPlayback(trackIdx, slot);
                this._broadcastState();
                break;
            }
            case 'daw_set_scale': {
                if (!daw.setScale(msg.root, msg.scale)) break;
                // Playing clips carry on with their refitted notes.
                daw.tracks.forEach((track, trackIdx) => {
                    const slot = daw.clipState[trackIdx];
                    if (slot >= 0 && daw.playing && !this._refreshPlayingClip(trackIdx, slot)) this._startTrackPlayback(trackIdx, slot);
                });
                this._refreshPadLeds();
                this._broadcastState();
                break;
            }
            case 'daw_stop_clip': {
                const { trackIdx } = msg;
                if (daw.tracks[trackIdx]) {
                    this._stopTrackPlayback(trackIdx);
                    daw.clipState[trackIdx] = -1;
                    this._refreshPadLeds();
                    this._broadcastState();
                }
                break;
            }
            case 'daw_remove_track':
                if (daw.tracks.length > 1 && daw.tracks[msg.trackIdx]) {
                    this._removeTrack(msg.trackIdx);
                    this._broadcastState();
                }
                break;

        }
    }

    // The "x" on a clip removes that clip (the last one when no slot is given); when it is the track's only
    // clip, the whole track goes instead.
    _removeClipOrTrack(trackIdx, slot) {
        const daw = this.daw;
        const track = daw.tracks[trackIdx];
        if (!track) return;
        if (track.clips.length > 1) {
            const removed = Number.isInteger(slot) ? slot : track.clips.length - 1;
            const playback = this._trackPlayTimers.get(trackIdx);
            const keepsPlaying = !!playback && (playback.rest || (daw.clipState[trackIdx] >= 0 && daw.clipState[trackIdx] !== removed));
            if (daw.removeClip(trackIdx, removed) < 0) return;
            if (keepsPlaying) {
                // Another clip was removed: the one that plays goes on without a break under its new number.
                playback.slot = daw.clipState[trackIdx];
                if (playback.nextClip) {
                    if (playback.nextClip.slot === removed) {
                        // The clip queued to play next is gone: the queued switch is cancelled with it.
                        delete playback.nextClip;
                        clearTimeout(playback.stopTimer);
                        delete playback.stopTimer; delete playback.stopAtMs; delete playback.stopAtTick;
                    } else if (playback.nextClip.slot > removed) playback.nextClip.slot -= 1;
                }
                this._ledGlow.set(trackIdx, { ...this._ledGlow.get(trackIdx), slot: playback.slot });
                if (track.song?.mode === 'play' && (!playback.nextClip || playback.nextClip.song)) {
                    // The order changed: the switch that was queued from it is worked out again.
                    delete playback.nextClip;
                    clearTimeout(playback.stopTimer);
                    delete playback.stopTimer; delete playback.stopAtMs; delete playback.stopAtTick;
                    this._queueSongStep(trackIdx, playback);
                }
            } else {
                if (track.song?.mode === 'play') track.song.mode = 'off';   // the clip of the song that played is gone
                this._stopTrackPlayback(trackIdx);
                this._ledGlow.delete(trackIdx);
            }
            // Clips after the removed one moved up: every pad LED of the track is worked out again.
            for (const key of [...(this._padLedSent?.keys() ?? [])]) if (key.startsWith(`${trackIdx}:`)) this._padLedSent.delete(key);
            if (daw.recording?.track === trackIdx) this._armLed(trackIdx, daw.recording.slot);
            this._refreshPadLeds();
            return;
        }
        this._removeTrack(trackIdx);
    }

    // Removes a whole track with its clips; the other tracks play on (those after it under their new numbers).
    _removeTrack(trackIdx) {
        const daw = this.daw;
        if (!daw.tracks[trackIdx]) return;
        if (daw.tracks.length <= 1) return;   // keep at least one track
        // Stop playback of this track and every later one (their indexes shift).
        // Tracks that were playing after the removed one are restarted at their new index.
        const restart = [];
        for (let t = trackIdx; t < daw.tracks.length; t++) {
            const slot = daw.clipState[t];
            if (this._trackPlayTimers.has(t) && slot >= 0) restart.push({ from: t, slot });
            this._stopTrackPlayback(t);
            this._ledGlow.delete(t);
        }
        this._padLedSent?.clear();
        if (!daw.removeTrack(trackIdx)) return;
        for (const { from, slot } of restart) {
            if (from === trackIdx) continue;
            const to = from - 1;
            if (daw.clipState[to] === slot) this._startTrackPlayback(to, slot);
        }
        // A take still in progress on a shifted track keeps its recording glow.
        if (daw.recording && daw.recording.track >= trackIdx) {
            this._armLed(daw.recording.track, daw.recording.slot);
        }
        this._refreshPadLeds();
    }

    _clipPlaybackProgress(now = performance.now()) {
        // Paused: every clip shows the beat it stopped at (periodMs 0: the page does not move it on).
        if (!this.daw.playing) return (this._pausedClips || []).filter(c => !c.rest).map(c => ({ trackIdx: c.trackIdx, slot: c.slot, progress: c.progress, periodMs: 0 }));
        const result = [];
        for (const [trackIdx, playback] of this._trackPlayTimers || []) {
            if (this.daw.clipState[trackIdx] !== playback.slot || playback.rest) continue;
            let elapsed, length, periodMs;
            if (playback.externalClock) {
                const offsetTicks = Math.round((this.audioOffsetMs || 0) / this.daw._secondsPerBeatMs() * 24);
                elapsed = this._externalMidiClock.tickCount - playback.startTick - offsetTicks;
                length = playback.loopTicks;
                periodMs = length / 24 * this.daw._secondsPerBeatMs();
            } else {
                elapsed = now - playback.originMs - (playback.audioOffsetMs || 0);
                length = playback.loopBeats * playback.msPerBeat;
                periodMs = length;
            }
            if (!Number.isFinite(elapsed) || elapsed < 0 || !(length > 0)) continue;
            // periodMs lets the UI keep the bar moving evenly between samples that arrive in bursts.
            result.push({ trackIdx, slot: playback.slot, progress: (elapsed % length) / length, periodMs });
        }
        return result;
    }

    // The page is not urgent: a state message after a clip switch waits a moment (and several switches share one), so the
    // notes of every track are out first.
    _broadcastStateLater() {
        if (this._broadcastTimer) return;
        this._broadcastTimer = setTimeout(() => { this._broadcastTimer = null; this._broadcastState(); }, 60);
    }

    // `full` sends every clip's note events; otherwise only the clips that changed since they were last sent
    // (a state message is sent at every start, stop and press, and the events of all clips are ~300 KB).
    _broadcastState(full = false) {
        // Several clips starting together send one message, after the last of them has been scheduled.
        if (this._broadcastHeld) { this._broadcastDirty = true; return; }
        const sent = this._sentClipSigs ??= new Map();
        const state = this.daw.getState((t, s, sig) => {
            if (!full && sent.get(`${t}:${s}`) === sig) return false;
            sent.set(`${t}:${s}`, sig);
            return true;
        });
        state.tracks.forEach((track, index) => {
            const playback = this._trackPlayTimers.get(index);
            track.stopPending = playback?.stopAtMs != null || playback?.stopAtTick != null;
            track.pendingSlot = playback?.nextClip?.slot ?? null;
            // Chosen while the transport is stopped: waits for Play.
            track.queued = !this.daw.playing && !this.daw.paused && this.daw.clipState[index] >= 0;
        });
        this._showSceneAhead(state);
        state.devicePresets = this._exportDevicePresets();
        state.deviceControls = [...(this._deviceControls?.values() || [])];
        state.deviceControlsRev = this._deviceControlsRev || 0;
        state.deviceNrpns = [...(this._deviceNrpns?.values() || [])];
        // Include the current clock master selection so UI reflects reality.
        state.clockMasterSource = this._clockMaster.source;
        state.clockSenders = [...(this._clockSenders || [])].filter(name => this.inputs.has(name));
        state.clockMasterActiveOutputs = this._clockMaster.activeOutputs.map(p => p.name);
        state.metronomeVolume = this.metronomeCtrl?.volume;
        state.calibration = this._calibration || null;
        state.audioOffsetMs = this.audioOffsetMs;
        state.clickOffsetMs = this.clickOffsetMs;
        state.audioMonitor = !!this._audioMonitor;
        state.audioMonitorGain = this._audioMonitorGain;
        state.audioOutAvailable = !!this._audioMetronomeAvailable;
        state.metronomeOutput = this.outputCtrl?.output || this._metronomeOutput;
        state.metronomeOutputPresent = this._audioMetronomeAvailable ? this.outputCtrl.outputPresent() : false;
        state.audioOutputCard = cardOfDevice(this.outputCtrl?.device);   // null: the jack
        state.sessionName = this._sessionName ?? null;   // the session last loaded or saved
        state.quantizeGrid = this.quantizeGrid;
        state.clipProgress = this._clipPlaybackProgress();
        parentPort?.postMessage({ type: 'daw_state', state });
    }

    _broadcastPadMap() {
        const activeProfiles = new Set([...this.inputs.keys()]
            .map(name => this.controllerEngine.profileForInput(name)?.id).filter(Boolean));
        parentPort?.postMessage({
            type: 'daw_pad_map_list',
            map: [
                ...this.controllerEngine.padMappings().filter(mapping => activeProfiles.has(mapping.profileId)),
                ...[...this.padMap.entries()].map(([note, m]) => ({ note, trackIdx: m.trackIdx, slot: m.slot })),
            ],
            learnMode: this.autoAssign,
        });
    }

    _initializeControllerOutput(name, output) {
        for (const bytes of this.controllerEngine.initMessagesFor(name)) {
            try { output.sendMessage(Buffer.from(bytes)); }
            catch (error) { console.warn(`[CONTROLLER] Initialization of ${name} failed: ${error.message}`); }
        }
        const targets = new Map(this.controllerEngine.padMappings().map(({ trackIdx, slot }) =>
            [`${trackIdx}:${slot}`, { trackIdx, slot }]));
        for (const { trackIdx, slot } of targets.values()) {
            for (const bytes of this.controllerEngine.feedbackMessagesFor(name, trackIdx, slot, 'off')) {
                try { output.sendMessage(Buffer.from(bytes)); }
                catch (error) { console.warn(`[CONTROLLER] LED reset on ${name} failed: ${error.message}`); }
            }
        }
        // Restore the actual state (playing/recorded/recording),
        // computed from the DAW — including pads with a recording that are not playing.
        for (const { trackIdx, slot } of targets.values()) {
            const state = this._padLedStateFor(trackIdx, slot);
            for (const bytes of this.controllerEngine.feedbackMessagesFor(name, trackIdx, slot, state)) {
                try { output.sendMessage(Buffer.from(bytes)); }
                catch (error) { console.warn(`[CONTROLLER] LED restore on ${name} failed: ${error.message}`); }
            }
        }
    }
    cleanup() {
        // Stop hot-plug detection
        if (this._hotplugCheckInterval) {
            clearInterval(this._hotplugCheckInterval);
            this._hotplugCheckInterval = null;
        }
        if (this._externalClockTimeout) {
            clearTimeout(this._externalClockTimeout);
            this._externalClockTimeout = null;
        }
        if (this._recordingStopTimer) {
            clearTimeout(this._recordingStopTimer);
            this._recordingStopTimer = null;
        }
        this.daw?._stopMetronome();
        this.metronomeCtrl?.kill();
        if (this.outputCtrl !== this.metronomeCtrl) this.outputCtrl?.kill();

        this._stopAllClipPlayback();
        this._stopPadClock();
        for (const [, input] of this.inputs || []) {
            if (input._handler) input.off('message', input._handler);
            try { input.closePort(); } catch(e) {}
        }
        for (const [, output] of this.outputs || []) {
            try { output.closePort(); } catch(e) {}
        }
        // Close persistent enumeration objects
        if (this._enumIn) { try { this._enumIn.closePort(); } catch(e) {} this._enumIn = null; }
        if (this._enumOut) { try { this._enumOut.closePort(); } catch(e) {} this._enumOut = null; }
    }
    
    // ---- Hot-plug: rebuild ports when devices are connected/disconnected ----
    _handleHotplug() {
        console.log('[WORKER] Hot-plug event detected, rescanning...');
        this._enumeratePorts();
    }
    
    // ---- Rebuild mappings from config ----
    rebuildMappings() {
        if (!this._config || !this._config.mappings) return;
        
        this._mappings.clear();
        for (const [name, mapping] of Object.entries(this._config.mappings)) {
            this._buildMapping(name, mapping);
        }
        console.log('[WORKER] Mappings rebuilt');
    }
    
    // ---- Sessions: save/load recordings to disk (sessions/*.json) ----
    _sessionNameOf(rawName) {
        const base = String(rawName || '').replace(/\.json$/, '').replace(/[/\\]+/g, '').trim();
        const clean = base.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/^\.+/, '').slice(0, 64);
        return clean ? clean : '';
    }

    _sessionsDir() {
        const dir = path.join(__dirname, 'sessions');
        try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
        return dir;
    }

    _listSessions() {
        let names = [];
        let recent = [];
        try {
            const dir = this._sessionsDir();
            const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
            names = files.map((f) => f.slice(0, -5)).sort();
            // Top 3 for the header: the sessions last loaded or saved here; while fewer than 3 have
            // been, the rest are the most recently written files.
            const used = this._recentSessions().filter((name) => names.includes(name));
            const others = files
                .map((f) => ({ name: f.slice(0, -5), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
                .sort((a, b) => b.mtime - a.mtime)
                .map((e) => e.name)
                .filter((name) => !used.includes(name));
            recent = [...used, ...others].slice(0, 3);
        } catch (_) {}
        if (parentPort) parentPort?.postMessage({ type: 'daw_session_list', sessions: names, recent });
        return { sessions: names, recent };
    }

    // Names of the sessions loaded or saved, latest first. Kept in its own file: file times change
    // when sessions are copied, converted or pulled from git. Not *.json, so it is not listed as one.
    _recentSessions() {
        try {
            const list = JSON.parse(fs.readFileSync(path.join(this._sessionsDir(), '.recent'), 'utf8'));
            return Array.isArray(list) ? list.filter((name) => typeof name === 'string') : [];
        } catch (_) { return []; }
    }

    _noteRecentSession(name) {
        const list = [name, ...this._recentSessions().filter((other) => other !== name)].slice(0, 10);
        try {
            fs.writeFileSync(path.join(this._sessionsDir(), '.recent'), JSON.stringify(list));
        } catch (error) { console.error(`[DAW] Could not remember the recent session: ${error.message}`); }
    }

    // The preset name travels with the number (and is saved in sessions) while the same preset stays selected.
    _rememberDeviceProgram(target, channel, program, name) {
        this._devicePrograms ??= new Map();
        const key = `${deviceChannelKey(target)}:${channel}`;
        const known = this._devicePrograms.get(key);
        const kept = name ?? (known?.program === program ? known.name : undefined);
        this._devicePrograms.set(key, kept ? { target, channel, program, name: kept } : { target, channel, program });
    }

    // What leaves the worker (state, session files) counts presets from 1, like every list and tool;
    // the 0-based index stays inside.
    _exportDevicePresets() {
        return [...(this._devicePrograms?.values() || [])].map(({ target, channel, program, name }) =>
            ({ target, channel, preset: program + 1, ...(name ? { presetName: name } : {}) }));
    }

    // Bank Select sent by another program (mcpi, a script): remembered until the Program Change that uses it.
    _noteBankSelect(target, channel, cc, value) {
        this._presetNames ??= new PresetNames(devicesFolder());
        if (this._presetNames.bankInfo(target)?.cc !== cc) return;
        this._bankSelects ??= new Map();
        this._bankSelects.set(`${deviceChannelKey(target)}:${channel}`, value);
    }

    // The full preset index (bank * size + program) a bare Program Change selects: the bank is the last one
    // selected on that channel, else the bank of the preset the synth is on.
    _presetIndex(target, channel, program) {
        this._presetNames ??= new PresetNames(devicesFolder());
        const info = this._presetNames.bankInfo(target);
        if (!info) return program;
        const size = info.size || 128;
        const key = `${deviceChannelKey(target)}:${channel}`;
        const bank = this._bankSelects?.get(key) ?? Math.floor((this._devicePrograms?.get(key)?.program ?? 0) / size);
        const index = bank * size + program;
        return program < size && presetExists(info, index) ? index : program;
    }

    // A name the device reported for the preset that is currently selected on that channel.
    _noteDevicePresetName({ target, channel, program, name }) {
        const entry = this._devicePrograms?.get(`${deviceChannelKey(target)}:${channel}`);
        if (entry?.program === program && typeof name === 'string' && name) entry.name = name;
    }

    // Select a preset by full index (bank * 128 + program): Bank Select CC first when the
    // device has more than 128 presets, then Program Change, then the name request.
    // With `name` (restored from a session) the preset is selected without asking the device for it again.
    _sendPreset(target, channel, index, name) {
        const output = this.outputs.get(target);
        this._presetNames ??= new PresetNames(devicesFolder());
        const bank = this._presetNames.bankInfo(target);
        if (!output || !presetExists(bank, index)) return false;
        if (bank) for (const bytes of bankSelectMessages(bank, channel, index)) output.sendMessage(Buffer.from(bytes));
        output.sendMessage(Buffer.from([0xC0 | (channel - 1), presetPosition(bank, index).program]));
        console.log(`[MIDI] [PRESET] ${target} ch${channel} -> preset ${index + 1}${bank ? ` (bank select CC${bank.cc} ${presetPosition(bank, index).bank}, MIDI program change ${presetPosition(bank, index).program})` : ''}`);
        this._rememberDeviceProgram(target, channel, index, name);
        this._bankSelects?.delete(`${deviceChannelKey(target)}:${channel}`);
        // The synth loaded a fresh sound, so earlier knob tweaks on this channel no longer apply.
        this._forgetDeviceControls(target, channel);
        if (name) {
            parentPort?.postMessage({ type: 'preset-name', target, channel, program: index, name });
            return true;
        }
        const request = this._presetNames.request(target, channel, index);
        if (request) {
            output.sendMessage(Buffer.from(request));
            // A synth that is busy loading the new sound can miss this request; ask again until it answers.
            this._retryPresetName(target, channel, index);
        }
        return true;
    }

    // Last CC value sent to each instrument parameter (from the UI knobs, pads and graphs).
    // Saved with the session so loading it brings the sound back.
    _rememberDeviceControl(target, channel, cc, value) {
        this._forgetNrpnOfCc(target, channel, cc);
        (this._controlMoves ??= new Map()).set(`${deviceChannelKey(target)}:${channel}:${cc}`, performance.now());
        this._deviceControls ??= new Map();
        this._deviceControls.set(`${deviceChannelKey(target)}:${channel}:${cc}`, { target, channel, cc, value });
    }

    // A synth ignores a repeated Program Change for the sound it already has, so switch briefly to the
    // neighbouring sound (nothing remembered or named) and then select the real one again. The user's own sounds
    // may have no neighbour: `factory` is a preset of the same track to switch to.
    _reloadPreset(target, channel, index, name, factory = 0) {
        const output = this.outputs.get(target);
        this._presetNames ??= new PresetNames(devicesFolder());
        const bank = this._presetNames.bankInfo(target);
        const total = bank?.programs ?? 128;
        const other = index + 1 < total ? index + 1 : index < total ? index - 1 : factory;
        if (output && other >= 0) {
            if (bank) for (const bytes of bankSelectMessages(bank, channel, other)) output.sendMessage(Buffer.from(bytes));
            output.sendMessage(Buffer.from([0xC0 | (channel - 1), presetPosition(bank, other).program]));
        }
        setTimeout(() => {
            try { if (this._sendPreset(target, channel, index, name)) this._broadcastState(); }
            catch (error) { console.error(`[MIDI] Preset reload failed for ${target}:`, error.message); }
        }, 150);
    }

    // Last 14-bit value written to each NRPN parameter (patch editing over MCP), saved with the
    // session like the CC values. Kept apart from them: the four CCs of an NRPN write are not knob values.
    _rememberDeviceNrpn(target, channel, nrpn, raw) {
        this._deviceNrpns ??= new Map();
        this._deviceNrpns.set(`${deviceChannelKey(target)}:${channel}:${nrpn}`, { target, channel, nrpn, raw });
    }

    // One NRPN write: number MSB/LSB (CC 99/98), then value MSB/LSB (CC 6/38).
    _sendNrpn(target, channel, nrpn, raw) {
        const status = 0xB0 | (channel - 1);
        this._queueNrpn(target, [[status, 99, nrpn >> 7], [status, 98, nrpn & 127], [status, 6, raw >> 7], [status, 38, raw & 127]]);
        this._rememberDeviceNrpn(target, channel, nrpn, raw);
    }

    // NRPN traffic goes out paced, in order: a whole patch at once (~850 CCs) overruns a synth's MIDI
    // input now and then, and a lost CC 99/98 sends the next value to the wrong parameter.
    _queueNrpn(target, messages) {
        (this._nrpnQueue ??= []).push({ target, messages });
        if (!this._nrpnDraining) this._drainNrpnQueue();
    }

    // Sends one burst, then stays busy for a gap even when the queue ran dry, so writes that arrive one by one
    // (each from its own call) are paced too.
    _drainNrpnQueue() {
        if (!this._nrpnQueue.length) {
            this._nrpnDraining = false;
            return;
        }
        this._nrpnDraining = true;
        for (let i = 0; i < NRPN_BURST && this._nrpnQueue.length; i++) {
            const { target, messages } = this._nrpnQueue.shift();
            const output = this.outputs.get(target);
            if (!output) continue;
            try { for (const bytes of messages) output.sendMessage(Buffer.from(bytes)); }
            catch (error) { console.error(`[MIDI] NRPN send failed for ${target}:`, error.message); }
        }
        setTimeout(() => this._drainNrpnQueue(), NRPN_GAP_MS).unref?.();
    }

    // The sequencers inside the connected instruments (device-sequencers.js). Made at once: an instrument may tell of a
    // change on its own panel before anything was asked.
    _sequencerHub() {
        return this._sequencers ??= new DeviceSequencers({
            daw: this.daw, folder: path.join(__dirname, 'device_patterns'),
            protocolOf: target => this._deviceCatalog().mapFor(target)?.sequencer,
            samplerOf: target => this._deviceCatalog().mapFor(target)?.sampler,
            samplesOf: target => this._deviceCatalog().mapFor(target)?.samples ?? [],
            wavesOf: target => this._factoryWaves(target),
            padAudio: new PadAudio(path.join(__dirname, 'samples', 'pads')),
            send: (target, bytes) => {
                const output = this.outputs.get(target);
                if (!output) throw new SequencerError(`no output "${target}"`);
                output.sendMessage(Buffer.from(bytes));
            },
            onPartType: (target, part, value) => parentPort?.postMessage({ type: 'device_part_type', target, part, value }),
            onScene: target => this._sceneChanged(target),
            onSongModeLeft: target => this._songModeLeft(target),
            onSound: (target, part) => parentPort?.postMessage({ type: 'device_part_sound', target, part }),
            onControl: (target, channel, cc, value) => this._deviceMoved(target, channel, cc, value),
            // An imported track's sound: remembered as the preset of its channel, with its name, as a choice in the list is.
            onPreset: (target, channel, preset) => {
                const name = this._deviceCatalog().forPort(target)?.presets?.presets?.[String(preset)]?.name;
                this._rememberDeviceProgram(target, channel, preset - 1, name);
            },
        });
    }

    // The outlines of the factory samples of an instrument, in the order of its list: [[length, peaks], ...] (scripts/record-waves.mjs).
    _factoryWaves(target) {
        this._deviceCatalog();   // it knows the instruments
        const id = deviceOfPort(target)?.id;
        this._waveFiles ??= new Map();
        if (id && !this._waveFiles.has(id)) {
            let waves = null;
            try { waves = JSON.parse(fs.readFileSync(path.join(__dirname, 'device_waves', `${id}.json`), 'utf8')).waves; }
            catch (error) { if (error.code !== 'ENOENT') console.error(`[SAMPLER] device_waves/${id}.json: ${error.message}`); }
            this._waveFiles.set(id, waves);
        }
        return this._waveFiles.get(id) ?? null;
    }

    // Writes outside the song mode of the instrument and goes back into it at the end, after a failure too.
    async _outsideSongMode(target, write) {
        const { paused } = await this._askSampler(target, 'song_pause');
        if (!paused) return write();
        let result, back;
        try { result = await write(); } finally {
            back = await this._askSampler(target, 'song_resume').then(() => true, error => { console.error(`[SEQUENCER] ${error.message}`); return false; });
        }
        return { ...result, songModeLeft: !back };
    }

    async _runSequencer({ target, op, args = {} }) {
        if (op === 'sampler_keep') return this._keepPadsOf(target, { force: true });
        const result = await this._sequencerHub().run(target, op, op === 'sampler_restore' ? { pads: this._padsToRestore(target) } : args || {});
        if (op === 'replace_project') Object.assign(result, await this._sendKeptPads(target));
        return result;
    }

    // Requests for the sequencer inside an instrument (see device-sequencers.js); the answer carries the request's id.
    async _sequencerRequest(msg) {
        const reply = result => parentPort?.postMessage({ type: 'device_sequencer_result', id: msg.id, ...result });
        try {
            const asked = performance.now();
            const run = () => this._runSequencer(msg);
            const result = WRITES_PROJECT.has(msg.op) ? await this._outsideSongMode(msg.target, run) : await run();
            if (result.controls) this._deviceStateRead(msg.target, result, asked, msg.args?.sent);
            reply({ ok: true, ...result });
        } catch (error) {
            console.error('[SEQUENCER]', error instanceof SequencerError ? `${msg.op}: ${error.message}` : error);
            reply({ ok: false, error: error.message });
        }
        if (!msg.op.startsWith('sampler_') && msg.op !== 'quiet_state') this._broadcastState();   // the pads are not part of the DAW
    }

    // A setting changed on the instrument itself: shown on the pages. It tells all its settings after a change of project as
    // well, so nothing here says that somebody turned a knob: a session, which sends its values again when it is loaded, gets
    // none of them, only those set from the DAW follow. A knob sends many values a second: only the newest goes on, every CONTROL_GAP_MS.
    _deviceMoved(target, channel, cc, value) {
        const control = this._deviceCatalog().mapFor(target)?.controls?.find(c => c.cc === cc);
        if (!control) return;
        this._movedControls ??= new Map();
        const at = control.channel ?? channel;
        this._movedControls.set(`${target}:${at}:${cc}`, { target, channel: at, cc, value });
        (this._controlMoves ??= new Map()).set(`${deviceChannelKey(target)}:${at}:${cc}`, performance.now());
        this._movedTimer ??= setTimeout(() => {
            this._movedTimer = null;
            const controls = [...this._movedControls.values()];
            this._movedControls.clear();
            for (const c of controls) {
                const known = this._deviceControls?.get(`${deviceChannelKey(c.target)}:${c.channel}:${c.cc}`);
                if (known) known.value = c.value;
            }
            parentPort?.postMessage({ type: 'device_controls_moved', controls });
        }, CONTROL_GAP_MS);
    }

    // What was read from an instrument replaces what is remembered of it: its presets (`sounds`) and the values of knobs moved
    // earlier. Knobs nobody moved are not remembered: a session keeps only those that were. A knob moved while the reading
    // (begun at `asked`) went on has a newer value than the one read, which is taken out of `controls`. So are the values a session
    // has just `sent`: the instrument rounds some, and the session would change a little each time it is loaded and saved.
    _deviceStateRead(target, { controls, sounds = {} }, asked, sent = false) {
        const catalog = this._deviceCatalog().forPort(target)?.presets?.presets;
        for (const [part, preset] of Object.entries(sounds)) {
            const channel = Number(part), known = this._devicePrograms?.get(`${deviceChannelKey(target)}:${channel}`);
            if (known?.program === preset - 1) continue;
            this._forgetDeviceControls(target, channel);
            this._rememberDeviceProgram(target, channel, preset - 1, catalog?.[String(preset)]?.name);
        }
        for (const [part, values] of Object.entries(controls)) for (const [cc, value] of Object.entries(values)) {
            const key = `${deviceChannelKey(target)}:${part}:${cc}`, known = this._deviceControls?.get(key);
            if (this._controlMoves?.get(key) >= asked || (sent && known)) delete values[cc];
            else if (known) known.value = value;
        }
    }

    _deviceCatalog() { return this._catalog ??= new DeviceCatalog(devicesFolder()); }

    // Patch read-back: the NRPN write `controls_nrpn.patchRequest` of its configuration makes a device send its
    // whole current patch as NRPN writes on the channel (a device without it cannot be read). They are collected until the device goes quiet, then reported to the server as [nrpn, raw].
    _startNrpnRead(id, target, channel, onDone) {
        const output = this.outputs.get(target);
        const request = this._deviceCatalog().mapFor(target)?.controls_nrpn?.patchRequest;
        if (!output || !request) {
            const error = output ? `"${target}" cannot send its patch` : `no output "${target}"`;
            if (onDone) onDone([]); else parentPort?.postMessage({ type: 'nrpn_read_result', id, values: [], error });
            return;
        }
        this._nrpnReads ??= new Map();
        const key = `${deviceChannelKey(target)}:${channel}`;
        this._finishNrpnRead(key);
        const read = { id, values: new Map(), number: [0, 0], msb: 0, quiet: null, onDone };
        read.timeout = setTimeout(() => this._finishNrpnRead(key), NRPN_READ_TIMEOUT_MS);
        this._nrpnReads.set(key, read);
        // Queued behind any NRPN writes still going out, so the dump shows them.
        const status = 0xB0 | (channel - 1);
        this._queueNrpn(target, [[status, 99, request.nrpn >> 7], [status, 98, request.nrpn & 127], [status, 6, request.value >> 7], [status, 38, request.value & 127]]);
    }

    _finishNrpnRead(key) {
        const read = this._nrpnReads?.get(key);
        if (!read) return;
        clearTimeout(read.timeout);
        clearTimeout(read.quiet);
        this._nrpnReads.delete(key);
        if (read.onDone) read.onDone([...read.values]);
        else parentPort?.postMessage({ type: 'nrpn_read_result', id: read.id, values: [...read.values] });
    }

    // True when an incoming message is part of a patch read in progress; it is consumed, not routed on
    // (all-to-all routing would otherwise echo the whole patch to every output).
    _takeNrpnReadMessage(deviceName, bytes) {
        if (!this._nrpnReads?.size || (bytes[0] & 0xF0) !== 0xB0 || bytes.length < 3) return false;
        const key = `${deviceChannelKey(deviceName)}:${(bytes[0] & 15) + 1}`;
        const read = this._nrpnReads.get(key);
        if (!read || ![99, 98, 6, 38].includes(bytes[1])) return false;
        if (bytes[1] === 99) read.number[0] = bytes[2];
        else if (bytes[1] === 98) read.number[1] = bytes[2];
        else if (bytes[1] === 6) read.msb = bytes[2];
        else read.values.set((read.number[0] << 7) | read.number[1], (read.msb << 7) | bytes[2]);
        clearTimeout(read.quiet);
        read.quiet = setTimeout(() => this._finishNrpnRead(key), NRPN_READ_QUIET_MS);
        return true;
    }

    // After a preset reload: read the patch the synth now plays and send it back, so the router remembers
    // every NRPN value (UI knobs, sessions) as the synth has it.
    _resyncNrpnPatch(target, channel) {
        this._startNrpnRead(null, target, channel, values => {
            for (const [nrpn, raw] of values) {
                this._rememberDeviceNrpn(target, channel, nrpn, raw);   // remembered only: the synth already plays these
            }
            this._broadcastState();
        });
    }

    // A CC that moves a parameter which also has an NRPN makes the remembered NRPN value stale (the session
    // would send it again over the CC): forget that NRPN, the CC value stays.
    _forgetNrpnOfCc(target, channel, cc) {
        if (!this._deviceNrpns?.size) return;
        const control = this._deviceCatalog().mapFor(target)?.controls_cc?.find(c => c.cc === cc && c.nrpn !== undefined);
        if (control) this._deviceNrpns.delete(`${deviceChannelKey(target)}:${channel}:${control.nrpn}`);
    }

    // Drop the remembered knob and NRPN values of one channel (a preset reload discards them). The volume and
    // pan of a part (`header` in the map) are not part of its sound: the synth keeps them, so they stay.
    _forgetDeviceControls(target, channel) {
        const prefix = `${deviceChannelKey(target)}:${channel}:`;
        const mixer = new Set((this._deviceCatalog().mapFor(target)?.controls || []).filter(c => c.header).map(c => `${prefix}${c.cc}`));
        for (const key of [...(this._deviceControls?.keys() || [])]) if (key.startsWith(prefix) && !mixer.has(key)) this._deviceControls.delete(key);
        for (const key of [...(this._deviceNrpns?.keys() || [])]) if (key.startsWith(prefix)) this._deviceNrpns.delete(key);
    }

    _restoreDeviceNrpns(nrpns) {
        this._deviceNrpns = new Map();
        for (const n of Array.isArray(nrpns) ? nrpns : []) {
            if (typeof n?.target !== 'string' || !Number.isInteger(n.channel) || n.channel < 1 || n.channel > 16 ||
                !Number.isInteger(n.nrpn) || n.nrpn < 0 || n.nrpn > 16383 || !Number.isInteger(n.raw) || n.raw < 0 || n.raw > 16383) continue;
            const candidates = [...this.outputs.keys()].filter(name => deviceChannelKey(name) === deviceChannelKey(n.target));
            const target = this.outputs.has(n.target) ? n.target : candidates.length === 1 ? candidates[0] : null;
            if (!target) { this._rememberDeviceNrpn(n.target, n.channel, n.nrpn, n.raw); continue; }
            try { this._sendNrpn(target, n.channel, n.nrpn, n.raw); }
            catch (error) { console.error(`[MIDI] Session NRPN restore failed for ${target}:`, error.message); }
        }
    }

    _restoreDeviceControls(controls) {
        this._deviceControls = new Map();
        for (const c of Array.isArray(controls) ? controls : []) {
            if (typeof c?.target !== 'string' || !Number.isInteger(c.channel) || c.channel < 1 || c.channel > 16 ||
                !Number.isInteger(c.cc) || c.cc < 0 || c.cc > 119 || !Number.isInteger(c.value) || c.value < 0 || c.value > 127) continue;
            const candidates = [...this.outputs.keys()].filter(name => deviceChannelKey(name) === deviceChannelKey(c.target));
            const target = this.outputs.has(c.target) ? c.target : candidates.length === 1 ? candidates[0] : null;
            this._rememberDeviceControl(target || c.target, c.channel, c.cc, c.value);
            if (!target) continue;
            try { this.outputs.get(target).sendMessage(Buffer.from([0xB0 | (c.channel - 1), c.cc, c.value])); }
            catch (error) { console.error(`[MIDI] Session control restore failed for ${target}:`, error.message); }
        }
        this._deviceControlsRev = (this._deviceControlsRev || 0) + 1;
    }

    // Returns how many ms the restore takes: a synth (the Blofeld with several parts) needs time to load
    // each sound and drops what arrives meanwhile, so the sounds go out one after another.
    _restoreDevicePrograms(presets) {
        this._devicePrograms = new Map();
        const token = this._restoreToken = (this._restoreToken || 0) + 1;
        let index = 0;
        for (const saved of Array.isArray(presets) ? presets : []) {
            // Sessions saved before presets were counted from 1 hold a 0-based `program` and `name`.
            const preset = { target: saved?.target, channel: saved?.channel,
                program: Number.isInteger(saved?.preset) ? saved.preset - 1 : saved?.program,
                name: saved?.presetName ?? saved?.name };
            if (typeof preset.target !== 'string' || !Number.isInteger(preset.channel) || preset.channel < 1 || preset.channel > 16 ||
                !Number.isInteger(preset.program) || preset.program < 0 || preset.program > 16383) continue;
            const candidates = [...this.outputs.keys()].filter(name => deviceChannelKey(name) === deviceChannelKey(preset.target));
            const target = this.outputs.has(preset.target) ? preset.target : candidates.length === 1 ? candidates[0] : null;
            this._presetNames ??= new PresetNames(devicesFolder());
            const name = typeof preset.name === 'string'
                ? this._presetNames.tidy(preset.target, preset.name.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 64)) : '';
            this._rememberDeviceProgram(target || preset.target, preset.channel, preset.program, name || undefined);
            if (!target) continue;
            const send = () => {
                // Skip if another session was loaded or the sound was changed in the meantime.
                if (token !== this._restoreToken) return;
                const current = this._devicePrograms?.get(`${deviceChannelKey(target)}:${preset.channel}`);
                if (current && current.program !== preset.program) return;
                try {
                    // A saved name is trusted: only the number is sent, no name request.
                    this._sendPreset(target, preset.channel, preset.program, name || undefined);
                } catch (error) { console.error(`[MIDI] Session preset restore failed for ${target}:`, error.message); }
            };
            if (index === 0) send();
            else setTimeout(send, index * PRESET_RESTORE_GAP_MS).unref?.();
            index++;
        }
        return index * PRESET_RESTORE_GAP_MS;
    }

    // A synth that is busy loading a preset (and the CCs sent right after it) can miss the first
    // name request, so ask again a little later until the name has come back.
    _retryPresetName(target, channel, program) {
        for (const delay of [250, 750, 1500, 3000]) {
            const timer = setTimeout(() => {
                const pending = this._presetNames?.pending.get(deviceChannelKey(target));
                const current = this._devicePrograms?.get(`${deviceChannelKey(target)}:${channel}`);
                if (!pending || pending.program !== program || current?.program !== program) return;
                const output = this.outputs.get(target);
                const request = this._presetNames.request(target, channel, program);
                if (output && request) output.sendMessage(Buffer.from(request));
            }, delay);
            timer.unref?.();
        }
    }

    // The outcome of a save, load or delete, for a caller that waits for it (MCP).
    _answerSession(id, result) {
        if (id !== undefined) parentPort?.postMessage({ type: 'daw_session_result', id, ...result });
    }

    _saveSession(rawName) {
        try {
            const name = this._sessionNameOf(rawName);
            if (!name) throw new Error('invalid session name');
            const file = path.join(this._sessionsDir(), `${name}.json`);
            const data = this.daw.toData();
            data.devicePresets = this._exportDevicePresets();
            data.deviceControls = [...(this._deviceControls?.values() || [])];
            data.deviceNrpns = [...(this._deviceNrpns?.values() || [])];
            // Parts of multitimbral instruments (Blofeld) with their MIDI channels.
            data.deviceParts = Object.fromEntries(Object.entries(this._deviceChannels || {}).filter(([key]) => key.includes('#')));
            if (this._keptPads?.size) data.samplerPads = [...this._keptPads].map(([device, pads]) => ({ device, pads }));
            const notes = data.tracks.reduce(
                (sum, t) => sum + t.clips.reduce((s, c) => s + c.notes.length, 0), 0);
            const overwritten = fs.existsSync(file);
            fs.writeFileSync(file, JSON.stringify(data, null, 2));
            console.log(`[DAW] Session saved: ${name} (${notes} notes)`);
            this._noteRecentSession(name);
            this._sessionName = name;
            this._broadcastState();
            this._listSessions();
            this._keepSessionPads();
            return { ok: true, name, notes, overwritten };
        } catch (error) {
            console.error(`[DAW] Session save failed: ${error.message}`);
            if (parentPort) parentPort?.postMessage({ type: 'daw_session_error', name: String(rawName || ''), error: error.message });
            return { ok: false, error: error.message };
        }
    }

    _loadSession(rawName) {
        try {
            const name = this._sessionNameOf(rawName);
            if (!name) throw new Error('invalid session name');
            const file = path.join(this._sessionsDir(), `${name}.json`);
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));

            // Stop clip playback before restoring session content.
            this._stopAllClipPlayback();
            if (this._recordingStopTimer) {
                clearTimeout(this._recordingStopTimer);
                this._recordingStopTimer = null;
            }
            this._endScene();
            this.daw.loadData(data);
            if (data.deviceParts && typeof data.deviceParts === 'object') parentPort?.postMessage({ type: 'session-device-parts', parts: data.deviceParts });
            const wait = this._restoreDevicePrograms(data.devicePresets);
            const token = this._restoreToken;
            const restoreEdits = () => {
                this._restoreDeviceControls(data.deviceControls);
                this._restoreDeviceNrpns(data.deviceNrpns);
            };
            if (wait > 0) {
                // Knob and NRPN values go out after the last sound has loaded; loading a sound would reset them.
                setTimeout(() => { if (token === this._restoreToken) { restoreEdits(); this._broadcastState(); } }, wait).unref?.();
            } else restoreEdits();
            this._transportPlaying = false;
            this._sessionName = name;
            this._setKeptPads(keptIn(data.samplerPads));
            this._clearStaleRecordingFeedback();
            this._refreshPadLeds();
            this._syncPadClock();
            this._broadcastState();
            console.log(`[DAW] Session loaded: ${name}`);
            this._noteRecentSession(name);
            this._listSessions();
            this._comparePads();
            return { ok: true, name };
        } catch (error) {
            console.error(`[DAW] Session load failed: ${error.message}`);
            if (parentPort) parentPort?.postMessage({ type: 'daw_session_error', name: String(rawName || ''), error: error.message });
            return { ok: false, error: error.code === 'ENOENT' ? `no session "${rawName}"` : error.message };
        }
    }

    // ---- The samples on the pads of sampler tracks go with the session (kept-pads.js) ----

    // Another session, or none: [{ device, pads }] is what its file has.
    _setKeptPads(kept) {
        this._keptPads = new Map(kept.map(({ device, pads }) => [device, pads]));
        this._sequencers?.padsChanged.clear();
        this._tellKeptPads();
    }

    // The pages get which samples they are; `news` is about one instrument, for the status line.
    _tellKeptPads(news = {}) {
        parentPort?.postMessage({ type: 'session_pads', session: this._sessionName ?? null, ...news,
            kept: [...this._keptPads ?? []].map(([device, pads]) => ({ device, pads: pads.map(({ pad, name, sample, length, empty }) => ({ pad, name, sample, length, empty })) })) });
    }

    _samplerPorts() { return [...this.outputs?.keys() ?? []].filter(target => driverFor(this._deviceCatalog().mapFor(target)?.sequencer)?.sampler); }

    // The instrument may be answering something else, as after a session was loaded.
    async _askSampler(target, op, args) {
        for (let tries = 8; ; tries--) {
            try { return await this._sequencerHub().run(target, op, args); }
            catch (error) { if (!tries || !/still busy/.test(error.message)) throw error; }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }

    // Reads the pads and writes them into the file of the open session; its other content stays as it was saved.
    async _keepPadsOf(target, { force = false } = {}) {
        const name = this._sessionName, map = this._keptPads ??= new Map(), device = deviceName(target);
        if (!name) throw new SequencerError('Save the session first: the samples are kept with it');
        const result = await this._askSampler(target, 'sampler_keep', { was: map.get(device), force });
        if (this._keptPads !== map || this._sessionName !== name) throw new SequencerError('Another session was opened meanwhile');
        if (result.kept) {
            const file = path.join(this._sessionsDir(), `${name}.json`), data = JSON.parse(fs.readFileSync(file, 'utf8'));
            map.set(device, result.kept);
            data.samplerPads = [...map].map(([device, pads]) => ({ device, pads }));
            fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
            fs.renameSync(`${file}.tmp`, file);
        }
        const { pads, kept, ...news } = result;
        this._tellKeptPads({ target, event: kept ? 'kept' : 'left', ...news });
        return { pads, ...news };
    }

    // After a save, which does not wait for the instrument.
    async _keepSessionPads() {
        for (const target of this._samplerPorts()) await this._keepPadsOf(target).catch(error => {
            console.error(`[SAMPLER] The pads were not kept with the session: ${error.message}`);
            this._tellKeptPads({ target, event: 'failed', error: error.message });
        });
    }

    async _comparePads() {
        const map = this._keptPads;
        for (const target of this._samplerPorts()) {
            const was = map.get(deviceName(target));
            if (was) await this._askSampler(target, 'sampler_keep', { was, look: true })
                .then(({ different }) => { if (map === this._keptPads) this._tellKeptPads({ target, event: 'loaded', different }); }, error => console.error(`[SAMPLER] The pads were not compared: ${error.message}`));
        }
    }

    // The samples go to the instrument with the whole session. Its patterns are there already when they fail.
    async _sendKeptPads(target) {
        const pads = this._keptPads?.get(deviceName(target));
        if (!pads) return {};
        try {
            const { restored, failed } = await this._askSampler(target, 'sampler_restore', { pads, spare: true });
            return { samples: restored, ...(failed.length ? { samplesError: `the router does not have the audio of pad ${failed.map(f => f.pad).join(', ')}` } : {}) };
        } catch (error) { return { samplesError: error.message }; }
    }

    _padsToRestore(target) {
        const pads = this._keptPads?.get(deviceName(target));
        if (!pads) throw new SequencerError('This session has no samples kept for the pads');
        return pads;
    }

    _deleteSession(rawName) {
        const name = this._sessionNameOf(rawName);
        let result = { ok: false, error: 'invalid session name' };
        if (name) {
            try {
                fs.unlinkSync(path.join(this._sessionsDir(), `${name}.json`));
                console.log(`[DAW] Session deleted: ${name}`);
                if (this._sessionName === name) { this._sessionName = null; this._broadcastState(); }
                result = { ok: true, name };
            } catch (error) {
                console.error(`[DAW] Session delete failed: ${error.message}`);
                result = { ok: false, error: error.code === 'ENOENT' ? `no session "${rawName}"` : error.message };
            }
        }
        this._listSessions();
        return result;
    }

    // ---- Panic: send All Notes Off to all outputs on all channels ----
    sendPanicNoteOff(immediate = false) {
        if (!this.outputs || this.outputs.size === 0) return;
        console.log('[WORKER] Sending All Notes Off to all outputs...');
        try {
            this.outputs.forEach((out) => {
                for (let channel = 0; channel < 16; channel++) {
                    if (immediate) out.sendMessage(Buffer.from([0xB0 | channel, 64, 0]));
                    out.sendMessage(Buffer.from([0xB0 | channel, 123, 0]));
                    if (immediate) out.sendMessage(Buffer.from([0xB0 | channel, 120, 0]));
                }
            });
            console.log('[WORKER] All Notes Off sent');
        } catch (e) {
            console.error('[WORKER] All Notes Off failed:', e.message);
        }
    }
}

export { MIDIRouterWorker };

if (parentPort) {
    const worker = new MIDIRouterWorker();
    parentPort.on('message', (msg) => {
    if (msg.type === 'shutdown') {
        // Send a panic note-off before shutting down to release held notes
        worker.sendPanicNoteOff();
        worker.cleanup();
        // Force exit after 1 second to prevent blocking
        setTimeout(() => process.exit(0), 1000);
        process.exit(0);
    } else if (msg.type.startsWith('daw_')) {
        worker.handleDawControl(msg);
    } else if (msg.type === 'ui_keyboard_input') {
        if (Number.isInteger(msg.channel) && msg.channel >= 1 && msg.channel <= 16) {
            worker._uiKeyboardInput = { active: msg.active === true, channel: msg.channel };
        }
    } else if (msg.type === 'device_channels') {
        worker._deviceChannels = msg.channels && typeof msg.channels === 'object' ? msg.channels : {};
    } else if (msg.type === 'midi_performance') {
        worker._handleUiPerformance(msg);
    } else if (msg.type === 'net_smoothing') {
        (worker.netSmoother ??= new NetworkSmoother('auto')).setMode(msg.mode);
    } else if (msg.type === 'device_sequencer') {
        worker._sequencerRequest(msg);
    } else if (msg.type === 'nrpn_read') {
        if (Number.isInteger(msg.channel) && msg.channel >= 1 && msg.channel <= 16) {
            try { worker._startNrpnRead(msg.id, msg.target, msg.channel); }
            catch (e) { console.error(`[MIDI] NRPN read failed for ${msg.target}:`, e.message); }
        }
    } else if (msg.type === 'nrpn_send') {
        // NRPN writes from the MCP server: [{ nrpn, raw }] on one channel, remembered for the session.
        if (worker.outputs.has(msg.target) && Number.isInteger(msg.channel) && msg.channel >= 1 && msg.channel <= 16 && Array.isArray(msg.writes)) {
            try {
                for (const { nrpn, raw } of msg.writes) {
                    if (Number.isInteger(nrpn) && nrpn >= 0 && nrpn <= 16383 && Number.isInteger(raw) && raw >= 0 && raw <= 16383) worker._sendNrpn(msg.target, msg.channel, nrpn, raw);
                }
            } catch (e) { console.error(`[MIDI] NRPN send failed for ${msg.target}:`, e.message); }
        }
    } else if (msg.type === 'reload_devices') {
        // A device was imported or removed: read the maps again when they are needed next.
        worker._presetNames = worker._catalog = undefined;
    } else if (msg.type === 'forget_controls') {
        if (typeof msg.target === 'string' && Number.isInteger(msg.channel)) worker._forgetDeviceControls(msg.target, msg.channel);
    } else if (msg.type === 'remember_nrpn_patch') {
        if (typeof msg.target === 'string' && Number.isInteger(msg.channel) && Array.isArray(msg.values)) {
            const prefix = `${deviceChannelKey(msg.target)}:${msg.channel}:`;
            for (const key of [...(worker._deviceNrpns?.keys() || [])]) if (key.startsWith(prefix)) worker._deviceNrpns.delete(key);
            for (const [nrpn, raw] of msg.values) worker._rememberDeviceNrpn(msg.target, msg.channel, nrpn, raw);
            worker._broadcastState();
        }
    } else if (msg.type === 'select_preset') {
        if (Number.isInteger(msg.channel) && msg.channel >= 1 && msg.channel <= 16) {
            try {
                if (msg.reset) {
                    // Reload the sound the router last selected on this channel, so the synth drops every tweak.
                    worker._forgetDeviceControls(msg.target, msg.channel);
                    const known = worker._devicePrograms?.get(`${deviceChannelKey(msg.target)}:${msg.channel}`);
                    const program = known?.program ?? (msg.reloadPreset ? msg.index : undefined);
                    if (program !== undefined) {
                        worker._reloadPreset(msg.target, msg.channel, program, known?.name, msg.factory);
                    }
                    else console.log(`[MIDI] [PRESET] ${msg.target} ch${msg.channel}: no preset selected yet, nothing to reload`);
                    worker._broadcastState();
                } else if (worker._sendPreset(msg.target, msg.channel, msg.index)) {
                    worker._broadcastState();
                }
            }
            catch (e) { console.error(`[MIDI] Preset select failed for ${msg.target}:`, e.message); }
        }
    } else if (msg.type === 'midi_send_to_target') {
        // Send a raw MIDI message to the target output
        const targetName = msg.target;
        const bytes = Array.isArray(msg.bytes) ? msg.bytes : Array.from(msg.bytes);
        const output = worker.outputs.get(targetName);
        if (output) {
            try {
                output.sendMessage(Buffer.from(bytes));
                console.log(`[MIDI] [SERVER] -> ${targetName}: ${bytes.map(b => '0x' + b.toString(16).padStart(2, '0')).join(' ')}`);
                if ((bytes[0] & 0xf0) === 0xb0 && bytes.length === 3 && bytes[1] > 0 && bytes[1] !== 32 && bytes[1] < 120) {
                    worker._rememberDeviceControl(targetName, (bytes[0] & 15) + 1, bytes[1], bytes[2]);
                }
                if ((bytes[0] & 0xf0) === 0xb0 && bytes.length === 3) {
                    worker._noteBankSelect(targetName, (bytes[0] & 15) + 1, bytes[1], bytes[2]);
                }
                if ((bytes[0] & 0xf0) === 0xc0 && Number.isInteger(bytes[1]) && bytes[1] >= 0 && bytes[1] <= 127) {
                    const channel = (bytes[0] & 15) + 1;
                    const index = worker._presetIndex(targetName, channel, bytes[1]);
                    worker._rememberDeviceProgram(targetName, channel, index);
                    worker._broadcastState();
                    const request = worker._presetNames.request(targetName, channel, index);
                    if (request) output.sendMessage(Buffer.from(request));
                }
            } catch (e) {
                console.error(`[MIDI] [SERVER] Failed to send to ${targetName}:`, e.message);
            }
        } else {
            console.warn(`[MIDI] [SERVER] Target not found: ${targetName}`);
        }
    } else if (msg.type === 'panic_note_off') {
        // Send panic note-off on all outputs
        worker.sendPanicNoteOff(msg.immediate === true);
    } else if (msg.type === 'reload_config') {
        // Reload the configuration
        worker._loadConfig();
        const oldEngine = worker.controllerEngine;
        for (const [name, output] of worker.outputs) {
            for (const { trackIdx, slot } of oldEngine.padMappings()) {
                for (const bytes of oldEngine.feedbackMessagesFor(name, trackIdx, slot, 'off')) {
                    try { output.sendMessage(Buffer.from(bytes)); }
                    catch (error) { console.warn(`[CONTROLLER] LED reset on ${name} failed: ${error.message}`); }
                }
            }
        }
        worker.controllerEngine = ControllerEngine.fromDirectory(path.join(__dirname, 'controller_profiles'));
        worker.rebuildMappings();
        for (const [name, output] of worker.outputs) worker._initializeControllerOutput(name, output);
        worker._broadcastPadMap();
        parentPort?.postMessage({ type: 'config_reloaded' });
    } else if (msg.type === 'rebuild_mappings') {
        // Rebuild mappings on a hot-plug event
        worker.rebuildMappings();
    } else if (msg.type.startsWith('clock_')) {
        // Clock master selection commands from server.
        if (msg.type === 'clock_source_select') {
            const kind = msg.kind;           // 'internal' | 'external'
            const portName = msg.portName;   // when external: name of input port
            if (kind === 'internal') {
                worker._clockMaster.selectInternal();
                worker._externalMidiClock.reset();
                worker._externalClockActive = false;
                worker._externalTransportState = null;
                worker.daw.setMidiClock(true);
            } else if (kind === 'external') {
                if (portName) {
                    worker._clockMaster.selectExternal(portName);
                } else {
                    worker._clockMaster.resetExternalState();
                }
                worker.daw.setMidiClock(false);
            }
            worker._savedClockSource = kind === 'internal' ? { kind: 'internal' }
                : portName ? { kind: 'external', portName } : worker._savedClockSource;
            worker._saveSettings();
            worker._broadcastState();
        } else if (msg.type === 'clock_source_explicit_exclusions') {
            const excl = Array.isArray(msg.exclusions) ? msg.exclusions : [];
            worker._clockMaster.setExplicitExclusions(excl);
            worker._broadcastState();
        }
    }
    });
    worker.init();
}

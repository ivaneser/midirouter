import { connectedDevices } from './connected-devices.js';
import { deviceOfPort } from './synth-catalog.js?v=37';
/* === DAW / Clip UI — Ableton Session View style === */

// The name a device gives itself: its MIDI port without the port and address ("SEQTRAK", not "SEQTRAK:SEQTRAK MIDI 1 20:0").
const portDeviceName = port => String(port).split(':')[0].replace(/\s+\d+:\d+$/, '').trim() || String(port);

// The buttons that export to and import from an instrument's sequencer: the instrument drawn on the right (a box with
// knobs and pads), an arrow going into it or coming out of it. The words are its tooltip and its accessible name.
const ARROWS = { export: 'M1.5 10h10M8 6.5l3.5 3.5L8 13.5', import: 'M12.5 10h-10M6 6.5L2.5 10 6 13.5' };
const GEAR = '<rect x="15.5" y="3" width="15" height="14" rx="2"/>'
    + '<g fill="currentColor" stroke="none"><circle cx="19.5" cy="7.2" r="1.5"/><circle cx="24" cy="7.2" r="1.5"/><circle cx="27.5" cy="7.2" r=".9"/>'
    + '<rect x="18" y="11.5" width="2.4" height="2.4" rx=".4"/><rect x="21.6" y="11.5" width="2.4" height="2.4" rx=".4"/><rect x="25.2" y="11.5" width="2.4" height="2.4" rx=".4"/></g>';
// Its tooltip is drawn by the page (data-tip), at once: the browser's own (title) waits about a second.
function iconButton(kind, label, tip, className, onClick, caption) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: `${className} btn-icon` });
    b.addEventListener('click', onClick);
    b.setAttribute('aria-label', label);
    b.dataset.tip = tip;
    b.innerHTML = `<svg viewBox="0 0 32 20" width="34" height="21" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ARROWS[kind]}"/>${GEAR}</svg>`;
    if (caption) b.append(Object.assign(document.createElement('span'), { textContent: caption }));
    return b;
}
const busyButton = text => Object.assign(document.createElement('button'), { type: 'button', className: 'btn-on-device', textContent: text, disabled: true });

export class DAWUI {
    constructor(deviceManager) {
        this.deviceManager = deviceManager;
        this.dawState = null;
        this.padNotes = {}; // `trackIdx-slot` -> controller labels
        this._cueTimers = new Map();
        this._sessions = [];
        this._initControls();
        this._initSessions();
        this._bindPadGestures();
        this._bindTrackHeaders();
    }

    _triggerPad(t, s) {
        const track = this.dawState?.tracks?.[t];
        const isRecording = this.dawState?.recording?.track === t && this.dawState?.recording?.slot === s;
        const isActive = !!track?.playing && s === track.activeSlot;
        const stopping = isRecording || (isActive && this.dawState?.recordMode !== 'overdub');
        if (!stopping) this.onClipSelect?.(t, s);
        this._send({ type: 'daw-pad-trigger', trackIdx: t, slot: s });
    }

    // Clip pads: tap triggers, holding ~600 ms clears a recorded clip. Presses are tracked per
    // pointer on the grid and released on the document, so they work independently of each
    // other and of the on-screen keyboard: browsers send no `click` for a second finger while
    // another is held, and the grid is rebuilt on every DAW state update.
    _bindPadGestures() {
        const grid = document.getElementById('session-grid');
        if (!grid) return;
        const presses = new Map();   // pointerId -> { t, s, timer, cleared }
        const cell = target => target?.closest?.('.session-slot[data-track]');
        grid.addEventListener('pointerdown', (e) => {
            const slot = cell(e.target);
            if (e.target.classList?.contains('clip-remove')) return;
            if (!slot || (e.button !== undefined && e.button !== 0)) return;
            const t = Number(slot.dataset.track);
            const s = Number(slot.dataset.slot);
            const press = { t, s, timer: null, cleared: false };
            if (this.dawState?.tracks?.[t]?.clips?.[s]?.notes > 0) {
                press.timer = setTimeout(() => {
                    press.timer = null;
                    press.cleared = true;
                    this._send({ type: 'daw-clear-clip', trackIdx: t, slot: s });
                }, 600);
            }
            presses.set(e.pointerId, press);
        });
        const finish = (e, fire) => {
            const press = presses.get(e.pointerId);
            if (!press) return;
            presses.delete(e.pointerId);
            clearTimeout(press.timer);
            if (!fire || press.cleared) return;
            // Only a release on the pad that was pressed counts as a tap.
            const under = e.clientX === undefined ? null : cell(document.elementFromPoint?.(e.clientX, e.clientY));
            if (under && Number(under.dataset.track) === press.t && Number(under.dataset.slot) === press.s) this._triggerPad(press.t, press.s);
        };
        document.addEventListener('pointerup', (e) => finish(e, true));
        document.addEventListener('pointercancel', (e) => finish(e, false));
    }

    // The clip a track header shows in the piano roll: the one that is playing, else the first recorded one.
    _trackClipToShow(t) {
        const track = this.dawState?.tracks?.[t];
        if (!track) return -1;
        if (track.playing && Number.isInteger(track.activeSlot) && track.activeSlot >= 0) return track.activeSlot;
        return (track.clips || []).findIndex(clip => clip?.notes > 0);
    }

    // Track headers are rebuilt on every DAW state update, so a plain click on one is lost whenever an
    // update lands between press and release. Like the pads, the press is tracked on the grid and a
    // release over the same header counts. A keyboard activation still arrives as a click (detail 0).
    _bindTrackHeaders() {
        const grid = document.getElementById('session-grid');
        if (!grid) return;
        const header = target => target?.closest?.('.session-track-label[data-track-header]');
        const show = t => {
            const slot = this._trackClipToShow(t);
            if (slot >= 0) this.onClipSelect?.(t, slot);
        };
        const presses = new Map();   // pointerId -> track index
        grid.addEventListener('pointerdown', e => {
            const h = header(e.target);
            if (h && (e.button === undefined || e.button === 0)) presses.set(e.pointerId, Number(h.dataset.trackHeader));
        });
        document.addEventListener('pointerup', e => {
            const t = presses.get(e.pointerId);
            if (t === undefined) return;
            presses.delete(e.pointerId);
            const under = e.clientX === undefined ? null : header(document.elementFromPoint?.(e.clientX, e.clientY));
            if (under && Number(under.dataset.trackHeader) === t) show(t);
        });
        document.addEventListener('pointercancel', e => presses.delete(e.pointerId));
        grid.addEventListener('click', e => {
            const h = header(e.target);
            if (h && e.detail === 0) show(Number(h.dataset.trackHeader));
        });
    }

    // Sessions: save/load recordings (DAW clips) to/from disk.
    // Save asks for a name; Load opens a dropdown listing the saved sessions.
    _initSessions() {
        const saveBtn = document.getElementById('btn-save-session');
        const loadBtn = document.getElementById('btn-load-session');
        if (!saveBtn && !loadBtn) return;
        if (saveBtn) {
            saveBtn.addEventListener('click', () => {
                const name = prompt('Save session as:', this.dawState?.sessionName || '');
                if (name && name.trim()) this._send({ type: 'daw-save-session', name: name.trim() });
            });
        }
        if (loadBtn) {
            loadBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this._toggleSessionPicker();
            });
        }
        // Close the picker on outside click or Escape
        document.addEventListener('click', (e) => {
            const wrap = document.querySelector('.session-load-wrap');
            if (wrap && !wrap.contains(e.target)) this._setSessionPicker(false);
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') this._setSessionPicker(false);
        });
        this._send({ type: 'daw-list-sessions' });
    }

    _toggleSessionPicker() {
        const open = document.getElementById('session-picker')?.hidden !== false;
        this._setSessionPicker(open);
        if (open) this._send({ type: 'daw-list-sessions' }); // refresh list when opening
    }

    _setSessionPicker(open) {
        const picker = document.getElementById('session-picker');
        const loadBtn = document.getElementById('btn-load-session');
        if (!picker) return;
        picker.hidden = !open;
        loadBtn?.setAttribute('aria-expanded', String(open));
        if (open) this._renderSessionPicker();
    }

    _renderSessionPicker() {
        const picker = document.getElementById('session-picker');
        if (!picker || picker.hidden) return;
        picker.innerHTML = '';
        const title = document.createElement('div');
        title.className = 'session-picker-title';
        title.textContent = 'Saved sessions';
        picker.appendChild(title);
        if (!this._sessions.length) {
            const empty = document.createElement('p');
            empty.className = 'session-picker-empty';
            empty.textContent = 'No saved sessions yet.';
            picker.appendChild(empty);
            return;
        }
        for (const name of this._sessions) {
            picker.appendChild(this._sessionRow(name, () => {
                this._setSessionPicker(false);
                this._loadSession(name);
            }));
        }
    }

    // One session entry: clickable name + delete button
    _sessionRow(name, onLoad) {
        const row = document.createElement('div');
        row.className = 'session-item';

        const label = document.createElement('span');
        label.className = 'session-name-label';
        label.textContent = name;
        label.title = `Load "${name}"`;
        label.addEventListener('click', onLoad);

        const del = document.createElement('button');
        del.className = 'session-delete';
        del.textContent = '✕';
        del.title = `Delete "${name}"`;
        del.addEventListener('click', (e) => {
            e.stopPropagation();
            this._send({ type: 'daw-delete-session', name });
        });

        row.appendChild(label);
        row.appendChild(del);
        return row;
    }

    // The page's title is the name of the session last loaded or saved; the router's own name while there is none.
    _showSessionName(name) {
        const heading = document.getElementById('page-title');
        const caption = document.getElementById('page-caption');
        if (!heading || heading.dataset.session === (name || '')) return;
        heading.dataset.session = name || '';
        heading.textContent = name || 'MIDI Router';
        heading.title = name || '';
        if (caption) caption.textContent = name ? 'MIDI Router' : 'Performance workspace';
        document.title = name ? `${name} · MIDI Router` : 'MIDI Router · Session';
    }

    _loadSession(name) {
        this._send({ type: 'daw-load-session', name });
    }

    _renderSessions() {
        this._renderSessionPicker();
    }

    _initControls() {
        // Transport buttons
        const playBtn = document.getElementById('btn-play');
        // While the transport plays the button is Pause (stops where it is); Play carries on from there.
        if (playBtn) playBtn.addEventListener('click', () => this._send({ type: this.dawState?.playing ? 'daw-pause' : 'daw-play' }));
        
        const stopBtn = document.getElementById('btn-stop');
        if (stopBtn) {
            // Update button text based on master-loop state: the loop is
            // active while transport plays OR a recording is in progress.
            const updateText = () => {
                const isActive = !!(this.dawState?.playing || this.dawState?.paused || this.dawState?.recording != null);
                stopBtn.textContent = isActive ? 'Stop' : '● Rec';
            };
            updateText();
            stopBtn.addEventListener('click', () => {
                // Toggle based on button text: if it says 'Stop', stop the
                // active master loop (play + record); otherwise start
                // the transport (no count-in); the master loop runs from there.
                if (stopBtn.textContent === 'Stop') {
                    this._send({ type: 'daw-stop' });
                } else {
                    this._send({ type: 'daw-start-with-countin' });
                }
                // Immediately toggle the button text for instant feedback
                stopBtn.textContent = stopBtn.textContent === 'Stop' ? '● Rec' : 'Stop';
            });
        }
        
        const recArmBtn = document.getElementById('btn-record-arm');
        if (recArmBtn) {
            recArmBtn.addEventListener('click', () => this._send({ type: 'daw-rec-arm-toggle' }));
        }

        // Record mode
        const modeSelect = document.getElementById('record-mode');
        if (modeSelect) {
            modeSelect.addEventListener('change', () => 
                this._send({ type: 'daw-set-record-mode', mode: modeSelect.value })
            );
        }

        // Shared master loop length
        const masterLoopBars = document.getElementById('master-loop-bars');
        if (masterLoopBars) {
            masterLoopBars.addEventListener('change', () => {
                const bars = parseInt(masterLoopBars.value, 10);
                if (Number.isInteger(bars)) this._send({ type: 'daw-set-master-loop-bars', bars });
            });
        }

        // Tempo
        const tempoInput = document.getElementById('tempo');
        if (tempoInput) {
            tempoInput.addEventListener('change', () => {
                const bpm = parseFloat(tempoInput.value);
                if (bpm) this._send({ type: 'daw-set-tempo', bpm });
            });
        }

        // Tap tempo
        const tapBtn = document.getElementById('tap-tempo');
        if (tapBtn) {
            tapBtn.addEventListener('click', () => this._send({ type: 'daw-tap-tempo' }));
        }

        // Metronome
        const metroBtn = document.getElementById('metronome-toggle');
        if (metroBtn) {
            metroBtn.addEventListener('click', () => this._send({ type: 'daw-metronome-toggle' }));
        }
        const metroBeatsInput = document.getElementById('metro-beats');
        if (metroBeatsInput) {
            metroBeatsInput.addEventListener('change', () => {
                const beats = parseInt(metroBeatsInput.value, 10);
                if (beats) this._send({ type: 'daw-metronome-beats-per-measure', bpm: beats });
            });
        }

        // Latency calibration: the instrument that plays the test note, and the button that starts the measurement.
        const calibrateButton = document.getElementById('calibrate-btn');
        const calibrateDevice = document.getElementById('calibrate-device');
        if (calibrateButton && calibrateDevice) {
            calibrateDevice.addEventListener('change', () => { try { localStorage.setItem('calibrate-device', calibrateDevice.value); } catch { /* storage unavailable */ } });
            calibrateButton.addEventListener('click', () => {
                if (!calibrateDevice.value) return;
                this._send({ type: 'calibrate-latency', device: calibrateDevice.value });
            });
        }

        // Wi-Fi smoothing for notes played from this page: remembered here, sent whenever the page connects.
        const smoothing = document.getElementById('net-smoothing');
        if (smoothing) {
            try { const saved = localStorage.getItem('net-smoothing'); if (saved && [...smoothing.options].some(o => o.value === saved)) smoothing.value = saved; } catch { /* storage unavailable */ }
            const sendSmoothing = () => this._send({ type: 'net-smoothing', mode: smoothing.value });
            smoothing.addEventListener('change', () => {
                try { localStorage.setItem('net-smoothing', smoothing.value); } catch { /* storage unavailable */ }
                sendSmoothing();
            });
            this.sendNetSmoothing = sendSmoothing;
        }

        // Audio latency offset slider (ms). Shifts clip note-ons earlier.
        const audioLatencyInput = document.getElementById('audio-latency');
        if (audioLatencyInput) {
            const label = document.getElementById('audio-latency-label');
            const updateLabel = () => {
                if (label) label.textContent = `${audioLatencyInput.value} ms`;
            };
            updateLabel();
            audioLatencyInput.addEventListener('input', () => {
                const ms = parseInt(audioLatencyInput.value, 10);
                if (!Number.isNaN(ms)) this._send({ type: 'daw-audio-offset', ms });
                updateLabel();
            });
        }

        // Click latency slider (ms): tunes when the audio metronome click lands.
        const clickLatencyInput = document.getElementById('click-latency');
        if (clickLatencyInput) {
            const label = document.getElementById('click-latency-label');
            const updateLabel = () => {
                if (label) label.textContent = `${clickLatencyInput.value} ms`;
            };
            updateLabel();
            clickLatencyInput.addEventListener('input', () => {
                const ms = parseInt(clickLatencyInput.value, 10);
                if (!Number.isNaN(ms)) this._send({ type: 'daw-click-offset', ms });
                updateLabel();
            });
        }

        // Quantization grid selector (beats). Snaps recorded note starts.
        const quantizeGridInput = document.getElementById('quantize-grid');
        if (quantizeGridInput) {
            quantizeGridInput.addEventListener('change', () => {
                const beats = Number(quantizeGridInput.value);
                if (!Number.isNaN(beats)) this._send({ type: 'daw-quantize-grid', beats });
            });
        }

        // MIDI Clock (MTC)
        const midiClockBtn = document.getElementById('midi-clock-toggle');
        if (midiClockBtn) {
            midiClockBtn.addEventListener('click', () => this._send({ type: 'daw-midi-clock-toggle' }));
        }

        // ---- Clock master source selection ----
        const clockSourceSelect = document.getElementById('clock-source-select');
        if (clockSourceSelect) {
            clockSourceSelect.addEventListener('change', () => {
                const value = clockSourceSelect.value; // 'internal' | 'external:<portName>'
                if (value === 'internal') {
                    this._send({ type: 'clock-source-select', kind: 'internal' });
                } else {
                    const portName = value.replace('external:', '');
                    this._send({ type: 'clock-source-select', kind: 'external', portName });
                }
            });
        }

        // Note: daw-get is now sent from app.js after WebSocket connects.
        // (Sending it here at module-load time fails because window.app.ws is null.)
    }

    /** Handle messages from the server */
    handleMessage(msg) {
        if (msg.type === 'daw_state') {
            this.dawState = msg.payload;
            this._showSessionName(msg.payload?.sessionName);
            this._syncControls();
            this._renderClockMasterUI();
            this._renderGrid();
            this._renderTrackControls();
        } else if (msg.type === 'daw_pad_map_list') {
            // Show all configured controllers that can trigger each clip.
            this.padNotes = {};
            for (const entry of (msg.map || [])) {
                const key = `${entry.trackIdx}-${entry.slot}`;
                if (!this.padNotes[key]) this.padNotes[key] = [];
                const source = entry.profileId || 'learned';
                const message = entry.message === 'cc' ? 'CC' : entry.message === 'program' ? 'program' : entry.message === 'sysex' ? 'SysEx pad' : 'note';
                this.padNotes[key].push(`${source} ${message} ${entry.note}`);
            }
            // Update the learn mode state
            if (document.getElementById('btn-learn')) {
                document.getElementById('btn-learn').classList.toggle('active', !!msg.learnMode);
            }
            // Re-render the grid with the new pad hints
            this._renderGrid();
        } else if (msg.type === 'daw_event') {
            this._flashPad(msg.payload);
        } else if (msg.type === 'daw_progress') {
            this._updateTransportCue(msg.payload);
            const stopped = msg.payload?.playing === false && !msg.payload.paused;   // a pause keeps the marks where they stopped
            const positions = stopped ? [] : msg.payload?.clipProgress || [];
            this._paused = !!msg.payload?.paused;
            if (this.dawState) this.dawState.clipProgress = positions;
            this._updateClipProgress(positions);
        } else if (msg.type === 'daw_visual_event') {
            this._flashPad(msg.event);
        } else if (msg.type === 'daw_session_list') {
            this._sessions = Array.isArray(msg.sessions) ? msg.sessions : [];
            this._renderSessions();
        } else if (msg.type === 'device-sequencer-result') {
            this._sequencerResult(msg);
        } else if (msg.type === 'daw_session_error') {
            this._flashSessionStatus(msg.error || 'Session error', true);
        }
    }

    sessionNews(text, isError) { this._flashSessionStatus(text, isError, 10000); }

    _flashSessionStatus(text, isError = false, ms = 4000) {
        const el = document.getElementById('session-status');
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('error', isError);
        clearTimeout(this._sessionStatusTimer);
        this._sessionStatusTimer = setTimeout(() => { el.textContent = ''; }, ms);
    }

    _syncControls() {
        const modeSelect = document.getElementById('record-mode');
        const tempoInput = document.getElementById('tempo');
        const masterLoopBars = document.getElementById('master-loop-bars');
        
        if (modeSelect) {
            modeSelect.value = this.dawState.recordMode;
            modeSelect.classList.remove('mode-play', 'mode-overdub');
            const modeClass = {
                none: 'mode-play',
                overdub: 'mode-overdub',
            }[this.dawState.recordMode];
            if (modeClass) modeSelect.classList.add(modeClass);
            modeSelect.dataset.recordMode = this.dawState.recordMode;
        }
        if (tempoInput) tempoInput.value = Math.round(this.dawState.tempo);
        if (masterLoopBars) {
            masterLoopBars.value = this.dawState.masterLoopBars != null
                ? String(this.dawState.masterLoopBars) : '';
        }
        
        // Metronome
        const metroBtn = document.getElementById('metronome-toggle');
        if (metroBtn) {
            const enabled = this.dawState.metronomeEnabled;
            metroBtn.classList.toggle('active', !!enabled);
            metroBtn.textContent = enabled ? '♫ Metro ON' : '♪ Metro';
        }

        // Beats per measure
        const metroBeatsInput = document.getElementById('metro-beats');
        if (metroBeatsInput && this.dawState.metronomeBeatsPerMeasure != null) {
            metroBeatsInput.value = String(this.dawState.metronomeBeatsPerMeasure);
        }

        // Click latency slider: sync from state.
        const clickLatencyInput = document.getElementById('click-latency');
        if (clickLatencyInput && this.dawState?.clickOffsetMs != null) {
            clickLatencyInput.value = String(this.dawState.clickOffsetMs);
            const label = document.getElementById('click-latency-label');
            if (label) label.textContent = `${this.dawState.clickOffsetMs} ms`;
        }

        this._renderCalibrationStatus();

        // Audio latency offset slider: sync from state.
        const audioLatencyInput = document.getElementById('audio-latency');
        if (audioLatencyInput && this.dawState?.audioOffsetMs != null) {
            audioLatencyInput.value = String(this.dawState.audioOffsetMs);
            const label = document.getElementById('audio-latency-label');
            if (label) label.textContent = `${this.dawState.audioOffsetMs} ms`;
        }

        // Quantization grid selector: sync from state.
        const quantizeGridInput = document.getElementById('quantize-grid');
        if (quantizeGridInput && this.dawState?.quantizeGrid != null) {
            quantizeGridInput.value = String(this.dawState.quantizeGrid);
        }

        // MIDI Clock
        const midiClockBtn = document.getElementById('midi-clock-toggle');
        if (midiClockBtn) {
            const enabled = this.dawState.midiClockEnabled;
            midiClockBtn.classList.toggle('active', !!enabled);
            midiClockBtn.textContent = enabled ? '⏱ MIDI clock out: on' : 'MIDI clock out: off';
            midiClockBtn.setAttribute('aria-pressed', String(!!enabled));
        }
        // Stop button label: "master loop active" = transport playing or
        // a recording in progress (including count-in pending).
        const stopBtn = document.getElementById('btn-stop');
        if (stopBtn) {
            const isActive = !!(this.dawState?.playing || this.dawState?.paused || this.dawState?.recording != null);
            stopBtn.textContent = isActive ? 'Stop' : '● Rec';
        }
        const playBtn = document.getElementById('btn-play');
        if (playBtn) {
            const playing = !!this.dawState?.playing;
            playBtn.textContent = playing ? '⏸ Pause' : this.dawState?.paused ? '▶ Play · Paused' : '▶ Play';
            playBtn.classList.toggle('pausing', playing);
            playBtn.title = playing ? 'Stop where it is; Play carries on from here' : this.dawState?.paused ? 'Carry on from where it paused' : 'Start the queued clips together';
        }
    }

    /** Sync the clock master selector UI with current state */
    _renderClockMasterUI() {
        const select = document.getElementById('clock-source-select');
        if (!select) return;

        const source = this.dawState?.clockMasterSource || { kind: 'internal' };

        // Build the options list from current state (don't rebuild DOM on every tick).
        // Preserve the current selection if it's still valid.
        const isInternal = source.kind === 'internal';

        // Compare the actual DeviceManager input set against the DOM options
        // so hot-plug additions/removals are reflected in the dropdown.
        // Only inputs that have sent MIDI clock (plus the current master) can be a clock source.
        const senders = this.dawState?.clockSenders || [];
        this._renderClockMasterStatus(source, senders);
        const currentInputs = (this.deviceManager && this.deviceManager.inputs)
            ? this.deviceManager.inputs.map(i => i.name)
                .filter(name => senders.includes(name) || name === source.masterPortName)
            : [];

        const existingOptions = Array.from(select.options).map(o => o.value);
        const externalValues = currentInputs.map(name => `external:${name}`);

        // Rebuild only when the real port set differs from what's in the DOM.
        let needsRebuild = false;
        if (!existingOptions.includes('internal')) {
            needsRebuild = true;
        } else if (externalValues.length !== existingOptions.filter(v => v.startsWith('external:')).length) {
            needsRebuild = true;
        } else {
            for (const name of currentInputs) {
                if (!existingOptions.includes(`external:${name}`)) {
                    needsRebuild = true;
                    break;
                }
            }
            if (!needsRebuild) {
                for (const opt of existingOptions) {
                    if (opt.startsWith('external:')) {
                        const optName = opt.replace('external:', '');
                        if (!currentInputs.includes(optName)) {
                            needsRebuild = true;
                            break;
                        }
                    }
                }
            }
        }

        if (needsRebuild) {
            select.innerHTML = '';
            const internalOpt = document.createElement('option');
            internalOpt.value = 'internal';
            internalOpt.textContent = 'Internal DAW Clock';
            select.appendChild(internalOpt);

            // Add all discovered input ports as external master candidates
            for (const inp of currentInputs) {
                const opt = document.createElement('option');
                opt.value = `external:${inp}`;
                opt.textContent = String(inp).replace(/\s+\d+:\d+$/, '').split(':')[0].trim() || inp;   // device name only, no ALSA address
                select.appendChild(opt);
            }
        }

        // Set the selected value to match the current master source.
        const updatedOptions = Array.from(select.options).map(o => o.value);
        if (isInternal) {
            select.value = 'internal';
        } else {
            const portName = source.masterPortName || '';
            const externalVal = `external:${portName}`;
            if (updatedOptions.includes(externalVal)) {
                select.value = externalVal;
            } else {
                // Selected master is not in the current port list — show safe state.
                select.value = 'internal';
                console.warn(`[DAWUI] Clock master port "${portName}" not found in inputs, fell back to internal`);
            }
        }
    }

    // An external source that has sent no clock cannot drive the tempo: say so instead of looking broken.
    _renderClockMasterStatus(source, senders) {
        const status = document.getElementById('clock-master-status');
        if (!status) return;
        const waiting = source.kind === 'external' && source.masterPortName && !senders.includes(source.masterPortName);
        status.hidden = !waiting;
        status.textContent = waiting
            ? `${String(source.masterPortName).replace(/\s+\d+:\d+$/, '').split(':')[0].trim()} has not sent any MIDI clock, so the tempo cannot follow it. Many keyboards and pad controllers send no clock; use Internal or a device that does.`
            : '';
    }

    /** Public entry point for the clock source dropdown to refresh after hotplug. */
    // The instruments the calibration can play its test note on: known synths only (not controllers), named without the port address.
    setCalibrationDevices(outputs) {
        const select = document.getElementById('calibrate-device');
        if (!select) return;
        let wanted = select.value;
        if (!wanted) { try { wanted = localStorage.getItem('calibrate-device') || ''; } catch { /* storage unavailable */ } }
        const synths = connectedDevices([], outputs).filter(d => d.output && deviceOfPort(d.name));
        // The grid offers to export a track to the instruments with a sequencer and to import it from them: it has to know who is connected.
        const sequencers = synths.map(d => d.name).filter(name => deviceOfPort(name).sequencer);
        // ...and which other instruments are connected: a track on one of their channels plays there, not on the sequencer.
        this._otherSynths = synths.map(d => d.name).filter(name => !deviceOfPort(name).sequencer);
        if (sequencers.join('\n') !== (this._sequencerDevices || []).join('\n')) { this._sequencerDevices = sequencers; this._renderSessionSequencers(); if (this.dawState) this._renderGrid(); }
        // The device's own name ("Blofeld", not "Blofeld · MIDI 1" or its address); a second one of the same kind is numbered.
        const seen = new Map();
        const label = d => {
            const base = d.name.split(':')[0].replace(/\s+\d+:\d+$/, '').trim() || d.displayName;
            const n = (seen.get(base) || 0) + 1;
            seen.set(base, n);
            return n > 1 ? `${base} ${n}` : base;
        };
        select.replaceChildren(...synths.map(d => Object.assign(document.createElement('option'), { value: d.name, textContent: label(d) })));
        if (synths.some(d => d.name === wanted)) select.value = wanted;
        document.getElementById('calibrate-btn').disabled = !synths.length || this.calibrating === true;
    }

    // The server tells every page when a calibration starts and ends.
    calibrationRun({ running, error }) {
        this.calibrating = !!running;
        this.calibrationError = running ? null : (error || null);
        const button = document.getElementById('calibrate-btn');
        if (button) {
            button.disabled = this.calibrating || !document.getElementById('calibrate-device')?.options.length;
            button.textContent = this.calibrating ? 'Calibrating…' : 'Calibrate';
        }
        this._renderCalibrationStatus();
    }

    // While measuring: progress; after a failure: the reason; otherwise the outcome of the last calibration and
    // whether the offset slider still holds the value it set.
    _renderCalibrationStatus() {
        const status = document.getElementById('calibration-status');
        if (!status) return;
        if (this.calibrating || this.calibrationError) {
            status.hidden = false;
            status.classList.toggle('stale', !this.calibrating);
            status.textContent = this.calibrating
                ? 'Calibrating: playing a test note against the click (about 45 s). Keep the sound on the audio input.'
                : `Calibration failed: ${this.calibrationError}`;
            return;
        }
        const c = this.dawState?.calibration;
        status.hidden = !c;
        if (!c) return;
        const when = new Date(c.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
        const signed = ms => `${ms > 0 ? '+' : ''}${ms} ms`;
        const set = c.finalOffsetMs ?? c.audioOffsetMs;   // the offset the calibration left in place
        const spread = c.jitterMs != null ? `, click spread ±${c.jitterMs} ms` : '';
        const stale = this.dawState.audioOffsetMs !== set;
        status.classList.toggle('stale', stale || !c.applied);
        if (c.lagMs == null) status.textContent = `Calibrated ${when}: not measured.`;
        else if (c.applied) status.textContent = `Calibrated ${when}: Audio offset set to ${set} ms (note vs click ${signed(c.lagMs)}${spread}).`;
        else if (set !== c.audioOffsetMs) status.textContent = `Calibrated ${when}: Audio offset moved to ${set} ms (it was ${signed(c.lagMs)} off at ${c.audioOffsetMs} ms${spread}). Calibrate again to check.`;
        else status.textContent = `Calibrated ${when}: note vs click ${signed(c.lagMs)} at Audio offset ${c.audioOffsetMs} ms${spread}.`;
        if (stale) status.textContent += ` The offset is now ${this.dawState.audioOffsetMs} ms: calibrate again.`;
    }

    refreshClockSourceSelect() {
        this._renderClockMasterUI();
    }

    _renderGrid() {
        const grid = document.getElementById('session-grid');
        const sceneNamesDiv = document.getElementById('scene-names');
        
        if (!grid) { console.warn('[DAWUI] session-grid not found'); return; }
        if (!this.dawState) { console.warn('[DAWUI] dawState is null, skipping render'); return; }
        if (!Array.isArray(this.dawState.tracks)) { console.warn('[DAWUI] tracks is not array:', typeof this.dawState.tracks); return; }
        
        grid.innerHTML = '';
        if (sceneNamesDiv) sceneNamesDiv.innerHTML = '';

        // Render track columns — each track gets a column: header + vertical clips + "+" (add clip) below
        for (let t = 0; t < this.dawState.tracks.length; t++) {
            const ch = this.dawState.tracks[t];
            if (!ch) continue;
            
            const block = document.createElement('div');
            block.className = 'track-block';

            // Track label (column header)
            const label = document.createElement('button');
            label.type = 'button';
            label.className = 'session-track-label';
            // Named after what plays its channel: the track of the instrument there ("Kick" on a groovebox), or the
            // instrument itself; "Track N" while nothing connected answers on it or its channel is still Auto.
            const trackName = ch.channelAssigned ? this._channelTrackName(ch.channel) : null;
            label.textContent = trackName ?? `Track ${t + 1}`;
            label.dataset.trackHeader = String(t);
            label.disabled = this._trackClipToShow(t) < 0;
            label.title = `${trackName ? `Track ${t + 1}: ${trackName}. ` : ''}${label.disabled ? 'No recorded clip on this track' : 'Show this track\'s clip in the piano roll'}`;
            // The track's MIDI channel (what plays on it only in the tooltip): Auto takes the channel of the notes the next recording gets (so does arming the
            // track); a channel picked here also says which instrument Import reads from.
            const head = document.createElement('div');
            head.className = 'session-track-head';
            const channelSelect = document.createElement('select');
            channelSelect.className = 'session-track-channel';
            channelSelect.setAttribute('aria-label', `MIDI channel of track ${t + 1}`);
            const assigned = ch.channelAssigned && Number.isInteger(ch.channel) && ch.channel >= 1 && ch.channel <= 16;
            channelSelect.append(new Option('Auto', ''));   // short: it shares the line with "Track N"
            for (let c = 1; c <= 16; c++) {
                const owners = this._channelOwners(c);
                const option = new Option(`Ch ${c}`, String(c));
                option.title = owners.join(', ');
                channelSelect.append(option);
            }
            channelSelect.value = assigned ? String(ch.channel) : '';
            channelSelect.title = assigned ? `MIDI channel ${ch.channel}${this._channelOwners(ch.channel).length ? `: ${this._channelOwners(ch.channel).join(', ')}` : ''}` : 'MIDI channel: taken from the notes of the next recording';
            channelSelect.addEventListener('change', () => {
                this._send({ type: 'daw-set-track-channel', trackIdx: t, channel: channelSelect.value ? Number(channelSelect.value) : null });
            });
            // "Track N" with the cross that removes the track at the right; the channel beside them or, on a narrow track,
            // on a line of its own (style.css).
            const onlyTrack = this.dawState.tracks.length <= 1;
            const removeTrack = Object.assign(document.createElement('button'), { type: 'button', className: 'track-remove', textContent: '\u00d7' });
            removeTrack.title = onlyTrack ? 'Keep at least one track' : `Remove track ${t + 1} with its clips`;
            removeTrack.setAttribute('aria-label', removeTrack.title);
            removeTrack.disabled = onlyTrack;
            removeTrack.addEventListener('click', () => {
                const clips = (ch.clips || []).filter(clip => clip?.notes > 0).length;
                if (clips && !confirm(`Remove track ${t + 1} with its ${clips === 1 ? 'clip' : `${clips} clips`}?`)) return;
                this._send({ type: 'daw-remove-track', trackIdx: t });
            });
            head.append(label, channelSelect, removeTrack);
            block.appendChild(head);

            // Song order (shown under the + and Song buttons): 1 > 3x2 > 2, the playing step lit, and a long press on the Song button forgets it.
            let songStrip = null;
            const song = ch.song || { steps: [], mode: 'off', pos: 0 };
            if (song.steps.length || song.mode === 'fill') {
                const strip = document.createElement('div');
                strip.className = `track-song song-${song.mode}`;
                if (!song.steps.length) {
                    const hint = document.createElement('span');
                    hint.className = 'song-hint';
                    // While the transport plays the song is recorded live: what the track plays is added, pass by pass.
                    hint.textContent = this.dawState.playing ? 'Live: play clips, each pass is added; Pause adds bars of silence' : 'Tap clips to add; Pause adds a bar of silence';
                    strip.appendChild(hint);
                }
                // Neighbouring repeats of one clip are shown once with a count.
                const groups = [];
                song.steps.forEach((slotNumber, pos) => {
                    const last = groups.at(-1);
                    if (last && last.slot === slotNumber) { last.count += 1; last.last = pos; }
                    else groups.push({ slot: slotNumber, count: 1, first: pos, last: pos });
                });
                for (const group of groups) {
                    const chip = document.createElement('span');
                    chip.className = 'song-step';
                    if (song.mode === 'play' && song.pos >= group.first && song.pos <= group.last) chip.classList.add('current');
                    const number = String(group.slot + 1).padStart(2, '0');   // numbered like the clips: 01, 02; a pause (-1) is 00
                    if (group.slot < 0) {
                        chip.classList.add('rest');
                        chip.title = `Pause: ${group.count} ${group.count === 1 ? 'bar' : 'bars'}`;
                    }
                    chip.textContent = group.count > 1 ? `${number}\u00d7${group.count}` : number;
                    strip.appendChild(chip);
                }
                songStrip = strip;
            }

            // Clip slots (vertical column under the track label)
            const clipCount = Array.isArray(ch.clips) ? ch.clips.length : this.dawState.slotsPerTrack;
            for (let s = 0; s < clipCount; s++) {
                const clip = ch.clips[s];
                const slot = document.createElement('button');
                const key = `${t}-${s}`;
                const note = this.padNotes[key];
                
                let cls = 'session-slot';
                if (!clip || clip.notes === 0) {
                    cls += ' empty';
                } else {
                    cls += ' has-content';
                }
                // Determine additional state classes based on DAW state and record mode
                const isRecording = this.dawState?.recording?.track === t && this.dawState?.recording?.slot === s;
                // Count-in pending: blink red until recording actually starts.
                const isPending = isRecording && !!this.dawState?.countInPending;
                // A new overdub layer being recorded -> orange (the initial take stays red).
                const isOverdubActive = isRecording && this.dawState?.recording?.mode === 'overdub';
                const isQueued = !!ch.queued && s === ch.activeSlot;   // chosen while stopped: starts with Play
                const isActive = ch.playing && !ch.queued && s === ch.activeSlot;
                // The clip that plays next on a track that is playing looks queued too (not the one playing: it repeats).
                const isNext = ch.pendingSlot === s && !isActive;
                if ((isQueued || isNext) && !isRecording) {
                    cls += ' queued';
                } else if (isPending) {
                    cls += ' pending';
                } else if (isOverdubActive) {
                    cls += ' overdub';
                } else if (isRecording) {
                    cls += ' recording';
                } else if (isActive) {
                    cls += ' playing';
                } else if (clip && clip.notes > 0) {
                    cls += ' idle';
                }
                slot.className = cls;
                const stateLabel = isQueued && !isRecording ? 'Queued' : isNext ? 'Queued' : isPending ? 'Count-in' : isOverdubActive ? 'Overdub' : isRecording ? 'Recording' : isActive ? (ch.stopPending ? 'Stopping' : 'Playing') : clip?.notes > 0 ? 'Ready' : 'Empty';
                const clipNumber = document.createElement('span');
                clipNumber.className = 'clip-number';
                clipNumber.textContent = String(s + 1).padStart(2, '0');
                const clipStatus = document.createElement('span');
                clipStatus.className = 'clip-status';
                clipStatus.textContent = stateLabel;
                slot.appendChild(clipNumber);
                // "x" in the top right corner: remove this clip (on a track's only clip: the whole track)
                const onlyClip = clipCount <= 1;
                const onlyTrack = this.dawState.tracks.length <= 1;
                const remove = document.createElement('span');
                remove.className = 'clip-remove';
                remove.setAttribute('role', 'button');
                remove.textContent = '\u00d7';
                const removeTitle = !onlyClip ? `Track ${t + 1} - Remove clip ${s + 1}`
                    : (onlyTrack ? 'Keep at least one track' : `Track ${t + 1} - Remove track`);
                remove.title = removeTitle;
                remove.setAttribute('aria-label', removeTitle);
                if (onlyClip && onlyTrack) remove.classList.add('disabled');
                remove.addEventListener('click', (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (!remove.classList.contains('disabled')) this._send({ type: 'daw-remove-clip', trackIdx: t, slot: s });
                });
                slot.appendChild(remove);
                slot.appendChild(clipStatus);
                if (isActive && !isPending) {
                    const progress = document.createElement('span');
                    progress.className = 'clip-progress';
                    progress.setAttribute('aria-hidden', 'true');
                    progress.hidden = true;
                    const fill = document.createElement('span');
                    fill.className = 'clip-progress-fill';
                    progress.appendChild(fill);
                    slot.appendChild(progress);
                }
                slot.setAttribute('aria-label', `Track ${t + 1}, clip ${s + 1}: ${stateLabel}`);

                
                slot.dataset.track = t;
                slot.dataset.slot = s;
                slot.title = note?.length ? `Pads: ${note.join(', ')}` : 'unmapped';

                // Pointer presses are handled by _bindPadGestures() so a grid rebuild or another
                // finger on the keyboard cannot swallow them. This click is the keyboard path only.
                slot.addEventListener('click', (e) => {
                    if (e.detail === 0) this._triggerPad(t, s);
                });
                slot.addEventListener('contextmenu', (e) => e.preventDefault());

                block.appendChild(slot);
            }

            // "+" below the clip column: append one more empty clip to this track. While the song's order is filled it is
            // "Pause": each press adds a bar of silence to the song (00).
            const addRow = document.createElement('div');
            addRow.className = 'track-controls-row';
            const addClipBtn = document.createElement('button');
            addClipBtn.type = 'button';
            if (song.mode === 'fill') {
                addClipBtn.className = 'btn-song-pause';
                addClipBtn.textContent = 'Pause';
                addClipBtn.title = this.dawState.playing ? `Track ${t + 1} - Stop the clip: each bar of silence becomes a pause of the song` : `Track ${t + 1} - Add a pause of one bar to the song`;
                addClipBtn.addEventListener('click', () => this._send({ type: 'daw-song', trackIdx: t, action: 'pause' }));
            } else {
                addClipBtn.className = 'btn-add-clip';
                addClipBtn.textContent = '+';
                const maxSlots = this.dawState.maxSlotsPerTrack;
                addClipBtn.disabled = maxSlots != null && clipCount >= maxSlots;
                addClipBtn.title = `Track ${t + 1} - Add empty clip`;
                addClipBtn.addEventListener('click', () => {
                    this._send({ type: 'daw-add-clip', trackIdx: t });
                });
            }
            addRow.appendChild(addClipBtn);

            // "Song": off -> fill the order by tapping clips -> play it round and round -> off
            const songBtn = document.createElement('button');
            songBtn.type = 'button';
            songBtn.className = `btn-song song-${song.mode}`;
            songBtn.textContent = song.mode === 'fill' ? 'Done' : 'Song';
            const holdHint = song.steps.length ? ' Hold to delete the song.' : '';
            songBtn.title = (song.mode === 'fill' ? `Track ${t + 1} - Finish the song and play it`
                : song.mode === 'play' ? `Track ${t + 1} - Stop following the song`
                : song.steps.length ? `Track ${t + 1} - Play the song` : `Track ${t + 1} - Make a song: tap clips in the order to play them`) + holdHint;
            songBtn.disabled = song.mode === 'off' && !song.steps.length && !(ch.clips || []).some(clip => clip?.notes > 0);
            // A long press (as on a recorded clip) deletes the whole song; the click that ends it is swallowed.
            let holdTimer = null, held = false;
            const endHold = () => { clearTimeout(holdTimer); holdTimer = null; };
            songBtn.addEventListener('pointerdown', (e) => {
                if (e.button !== undefined && e.button !== 0) return;
                held = false;
                endHold();
                if (!song.steps.length) return;
                holdTimer = setTimeout(() => {
                    holdTimer = null;
                    held = true;
                    this._send({ type: 'daw-song', trackIdx: t, action: 'clear' });
                }, 600);
            });
            for (const type of ['pointerup', 'pointercancel', 'pointerleave']) songBtn.addEventListener(type, endHold);
            songBtn.addEventListener('contextmenu', (e) => e.preventDefault());
            songBtn.addEventListener('click', (e) => {
                if (held) { held = false; e.preventDefault(); return; }
                this._send({ type: 'daw-song', trackIdx: t, action: 'toggle' });
            });
            addRow.appendChild(songBtn);

            block.appendChild(addRow);
            if (songStrip) block.appendChild(songStrip);
            // Export to the sequencer on this channel and import from it: buttons like + and Song, under the song's steps.
            const deviceRow = this._deviceSequencerRow(ch, t);
            if (deviceRow) {
                deviceRow.className = 'track-controls-row track-device-row';
                block.appendChild(deviceRow);
            }

            grid.appendChild(block);
        }

        // "+" after the last track: append one more empty track
        const maxTracks = this.dawState.maxTracks;
        const addTrackBlock = document.createElement('div');
        addTrackBlock.className = 'track-block track-block-add';
        const addTrackBtn = document.createElement('button');
        addTrackBtn.className = 'btn-add-track';
        addTrackBtn.textContent = '+';
        addTrackBtn.disabled = maxTracks != null && this.dawState.tracks.length >= maxTracks;
        addTrackBtn.title = 'Add track';
        addTrackBtn.addEventListener('click', () => {
            this._send({ type: 'daw-add-track' });
        });
        addTrackBlock.appendChild(addTrackBtn);
        grid.appendChild(addTrackBlock);
        this._updateClipProgress(this.dawState.clipProgress);
    }

    // For a track on an instrument with a sequencer of its own: write the clips there (it plays them itself then), or take
    // the track back. Null for the other tracks.
    // Export to and import from the sequencer of every connected instrument that has one with a track on this track's channel,
    // What listens on a MIDI channel among the connected instruments: "SEQTRAK Synth 1", "Blofeld", ...
    // The name of the track on the instrument that plays MIDI channel `channel`: a part of an instrument with parts on
    // fixed channels (its track N on channel N), a named part of a multitimbral synth, or the synth; null if none answers there.
    _channelTrackName(channel) {
        for (const name of this._sequencerDevices || []) {
            const part = deviceOfPort(name)?.parts?.[channel - 1];
            if (part) return String(part.name ?? part);
        }
        const manager = this.deviceManager;
        if (!manager?.channelForDevice) return null;
        for (const name of this._otherSynths || []) {
            const parts = deviceOfPort(name)?.parts;
            const device = { name };
            if (Array.isArray(parts) && parts.length > 1) {
                const i = parts.findIndex((_, i) => manager.channelForDevice(device, i + 1) === channel);
                if (i >= 0) return parts[i]?.name ? String(parts[i].name) : `${portDeviceName(name)} ${i + 1}`;
            } else if (manager.channelForDevice(device) === channel) return portDeviceName(name);
        }
        return null;
    }

    _channelOwners(channel) {
        const manager = this.deviceManager;
        const short = portDeviceName;
        const owners = [];
        for (const name of this._sequencerDevices || []) {
            const part = deviceOfPort(name)?.parts?.[channel - 1];   // its track N listens on channel N
            if (part) owners.push(`${short(name)} ${part.name ?? part}`);
        }
        if (!manager?.channelForDevice) return owners;
        for (const name of this._otherSynths || []) {
            const parts = deviceOfPort(name)?.parts;
            const device = { name };
            const hit = Array.isArray(parts) && parts.length > 1
                ? parts.some((_, i) => manager.channelForDevice(device, i + 1) === channel)
                : manager.channelForDevice(device) === channel;
            if (hit) owners.push(short(name));
        }
        return owners;
    }

    _deviceSequencerRow(track, index) {
        const devices = (this._sequencerDevices || []).filter(device => deviceOfPort(device)?.parts?.[track.channel - 1]);
        if (!devices.length) return null;
        const clips = (track.clips || []).filter(clip => clip?.notes > 0).length;
        const start = (device, op, text) => {
            this._sequencerBusy = index;
            this._sequencerBusyText = text;
            this._renderGrid();
            this._send({ type: 'device-sequencer', target: device, op, args: { tracks: [index] } });
            clearTimeout(this._sequencerTimer);   // no answer can come when the connection broke meanwhile
            this._sequencerTimer = setTimeout(() => { this._sequencerBusy = null; if (this.dawState) this._renderGrid(); }, 190000);
        };
        const row = document.createElement('div');
        row.className = 'track-device-row';
        if (this._sequencerBusy === index || this._projectBusy) {
            row.append(busyButton(this._projectBusy || this._sequencerBusyText || 'Writing…'));
            return row;
        }
        for (const device of devices) {
            const part = deviceOfPort(device).parts[track.channel - 1];
            const partName = part.name ?? part;
            const name = portDeviceName(device);
            // The instrument the track was exported to (a track from before names none: then the only one there is).
            const plays = !!track.onDevice && (track.onDeviceName ? device.split(':')[0] === track.onDeviceName : devices.length === 1);
            const exportClips = () => {
                if (!confirm(`Write ${clips === 1 ? 'the clip' : `the ${clips} clips`} of track ${index + 1} into ${clips === 1 ? 'pattern 1' : `patterns 1-${clips}`} of ${partName} on the ${name}?\n\nThey replace what is there in the project chosen on the ${name}. A copy is kept. A session started with Play on the ${name} leaves this track to it; one started with the DAW's Play plays it from the DAW.`)) return;
                start(device, 'send_tracks', 'Writing…');
            };
            const importClips = () => {
                if (!confirm(`Read the patterns of ${partName} on the ${name} into the clips of track ${index + 1}?\n\nPattern 1 goes into the first clip with notes, pattern 2 into the second, and so on (the way Export writes them); further patterns go into empty clips. What is in those clips now is replaced. Nothing changes on the ${name}.`)) return;
                start(device, 'import_tracks', 'Reading…');
            };
            // With several such instruments the icons carry their names.
            const caption = devices.length > 1 ? name : '';
            // Only the two icons. Exported clips that are unchanged: Play on the instrument leaves the track to it.
            if (clips) {
                const current = plays && track.onDevice === 'current';
                const ch = `channel ${track.channel}`;
                row.append(iconButton('export', `Export to ${ch}`, current ? `Export to ${ch} (up to date)` : plays ? `Export to ${ch} (clips changed)` : `Export to ${ch}`,
                    `btn-on-device${current ? ' on' : plays ? ' changed' : ''}`, exportClips, caption));
            }
            row.append(iconButton('import', `Import from channel ${track.channel}`, `Import from channel ${track.channel}`, 'btn-on-device', importClips, caption));
        }
        return row;
    }

    // Next to Save and Load: the whole session to the sequencer of a connected instrument, and back. Hidden without one.
    _renderSessionSequencers() {
        const box = document.getElementById('session-sequencers');
        if (!box) return;
        const devices = this._sequencerDevices || [];
        box.hidden = !devices.length;
        if (this._projectBusy) { box.replaceChildren(busyButton(this._projectBusy)); return; }
        box.replaceChildren(...devices.flatMap(device => {
            const name = portDeviceName(device), caption = devices.length > 1 ? name : '';
            return [
                iconButton('export', `Export the whole session to the ${name}`, `Export session to ${name}`, 'btn-on-device', () => this._exportSession(device), caption),
                iconButton('import', `Import the whole session from the ${name}`, `Import session from ${name}`, 'btn-on-device', () => this._importSession(device), caption),
            ];
        }));
    }

    _projectStart(device, op, args, text) {
        this._projectBusy = text;
        this._renderSessionSequencers();
        this._renderGrid();
        this._send({ type: 'device-sequencer', target: device, op, args });
        clearTimeout(this._projectTimer);   // no answer can come when the connection broke meanwhile
        this._projectTimer = setTimeout(() => this._projectEnd(), 610000);
    }

    _projectEnd() {
        clearTimeout(this._projectTimer);
        this._projectBusy = null;
        this._renderSessionSequencers();
    }

    // The project chosen on the instrument is made anew from the session (every pattern of every track; the router keeps a copy of the old one).
    _exportSession(device) {
        if (!this.dawState) return;
        const parts = deviceOfPort(device)?.parts || [], name = portDeviceName(device);
        const mine = this.dawState.tracks.map((track, index) => ({ track, index }))
            .filter(({ track }) => parts[track.channel - 1] && (track.clips || []).some(clip => clip?.notes > 0));
        if (!mine.length) { this._flashSessionStatus(`The session has no clips on the channels of the ${name}`, true); return; }
        if (!confirm(`Write the whole session to the ${name}?

The project chosen on the ${name} is made anew: every pattern of its ${parts.length} tracks is deleted, the clips on channel ${mine.map(({ track }) => track.channel).join(', ')} become patterns 1, 2, … of these tracks and the tempo becomes ${Math.round(this.dawState.tempo)}. ${this.dawState.scenes?.length ? `The ${this.dawState.scenes.length === 1 ? 'scene' : `${this.dawState.scenes.length} scenes`} of the session replace its scenes. ` : ''}Its pads get the samples that were saved with the session. A copy of the old patterns is kept. Its sequencer must be stopped. This can take a minute or more.`)) return;
        this._projectStart(device, 'replace_project', { tracks: mine.map(({ index }) => index) }, 'Writing…');
    }

    _importSession(device) {
        if (!this.dawState) return;
        const parts = deviceOfPort(device)?.parts || [], name = portDeviceName(device);
        if (!confirm(`Read the whole project chosen on the ${name} into this session?

Every pattern with notes of its ${parts.length} tracks becomes the clip with the same number, and the tempo and the scenes are taken over. All other clips and the songs on channels 1-${parts.length} are deleted: save the session first if you need them. Nothing changes on the ${name}. Its sequencer and the DAW must be stopped.`)) return;
        this._projectStart(device, 'import_project', {}, 'Reading…');
    }

    _sceneText({ scenes, scenesError }) {
        return scenesError ? `. The scenes were left out: ${scenesError}` : scenes ? `, ${scenes} scene${scenes === 1 ? '' : 's'}` : '';
    }

    _sequencerResult(msg) {
        if (msg.op === 'replace_project' || msg.op === 'import_project') this._projectEnd();
        else {
            clearTimeout(this._sequencerTimer);
            this._sequencerBusy = null;
        }
        if (this.dawState) this._renderGrid();
        if (msg.ok && msg.op === 'replace_project') {
            const filled = msg.written.filter(w => w.notes > 0);
            const tracks = [...new Set(filled.map(w => w.track))];
            const dropped = msg.written.reduce((sum, w) => sum + (w.dropped || 0), 0);
            this._flashSessionStatus(`Session written and checked: ${filled.length} pattern${filled.length === 1 ? "" : "s"} on track ${tracks.join(', ') || '–'}, everything else emptied${this._sceneText(msg)}${msg.samplesError ? `. The samples of the pads are not all there: ${msg.samplesError}` : msg.samples ? `, ${msg.samples} pads with their samples` : ''}${dropped ? `; ${dropped} notes left out (one note per step on drum tracks)` : ''}${msg.songModeLeft ? '. It did not go back into its Song mode: hold ALL and press PROJECT↑ there' : ''}${msg.followsMidiClock ? '' : '. The instrument does not follow MIDI clock: set its MIDI Sync to Auto'}`, Boolean(msg.scenesError || msg.samplesError), msg.scenesError || msg.samplesError ? 15000 : 4000);
        } else if (msg.ok && msg.op === 'send_tracks') {
            const { track, pattern } = msg.written.at(-1);
            const dropped = msg.written.reduce((sum, w) => sum + (w.dropped || 0), 0);
            this._flashSessionStatus(`Written and checked: track ${track}, ${pattern === 1 ? 'pattern 1' : `patterns 1-${pattern}`}${dropped ? `; ${dropped} notes left out (one note per step on drum tracks)` : ''}${msg.followsMidiClock ? '' : '. The instrument does not follow MIDI clock: set its MIDI Sync to Auto'}`);
        } else if (msg.ok && msg.op === 'import_project') {
            const count = msg.imported.reduce((sum, t) => sum + t.clips.length, 0);
            this._flashSessionStatus(`Session read: ${count} pattern${count === 1 ? '' : 's'} on channel ${msg.imported.map(t => t.channel).join(', ')}${this._sceneText(msg)}`);
        } else if (msg.ok && msg.op === 'import_tracks') {
            const done = msg.imported?.[0];
            const clips = done?.clips || [];
            const text = clips.length ? clips.map(c => `pattern ${c.pattern} → clip ${c.clip}`).join(', ') : 'no pattern with notes';
            this._flashSessionStatus(`Imported into track ${done?.track ?? ''}: ${text}${done?.cleared?.length ? `; emptied clip ${done.cleared.join(', ')}` : ''}${done?.preset ? `; preset ${done.preset}` : ''}`);
        } else if (msg.ok && msg.op === 'enable_replies') this._flashSessionStatus('The instrument answers now: try again');
        else if (!msg.ok && /does not answer/.test(msg.error) && ['send_tracks', 'replace_project', 'import_tracks', 'import_project'].includes(msg.op)) {
            if (confirm('The instrument does not answer, and nothing was written or read.\n\nMost likely its USB MIDI setting "Transmit System Exclusive" is off. Switch it on?')) this._send({ type: 'device-sequencer', target: msg.target, op: 'enable_replies' });
        } else if (!msg.ok) this._flashSessionStatus(msg.error, true);
    }

    _renderTrackControls() {
        // Track controls are now rendered inside each track block in _renderGrid().
        // This method is kept for compatibility but no longer renders a separate strip.
    }

    _flashPad(evt) {
        if (evt == null || evt.trackIdx == null || evt.slot == null) return;
        const el = document.querySelector(`.session-slot[data-track="${evt.trackIdx}"][data-slot="${evt.slot}"]`);
        if (!el) return;
        const cueClass = evt.kind === 'record-start' ? 'record-start' : 'clip-start';
        const previousTimer = this._cueTimers.get(el);
        if (previousTimer) clearTimeout(previousTimer);
        el.classList.remove('clip-start', 'record-start', 'flash');
        el.classList.add(evt.kind ? cueClass : 'flash');
        const timer = setTimeout(() => {
            el.classList.remove('clip-start', 'record-start', 'flash');
            this._cueTimers.delete(el);
        }, evt.kind ? 220 : 120);
        this._cueTimers.set(el, timer);
    }

    // Samples reach the browser in bursts (a few ticks arrive late, then together), so a bar drawn straight
    // from them stutters. Each bar advances on its own at the clip's loop speed (tempo is steady) and
    // listens to samples only when it is clearly off: a big gap (new loop, tempo change, seek) snaps it.
    _updateClipProgress(positions = []) {
        const lookup = new Map((Array.isArray(positions) ? positions : [])
            .map(position => [`${position.trackIdx}:${position.slot}`, position]));
        const anim = this._clipAnim ||= new Map();
        const now = performance.now();
        for (const track of document.querySelectorAll('.session-slot')) {
            const bar = track.querySelector('.clip-progress');
            if (!bar) continue;
            const key = `${track.dataset.track}:${track.dataset.slot}`;
            const position = lookup.get(key);
            bar.hidden = !Number.isFinite(position?.progress);
            bar.classList?.toggle('paused', !!(this._paused ?? this.dawState?.paused));
            if (bar.hidden) { anim.delete(key); continue; }
            const fill = bar.querySelector('.clip-progress-fill');
            const sample = Math.max(0, Math.min(1, position.progress));
            const period = Number(position.periodMs);
            if (!(period > 0)) anim.delete(key);   // frozen (paused): nothing moves it on
            const state = anim.get(key);
            let fraction = sample;
            if (period > 0) {
                if (state) {
                    this._advanceClip(state, now);
                    let error = sample - state.est;
                    error -= Math.round(error);
                    const offMs = Math.abs(error) * period;
                    // Late or bursty samples are ignored; a tiny pull cancels clock drift, a big gap re-syncs.
                    state.est = offMs > 250 ? sample : offMs > 40 ? (state.est + error * 0.05 + 1) % 1 : state.est;
                    state.period = period;
                    state.fill = fill;
                    fraction = state.est;
                } else {
                    anim.set(key, { est: sample, period, at: now, fill });
                }
                this._ensureClipAnimation();
            }
            this._drawClip(fill, fraction, period > 0);
        }
    }

    _advanceClip(state, now) {
        state.est = (state.est + (now - state.at) / state.period) % 1;
        state.at = now;
    }

    _drawClip(fill, fraction, smooth) {
        // A new loop snaps to the left instead of animating backwards.
        fill.style.transition = smooth || fraction < Number(fill.dataset.progress || 0) ? 'none' : '';
        fill.style.transform = `scaleX(${fraction})`;
        fill.dataset.progress = String(fraction);
    }

    _ensureClipAnimation() {
        if (this._clipFrame || typeof requestAnimationFrame !== 'function') return;
        const step = () => {
            this._clipFrame = null;
            if (!this._clipAnim?.size) return;
            const now = performance.now();
            for (const state of this._clipAnim.values()) {
                this._advanceClip(state, now);
                this._drawClip(state.fill, state.est, true);
            }
            this._clipFrame = requestAnimationFrame(step);
        };
        this._clipFrame = requestAnimationFrame(step);
    }

    _updateTransportCue(cue) {
        const indicator = document.getElementById('daw-beat-indicator');
        if (!indicator || !cue) return;
        if (cue.playing === false) {
            indicator.classList.remove('beat-pulse', 'bar-start', 'cycle-start');
            indicator.textContent = 'Stopped';
            return;
        }

        const beat = Math.max(0, Number(cue.beat) || 0);
        const meter = Math.max(1, Number(cue.meter) || 4);
        const bar = Math.floor(beat / meter) + 1;
        const beatInBar = Math.floor(beat % meter) + 1;
        const masterLoopInfo = this.dawState?.masterLoopBars ? `Master loop: ${this.dawState.masterLoopBars}-bars` : '';
const beatInfo = `${masterLoopInfo}${masterLoopInfo ? ' · ' : '' }Bar ${bar} · Beat ${beatInBar}`;
indicator.textContent = beatInfo;
        indicator.classList.remove('beat-pulse', 'bar-start', 'cycle-start');
        const cueClass = cue.cycleStart ? 'cycle-start' : cue.barStart ? 'bar-start' : null;
        if (!cueClass) return;
        indicator.classList.add(cueClass, 'beat-pulse');
        const previousTimer = this._cueTimers.get(indicator);
        if (previousTimer) clearTimeout(previousTimer);
        const timer = setTimeout(() => {
            indicator.classList.remove('beat-pulse', 'bar-start', 'cycle-start');
            this._cueTimers.delete(indicator);
        }, 220);
        this._cueTimers.set(indicator, timer);
    }

    _send(msg) {
        if (window.app && window.app.ws && window.app.ws.readyState === WebSocket.OPEN) {
            window.app.ws.send(JSON.stringify(msg));
        }
    }
}

/**
 * MetronomeController — spawns and controls the Python audio metronome
 * (metronome.py) via stdin/stdout IPC.
 *
 * The Python metronome plays actual audio clicks through `aplay -M`. This controller sends
 * start/stop/bpm commands to it. The router runs two of them (createAudioOutputs): one for the
 * clicks, on the Pi's 3.5 mm headphone jack, and one for Pi out, on the output chosen on the page.
 */

import { spawn, execSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { listAudioCards, playbackDeviceFor, isCardChoice, isDacCard, isJackCard } from './audio-devices.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const OUTPUT_CHOICES = ['auto', 'jack', 'usb', 'hdmi'];

// Playback cards from `aplay -l` text: [{ id, name, line }].
export function parsePlaybackCards(text) {
    const cards = [];
    for (const line of String(text || '').split('\n')) {
        const m = line.match(/^card\s+\d+:\s+(\S+)\s+\[([^\]]*)\]/);
        if (!m) continue;
        if (cards.some(c => c.id === m[1])) continue;
        cards.push({ id: m[1], name: m[2], line });
    }
    return cards;
}

// Which outputs exist: the Pi's 3.5 mm jack ("Headphones"/bcm2835) and any USB audio card.
export function findOutputs(text) {
    const cards = parsePlaybackCards(text);
    const isHdmi = c => /hdmi/i.test(c.id + ' ' + c.name);
    const hdmi = cards.find(isHdmi);
    const jack = cards.find(c => !isHdmi(c) && /headphones|bcm2835/i.test(c.id + ' ' + c.name));
    const usb = cards.find(c => !isHdmi(c) && c !== jack && /usb/i.test(c.id + ' ' + c.name + ' ' + c.line));
    return {
        hdmi: hdmi ? `plughw:CARD=${hdmi.id},DEV=0` : null,
        jack: jack ? `hw:${jack.id}` : null,
        usb: usb ? `plughw:CARD=${usb.id},DEV=0` : null,
    };
}

// ALSA device for a choice, or null (let metronome.py pick: env override, else the jack).
export function resolveOutputDevice(choice, text) {
    if (choice === 'jack') return findOutputs(text).jack;
    if (choice === 'usb') return findOutputs(text).usb;
    if (choice === 'hdmi') return findOutputs(text).hdmi;
    return null;
}

const CLICK_BUFFER_FRAMES = 4096;   // the clicks are planned ahead: no need for a short buffer

/**
 * { clicks, output }: the clicks always play on the Pi's own headphone jack, Pi out on the output chosen on the page.
 * Without a jack, or with a device given (MIDIR_METRONOME_DEVICE), both are one process: a card may take only one.
 */
export function createAudioOutputs({ cards = listAudioCards(), device = process.env.MIDIR_METRONOME_DEVICE, Controller = MetronomeController } = {}) {
    const output = new Controller();
    const jack = device ? null : cards.find(c => isJackCard(c) && c.playback.length);
    if (!jack) return { clicks: output, output };
    return { clicks: new Controller({ device: playbackDeviceFor(`card:${jack.id}`, [jack]), bufferFrames: CLICK_BUFFER_FRAMES }), output };
}

export class MetronomeController {
    static pids = new Set();   // the processes of this router: not orphans

    constructor(options = {}) {
        this.bufferFrames = options.bufferFrames || null;
        this.bpm = options.bpm || 120;
        this.beats = options.beats || 4;
        // Click level: quiet next to the live audio that can play with it (MIDIR_METRONOME_VOLUME overrides).
        this.volume = options.volume || Number(process.env.MIDIR_METRONOME_VOLUME) || 0.3;
        this._defaultDevice = options.device || process.env.MIDIR_METRONOME_DEVICE || null;
        this.device = this._autoDevice();
        this.output = 'auto';   // 'auto' | 'card:<id>' | 'jack' | 'usb' | 'hdmi'
        this.pythonPath = options.pythonPath || 'python3';
        this.metronomeScript = path.resolve(
            __dirname,
            options.metronomeScript || 'metronome.py'
        );

        this._process = null;
        this._running = false;
        this._pid = null;
        this._lineBuffer = '';
        this._listeners = {
            status: [],
            error: [],
            output: []
        };
        this._beatIndex = 0; // tracks beat position for accent calculation

        // Check if aplay is available
        this._audioAvailable = this._checkAudio();
    }

    _killOrphans() {
        // Best-effort: kill any existing metronome.py processes so only one runs.
        try {
            const out = execSync('pgrep -f "metronome\.py" || true', { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
            for (const pid of out) {
                const p = parseInt(pid, 10);
                if (p && p !== process.pid && !MetronomeController.pids.has(p)) {
                    try { process.kill(p, 'SIGTERM'); } catch (_) {}
                }
            }
        } catch (_) { /* best-effort */ }
    }

    _checkAudio() {
        try {
            fs.accessSync('/dev/snd', fs.constants.R_OK);
            return true;
        } catch (e) {
            return false;
        }
    }

    _aplayList() {
        try {
            return execSync('aplay -l', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        } catch (_) {
            return '';
        }
    }

    /** Which outputs are present now: { jack: bool, usb: bool }. */
    getOutputs() {
        const found = findOutputs(this._aplayList());
        return { jack: !!found.jack, usb: !!found.usb, hdmi: !!found.hdmi };
    }

    /**
     * Choose where this process plays: 'auto', any card as 'card:<id>', or the older 'jack', 'usb', 'hdmi'.
     * A card that is not connected is kept as the choice and the default output plays until it is plugged in
     * (refreshOutput). A running process is restarted on the new device (and resumes if it was playing).
     * Returns false for an unknown choice, or an older choice whose output is not present.
     * @param {string} choice
     * @returns {Promise<boolean>}
     */
    async setOutput(choice) {
        if (!OUTPUT_CHOICES.includes(choice) && !isCardChoice(choice)) return false;
        const device = this._deviceFor(choice);
        if (OUTPUT_CHOICES.includes(choice) && choice !== 'auto' && !device) return false;
        this.output = choice;
        await this._useDevice(device || this._autoDevice());
        return true;
    }

    /** After a card was plugged in or out: the chosen card plays when it is there, the default output while it is not. */
    async refreshOutput() {
        await this._useDevice(this._deviceFor(this.output) || this._autoDevice());
    }

    /** Whether the chosen output is connected (auto always is). */
    outputPresent() {
        return this.output === 'auto' || !!this._deviceFor(this.output);
    }

    // Auto: the device given, else a DAC board on the Pi, else null (metronome.py takes the headphone jack).
    _autoDevice() {
        if (this._defaultDevice) return this._defaultDevice;
        const dac = this._listCards().find(isDacCard);
        return dac ? playbackDeviceFor(`card:${dac.id}`, [dac]) : null;
    }

    _deviceFor(choice) {
        if (choice === 'auto') return this._autoDevice();
        if (isCardChoice(choice)) return playbackDeviceFor(choice, this._listCards());
        return resolveOutputDevice(choice, this._aplayList());
    }

    _listCards() {
        return listAudioCards();
    }

    async _useDevice(device) {
        if (device === this.device) return;
        this.device = device;
        if (!this._process) return;
        const wasPlaying = this._running;
        await this._restart();
        if (wasPlaying) await this.play();
    }

    _restart() {
        return new Promise((resolve) => {
            const proc = this._process;
            if (!proc) { resolve(); return; }
            const done = () => { clearTimeout(timer); resolve(); };
            const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} done(); }, 1000);
            proc.once('close', done);
            try { proc.stdin.write('quit\n'); } catch (_) { try { proc.kill('SIGTERM'); } catch (_) {} }
        }).then(() => this.start().catch((e) => console.warn(`[METRONOME] Restart failed: ${e.message}`)));
    }

    isAvailable() {
        return this._audioAvailable && this._checkAplay();
    }

    /**
     * Start the Python metronome process.
     * @returns {Promise<boolean>} - success status
     */
    start() {
        return new Promise((resolve, reject) => {
            if (this._process) {
                resolve(true);
                return;
            }

            // Check for aplay first
            const aplayExists = this._checkAplay();
            if (!aplayExists) {
                console.warn('[METRONOME] aplay not found. Install alsa-utils.');
                reject(new Error('aplay not found'));
                return;
            }

            // Kill any orphaned metronome processes before spawning a new one.
            this._killOrphans();

            const args = [this.metronomeScript,
                '-B', String(this.bpm),
                '-b', String(this.beats),
                '-v', String(this.volume)
            ];
            if (this.device) args.push('-d', this.device);
            if (this.bufferFrames) args.push('--buffer', String(this.bufferFrames));
            this._process = spawn(this.pythonPath, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { ...process.env, PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }
            });

            this._pid = this._process.pid;
            const pid = this._pid;
            if (pid) MetronomeController.pids.add(pid);
            this._process.once('close', () => MetronomeController.pids.delete(pid));
            console.log(`[METRONOME] Started Python metronome (PID: ${this._pid})`);
            if (this._clickOffsetMs != null) {
                this._process.stdin.write(`offset ${this._clickOffsetMs}\n`);
            }
            if (this._monitorGain != null) this._process.stdin.write(`monitorgain ${this._monitorGain}\n`);
            if (this._monitor) this._process.stdin.write('monitor 1\n');

            let stdoutReady = false;
            let stderrLines = [];

            this._process.stdout.on('data', (data) => {
                const str = data.toString();
                for (const line of str.split('\n')) {
                    if (line.trim()) {
                        this._handleLine(line);
                    }
                }
            });

            this._process.stderr.on('data', (data) => {
                const str = data.toString();
                stderrLines.push(str.trim());
                if (stderrLines.length > 10) stderrLines.shift();
                console.warn(`[METRONOME] stderr: ${stderrLines.join(' ')}`);
            });

            this._process.on('error', (err) => {
                console.error(`[METRONOME] Process error: ${err.message}`);
                this._process = null;
                this._running = false;
                this._pid = null;
                if (this._startTimer) clearTimeout(this._startTimer);
                this._startTimer = null;
                this._startResolve = null;
                this._startReject = null;
                reject(err);
            });

            this._process.on('close', (code, signal) => {
                console.log(`[METRONOME] Process exited with code ${code}, signal ${signal}`);
                this._process = null;
                this._running = false;
                this._pid = null;
                if (this._startTimer) clearTimeout(this._startTimer);
                this._startTimer = null;
                this._startResolve = null;
                if (this._startReject) {
                    this._startReject(new Error(`Metronome exited before ready (${code}/${signal})`));
                    this._startReject = null;
                }
                // Emit error event for reconnection
                this._emit('error', new Error(`Process exited: ${code}/${signal}`));
            });

            // Resolve when Python has opened its ALSA playback stream, with a
            // bounded fallback for older script versions that do not log Ready.
            this._startResolve = (ready) => {
                this._running = ready;
                resolve(ready);
                this._startResolve = null;
                this._startReject = null;
            };
            this._startReject = reject;
            this._startTimer = setTimeout(() => {
                this._startTimer = null;
                if (this._process && this._pid) {
                    this._startResolve?.(true);
                } else {
                    this._startResolve = null;
                    this._startReject = null;
                    reject(new Error('Failed to start metronome'));
                }
            }, 2000);
        });
    }

    /**
     * Stop the Python metronome process.
     * @returns {Promise<boolean>} - success status
     */
    stop() {
        return new Promise((resolve) => {
            if (!this._process || !this._pid) {
                this._running = false;
                resolve(true);
                return;
            }

            // Send 'stop' command via stdin (process now stays alive, just goes silent)
            try {
                this._process.stdin.write('stop\n');
                this._running = false;
                setTimeout(() => resolve(true), 50);
            } catch (e) {
                console.warn(`[METRONOME] Failed to send stop command: ${e.message}`);
                resolve(false);
            }
        });
    }

    /**
     * Send a start command to the Python metronome.
     * @returns {Promise<boolean>} - success status
     */
    play() {
        return new Promise((resolve) => {
            if (!this._process || !this._pid) {
                this.start().then(() => {
                    try {
                        this._process.stdin.write('start\n');
                        this._running = true;
                        resolve(true);
                    } catch (e) {
                        console.warn(`[METRONOME] Failed to send start command: ${e.message}`);
                        resolve(false);
                    }
                }).catch(() => resolve(false));
                return;
            }

            try {
                this._process.stdin.write('start\n');
                this._running = true;
                setTimeout(() => resolve(true), 100);
            } catch (e) {
                console.warn(`[METRONOME] Failed to send start command: ${e.message}`);
                resolve(false);
            }
        });
    }

    /**
     * Trigger a single audio click for the current authoritative beat.
     * The Python metronome plays it immediately — no independent timer.
     * @param {boolean} isAccent - true if this is the downbeat of a measure.
     */
    triggerBeat(isAccent = false) {
        if (!this._process || !this._pid || !this._running) return;
        try {
            this._process.stdin.write(`click ${isAccent ? '1' : '0'}\n`);
        } catch (e) {
            console.warn(`[METRONOME] Failed to trigger beat: ${e.message}`);
        }
    }

    /**
     * Schedule a click delayMs from now. The Python side subtracts its audio latency,
     * so the click is heard on the beat it was predicted for.
     * @param {boolean} isAccent
     * @param {number} delayMs
     */
    /**
     * Set the click latency compensation (ms). Applied immediately and on every start.
     * @param {number} ms
     */
    setClickOffset(ms) {
        this._clickOffsetMs = Math.max(-200, Math.min(200, Math.round(ms)));
        if (this._process && this._pid && this._running) {
            try {
                this._process.stdin.write(`offset ${this._clickOffsetMs}\n`);
            } catch (e) {
                console.warn(`[METRONOME] Failed to set click offset: ${e.message}`);
            }
        }
    }

    /**
     * Click level (peak, 0..1). Remembered, so a restarted process uses it too.
     * @param {number} volume
     */
    setVolume(volume) {
        this.volume = Math.max(0, Math.min(1, Number(volume) || 0));
        if (this._process && this._pid && this._running) {
            try {
                this._process.stdin.write(`volume ${this.volume}\n`);
            } catch (e) {
                console.warn(`[METRONOME] Failed to set volume: ${e.message}`);
            }
        }
    }

    /**
     * Play the router's live audio input on this process's output (mixed with the clicks, if it plays them). Remembered, so a restarted process picks it up again.
     * @param {boolean} on
     */
    setMonitor(on) {
        this._monitor = !!on;
        if (this._process && this._pid && this._running) {
            try {
                this._process.stdin.write(`monitor ${this._monitor ? 1 : 0}\n`);
            } catch (e) {
                console.warn(`[METRONOME] Failed to set monitor: ${e.message}`);
            }
        }
    }

    /**
     * Gain of the monitored input (1 = as it is). Remembered like the monitor switch.
     * @param {number} gain
     */
    setMonitorGain(gain) {
        this._monitorGain = Math.max(0, Math.min(32, Number(gain) || 0));
        if (this._process && this._pid && this._running) {
            try {
                this._process.stdin.write(`monitorgain ${this._monitorGain}\n`);
            } catch (e) {
                console.warn(`[METRONOME] Failed to set monitor gain: ${e.message}`);
            }
        }
    }

    triggerBeatIn(isAccent = false, delayMs = 0) {
        if (!this._process || !this._pid || !this._running) return;
        try {
            this._process.stdin.write(`clickin ${Math.max(0, delayMs).toFixed(3)} ${isAccent ? '1' : '0'}\n`);
        } catch (e) {
            console.warn(`[METRONOME] Failed to schedule beat: ${e.message}`);
        }
    }

    /**
     * Advance the internal beat counter (called after each authoritative beat).
     */
    advanceBeat() {
        this._beatIndex++;
    }

    /**
     * Reset the beat index (on stop / transport reset).
     */
    resetBeatIndex() {
        this._beatIndex = 0;
    }

    /**
     * Set the BPM.
     * @param {number} bpm - Beats per minute (20-300)
     * @returns {Promise<boolean>} - success status
     */
    setBpm(bpm) {
        return new Promise((resolve) => {
            if (!this._process || !this._pid) {
                this.bpm = bpm;
                resolve(false);
                return;
            }

            const clampedBpm = Math.max(20, Math.min(300, bpm));
            try {
                this._process.stdin.write(`bpm ${clampedBpm}\n`);
                this.bpm = clampedBpm;
                setTimeout(() => resolve(true), 100);
            } catch (e) {
                console.warn(`[METRONOME] Failed to send BPM command: ${e.message}`);
                resolve(false);
            }
        });
    }

    /**
     * Set the beats per measure.
     * @param {number} beats - Beats per measure (1-16)
     * @returns {Promise<boolean>} - success status
     */
    setBeats(beats) {
        return new Promise((resolve) => {
            if (!this._process || !this._pid) {
                this.beats = beats;
                resolve(false);
                return;
            }

            const clampedBeats = Math.max(1, Math.min(16, beats));
            try {
                this._process.stdin.write(`beats ${clampedBeats}\n`);
                this.beats = clampedBeats;
                setTimeout(() => resolve(true), 100);
            } catch (e) {
                console.warn(`[METRONOME] Failed to send beats command: ${e.message}`);
                resolve(false);
            }
        });
    }

    /**
     * Get the current status of the Python metronome.
     * @returns {Promise<Object|null>} - Status object or null if not running
     */
    getStatus() {
        return new Promise((resolve) => {
            if (!this._process || !this._pid) {
                resolve(null);
                return;
            }

            try {
                this._process.stdin.write('status\n');
                // The response will come via stdout, handled by _handleLine
                setTimeout(() => resolve(this._lastStatus), 500);
            } catch (e) {
                console.warn(`[METRONOME] Failed to get status: ${e.message}`);
                resolve(null);
            }
        });
    }

    _handleLine(line) {
        // Parse "[metronome] ..." prefixed lines and raw JSON status responses
        let prefix = '';
        let content = line;

        if (line.startsWith('[metronome]')) {
            const match = line.match(/^\[metronome\]\s*(.*)/);
            if (match) {
                prefix = 'info';
                content = match[1];
                if (content.startsWith('Ready.') && this._startResolve) {
                    if (this._startTimer) clearTimeout(this._startTimer);
                    this._startTimer = null;
                    this._startResolve(true);
                }
            }
        } else if (line.startsWith('{') && line.endsWith('}')) {
            // JSON status response
            try {
                const status = JSON.parse(line);
                this._lastStatus = status;
                this._emit('status', status);
            } catch (e) {
                // Not JSON, treat as regular output
            }
        }

        if (prefix || line.includes('{')) return;

        // Other output lines
        this._emit('output', line);
    }

    _checkAplay() {
        try {
            fs.accessSync('/usr/bin/aplay', fs.constants.X_OK);
            return true;
        } catch (e) {
            // Try PATH lookup
            const paths = (process.env.PATH || '').split(':');
            for (const p of paths) {
                try {
                    fs.accessSync(path.join(p, 'aplay'), fs.constants.X_OK);
                    return true;
                } catch (e2) { /* not found in this path */ }
            }
            return false;
        }
    }

    _emit(event, data) {
        const listeners = this._listeners[event];
        if (listeners) {
            for (const fn of listeners) {
                try {
                    fn(data);
                } catch (e) {
                    console.error(`[METRONOME] Error in ${event} listener: ${e.message}`);
                }
            }
        }
    }

    on(event, fn) {
        if (this._listeners[event]) {
            this._listeners[event].push(fn);
        }
    }

    off(event, fn) {
        if (this._listeners[event]) {
            const idx = this._listeners[event].indexOf(fn);
            if (idx !== -1) {
                this._listeners[event].splice(idx, 1);
            }
        }
    }

    /**
     * Kill the process and clean up.
     */
    kill() {
        if (this._process && this._pid) {
            try {
                this._process.stdin.end();
                this._process.kill('SIGTERM');
            } catch (e) {
                // Process already dead
            }
            this._process = null;
            this._running = false;
            this._pid = null;
        }
    }

    isRunning() {
        return this._running && !!this._process && !!this._pid;
    }
}

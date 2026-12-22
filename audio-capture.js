import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { NoiseFilter } from './audio-clean.js';
import { listAudioCards, captureDeviceFor, isCardChoice, sharedCapture } from './audio-devices.js';

// ALSA periods of about 43 ms with eight of them in the buffer (350 ms): the capture rides out a busy Pi without an
// overrun (a click in every listener), and listening does not need the capture to be quick.
const PERIOD_FRAMES = 2048;

// Synths and controllers show up as USB sound cards too (many have no recording input, and a synth's passthrough
// codec makes arecord crash-loop). What tells them from an audio interface is their MIDI port: a card with one is
// never the capture device (MIDIROUTER_AUDIO_DEVICE names an interface that has MIDI as well).
const hasMidiPort = card => existsSync(`/proc/asound/card${card}/midi0`);

// The ALSA capture device for the attached audio interface, from `arecord -l`, which lists only the
// cards that can record: a "codec" interface first, then any card that is not an instrument.
export function pickCaptureDevice(arecordList, isInstrument = hasMidiPort) {
    const cards = [...String(arecordList).matchAll(/^card\s+(\d+):\s+(\w+)\s+\[([^\]]*)\],\s+device\s+(\d+)/gim)]
        .map(([, number, short, description, device]) => ({ number, short, description, device }));
    const usable = cards.filter(c => !isInstrument(c.number) && !/^(headphones|vc4)/i.test(c.short));
    const found = usable.find(c => /codec/i.test(c.description)) || usable[0];
    return found ? `plughw:CARD=${found.short},DEV=${found.device}` : null;
}

// Owns the audio interface. Captures with arecord into a rolling buffer, all the time or (onDemand, as the router
// does) only while someone holds it: a listener, a recording, an analysis; and a little longer. The browser
// listens to the live stream and mcpi (audio analysis and recording) gets its audio from here, so
// nothing else needs to open the device.
export class AudioCapture extends EventEmitter {
    constructor({
        device = process.env.MIDIROUTER_AUDIO_DEVICE,
        sampleRate = Number(process.env.MIDIROUTER_AUDIO_RATE) || 48000,   // 48 kHz: what Opus runs at, so no resampling
        channels = Number(process.env.MIDIROUTER_AUDIO_CHANNELS) === 1 ? 1 : 2,   // stereo, as the interface delivers it
        filter = process.env.MIDIROUTER_AUDIO_FILTER,   // noise reduction of the listened stream: off | light (default) | strong
        ringSeconds = 30,
        spawnProcess = spawn,
        readCards = () => execFileSync('arecord', ['-l'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }),
        isInstrument = hasMidiPort,
        input = 'auto',   // 'auto' or 'card:<id>': a card chosen on the page, an instrument such as the SEQTRAK included
        listCards = listAudioCards,
        share = sharedCapture,   // (device) => { device, rate, channels }, or null: open it alone
        onDemand = false,        // capture only while it is held (hold())
        idleMs = 30000,          // and this much longer: the next recording often comes soon
        retryMs = 3000,
        stallMs = 3000,
    } = {}) {
        super();
        this.configuredDevice = device || null;
        this.input = isCardChoice(input) ? input : 'auto';
        this.listCards = listCards;
        this.share = share;
        this.shared = null;           // the shared form of the open device
        this.shareFailed = null;      // a device that did not open shared: it is opened alone
        this.sampleRate = sampleRate;
        this.filterLevel = ['off', 'light', 'strong'].includes(filter) ? filter : 'light';
        this.cleanFilter = null;      // the one filter, alive while someone listens to the cleaned stream
        this.cleanSubscribers = 0;
        this.channels = channels;
        this.frameBytes = 2 * channels;   // 16-bit samples, one per channel
        this.maxBytes = Math.round(ringSeconds * sampleRate) * this.frameBytes;
        this.spawnProcess = spawnProcess;
        this.readCards = readCards;
        this.isInstrument = isInstrument;
        this.onDemand = onDemand;
        this.idleMs = idleMs;
        this.holders = 0;
        this.cardsSeen = null;
        this.retryMs = retryMs;
        this.stallMs = stallMs;
        this.ring = [];
        this.ringBytes = 0;
        this.listeners_ = 0;
        this.state = 'stopped';   // stopped | no-device | idle (ready, nobody needs it) | waiting | live
        this.device = null;
        this.error = null;
        this.lastDataAt = 0;
        this.wanted = false;
        this.carry = null;
    }

    start() {
        if (this.wanted) return;
        this.wanted = true;
        this.watchdog = setInterval(() => { this._checkStall(); this._rest(); }, 1000);
        this.watchdog.unref?.();
        this._openOrRest();
    }

    stop() {
        this.wanted = false;
        clearInterval(this.watchdog);
        clearTimeout(this.retryTimer);
        clearTimeout(this.idleTimer);
        this.proc?.kill('SIGTERM');
        this.proc = null;
        this.state = 'stopped';
    }

    // Someone needs the audio: the capture runs until every holder has let go (the returned function), and a little longer.
    hold() {
        this.holders++;
        clearTimeout(this.idleTimer);
        if (this.wanted && !this.proc) { clearTimeout(this.retryTimer); this._open(); }
        let held = true;
        return () => {
            if (!held) return;
            held = false;
            if (--this.holders > 0 || !this.onDemand) return;
            this.idleTimer = setTimeout(() => this._close(), this.idleMs);
            this.idleTimer.unref?.();
        };
    }

    // Resolves with the status once the capture is live and holds `seconds` of audio, or cannot be.
    async ready(seconds = 0, timeoutMs = 4000) {
        const until = Date.now() + timeoutMs;
        const wanted = Math.min(this.maxBytes, Math.round(seconds * this.sampleRate) * this.frameBytes);
        while (Date.now() < until && !['no-device', 'stopped'].includes(this.state)
            && !(this.state === 'live' && this.ringBytes >= wanted)) await new Promise(resolve => setTimeout(resolve, 10));
        return this.status();
    }

    // Nobody needs it any more.
    _close() {
        if (this.holders > 0 || !this.proc) return;
        const proc = this.proc;
        this.proc = null;   // its close handler then leaves the state alone
        proc.kill('SIGTERM');
        this.ring = [];     // old audio must not pass for recent when it starts again
        this.ringBytes = 0;
        this.error = null;
        this._openOrRest();
        this.emit('status', this.status());
    }

    _openOrRest() {
        if (!this.onDemand || this.holders > 0) this._open();
        else this._rest(true);
    }

    // While nobody needs it: only know which card there is. Looked up again when a card came or went.
    _rest(anyway = false) {
        if (!this.wanted || !this.onDemand || this.holders > 0 || this.proc) return;
        const cards = JSON.stringify(this.listCards());
        if (!anyway && cards === this.cardsSeen) return;
        this.cardsSeen = cards;
        clearTimeout(this.retryTimer);
        const device = this._findDevice();
        if (!device) { this._noDevice(); return; }
        this.device = device;
        this.shared = device === this.shareFailed ? null : this.share(device);
        this.state = 'idle';
        this.error = null;
    }

    status() {
        return { state: this.state, input: this.input, device: this.device, sampleRate: this.sampleRate, channels: this.channels, filter: this.filterLevel, error: this.error, listeners: this.listeners_,
            // Where the untouched audio of the card can be read, with or without this capture (what metronome.py plays).
            direct: this.state !== 'stopped' && this.filterLevel === 'off' ? this.shared : null };
    }

    // The most recent `seconds` of audio as little-endian 16-bit PCM, channels interleaved (less when not that much was captured).
    snapshot(seconds) {
        const wanted = Math.min(this.ringBytes, Math.max(0, Math.round(seconds * this.sampleRate)) * this.frameBytes);
        if (wanted === 0) return Buffer.alloc(0);
        return Buffer.concat(this.ring).subarray(this.ringBytes - wanted);
    }

    // The cleaned stream: the incoming audio through one noise filter, shared by every listener (the cost does not
    // grow with their number). The filter exists while at least one listener uses it. Returns the unsubscribe function.
    subscribeClean(onChunk) {
        if (!this.cleanFilter && this.filterLevel !== 'off') this.cleanFilter = this._newFilter();
        this.cleanSubscribers++;
        this.on('clean', onChunk);
        return () => {
            this.off('clean', onChunk);
            if (--this.cleanSubscribers <= 0) { this.cleanSubscribers = 0; this.cleanFilter = null; }   // forget the noise it had learnt
        };
    }

    _newFilter() {
        return new NoiseFilter({ level: this.filterLevel, sampleRate: this.sampleRate, channels: this.channels });
    }

    // Switch the noise filter while listeners are connected: they carry on without reconnecting (with the
    // filter off they simply get the raw audio). The new filter starts learning the noise from scratch.
    setFilterLevel(level) {
        if (!['off', 'light', 'strong'].includes(level) || level === this.filterLevel) return;
        this.filterLevel = level;
        this.cleanFilter = this.cleanSubscribers > 0 && level !== 'off' ? this._newFilter() : null;
        this.emit('status', this.status());
    }

    // Record from another card ('auto' or 'card:<id>'): the running capture stops and the chosen card opens at
    // once. A card that is not connected is waited for. Returns false for a choice that is not one.
    setInput(choice) {
        if (choice !== 'auto' && !isCardChoice(choice)) return false;
        if (choice === this.input) return true;
        this.input = choice;
        if (!this.wanted) return true;
        clearTimeout(this.retryTimer);
        const proc = this.proc;
        this.proc = null;   // its close handler then leaves the state alone
        proc?.kill('SIGTERM');
        this._openOrRest();
        this.emit('status', this.status());
        return true;
    }

    _retry() {
        if (!this.wanted) return;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this._openOrRest(), this.retryMs);
        this.retryTimer.unref?.();
    }

    _findDevice() {
        try {
            if (this.input !== 'auto') return captureDeviceFor(this.input, this.listCards());
            return this.configuredDevice || pickCaptureDevice(this.readCards(), this.isInstrument);
        } catch { return null; }
    }

    _noDevice() {
        this.state = 'no-device';
        this.device = null;
        this.shared = null;
        this.shareFailed = null;
        this.error = this.input !== 'auto' ? `${this.input.slice(5)} is not connected` : 'no USB audio interface found';
        this._retry();
    }

    _open() {
        if (!this.wanted || this.proc) return;
        const device = this._findDevice();
        if (!device) { this._noDevice(); return; }
        this.device = device;
        this.shared = device === this.shareFailed ? null : this.share(device);
        this.state = 'waiting';
        this.carry = null;
        let proc;
        try {
            proc = this.spawnProcess('arecord', ['-t', 'raw', '-f', 'S16_LE', '-r', String(this.sampleRate), '-c', String(this.channels), '-D', this.shared?.device ?? device, `--period-size=${PERIOD_FRAMES}`, `--buffer-size=${PERIOD_FRAMES * 8}`], { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (error) {
            this.state = 'no-device';
            this.error = error.message;
            this._retry();
            return;
        }
        this.proc = proc;
        this.lastDataAt = Date.now();
        let stderr = '';
        proc.stderr?.on('data', data => { stderr = (stderr + data).slice(-300); });
        proc.stdout.on('data', data => this._onData(data));
        proc.on('error', error => {   // arecord missing
            if (this.proc !== proc) return;
            this.proc = null;
            this.state = 'no-device';
            this.error = `arecord: ${error.message}`;
            this._retry();
        });
        proc.on('close', () => {
            if (this.proc !== proc) return;
            this.proc = null;
            if (this.shared && this.state !== 'live') this.shareFailed = this.device;   // no audio came: alone, next time
            this.state = 'waiting';
            this.error = stderr.trim().split('\n').pop() || 'capture stopped';
            this.emit('status', this.status());
            this._retry();
        });
    }

    _checkStall() {
        if (this.proc && Date.now() - this.lastDataAt > this.stallMs) {
            this.error = 'capture stalled';
            this.proc.kill('SIGKILL');   // the close handler reopens it
        }
    }

    _onData(data) {
        this.lastDataAt = Date.now();
        if (this.state !== 'live') {
            this.state = 'live';
            this.error = null;
            this.emit('status', this.status());
        }
        let chunk = this.carry ? Buffer.concat([this.carry, data]) : data;
        this.carry = null;
        const partial = chunk.length % this.frameBytes;   // keep whole frames (one sample per channel)
        if (partial) {
            this.carry = chunk.subarray(chunk.length - partial);
            chunk = chunk.subarray(0, chunk.length - partial);
        }
        if (!chunk.length) return;
        this.ring.push(chunk);
        this.ringBytes += chunk.length;
        while (this.ringBytes - this.ring[0].length >= this.maxBytes) this.ringBytes -= this.ring.shift().length;
        this.emit('chunk', chunk);
        this._emitClean(chunk);
    }

    // The cleaned stream's share of a captured chunk. A subclass can hand the work to another thread.
    _emitClean(chunk) {
        if (this.cleanSubscribers > 0) {
            const cleaned = this.cleanFilter ? this.cleanFilter.process(chunk) : chunk;   // no filter: the audio as it is
            if (cleaned.length) this.emit('clean', cleaned);
        }
    }
}

// How far a lossless listener may fall behind before the stream is ended (it then reconnects): nothing is ever
// left out of such a stream, so the audio waiting to be sent has to be bounded.
const LOSSLESS_BACKLOG_SECONDS = 40;

// Runs `serve` once the capture is live (one on demand is started, and held until the response is over), with `seconds`
// of audio in its buffer; else answers 503.
export function whenLive(capture, res, seconds, serve) {
    const answer = status => {
        if (status.state === 'live') { serve(); return; }
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: status.error || `audio capture ${status.state}`, state: status.state }));
    };
    if (!capture.onDemand) { answer(capture.status()); return; }
    res.once('close', capture.hold());
    capture.ready(seconds).then(status => { if (!res.destroyed) answer(status); })
        .catch(error => { console.error('[AUDIO]', error.message); res.destroy(); });
}

// GET /audio/live[?raw=1][&backfill=seconds][&lossless=1]: PCM (S16_LE, channels interleaved; rate in X-Sample-Rate, channel count in X-Channels). Optionally starts
// with the last `backfill` seconds, then follows the capture live. A client that cannot keep up
// loses chunks instead of slowing the capture.
export function serveLiveAudio(capture, req, res, opus = null) {
    whenLive(capture, res, 0, () => sendLiveAudio(capture, req, res, opus));
}

function sendLiveAudio(capture, req, res, opus) {
    const params = new URL(req.url, 'http://x').searchParams;
    // By default the stream is the noise-filtered capture. ?raw=1 is the untouched capture (what analysis needs;
    // only it can start with ?backfill=seconds of recent audio).
    // ?lossless=1 (implies raw) is for listening with a large buffer: every sample arrives, in order.
    const lossless = params.get('lossless') === '1';
    const raw = lossless || params.get('raw') === '1';
    const backfill = raw ? Math.max(0, Math.min(Number(params.get('backfill')) || 0, capture.maxBytes / capture.frameBytes / capture.sampleRate)) : 0;
    const backlog = LOSSLESS_BACKLOG_SECONDS * capture.sampleRate * capture.frameBytes;
    const send = lossless
        ? chunk => { if (res.writableLength > backlog) res.destroy(); else res.write(chunk); }
        : chunk => { if (res.writableLength < 262144) res.write(chunk); };   // others skip audio rather than lag
    // ?codec=opus asks for the Opus stream (the browser can decode it); the server's stream quality decides whether it is used.
    const useOpus = !raw && params.get('codec') === 'opus' && opus?.available;
    res.writeHead(200, {
        'Content-Type': useOpus ? 'application/octet-stream' : 'audio/L16',
        'X-Codec': useOpus ? 'opus' : 'pcm',
        ...(useOpus ? { 'X-Bitrate': String(opus.bitrate) } : {}),
        'X-Sample-Rate': String(useOpus ? 48000 : capture.sampleRate),   // Opus is always 48 kHz (a 44.1 kHz capture is resampled)
        'X-Channels': String(capture.channels),
        'X-Filter': raw ? 'off' : capture.filterLevel,   // as it was when this listener connected
        'Cache-Control': 'no-store',
    });
    res.flushHeaders();   // the player starts as soon as it has the headers, not with the first chunk
    res.socket?.setNoDelay(true);   // send every chunk at once: no waiting to fill a packet
    if (backfill > 0) send(capture.snapshot(backfill));
    let unsubscribe;
    if (useOpus) {
        // Opus listeners get the packets as they are encoded; a change to or from raw PCM ends the stream so the player reconnects.
        // Several 20 ms frames go out in one write when so configured: fewer Wi-Fi packets per second.
        let batch = [];
        const offPackets = opus.subscribe(packet => {
            batch.push(packet);
            if (batch.length >= opus.packing) { const out = batch.length === 1 ? batch[0] : Buffer.concat(batch); batch = []; send(out); }
        });
        const onQuality = () => { if (!opus.available) res.end(); };
        opus.on('quality', onQuality);
        unsubscribe = () => { offPackets(); opus.off('quality', onQuality); };
    } else if (raw) { capture.on('chunk', send); unsubscribe = () => capture.off('chunk', send); }
    else {
        unsubscribe = capture.subscribeClean(send);
        // A switch to Opus ends a raw PCM stream so the player reconnects with the new format.
        if (opus && params.get('codec') === 'opus') {
            const onQuality = () => { if (opus.available) res.end(); };
            opus.on('quality', onQuality);
            const off = unsubscribe;
            unsubscribe = () => { off(); opus.off('quality', onQuality); };
        }
    }
    capture.listeners_++;
    res.once('close', () => {
        unsubscribe();
        capture.listeners_ = Math.max(0, capture.listeners_ - 1);
    });
}

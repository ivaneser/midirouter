// Listens to the router's audio in one of two ways.
// WebRTC (default): the browser's own receiver (NetEQ) orders the Opus packets by their RTP timestamps, hides lost
// ones, and keeps a jitter buffer that follows the sender's clock. The buffer is large on purpose (default 500 ms):
// this is for listening, not for playing live.
// Lossless: the captured samples themselves over HTTP (TCP loses nothing), played seconds behind. Nothing is encoded,
// concealed or skipped; only a very small speed correction follows the difference between the two sound clocks.
const DEFAULT_BUFFER_MS = 500;   // the "Auto" buffer
const MAX_BUFFER_MS = 4000;      // what the receiver accepts
const RETRY_MS = 2000;
const CAPTURE_RATE = 48000;
const BLOCK_SECONDS = 0.25;        // how much is handed to the sound card at a time
const DRIFT_START_SECONDS = 0.3;   // a buffer this far off its size starts a correction ...
const DRIFT_STOP_SECONDS = 0.05;   // ... which ends when it is back this close
const DRIFT_CORRECTION = 0.0005;   // 0.05 % faster or slower: under 1 cent of pitch

// iPhones and iPads (an iPad calls itself a Mac, but has a touch screen).
export function isAppleMobile(nav = globalThis.navigator) {
    return /iPad|iPhone|iPod/.test(nav?.userAgent || '') || (nav?.platform === 'MacIntel' && nav.maxTouchPoints > 1);
}

// The sound context to listen with. It runs at the capture's own rate, so nothing is resampled; but not on an
// iPhone or iPad, where a context at another rate than the output's (Bluetooth headphones) crackles: there it
// keeps the device's rate and the lossless player converts to it.
export function newAudioContext(latencyHint, Context = globalThis.AudioContext, nav = globalThis.navigator) {
    if (!isAppleMobile(nav)) {
        try { return new Context({ latencyHint, sampleRate: CAPTURE_RATE }); } catch { /* the browser refuses: its default */ }
    }
    return new Context({ latencyHint });
}

// The playing speed for a buffer that holds `error` seconds more (or less) than it should; `ratio` is the present one.
// Exactly 1 almost always, so the samples are played as captured.
export function driftRatio(error, ratio) {
    if (Math.abs(error) < DRIFT_STOP_SECONDS) return 1;
    if (Math.abs(error) > DRIFT_START_SECONDS) return 1 + Math.sign(error) * DRIFT_CORRECTION;
    return ratio;
}

// The received bytes (16-bit little-endian, channels interleaved) as a continuous signal, read in blocks at the
// output's rate. At speed 1 and equal rates the samples come out untouched; otherwise they are interpolated (cubic),
// with the position carried from block to block so there is no seam between them.
export class PcmQueue {
    constructor(channels, inputRate, outputRate = inputRate) {
        this.channels = channels;
        this.step = inputRate / outputRate;
        this.inputRate = inputRate;
        this.data = Array.from({ length: channels }, () => new Float32Array(inputRate));
        this.length = 0;        // frames held
        this.position = 0;      // next frame to play, fractional
        this.odd = new Uint8Array(0);   // bytes of a frame split between two network chunks
    }

    push(bytes) {
        if (this.odd.length) {
            const joined = new Uint8Array(this.odd.length + bytes.length);
            joined.set(this.odd);
            joined.set(bytes, this.odd.length);
            bytes = joined;
        }
        const size = 2 * this.channels, frames = Math.floor(bytes.length / size);
        this.odd = bytes.slice(frames * size);
        this._room(frames);
        const view = new DataView(bytes.buffer, bytes.byteOffset, frames * size);
        for (let channel = 0; channel < this.channels; channel++) {
            const out = this.data[channel];
            for (let i = 0; i < frames; i++) out[this.length + i] = view.getInt16(i * size + channel * 2, true) / 32768;
        }
        this.length += frames;
    }

    // Seconds of audio not played yet.
    get seconds() { return Math.max(0, this.length - this.position) / this.inputRate; }

    // The next `frames` output frames as one array per channel, or null until enough has arrived.
    pull(frames, ratio = 1) {
        let step = this.step * ratio;
        // Back at speed 1 after a correction: glide to a whole sample, so the following ones are exact again.
        const fraction = this.position - Math.floor(this.position);
        const settle = step === 1 && fraction > 0;
        if (settle) step = 1 + (1 - fraction) / frames;
        // Interpolation looks two frames past the last position.
        if (this.position + (frames - 1) * step + 2 >= this.length) return null;
        const block = this.data.map(input => {
            const out = new Float32Array(frames);
            for (let i = 0; i < frames; i++) {
                const at = this.position + i * step, n = Math.floor(at), t = at - n;
                const b = input[n];
                if (t === 0) { out[i] = b; continue; }
                const a = n > 0 ? input[n - 1] : b, c = input[n + 1], d = input[n + 2];
                out[i] = b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
            }
            return out;
        });
        this.position += frames * step;
        if (settle) this.position = Math.round(this.position);
        return block;
    }

    // Makes space for `frames` more, dropping what has been played (one frame stays for the interpolation).
    _room(frames) {
        const played = Math.max(0, Math.floor(this.position) - 1);
        if (this.length + frames <= this.data[0].length) return;
        const kept = this.length - played;
        const size = Math.max(this.data[0].length, (kept + frames) * 2);
        this.data = this.data.map(old => {
            const next = size > old.length ? new Float32Array(size) : old;
            next.set(old.subarray(played, this.length));
            return next;
        });
        this.length = kept;
        this.position -= played;
    }
}

// Volume slider position 0..1 -> gain: 0..1 up to the middle (unchanged sound), then up to x16 (+24 dB)
// for a quiet input.
export function sliderToGain(position) {
    const p = Math.max(0, Math.min(1, position));
    return p <= 0.5 ? p * 2 : 1 + (p - 0.5) * 2 * 15;
}

// One second of silence as a WAV file, played in a loop to put iOS into its "media" audio mode, where the
// ring/silent switch no longer mutes Web Audio.
function silentWavUrl() {
    const rate = 8000, samples = rate, bytes = new Uint8Array(44 + samples);
    const view = new DataView(bytes.buffer);
    const text = (at, value) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
    text(0, 'RIFF'); view.setUint32(4, 36 + samples, true); text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
    text(36, 'data'); view.setUint32(40, samples, true);
    bytes.fill(128, 44);   // 8-bit PCM silence
    return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
}

export class AudioListener {
    constructor(button, { log = () => {}, analyser = false, retry = false, onState = () => {}, mediaSession = false } = {}) {
        this.button = button;
        this.log = log;
        this.wantAnalyser = analyser;
        this.retry = retry;
        this.onState = onState;
        this.mediaSession = mediaSession;
        this.volume = 1;
        this.bufferMs = DEFAULT_BUFFER_MS;
        this.lossless = 0;   // seconds of buffer when listening without compression, 0 for WebRTC
        this.analyser = null;
        this.active = false;
        this.level = 0;
        this.button?.addEventListener('click', () => (this.active ? this.stop() : this.start()));
        this._render();
    }

    async start() {
        if (this.active) return;
        this.active = true;
        this.error = null;
        this._render();
        this.onState('connecting', null);
        try {
            if (this.mediaSession) this._playAsMedia();
            // Created synchronously so it happens inside the tap that started the playback.
            // An iPhone's output rate changes with the headphones: a context made earlier may no longer match it.
            if (this.context && isAppleMobile()) this._dropContext();
            this.context ||= newAudioContext(this.lossless ? 'playback' : 'interactive');
            this._ensureOutput();
            await this.context.resume();
        } catch (error) {
            this.error = error.message;
            this.log(`Audio: ${error.message}`);
            this.stop();
            return;
        }
        while (this.active) {
            this.controller = new AbortController();
            try {
                await this._stream();
                if (this.active) this.log('Audio stream ended');
            } catch (error) {
                if (error.name !== 'AbortError') {
                    this.error = error.message;
                    this.log(`Audio: ${error.message}`);
                }
            }
            if (this._restart && this.active) { this._restart = false; continue; }
            if (!this.active || !this.retry) break;
            this.level = 0;
            this.onState('reconnecting', this.error);
            await new Promise(resolve => setTimeout(resolve, RETRY_MS));
        }
        this.stop();
    }

    _dropContext() {
        this.context.close?.().catch(() => {});
        this.context = this.analyser = this.gainNode = this.limiter = this.sides = null;
    }

    stop() {
        const wasActive = this.active;
        this.controller?.abort();
        this.controller = null;
        this.active = false;
        this.level = 0;
        this.silent?.pause();
        this._render();
        if (wasActive) this.onState('stopped', this.error);
    }

    // 'auto' (500 ms) or a fixed number of milliseconds for WebRTC, 'lossless-<seconds>' for uncompressed listening.
    // A running call picks a new size up at once; a change of the way of listening reconnects.
    setBuffer(mode) {
        const lossless = Number(/^lossless-(\d+)$/.exec(mode)?.[1] || 0);
        const ms = Number(mode);
        this.bufferMs = ms > 0 ? Math.min(MAX_BUFFER_MS, ms) : DEFAULT_BUFFER_MS;
        const changed = lossless !== this.lossless;
        this.lossless = Math.min(30, lossless);
        if (changed && this.active && this.controller) { this._restart = true; this.controller.abort(); return; }
        this._applyBuffer();
    }

    // How long the receiver holds audio back. Chrome calls it jitterBufferTarget (ms), older versions playoutDelayHint (s);
    // a browser with neither keeps its own adaptive buffer.
    _applyBuffer() {
        const receiver = this.receiver;
        if (!receiver) return;
        try { receiver.jitterBufferTarget = this.bufferMs; } catch { /* not supported */ }
        try { if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = this.bufferMs / 1000; } catch { /* not supported */ }
    }

    _canWebRtc() {
        return typeof RTCPeerConnection !== 'undefined' && typeof fetch === 'function';
    }

    async _stream() {
        if (this.lossless) return this._streamLossless(this.lossless);
        if (!this._canWebRtc()) throw new Error('this browser has no WebRTC');
        await this._streamWebRtc();
    }

    // The captured samples over HTTP. The router first sends the last `seconds` it holds, which fills the buffer at
    // once; each block is then scheduled right after the one before it.
    async _streamLossless(seconds) {
        const signal = this.controller.signal, context = this.context;
        this.webrtcLive = false;
        const sources = new Set();
        let meter = null, mix = null, tap = null;
        try {
            const response = await fetch(`/audio/live?lossless=1&backfill=${seconds}`, { signal, cache: 'no-store' });
            if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `HTTP ${response.status}`);
            const rate = Number(response.headers.get('X-Sample-Rate')) || CAPTURE_RATE;
            this.channels = Math.max(1, Math.min(2, Number(response.headers.get('X-Channels')) || 2));
            const queue = new PcmQueue(this.channels, rate, context.sampleRate);
            const frames = Math.round(BLOCK_SECONDS * context.sampleRate);
            mix = context.createGain();
            mix.connect(this.output);
            tap = context.createAnalyser();
            tap.fftSize = 512;
            mix.connect(tap);
            const samples = new Float32Array(tap.fftSize);
            meter = setInterval(() => {
                tap.getFloatTimeDomainData(samples);
                let peak = 0;
                for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
                this.level = Math.max(peak, this.level * 0.85);
            }, 50);

            let start = null, scheduled = 0, ratio = 1, average = seconds, last = context.currentTime;
            this.stats = { underruns: 0, buffered: 0, ratio: 1 };
            const reader = response.body.getReader();
            for (;;) {
                const { value, done } = await reader.read();
                if (done) return;
                queue.push(value);
                const now = context.currentTime;
                if (start !== null && start + scheduled / context.sampleRate < now + 0.02) {
                    // Everything was played before more arrived: fill the buffer again, nothing is thrown away.
                    start = null;
                    this.stats.underruns++;
                    this.log(`Audio: the ${seconds} s buffer ran empty (${this.stats.underruns}); filling it again`);
                }
                if (start === null) {
                    // A little less than the full size: the router may hold slightly less than was asked for.
                    if (queue.seconds < seconds * 0.9) continue;
                    start = now + 0.1;
                    scheduled = 0;
                    average = seconds;
                    last = now;
                    if (!this.losslessLive) {
                        this.losslessLive = true;
                        this.error = null;
                        this._animate();
                        this.onState('live', null);
                        this.log(`Audio without compression, ${seconds} s behind`);
                    }
                }
                // How full the buffer is, averaged over some seconds so that uneven arrival does not count.
                const buffered = start + scheduled / context.sampleRate - now + queue.seconds;
                const weight = Math.min(1, (now - last) / 10);
                average += (buffered - average) * weight;
                last = now;
                ratio = driftRatio(average - seconds, ratio);
                Object.assign(this.stats, { buffered, ratio });
                for (let block = queue.pull(frames, ratio); block; block = queue.pull(frames, ratio)) {
                    const buffer = context.createBuffer(this.channels, frames, context.sampleRate);
                    block.forEach((data, channel) => buffer.copyToChannel(data, channel));
                    const source = context.createBufferSource();
                    source.buffer = buffer;
                    source.connect(mix);
                    source.onended = () => { sources.delete(source); source.disconnect(); };
                    sources.add(source);
                    source.start(start + scheduled / context.sampleRate);
                    scheduled += frames;
                }
            }
        } finally {
            this.losslessLive = false;
            clearInterval(meter);
            for (const source of sources) { try { source.stop(); } catch { /* already ended */ } }
            mix?.disconnect();
        }
    }

    // The router answers the offer with its ICE candidates already in it, so no trickle exchange is needed.
    async _streamWebRtc() {
        const signal = this.controller.signal;
        const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        this.webrtcLive = false;
        const pc = new RTCPeerConnection({ iceServers: [] });
        let tap = null, meter = null, sink = null;
        const cleanup = () => {
            this.receiver = null;
            clearInterval(meter);
            try { sink?.pause(); sink.srcObject = null; } catch { /* nothing to stop */ }
            try { tap?.disconnect(); } catch { /* already disconnected */ }
            pc.close();
        };
        try {
            const transceiver = pc.addTransceiver('audio', { direction: 'recvonly' });
            const stream = new Promise(resolve => { pc.ontrack = event => resolve(event.streams[0] || new MediaStream([event.track])); });
            // Chrome plays Opus as mono unless the offer asks for stereo.
            const offer = await pc.createOffer();
            await pc.setLocalDescription({ type: 'offer', sdp: offer.sdp.replace(/^(a=fmtp:(\d+) [^\r\n]*)/gm, (line, _all, type) => (new RegExp(`a=rtpmap:${type} opus/`).test(offer.sdp) && !/stereo=1/.test(line) ? `${line};stereo=1;sprop-stereo=1` : line)) });
            await new Promise(resolve => {
                if (pc.iceGatheringState === 'complete') return resolve();
                pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') resolve(); };
                setTimeout(resolve, 1000);
            });
            const response = await fetch('/audio/webrtc', {
                method: 'POST', signal, cache: 'no-store', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sdp: pc.localDescription.sdp }),
            });
            const answer = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(answer.error || `HTTP ${response.status}`);
            }
            await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
            this.channels = Math.max(1, Math.min(2, Number(answer.channels) || 2));
            const connected = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('no connection (is UDP blocked?)')), 6000);
                const check = () => {
                    if (pc.connectionState === 'connected') { clearTimeout(timer); resolve(); }
                    else if (pc.connectionState === 'failed') { clearTimeout(timer); reject(new Error('connection failed')); }
                };
                pc.onconnectionstatechange = check;
                check();
            });
            const media = await stream;
            await connected;
            if (signal.aborted) throw abortError();
            // Chrome only delivers a remote stream that is also attached to a media element; this one is silent.
            sink = Object.assign(new Audio(), { srcObject: media, muted: true });
            sink.play().catch(() => {});
            this.receiver = transceiver.receiver;
            this._applyBuffer();
            const source = this.context.createMediaStreamSource(media);
            source.connect(this.output);
            tap = this.context.createAnalyser();
            tap.fftSize = 512;
            source.connect(tap);
            const samples = new Float32Array(tap.fftSize);
            meter = setInterval(() => {
                tap.getFloatTimeDomainData(samples);
                let peak = 0;
                for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
                this.level = Math.max(peak, this.level * 0.85);
            }, 50);
            this.webrtcLive = true;
            this.error = null;
            this._animate();
            this.onState('live', null);
            this.log('Audio over WebRTC');
            await new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(abortError()), { once: true });
                pc.addEventListener('connectionstatechange', () => {
                    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) resolve();
                });
            });
        } finally {
            cleanup();
        }
    }

    _ensureOutput() {
        if (this.wantAnalyser && !this.analyser) {
            const context = this.context;
            this.analyser = context.createAnalyser();
            this.analyser.fftSize = 1024;
            this.analyser.smoothingTimeConstant = 0.6;
            // Quiet sound should show: the range the pictures use is -85..-25 dBFS.
            this.analyser.minDecibels = -85;
            this.analyser.maxDecibels = -25;
            // The picture follows the sound as it arrives; the volume control and limiter come after it.
            this.gainNode = context.createGain();
            this.gainNode.gain.value = this.volume;
            const limiter = context.createDynamicsCompressor();
            limiter.threshold.value = -6;
            limiter.knee.value = 3;
            limiter.ratio.value = 20;
            limiter.attack.value = 0.003;
            limiter.release.value = 0.15;
            this.limiter = limiter;
            this._setLimiter(this.volume > 1);
            // Left and right analysed on their own (they only listen: their output is muted).
            const splitter = context.createChannelSplitter(2);
            const mute = context.createGain();
            mute.gain.value = 0;
            mute.connect(context.destination);
            this.sides = [0, 1].map(channel => {
                const side = context.createAnalyser();
                side.fftSize = this.analyser.fftSize;
                side.smoothingTimeConstant = this.analyser.smoothingTimeConstant;
                side.minDecibels = this.analyser.minDecibels;
                side.maxDecibels = this.analyser.maxDecibels;
                splitter.connect(side, channel);
                side.connect(mute);
                return side;
            });
            this.analyser.connect(splitter);
            this.analyser.connect(this.gainNode);
            this.gainNode.connect(limiter);
            limiter.connect(context.destination);
        }
        this.output = this.analyser || this.context.destination;
    }

    // [left, right] analysers of a stereo stream, or null for a mono one (the picture then uses the mix).
    stereoAnalysers() {
        return this.channels === 2 && this.sides ? this.sides : null;
    }

    // gain: 1 = the sound as it is; more boosts a quiet input.
    setVolume(gain) {
        this.volume = gain;
        if (this.gainNode) this.gainNode.gain.setTargetAtTime(gain, this.context.currentTime, 0.02);
        this._setLimiter(gain > 1);
    }

    // The limiter only acts when the sound is boosted; at or below normal volume it is neutral (ratio 1),
    // so the audio plays as it arrives.
    _setLimiter(on) {
        if (!this.limiter) return;
        this.limiter.threshold.value = on ? -6 : 0;
        this.limiter.ratio.value = on ? 20 : 1;
    }

    _playAsMedia() {
        try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* not supported */ }
        try {
            this.silent ||= Object.assign(new Audio(silentWavUrl()), { loop: true });
            this.silent.setAttribute('playsinline', '');
            this.silent.play().catch(() => {});
        } catch { /* the sound still plays, only the silent switch may mute it */ }
    }

    _animate() {
        if (!this.button || this._animating) return;
        this._animating = true;
        const frame = () => {
            if (!this.active) { this._animating = false; return; }
            this.button.style.setProperty('--level', String(Math.min(1, this.level)));
            requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
    }

    _render() {
        if (!this.button) return;
        this.button.classList.toggle('active', this.active);
        this.button.setAttribute('aria-pressed', String(this.active));
        this.button.textContent = this.active ? '■ Listening' : '🔊 Listen';
        if (!this.active) {
            this.button.style.setProperty('--level', '0');
            this.button.title = this.error ? `Audio unavailable: ${this.error}` : 'Hear the audio interface live';
        } else {
            this.button.title = 'Stop listening';
        }
    }
}

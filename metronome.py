#!/usr/bin/env python3
"""
=====================================================
  Precise Raspberry Pi Metronome  (headphone output)
=====================================================

Generates sample-accurate metronome clicks triggered by authoritative DAW beat
events.  Each incoming ``click`` command plays exactly one click through a single
persistent ALSA ``aplay -M`` stream fed from the audio thread's pipe.
Continuous free-running playback is no longer used -- beats are driven externally
(internal or external clock).

IPC Controls (via stdin)
------------------------
    start         # Start playing clicks (audio-ready; actual clicks come via ``click``)
    stop          # Stop playing clicks (silence)
    monitor <1|0> # Mix the router's live audio input into the output (with the clicks) on/off
    monitorgain <x># Gain of the monitored input (1 = as it is, default 1)
    volume <x>    # Click level (peak, 0..1); the calibration raises it for a moment
    bpm <n>       # Change BPM (stored for volume / accent calculations)
    beats <n>     # Change beats per measure
    click         # Play one metronome click immediately
    status        # Print current status as JSON
    quit          # Stop and exit
"""

import argparse
import fcntl
import functools
import os
import math
from array import array
from operator import mul
import select
import signal
import subprocess
import sys
import threading
import json
import time
import urllib.request

# ---------------------------------------------------------------------------
# Audio constants
# ---------------------------------------------------------------------------
SAMPLE_RATE = 44100       # until the live input is monitored: then the output runs at the input's own rate
CLICK_FREQ  = 1000       # normal click (off-beats)
ACCENT_FREQ = 2000       # accent click (first beat of bar -- higher pitch)
CLICK_DUR   = 0.05
VOLUME      = 0.3        # click level (peak, 1.0 = full scale): quiet next to the live audio
# One persistent aplay is fed continuously (silence + mixed-in clicks), in
# chunks of CHUNK_FRAMES. aplay reads raw stdin in whole periods and blocks
# until one is full, so a stream that only receives clicks sits on them and
# then plays them in bursts. A continuous feed avoids that.
OUT_CHANNELS  = 2                         # stereo output: the clicks play on both sides, the live audio keeps its sides
PERIOD_FRAMES = 128                       # aplay period (frames)
BUFFER_FRAMES = 1024                      # ALSA buffer, 23 ms: the live input is heard with little delay
MAX_BUFFER_FRAMES = 4096                  # it is doubled up to this when the Pi is too busy for the short one
MAX_UNDERRUNS = 3                         # within a minute: then it is doubled
CHUNK_FRAMES  = 128                       # feeder write size (~2.9 ms)
SAMPLE_BYTES  = 4                         # S32_LE: holds the 24 bits of an audio interface as they are
FRAME_BYTES   = OUT_CHANNELS * SAMPLE_BYTES
FULL_SCALE    = 0x7FFFFFFF
PIPE_BYTES    = 512 * FRAME_BYTES         # small pipe => writes block at real time (one page, the smallest there is)
F_SETPIPE_SZ  = 1031                    # Linux fcntl constant
MAX_ACTIVE_CLICKS = 8
# Monitoring: the live audio input is mixed into the output. It is read straight from the sound card, at the card's
# own rate and with all its bits, next to the router's capture (ALSA dsnoop; the router's /audio/status says where).
# With the noise filter on, or when that does not work, it is the router's stream (GET /audio/live, S16_LE).
# The output runs at the rate of what it plays, so nothing is resampled here. The input and the output have clocks
# of their own, so a small cushion is kept: playback starts once MONITOR_PRIME_MS is buffered, and it is held there
# by playing a chunk one frame shorter or longer now and then (at most MAX_SLIP frames a chunk on average, 0.03 %).
# Only after a stall, with more than MONITOR_MAX_MS piled up, is the oldest audio dropped.
MONITOR_URL = os.environ.get("MIDIR_AUDIO_URL", "http://127.0.0.1:3000/audio/live")
STATUS_URL = MONITOR_URL.split("?")[0].rsplit("/", 1)[0] + "/status"
# The cushion of the router's stream, which comes in bursts of 43 ms, and of the card read directly (bursts of 6 ms).
# That one starts small and grows by a step whenever it ran dry.
MONITOR_PRIME_MS = 60
MONITOR_MAX_MS = 250
MONITOR_KEEP_MS = 100
DIRECT_CUSHION_MS = 15
DIRECT_STEP_MS = 5
DIRECT_ROOM_MS = 40       # more than the cushion and this: the oldest audio is dropped, down to the cushion
MAX_SLIP = 0.0375
SLIP_GAIN = 0.00006       # frames of correction per chunk for each frame the cushion is off
CUSHION_SMOOTHING = 1 / 1024   # audio arrives in bursts: the size of the cushion is averaged over about 3 s
SETTLE_CHUNKS = 4096      # about 12 s
TAPS = 16                 # of the interpolation in a chunk that is made shorter or longer
DIRECT_RETRY_S = 30       # after the card could not be read directly
# The live input plays exactly as it arrives (gain 1). The UI knob can boost a quiet input; only then a soft
# knee keeps it from clipping: linear up to MONITOR_KNEE of full scale, smoothly rounded above it.
MONITOR_GAIN = 1.0
MONITOR_KNEE = 0.6
# When a click asked for "now" is heard: the calibration is made for this time, so it stays the same however short the
# buffers are (the click waits for the rest of it). Tune with MIDIR_CLICK_LATENCY_MS.
CLICK_LATENCY_MS = float(os.environ.get("MIDIR_CLICK_LATENCY_MS", 6144 * 1000.0 / 44100))
# Tuned by ear from the UI: negative = click earlier, positive = later.
CLICK_OFFSET_MS = 0.0


@functools.lru_cache(maxsize=None)
def _slip_table(frames: int, used: int):
    """For playing `used` input frames as `frames`: (first input frame, its TAPS weights) for each output frame.

    Windowed sinc; the first output frame is an input frame exactly, and so is the one after the last.
    """
    half = TAPS // 2
    table = []
    for i in range(frames):
        whole, part = divmod(i * used, frames)
        x = [k - part / frames for k in range(1 - half, half + 1)]
        w = [(1.0 if v == 0 else math.sin(math.pi * v) / (math.pi * v)) * (0.42 + 0.5 * math.cos(math.pi * v / half)
             + 0.08 * math.cos(2 * math.pi * v / half) if abs(v) < half else 0.0) for v in x]
        total = sum(w)
        table.append((whole, [v / total for v in w]))
    return table


def _clamp(value: int) -> int:
    return -FULL_SCALE - 1 if value < -FULL_SCALE - 1 else FULL_SCALE if value > FULL_SCALE else value


def _default_alsa_device():
    """Guess best ALSA device for Raspberry Pi headphone jack."""
    try:
        out = subprocess.check_output(['aplay', '-L'], stderr=subprocess.DEVNULL, text=True)
        if 'Headphones' in out:
            return 'hw:Headphones'
    except Exception:
        pass
    try:
        with open('/proc/asound/cards', 'r') as f:
            content = f.read()
            if 'Headphones' in content or 'bcm2835' in content:
                return 'default'
    except Exception:
        pass
    return 'default'


class Metronome:
    # Defaults for the monitor state, so a Metronome built without __init__ (as the tests do) still works.
    _monitor = False
    _monitor_primed = False
    _monitor_thread = None
    _monitor_gain = MONITOR_GAIN
    rate = SAMPLE_RATE
    _monitor_past = bytes((TAPS // 2 - 1) * FRAME_BYTES)   # the frames played last
    _cushion = 0.0        # averaged size of the cushion, in frames
    _slip = 0.0           # correction that is due, in frames
    slips = 0
    underruns = 0
    _buffer_frames = BUFFER_FRAMES
    _cushion_ms = MONITOR_PRIME_MS
    _limit_ms = MONITOR_MAX_MS
    _keep_ms = MONITOR_KEEP_MS
    _direct = False
    _pulls = 0            # chunks since the cushion was built up
    _target = 0.0
    _source = None        # ("direct", device, rate, channels) or ("stream",)
    _direct_failed = -1e9

    def __init__(self, bpm: float, beats_per_bar: int = 4,
                 accent_beat: int = 1, volume: float = VOLUME,
                 alsa_device: str = None):
        self.bpm       = max(20.0, min(300.0, float(bpm)))
        self.beats     = max(1, int(beats_per_bar))
        self.accent    = max(1, min(self.beats, int(accent_beat)))
        self.volume    = max(0.0, min(1.0, float(volume)))
        self.alsa_device = alsa_device or _default_alsa_device()

        self._running  = True      # process alive flag
        self._playing  = False     # audio-ready (clicks accepted)?
        self._lock     = threading.Lock()
        self._audio_process = None  # single persistent aplay, fed by the feeder
        self._last_click_time = 0.0
        self._active = []           # [samples(array 'h'), position, queued_at] clicks to mix in
        self._scheduled = set()     # threading.Timer objects for predicted clicks
        self._last_write_done = 0.0  # monotonic time last chunk write finished (feeder thread only)
        self._wake = threading.Event()
        # Monitoring of the live input (see MONITOR_*).
        self._monitor = False
        self._monitor_buf = bytearray()
        self._monitor_lock = threading.Lock()
        self._monitor_primed = False
        self._monitor_stop = threading.Event()
        self._monitor_thread = None

        # Cached waveform for fast per-click emission.
        self._normal_click = self._click_waveform(self.volume, CLICK_FREQ)
        self._accent_click = self._click_waveform(
            self.volume * (1.0 if self.accent == 1 else 0.7), ACCENT_FREQ)

    def set_volume(self, volume: float):
        """New click level: the cached waveforms are rebuilt (clicks already queued keep the old one)."""
        self.volume = max(0.0, min(1.0, float(volume)))
        self._normal_click = self._click_waveform(self.volume, CLICK_FREQ)
        self._accent_click = self._click_waveform(
            self.volume * (1.0 if self.accent == 1 else 0.7), ACCENT_FREQ)

    # -- sample generation -------------------------------------------------
    def _click_waveform(self, amplitude: float, freq: int = CLICK_FREQ) -> bytes:
        n = int(CLICK_DUR * self.rate)
        data = bytearray(n * 2)
        for i in range(n):
            t = i / self.rate
            env = amplitude * math.exp(-t / 0.008) * math.sin(2 * math.pi * freq * t)
            val = int(math.copysign(min(abs(env), 1.0), env) * 32767)
            data[i * 2]     = val & 0xFF
            data[i * 2 + 1] = (val >> 8) & 0xFF
        return bytes(data)

    # -- audio feeder (runs in its own thread) ----------------------------
    def _open_stream(self) -> subprocess.Popen:
        # plughw: a card that takes only 16 bits (the jack) gets them.
        device = f"plug{self.alsa_device}" if self.alsa_device.startswith("hw:") else self.alsa_device
        cmd = ["aplay", "-M",
               "-D", device,
               "-r", str(self.rate),
               "-f", "S32_LE",
               "-c", str(OUT_CHANNELS),
               "-t", "raw",
               f"--period-size={PERIOD_FRAMES * self._buffer_frames // BUFFER_FRAMES}",
               f"--buffer-size={self._buffer_frames}"]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE,
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.PIPE, env={**os.environ, "LC_ALL": "C"})
        threading.Thread(target=self._watch_underruns, args=(proc.stderr,), daemon=True).start()
        try:
            fcntl.fcntl(proc.stdin.fileno(), F_SETPIPE_SZ, PIPE_BYTES)
        except OSError:
            pass
        return proc

    def _watch_underruns(self, messages):
        """aplay tells of every underrun (a gap in the sound): after a few the buffer is made longer."""
        recent = []
        for line in messages:
            if b"underrun" not in line:
                continue
            self.underruns += 1
            now = time.monotonic()
            recent = [t for t in recent if now - t < 60] + [now]
            if len(recent) >= MAX_UNDERRUNS and self._buffer_frames < MAX_BUFFER_FRAMES:
                self._buffer_frames *= 2   # the feeder reopens the stream
                print(f"[metronome] Output buffer -> {self._buffer_frames} frames", flush=True)
                break
        for _ in messages:   # read on, so that aplay never waits for us
            pass
        messages.close()

    def _next_chunk(self) -> bytes:
        """Silence plus any clicks that are due, for the next CHUNK_FRAMES.

        A not-yet-started click is placed at the frame offset matching when it
        was queued relative to the last completed chunk write, so consecutive
        clicks keep their true spacing instead of all starting at chunk 0
        (which makes near-simultaneous queueing audible as pairs).
        """
        with self._lock:
            out = array('i', bytes(CHUNK_FRAMES * FRAME_BYTES))   # interleaved
            clicks = bool(self._active)
            ref_time = self._last_write_done
            still = []
            for clip in self._active:
                samples, pos, queued_at = clip
                off = int((queued_at - ref_time) * self.rate) if pos == 0 else 0
                if off < 0:
                    off = 0               # queued during/after this chunk's write began
                elif off >= CHUNK_FRAMES:   # not in this chunk; try the next one
                    still.append(clip)
                    continue
                n = min(CHUNK_FRAMES - off, len(samples) - pos)
                for i in range(n):
                    value = samples[pos + i] << 16   # clicks are 16-bit
                    j = (off + i) * OUT_CHANNELS
                    for channel in range(OUT_CHANNELS):   # a click is centered: the same on both sides
                        out[j + channel] = _clamp(out[j + channel] + value)
                clip[1] = pos + n
                if clip[1] < len(samples):
                    still.append(clip)
            self._active = still
        if self._monitor:
            if not clicks and self._monitor_gain == 1.0:
                return self._monitor_pull(CHUNK_FRAMES)   # the input alone, as it is: not a bit is changed
            self._mix_monitor(out)
        return out.tobytes()

    def _feed_loop(self):
        """Keeps aplay fed while playing. Blocking writes pace it to real time."""
        print("[metronome] Audio feeder started", flush=True)
        proc = None
        opened = None   # the rate and the buffer of the stream
        while self._running:
            with self._lock:
                playing = self._playing or self._monitor
                if not self._playing:
                    self._active = []
            if not playing:
                if proc is not None:
                    self._close_proc(proc)
                    proc = None
                    with self._lock:
                        self._audio_process = None
                self._wake.wait(0.2)
                self._wake.clear()
                continue
            if proc is not None and opened != (self.rate, self._buffer_frames):
                self._close_proc(proc)
                proc = None
            if proc is None or proc.poll() is not None:
                try:
                    opened = (self.rate, self._buffer_frames)
                    proc = self._open_stream()
                except FileNotFoundError:
                    print("[metronome] Error: 'aplay' not found. Install alsa-utils.",
                          file=sys.stderr, flush=True)
                    break
                with self._lock:
                    self._audio_process = proc
                # Anchor sub-chunk click placement to the fresh stream.
                self._last_write_done = time.monotonic()
            try:
                proc.stdin.write(self._next_chunk())
                proc.stdin.flush()
                self._last_write_done = time.monotonic()
            except (BrokenPipeError, OSError):
                self._close_proc(proc)
                proc = None
                with self._lock:
                    self._audio_process = None
        if proc is not None:
            self._close_proc(proc)
        with self._lock:
            self._audio_process = None
        print("[metronome] Audio feeder exited", flush=True)

    @staticmethod
    def _close_proc(proc: subprocess.Popen):
        try:
            proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.terminate()

    def _latency_ms(self) -> float:
        # Time from writing into the stream to hearing it: the ALSA buffer plus the pipe.
        return (self._buffer_frames + PIPE_BYTES // FRAME_BYTES) * 1000.0 / self.rate

    def _set_rate(self, rate: int):
        """Run the output at `rate`, the rate of the input: the feeder reopens its stream."""
        if rate == self.rate:
            return
        with self._lock, self._monitor_lock:
            self.rate = rate
            self._monitor_buf.clear()
            self._monitor_primed = False
        self.set_volume(self.volume)   # the clicks, made for the new rate
        print(f"[metronome] Output at {rate} Hz", flush=True)

    # -- scheduled clicks (predicted beats) ----------------------------
    def schedule_click(self, is_accent: bool, delay_ms: float):
        """Play one click delay_ms from now, compensated for audio latency.

        The router predicts the next beat from the external MIDI clock and asks for
        the click ahead of time; the latency here makes it sound on that beat.
        """
        self._emit_in(is_accent, (delay_ms - self._latency_ms() - CLICK_OFFSET_MS) / 1000.0)

    def click_now(self, is_accent: bool):
        """One click, heard CLICK_LATENCY_MS from now whatever the buffers are."""
        self._emit_in(is_accent, (CLICK_LATENCY_MS - self._latency_ms()) / 1000.0)

    def _emit_in(self, is_accent: bool, lead_s: float):
        if lead_s <= 0.0:
            self._emit_click(is_accent)
            return
        with self._lock:
            if not self._playing:
                return
            self._scheduled = {t for t in self._scheduled if t.is_alive()}
            timer = threading.Timer(lead_s, self._emit_click, args=(is_accent,))
            timer.daemon = True
            self._scheduled.add(timer)
        timer.start()

    def _cancel_scheduled(self):
        with self._lock:
            pending = getattr(self, "_scheduled", set())
            self._scheduled = set()
        for timer in pending:
            timer.cancel()

    # -- monitoring of the live input -----------------------------------------
    def set_monitor(self, on: bool):
        """Start or stop mixing the router's live audio into the output."""
        if on:
            if self._monitor:
                return
            self._monitor = True
            self._monitor_stop.clear()
            with self._monitor_lock:
                self._monitor_buf.clear()
                self._monitor_primed = False
            if self._monitor_thread is None or not self._monitor_thread.is_alive():
                self._monitor_thread = threading.Thread(target=self._monitor_loop, daemon=True)
                self._monitor_thread.start()
            print(f"[metronome] MONITOR on ({MONITOR_URL})", flush=True)
        else:
            if not self._monitor:
                return
            self._monitor = False
            self._monitor_stop.set()
            with self._monitor_lock:
                self._monitor_buf.clear()
            print("[metronome] MONITOR off", flush=True)
        self._wake.set()

    def _monitor_push(self, data: bytes, channels: int = 2, width: int = SAMPLE_BYTES):
        """Add captured audio (S16_LE or S32_LE by `width`, `channels` interleaved; mono is centered). Keeps the cushion bounded."""
        if width == 2:
            wide = bytearray(len(data) * 2)
            wide[2::4] = data[0::2]
            wide[3::4] = data[1::2]
            data = wide
        if channels == 1:
            mono = array('i')
            mono.frombytes(data)
            stereo = array('i', bytes(len(mono) * FRAME_BYTES))
            stereo[0::2] = mono
            stereo[1::2] = mono
            data = stereo.tobytes()
        with self._monitor_lock:
            self._monitor_buf += data
            limit = int(self.rate * self._limit_ms / 1000) * FRAME_BYTES
            if len(self._monitor_buf) > limit:
                keep = int(self.rate * self._keep_ms / 1000) * FRAME_BYTES
                del self._monitor_buf[:len(self._monitor_buf) - keep]
                self._cushion = keep / FRAME_BYTES
                print("[metronome] MONITOR: fell behind, skipped ahead", flush=True)

    def _monitor_pull(self, frames: int) -> bytes:
        """The next `frames` stereo frames of monitored audio, padded with silence when it ran short."""
        need = frames * FRAME_BYTES
        with self._monitor_lock:
            target = int(self.rate * self._cushion_ms / 1000)
            buffered = len(self._monitor_buf) // FRAME_BYTES
            if not self._monitor_primed:
                if buffered < target:
                    return bytes(need)
                self._monitor_primed = True
                self._cushion, self._slip = float(buffered), 0.0
                self._pulls = 0
            self._cushion += (buffered - self._cushion) * CUSHION_SMOOTHING
            self._pulls += 1
            if self._pulls <= SETTLE_CHUNKS:
                # What the cushion is on average is what is held from then on (within reason).
                self._target = max(target * 0.75, min(target * 1.5, self._cushion))
            else:
                self._slip += max(-MAX_SLIP, min(MAX_SLIP, (self._cushion - self._target) * SLIP_GAIN))
            step = int(self._slip)
            past = self._monitor_past
            if step and buffered >= frames + step + TAPS // 2:
                self._slip -= step
                self.slips += 1
                used = (frames + step) * FRAME_BYTES
                chunk = self._play_as(frames, frames + step, past + self._monitor_buf[:used + TAPS // 2 * FRAME_BYTES])
            else:
                used = need
                chunk = bytes(self._monitor_buf[:need])
            self._monitor_past = (past + self._monitor_buf[:used])[-len(past):]
            del self._monitor_buf[:used]
            if len(chunk) < need:
                self._monitor_primed = False   # ran dry: build the cushion up again
                if self._direct and self._cushion_ms < MONITOR_PRIME_MS:
                    self._set_cushion(self._cushion_ms + DIRECT_STEP_MS)
                self._monitor_past = bytes(len(past))
                chunk += bytes(need - len(chunk))
            return chunk

    @staticmethod
    def _play_as(frames: int, used: int, data: bytes) -> bytes:
        """`used` input frames as `frames` (one more or less). `data`: TAPS/2-1 frames before them, they, TAPS/2 after."""
        samples = array('i')
        samples.frombytes(data)
        out = array('i', bytes(frames * FRAME_BYTES))
        table = _slip_table(frames, used)
        for channel in range(OUT_CHANNELS):
            x = samples[channel::OUT_CHANNELS].tolist()
            out[channel::OUT_CHANNELS] = array('i', [_clamp(round(sum(map(mul, w, x[i:i + TAPS])))) for i, w in table])
        return out.tobytes()

    @staticmethod
    def _soft_clip(value: float) -> int:
        """Linear below the knee, then a smooth curve that never passes full scale."""
        knee = MONITOR_KNEE * FULL_SCALE
        magnitude = abs(value)
        if magnitude > knee:
            room = FULL_SCALE - knee
            magnitude = knee + room * math.tanh((magnitude - knee) / room)
        return int(math.copysign(magnitude, value))

    def _mix_monitor(self, out: "array"):
        """Add the monitored audio to the interleaved stereo chunk `out`."""
        samples = array('i')
        samples.frombytes(self._monitor_pull(len(out) // OUT_CHANNELS))
        gain = self._monitor_gain
        # At or below unity the audio is passed on untouched (only scaled down when turned down); the soft
        # knee comes in only when it is boosted.
        if gain > 1.0:
            samples = [self._soft_clip(v * gain) if v else 0 for v in samples]
        elif gain < 1.0:
            samples = [int(v * gain) for v in samples]
        for i, v in enumerate(samples):
            if v:
                out[i] = _clamp(out[i] + v)

    def _find_source(self):
        """Where the live audio is now: ("direct", ALSA device, rate, channels), ("stream",) or None (no router)."""
        try:
            with urllib.request.urlopen(STATUS_URL, timeout=5) as response:
                direct = json.load(response).get("direct")
        except Exception:
            return None
        if direct and time.monotonic() - self._direct_failed > DIRECT_RETRY_S and direct.get("channels") in (1, 2):
            return ("direct", str(direct["device"]), int(direct["rate"]), direct["channels"])
        return ("stream",)

    def _set_cushion(self, direct_ms=None):
        """The cushion of the card read directly, or (None) that of the router's stream."""
        self._direct = direct_ms is not None
        self._cushion_ms = direct_ms if self._direct else MONITOR_PRIME_MS
        self._limit_ms = direct_ms + DIRECT_ROOM_MS if self._direct else MONITOR_MAX_MS
        self._keep_ms = direct_ms if self._direct else MONITOR_KEEP_MS

    def _following(self, source) -> bool:
        return self._monitor and not self._monitor_stop.is_set() and self._source == source

    def _watch_source(self):
        """Another input or the noise filter chosen on the page: the reader below then changes over."""
        while self._monitor and not self._monitor_stop.wait(2):
            self._source = self._find_source() or self._source

    def _monitor_loop(self):
        """Follow the live audio while monitoring; reconnect when it is not there yet."""
        threading.Thread(target=self._watch_source, daemon=True).start()
        while self._monitor and not self._monitor_stop.is_set():
            source = self._source = self._find_source()
            wait = 2
            try:
                if source and source[0] == "direct":
                    if not self._read_direct(source):
                        self._direct_failed = time.monotonic()
                        wait = 0
                elif source:
                    self._read_stream(source)
                if source and self._source != source:
                    wait = 0
            except Exception as exc:   # router restarting, no audio device yet, ...
                print(f"[metronome] MONITOR: {exc}", flush=True)
            self._monitor_stop.wait(wait)

    def _read_direct(self, source) -> bool:
        """Play the sound card's own audio until something changes. False: nothing came from it."""
        _, device, rate, channels = source
        proc = subprocess.Popen(["arecord", "-q", "-t", "raw", "-f", "S32_LE", "-r", str(rate), "-c", str(channels), "-D", device,
                                 "--period-size=256", "--buffer-size=8192"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        heard = False
        try:
            frame_bytes = SAMPLE_BYTES * channels
            pending = b""
            while self._following(source):
                if not select.select([proc.stdout], [], [], 2)[0]:
                    break
                data = os.read(proc.stdout.fileno(), 16384)
                if not data:
                    break
                if not heard:
                    heard = True
                    self._set_rate(rate)
                    self._set_cushion(DIRECT_CUSHION_MS)
                    print(f"[metronome] MONITOR: direct from the sound card, {rate} Hz", flush=True)
                data = pending + data
                usable = len(data) - len(data) % frame_bytes   # whole frames only
                pending = data[usable:]
                self._monitor_push(data[:usable], channels)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            proc.stdout.close()
        return heard or not self._following(source)

    def _read_stream(self, source):
        """Play the router's stream (16-bit) until something changes."""
        with urllib.request.urlopen(MONITOR_URL, timeout=5) as response:
            rate = int(response.headers.get("X-Sample-Rate", SAMPLE_RATE))
            channels = int(response.headers.get("X-Channels", 1))
            if not 8000 <= rate <= 192000 or channels not in (1, 2):
                print(f"[metronome] MONITOR: stream is {rate} Hz / {channels} ch, expected mono or stereo", flush=True)
                self._monitor_stop.wait(5)
                return
            self._set_rate(rate)
            self._set_cushion()
            frame_bytes = 2 * channels
            pending = b""
            while self._following(source):
                data = response.read(4096)
                if not data:
                    break
                data = pending + data
                usable = len(data) - len(data) % frame_bytes   # whole frames only
                pending = data[usable:]
                if usable:
                    self._monitor_push(data[:usable], channels, 2)

    # -- control API -------------------------------------------------------
    def start(self):
        with self._lock:
            if not self._playing:
                self._playing = True
                self._last_click_time = 0.0
                print(f"[metronome] START  BPM={self.bpm:.1f}  beats={self.beats}  accent={self.accent}  vol={self.volume:.2f}", flush=True)
            else:
                print("[metronome] Already playing", flush=True)
        self._wake.set()

    def stop(self):
        self._cancel_scheduled()
        with self._lock:
            if self._playing:
                self._playing = False
                self._active = []
                print("[metronome] STOP", flush=True)
            else:
                print("[metronome] Already stopped", flush=True)
        self._wake.set()

    def quit(self):
        print("[metronome] QUIT", flush=True)
        self._monitor = False
        stop_monitor = getattr(self, "_monitor_stop", None)
        if stop_monitor is not None:
            stop_monitor.set()
        self._cancel_scheduled()
        with self._lock:
            self._running = False
            self._playing = False
            self._active = []
        self._wake.set()

    def set_bpm(self, bpm: float):
        with self._lock:
            self.bpm = max(20.0, min(300.0, float(bpm)))
            # Recache waveforms at the new volume scaling (BPM doesn't change
            # waveform shape but we update for consistency).
            self._normal_click = self._click_waveform(self.volume, CLICK_FREQ)
            accent_vol = self.volume if self.accent == 1 else self.volume * 0.7
            self._accent_click = self._click_waveform(accent_vol, ACCENT_FREQ)
        print(f"[metronome] BPM -> {self.bpm:.1f}", flush=True)

    def set_beats(self, beats: int):
        with self._lock:
            self.beats = max(1, int(beats))
            self.accent = min(self.accent, self.beats)
            accent_vol = self.volume if self.accent == 1 else self.volume * 0.7
            self._accent_click = self._click_waveform(accent_vol, ACCENT_FREQ)
        print(f"[metronome] Beats -> {self.beats}", flush=True)

    def status(self) -> dict:
        with self._lock:
            return {
                "running": self._running,
                "playing": self._playing,
                "bpm": self.bpm,
                "beats": self.beats,
                "accent": self.accent,
                "volume": self.volume,
                "device": self.alsa_device,
                "monitor": self._monitor,
                "monitor_gain": self._monitor_gain,
                "rate": self.rate,
                "source": self._source[0] if self._source else None,
                "cushion_ms": round(self._cushion * 1000 / self.rate, 1),
                "slips": self.slips,
                "underruns": self.underruns,
                "delay_ms": round(self._cushion * 1000 / self.rate + self._latency_ms(), 1),
            }

    def _emit_click(self, is_accent: bool):
        """Public API -- queue one click for the feeder to mix into the stream."""
        with self._lock:
            if not self._playing or not self._running:
                return
            # Skip duplicate clicks within 10 ms to avoid double-fires.
            now = time.monotonic()
            if now - self._last_click_time < 0.01:
                return
            self._last_click_time = now
            data = self._accent_click if is_accent else self._normal_click
            if len(self._active) >= MAX_ACTIVE_CLICKS:
                self._active.pop(0)
            samples = array('h')
            samples.frombytes(data)
            self._active.append([samples, 0, time.monotonic()])


def read_commands(metronome: Metronome):
    """Read commands from stdin in a separate thread."""
    print("[metronome] Listening on stdin...", flush=True)
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            parts = line.split()
            cmd = parts[0].lower()
            if cmd == "start":
                metronome.start()
            elif cmd == "stop":
                metronome.stop()
            elif cmd == "offset" and len(parts) >= 2:
                try:
                    set_click_offset(float(parts[1]))
                except ValueError:
                    print(f"[metronome] Invalid offset: {parts}", flush=True)
            elif cmd == "clickin" and len(parts) >= 3:
                # clickin <delay_ms> <accent 0|1>: a click due delay_ms from now.
                try:
                    metronome.schedule_click(parts[2].lower() in ('1', 'true', 'yes'), float(parts[1]))
                except ValueError:
                    print(f"[metronome] Invalid clickin: {parts}", flush=True)
            elif cmd == "click":
                # Determine accent from beat index -- default to normal (beat 1).
                # The controller sends the is_accent flag as an optional arg.
                is_accent = len(parts) >= 2 and parts[1].lower() in ('1', 'true', 'yes')
                metronome.click_now(is_accent)
            elif cmd == "monitor" and len(parts) >= 2:
                metronome.set_monitor(parts[1].lower() in ('1', 'true', 'on', 'yes'))
            elif cmd == "volume" and len(parts) >= 2:
                try:
                    metronome.set_volume(float(parts[1]))
                except ValueError:
                    print(f"[metronome] Invalid volume: {parts[1]}", flush=True)
            elif cmd == "monitorgain" and len(parts) >= 2:
                try:
                    metronome._monitor_gain = max(0.0, min(32.0, float(parts[1])))
                except ValueError:
                    print(f"[metronome] Invalid monitorgain: {parts[1]}", flush=True)
            elif cmd == "bpm" and len(parts) >= 2:
                try:
                    metronome.set_bpm(float(parts[1]))
                except ValueError:
                    print(f"[metronome] Invalid BPM: {parts[1]}", flush=True)
            elif cmd == "beats" and len(parts) >= 2:
                try:
                    metronome.set_beats(int(parts[1]))
                except ValueError:
                    print(f"[metronome] Invalid beats: {parts[1]}", flush=True)
            elif cmd == "status":
                print(json.dumps(metronome.status()), flush=True)
            elif cmd == "quit":
                metronome.quit()
                break
            else:
                print(f"[metronome] Unknown command: {cmd}", flush=True)
    except (IOError, OSError):
        pass


def set_click_offset(ms: float):
    """Shift every click: negative = earlier, positive = later (tuned by ear)."""
    global CLICK_OFFSET_MS
    CLICK_OFFSET_MS = max(-200.0, min(200.0, float(ms)))
    print(f"[metronome] Click offset -> {CLICK_OFFSET_MS:.0f} ms", flush=True)


def _handle_sigusr1(signum, frame):
    print("[metronome] SIGUSR1 -> toggle play/stop", flush=True)
    # Can't easily toggle without reference; signals mainly for systemd graceful stop
    pass


def main():
    parser = argparse.ArgumentParser(
        description="Precise Raspberry Pi Metronome (headphone output)")
    parser.add_argument("-B", "--bpm", type=float, default=120, help="BPM")
    parser.add_argument("-b", "--beats", type=int, default=4, help="Beats/measure")
    parser.add_argument("-a", "--accent", type=int, default=1, help="Accent beat")
    parser.add_argument("-v", "--volume", type=float, default=VOLUME, help="Volume 0.0-1.0")
    parser.add_argument("-d", "--device", type=str, default=None, help="ALSA device")
    parser.add_argument("--buffer", type=int, default=BUFFER_FRAMES, help="ALSA buffer in frames")
    args = parser.parse_args()

    metro = Metronome(bpm=args.bpm, beats_per_bar=args.beats,
                      accent_beat=args.accent, volume=args.volume,
                      alsa_device=args.device)

    metro._buffer_frames = max(BUFFER_FRAMES, min(MAX_BUFFER_FRAMES, args.buffer))

    # Start audio feeder (idle until 'start' command)
    playback_thread = threading.Thread(target=metro._feed_loop, daemon=True)
    playback_thread.start()

    # Start command reader
    cmd_thread = threading.Thread(target=read_commands, args=(metro,), daemon=True)
    cmd_thread.start()

    signal.signal(signal.SIGINT, lambda *_: metro.quit())
    signal.signal(signal.SIGTERM, lambda *_: metro.quit())
    signal.signal(signal.SIGUSR1, _handle_sigusr1)

    print(f"[metronome] Ready. Device={metro.alsa_device}. Send 'start' to begin.", flush=True)

    # Keep main thread alive until quit
    while metro._running:
        time.sleep(0.5)

    print("[metronome] Exiting.", flush=True)
    playback_thread.join(timeout=2)
    sys.exit(0)


if __name__ == "__main__":
    main()

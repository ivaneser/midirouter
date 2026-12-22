import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { MetronomeController } from '../metronome-controller.js';

const python = spawnSync('python3', ['--version']).status === 0;

// Runs a snippet against metronome.py's Metronome class (no audio device is opened).
function py(code) {
    const result = spawnSync('python3', ['-c', `
import sys, json
sys.path.insert(0, ${JSON.stringify(join(import.meta.dirname, '..'))})
import metronome as m
from array import array
met = m.Metronome(120, alsa_device='null')
${code}
`], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split('\n').pop());
}
const tone = n => `array('i', [1000] * ${n * 2}).tobytes()`;   // n stereo frames (left and right 1000)

test('the controller sends the monitor gain and remembers it for a restart', () => {
    const written = [];
    const controller = new MetronomeController();
    controller._process = { stdin: { write: text => written.push(text) } };
    controller._pid = 1;
    controller._running = true;
    controller.setMonitorGain(4);
    controller.setMonitorGain(99);
    controller.setMonitorGain(-3);
    assert.deepEqual(written, ['monitorgain 4\n', 'monitorgain 32\n', 'monitorgain 0\n'], 'limited to 0..32');
    assert.equal(controller._monitorGain, 0);
});

test('the controller sends the monitor switch, remembers it and repeats it on a restart', () => {
    const written = [];
    const controller = new MetronomeController();
    controller._process = { stdin: { write: text => written.push(text) } };
    controller._pid = 1;
    controller._running = true;
    controller.setMonitor(true);
    controller.setMonitor(false);
    assert.deepEqual(written, ['monitor 1\n', 'monitor 0\n']);
    controller.setMonitor(true);
    assert.equal(controller._monitor, true, 'kept for the next start of the process');
});

test('monitored audio is mixed into the output next to the clicks', { skip: !python }, () => {
    const out = py(`
met.set_monitor(True)
met._monitor_stop.set()   # no router here: stop the reader thread
met._monitor_gain = 1.0
met._monitor_push(${tone(4410)})
met._monitor_primed = True
chunk = array('i'); chunk.frombytes(met._next_chunk())
print(json.dumps({"n": len(chunk), "first": chunk[0], "last": chunk[-1]}))
`);
    assert.equal(out.n, 256, '128 stereo frames');
    assert.equal(out.first, 1000);
    assert.equal(out.last, 1000);
});

test('the output stays silent until a small cushion is buffered, and rebuilds it after running dry', { skip: !python }, () => {
    const out = py(`
met._monitor = True
met._monitor_gain = 1.0
met._monitor_push(${tone(100)})                       # 100 samples: less than the 60 ms cushion
silent = array('i'); silent.frombytes(met._monitor_pull(512))
met._monitor_push(${tone(4410)})                      # 100 ms
heard = array('i'); heard.frombytes(met._monitor_pull(512))
met._monitor_buf.clear()
met._monitor_push(${tone(300)})                       # ran dry: 300 samples then silence
tail = array('i'); tail.frombytes(met._monitor_pull(512))
print(json.dumps({"silent": max(abs(x) for x in silent), "heard": heard[0], "padded_zero": tail[800],
                  "primed_again": met._monitor_primed}))
`);
    assert.equal(out.silent, 0);
    assert.equal(out.heard, 1000);
    assert.equal(out.padded_zero, 0);
    assert.equal(out.primed_again, false, 'after running dry it waits for the cushion again');
});

test('a backlog is trimmed to a short cushion instead of growing the delay', { skip: !python }, () => {
    const out = py(`
met._monitor_push(${tone(44100)})                     # one second piled up
print(json.dumps({"ms": len(met._monitor_buf) / 8 / m.SAMPLE_RATE * 1000}))
`);
    assert.ok(out.ms <= 110 && out.ms >= 90, `kept ${out.ms} ms`);
});

test('mixing saturates instead of wrapping around', { skip: !python }, () => {
    const out = py(`
a = array('i', [30000 << 16] * 4); met._monitor_push(array('i', [30000 << 16] * 4).tobytes() * 100)
met._monitor = True; met._monitor_primed = True; met._monitor_gain = 1.0
met._mix_monitor(a)
print(json.dumps({"v": a[0] >> 16}))
`);
    assert.equal(out.v, 32767);
});

test('the clicks still work with monitoring off, and monitoring keeps the stream open without the metronome', { skip: !python }, () => {
    const out = py(`
a = met._next_chunk()
met.set_monitor(True); met._monitor_stop.set()
met.stop()   # the metronome stops, monitoring does not
print(json.dumps({"silent_when_off": a == bytes(1024), "monitor_after_stop": met._monitor, "status": met.status()["monitor"]}))
`);
    assert.equal(out.silent_when_off, true);
    assert.equal(out.monitor_after_stop, true);
    assert.equal(out.status, true);
});

test('the live input plays exactly as it arrives by default, even when it is loud', { skip: !python }, () => {
    const out = py(`
met._monitor = True; met._monitor_primed = True
met._monitor_push(array('i', [1000, -2500, 2000000000, -2147483648, 2147483647, 5]).tobytes() * 200)
a = array('i', [0] * 6); met._mix_monitor(a)
print(json.dumps({"gain": met._monitor_gain, "out": list(a)}))
`);
    assert.equal(out.gain, 1);
    assert.deepEqual(out.out, [1000, -2500, 2000000000, -2147483648, 2147483647, 5], 'no boost, no limiter, no change');
});

test('turned down it scales the audio, turned up it boosts it with the soft knee', { skip: !python }, () => {
    const out = py(`
def run(gain):
    mm = m.Metronome(120, alsa_device='null'); mm._monitor = True; mm._monitor_primed = True; mm._monitor_gain = gain
    mm._monitor_push(array('i', [1000 << 16, 30000 << 16]).tobytes() * 200)
    a = array('i', [0, 0]); mm._mix_monitor(a); return [v >> 16 for v in a]
print(json.dumps({"half": run(0.5), "x2": run(2.0)}))
`);
    assert.deepEqual(out.half, [500, 15000]);
    assert.equal(out.x2[0], 2000, 'quiet audio stays linear when boosted');
    assert.ok(out.x2[1] < 32767 && out.x2[1] > 30000, `a loud peak is rounded off, not clipped: ${out.x2[1]}`);
});

test('the metronome clicks are quiet by default, so they do not drown the live audio', { skip: !python }, () => {
    const out = py(`
c = array('h'); c.frombytes(met._normal_click)
print(json.dumps({"volume": m.VOLUME, "click_peak": max(abs(x) for x in c) / 32768}))
`);
    assert.equal(out.volume, 0.3);
    assert.ok(out.click_peak < 0.32 && out.click_peak > 0.2, `click peak ${out.click_peak}`);
    assert.equal(new MetronomeController().volume, 0.3);
});

test('the soft knee keeps loud boosted audio from clipping, and leaves quiet audio linear', { skip: !python }, () => {
    const out = py(`
f = m.Metronome._soft_clip
print(json.dumps({"quiet": f(10000), "at_knee": f(0.6 * m.FULL_SCALE) / m.FULL_SCALE, "loud": f(6.0 * m.FULL_SCALE) / m.FULL_SCALE, "loud_neg": f(-6.0 * m.FULL_SCALE) / m.FULL_SCALE,
                  "monotonic": all(f(x) <= f(x + (1 << 25)) for x in range(0, 1 << 32, 1 << 25))}))
`);
    assert.equal(out.quiet, 10000);
    assert.ok(Math.abs(out.at_knee - 0.6) < 1e-6);
    assert.ok(out.loud <= 1 && out.loud > 0.95, `loud ${out.loud}`);
    assert.equal(out.loud_neg, -out.loud);
    assert.equal(out.monotonic, true);
});

test('the monitorgain command sets the gain', { skip: !python }, () => {
    const out = py(`
import io
src = io.StringIO("monitorgain 8\\nmonitorgain oops\\nmonitorgain 99\\nquit\\n")
old = sys.stdin; sys.stdin = src
try: m.read_commands(met)
finally: sys.stdin = old
print(json.dumps({"gain": met._monitor_gain}))
`);
    assert.equal(out.gain, 32, 'the last valid value, limited to 32');
});

test('the left and right of the live audio stay on their own sides', { skip: !python }, () => {
    const out = py(`
met._monitor = True; met._monitor_primed = True
met._monitor_push(array('i', [1000, -3000]).tobytes() * 600)      # left 1000, right -3000
c = array('i'); c.frombytes(met._next_chunk())
print(json.dumps({"left": c[0], "right": c[1], "left_last": c[-2], "right_last": c[-1]}))
`);
    assert.deepEqual([out.left, out.right, out.left_last, out.right_last], [1000, -3000, 1000, -3000]);
});

test('a mono stream is centered: the same on both sides', { skip: !python }, () => {
    const out = py(`
met._monitor_push(array('i', [100, 200, 300]).tobytes(), 1)
met._monitor_primed = True
a = array('i'); a.frombytes(met._monitor_pull(3))
print(json.dumps(list(a)))
`);
    assert.deepEqual(out, [100, 100, 200, 200, 300, 300]);
});

test('a click is centered: the same on both sides', { skip: !python }, () => {
    const out = py(`
import time
met._playing = True; met._last_write_done = time.monotonic(); met._emit_click(False)
c = array('i'); c.frombytes(met._next_chunk())
print(json.dumps({"n": len(c), "same": all(c[i] == c[i + 1] for i in range(0, len(c), 2)), "heard": max(abs(x) for x in c) > 1000 << 16}))
`);
    assert.equal(out.n, 256);
    assert.equal(out.same, true);
    assert.equal(out.heard, true);
});

test('the output holds little sound, and a click is still heard when the calibration expects it', { skip: !python }, () => {
    const out = py(`
leads = []
met._emit_in = lambda accent, lead: leads.append(lead * 1000)
met.click_now(True)
met._buffer_frames = 4096; met.click_now(True)
print(json.dumps({"channels": m.OUT_CHANNELS, "click": m.CLICK_LATENCY_MS, "leads": leads, "latency": [1536 / 44.1, 4608 / 44.1]}))
`);
    assert.equal(out.channels, 2);
    assert.ok(Math.abs(out.click - 139.32) < 0.01);
    out.leads.forEach((lead, i) => assert.ok(Math.abs(lead + out.latency[i] - out.click) < 0.01, `${lead}`));
});

test('underruns make the output buffer longer, step by step up to a limit', { skip: !python }, () => {
    const out = py(`
import io
sizes = []
for _ in range(4):
    met._watch_underruns(io.BytesIO(b"Playing raw data\\nunderrun!!! (at least 1.2 ms long)\\n" * 3)); sizes.append(met._buffer_frames)
print(json.dumps({"sizes": sizes, "n": met.underruns}))
`);
    assert.deepEqual(out.sizes, [2048, 4096, 4096, 4096]);
});

test('read directly the cushion starts small, grows when it ran dry, and a stall does not leave a delay', { skip: !python }, () => {
    const out = py(`
met._monitor = True; met._set_cushion(m.DIRECT_CUSHION_MS)
met._monitor_push(${tone(700)}); met._monitor_pull(128); primed = met._monitor_primed
met._monitor_pull(4000); grown = met._cushion_ms
met._monitor_push(${tone(44100)})
print(json.dumps({"primed": primed, "grown": grown, "left": len(met._monitor_buf) / 8 / 44.1}))
`);
    assert.equal(out.primed, true);
    assert.equal(out.grown, 20);
    assert.ok(Math.abs(out.left - 20) < 0.1, `${out.left} ms`);
});

test('at gain 1 the card\'s own 24 bits reach the output bit for bit', { skip: !python }, () => {
    const out = py(`
import random
random.seed(1)
data = array('i', [random.randrange(-1 << 23, 1 << 23) << 8 for _ in range(2 * 4096)]).tobytes()
met._monitor = True
met._monitor_push(data)
print(json.dumps({"same": b"".join(met._next_chunk() for _ in range(32)) == data, "slips": met.slips}))
`);
    assert.deepEqual(out, { same: true, slips: 0 });
});

test('16-bit audio from the router keeps its value, at the top of the 32 bits', { skip: !python }, () => {
    assert.deepEqual(py(`
met._monitor_push(array('h', [1, -2, 32767, -32768]).tobytes(), 2, 2)
a = array('i'); a.frombytes(bytes(met._monitor_buf)); print(json.dumps([v / 65536 for v in a]))
`), [1, -2, 32767, -32768]);
});

test('the output takes the rate of the input: the clicks keep their pitch, length and moment', { skip: !python }, () => {
    const out = py(`
before = len(met._normal_click)
met._set_rate(48000)
print(json.dumps({"rate": met.rate, "ratio": len(met._normal_click) / before, "latency": met._latency_ms()}))
`);
    assert.equal(out.rate, 48000);
    assert.ok(Math.abs(out.ratio - 48000 / 44100) < 0.001);
    assert.ok(Math.abs(out.latency - 1536 / 48) < 0.01);
});

// An input clock that is off by `ppm`, arriving in bursts of 256 frames; five minutes. And the error of a 5 kHz tone.
test('clocks that differ are followed without a gap, a skip or an audible error', { skip: !python }, () => {
    const out = py(`
import math
m.print = lambda *a, **k: None
def run(ppm, seconds=300):
    met = m.Metronome(120, alsa_device='null'); met._monitor = True; met._set_cushion(m.DIRECT_CUSHION_MS)
    burst = bytes(256 * 8); got = 0.0; fills = []; dry = 0; started = False
    for n in range(int(seconds * 44100 / 128)):
        got += 128 * (1 + ppm / 1e6)
        while got >= 256: got -= 256; met._monitor_push(burst)
        met._monitor_pull(128)
        if started and not met._monitor_primed: dry += 1
        started = started or met._monitor_primed
        if n * 128 > 44100 * 60: fills.append(met._cushion * 1000 / 44100)
    return {"dry": dry, "min": min(fills), "max": max(fills), "slips": met.slips}
tone = lambda n: round(0.5 * m.FULL_SCALE * math.sin(2 * math.pi * 5000 * n / 44100))
past = m.TAPS // 2 - 1
def error(used):
    data = array('i', [tone(n) for n in range(-past, used + m.TAPS // 2) for _ in (0, 1)]).tobytes()
    a = array('i'); a.frombytes(met._play_as(128, used, data))
    e = sum((a[2 * i] - 0.5 * m.FULL_SCALE * math.sin(2 * math.pi * 5000 * i * used / 128 / 44100)) ** 2 for i in range(128))
    return 10 * math.log10(e / 128 / (0.5 * m.FULL_SCALE) ** 2 * 2)
print(json.dumps({"runs": [run(p) for p in (-150, 0, 150)], "db": [error(127), error(129)]}))
`);
    for (const r of out.runs) {
        assert.equal(r.dry, 0);
        assert.ok(r.min > 8 && r.max < 30, JSON.stringify(r));
    }
    assert.ok(out.runs[1].slips < 80, `hardly any with equal clocks: ${out.runs[1].slips}`);
    assert.ok(out.db.every(db => db < -70), `error ${out.db} dB`);
});

test('the card is read directly when the router says where, else the router\'s stream is used', { skip: !python }, () => {
    const out = py(`
import io
def answer(direct): m.urllib.request.urlopen = lambda url, timeout: io.BytesIO(json.dumps({"direct": direct}).encode())
answer({"device": "plug:x", "rate": 44100, "channels": 2}); a = met._find_source()
met._direct_failed = m.time.monotonic(); b = met._find_source()
met._direct_failed = -1e9; answer(None); c = met._find_source()
print(json.dumps([a, b, c, m.STATUS_URL]))
`);
    assert.deepEqual(out, [['direct', 'plug:x', 44100, 2], ['stream'], ['stream'], 'http://127.0.0.1:3000/audio/status']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { listAudioCards, describeCards, isDacCard, cardOfDevice } from '../audio-devices.js';
import { AudioSettings } from '../audio-settings.js';
import { OutputVolume } from '../output-volume.js';
import { restDacs } from '../dac-rest.js';
import { MetronomeController } from '../metronome-controller.js';
import { ScreenController, SCREEN_ABSENT, screenState } from '../screen-controller.js';

const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'hats-')); t.after(() => rmSync(dir, { recursive: true })); return dir; };
const DAC = { id: 'sndrpihifiberry', name: 'snd_rpi_hifiberry_dacplus', capture: [], playback: [0], instrument: false };
const JACK = { id: 'Headphones', name: 'bcm2835 Headphones', capture: [], playback: [0], instrument: false };

test('a DAC board on the header is told from the other cards', t => {
    const root = temp(t);
    writeFileSync(join(root, 'cards'), ` 0 [Headphones     ]: bcm2835_headpho - bcm2835 Headphones
                      bcm2835 Headphones
 1 [vc4hdmi0       ]: vc4-hdmi - vc4-hdmi-0
                      vc4-hdmi-0
 2 [sndrpihifiberry]: HifiberryDacp - snd_rpi_hifiberry_dacplus
                      snd_rpi_hifiberry_dacplus
 3 [CODEC          ]: USB-Audio - USB Audio CODEC
                      Burr-Brown USB Audio CODEC
`);
    for (const n of [0, 1, 2, 3]) mkdirSync(join(root, `card${n}`, 'pcm0p'), { recursive: true });
    const cards = listAudioCards(root);
    assert.deepEqual(cards.filter(isDacCard).map(c => c.id), ['sndrpihifiberry']);
    assert.deepEqual(describeCards(cards).filter(c => c.dac).map(c => c.id), ['sndrpihifiberry']);
});

function controller(cards, options) {
    class Fake extends MetronomeController { _listCards() { return cards; } }
    return new Fake(options);
}

test('Auto plays on the DAC when it is fitted, else leaves the choice to the metronome (the jack)', async () => {
    assert.equal(controller([JACK, DAC]).device, 'plughw:CARD=sndrpihifiberry,DEV=0');
    assert.equal(controller([JACK]).device, null);
    assert.equal(controller([JACK, DAC], { device: 'hw:Given' }).device, 'hw:Given', 'a given device wins');
    const chosen = controller([JACK, DAC]);
    await chosen.setOutput('card:Headphones');
    assert.equal(chosen.device, 'hw:Headphones', 'a chosen card wins over the DAC');
    await chosen.setOutput('auto');
    assert.equal(chosen.device, 'plughw:CARD=sndrpihifiberry,DEV=0');
});

test('Auto takes the DAC when its card appears after the start', async () => {
    const cards = [JACK];
    const metronome = controller(cards);
    cards.push(DAC);
    await metronome.refreshOutput();
    assert.equal(metronome.device, 'plughw:CARD=sndrpihifiberry,DEV=0');
});

function fakeProcess() {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = Object.assign(new EventEmitter(), { lines: [], ended: false, write(s) { this.lines.push(s); }, end() { this.ended = true; } });
    return proc;
}

test('the screen gets the session and the load once it is found, and goes dark at the end', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const proc = fakeProcess();
    const daw = { sessionName: 'K525_Serenade' };
    const stats = { cpu: 12, tempC: 51.6, mem: { usedPercent: 30 }, disk: { usedPercent: 41 } };
    const screen = new ScreenController({ mode: 'auto', exists: () => true, run: () => proc, read: () => screenState(daw, stats) });
    assert.equal(screen.start(), true);
    assert.equal(proc.stdin.lines.length, 0, 'nothing before the screen answered');
    proc.stdout.emit('data', 'ready\n');
    assert.deepEqual(JSON.parse(proc.stdin.lines[0]), { session: 'K525_Serenade', cpu: 12, tempC: 52, mem: 30, disk: 41 });
    t.mock.timers.tick(2000);
    assert.equal(proc.stdin.lines.length, 2);
    screen.stop();
    assert.equal(proc.stdin.ended, true);
});

test('no screen: it is not tried again; a failure is, a few times', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    let runs = [];
    const make = () => new ScreenController({ mode: 'auto', exists: () => true, read: () => ({}), run: () => { const p = fakeProcess(); runs.push(p); return p; } });
    make().start();
    runs[0].emit('close', SCREEN_ABSENT);
    t.mock.timers.tick(120000);
    assert.equal(runs.length, 1);
    runs = [];
    make().start();
    for (let i = 0; i < 9; i++) { runs.at(-1).emit('close', 1); t.mock.timers.tick(31000); }
    assert.equal(runs.length, 5);
    assert.equal(new ScreenController({ mode: 'auto', exists: () => false }).start(), false, 'no SPI: nothing runs');
    assert.equal(new ScreenController({ mode: 'off', exists: () => true }).start(), false);
});

test('setup-hats.sh adds the drivers once, for every model, and keeps the old file', t => {
    const file = join(temp(t), 'config.txt');
    writeFileSync(file, 'dtparam=audio=on\n[pi5]\ndtoverlay=nospi10\n');
    const run = () => execFileSync('bash', [join(import.meta.dirname, '..', 'setup-hats.sh')], { env: { ...process.env, MIDIR_BOOT_CONFIG: file, MIDIR_CONFIG_ONLY: '1' }, encoding: 'utf8' });
    run();
    const once = readFileSync(file, 'utf8');
    assert.match(once, /nospi10\n\n\[all\]\n#[^\n]*\ndtparam=spi=on\ndtoverlay=hifiberry-dacplus\n$/);
    run();
    assert.equal(readFileSync(file, 'utf8'), once);
    assert.doesNotMatch(readFileSync(`${file}.before-midirouter-hats`, 'utf8'), /hifiberry/);
    // In a terminal bash sets LINES to the window's height after a command: it once got into config.txt.
    assert.doesNotMatch(readFileSync(join(import.meta.dirname, '..', 'setup-hats.sh'), 'utf8'), /\bLINES\b/);
});

function mixer(level = 100, control = 'Digital') {
    const calls = [];
    const run = async args => {
        calls.push(args.join(' '));
        if (args.includes('scontrols')) return control ? `Simple mixer control 'Analogue',0\nSimple mixer control '${control}',0\n` : '';
        if (args.includes('sset')) level = Number(args.at(-1).replace('%', ''));
        return `  Front Left: Playback 207 [${level}%] [0.00dB] [on]\n`;
    };
    return { run, calls, level: () => level };
}
const store = (values = {}) => ({ values, get: card => values[card], set: (card, percent) => { values[card] = percent; } });

test('the buttons step the volume of the card that plays, and it is kept', async () => {
    const m = mixer(100), saved = store();
    const volume = new OutputVolume({ card: () => 'sndrpihifiberry', saved, run: m.run });
    assert.deepEqual(await Promise.all([volume.step(-1), volume.step(-1), volume.step(-1)]), [95, 90, 85], 'quick presses add up');
    assert.equal(m.calls.at(-1), '-M -c sndrpihifiberry sset Digital 85%');
    assert.deepEqual(saved.values, { sndrpihifiberry: 85 });
    const odd = new OutputVolume({ card: () => 'x', saved: store(), run: mixer(63).run });
    assert.equal(await odd.step(1), 65);
    const low = new OutputVolume({ card: () => 'x', saved: store(), run: mixer(3).run });
    assert.equal(await low.step(-1), 0);
    assert.equal(await low.step(-1), 0);
    assert.equal(await new OutputVolume({ card: () => 'x', saved: store(), run: mixer(50, null).run }).step(1), null, 'no control');
    assert.equal(await new OutputVolume({ card: () => null, saved: store(), run: m.run }).step(1), null, 'no card');
});

test('a card gets its kept volume once when it begins to play; one never set is left alone', async () => {
    const m = mixer(100);
    let card = 'Headphones';
    const volume = new OutputVolume({ card: () => card, saved: store({ dac: 40 }), run: m.run });
    await volume.sync();
    assert.equal(m.calls.length, 0);
    card = 'dac';
    await volume.sync(); await volume.sync();
    assert.equal(m.calls.filter(c => c.includes('sset')).length, 1);
    assert.equal(m.level(), 40);
    assert.equal(await volume.step(1), 45);
});

test('volumes survive a restart of the router', t => {
    const file = join(temp(t), 'audio-settings.json');
    new AudioSettings(file).setVolume('dac', 45);
    assert.deepEqual(new AudioSettings(file).volumes, { dac: 45 });
});

test('the card is read from the ALSA device name', () => {
    assert.equal(cardOfDevice('plughw:CARD=sndrpihifiberry,DEV=0'), 'sndrpihifiberry');
    assert.equal(cardOfDevice('hw:Headphones'), 'Headphones');
    assert.equal(cardOfDevice(null), null);
});

test('a button is passed on, and the volume is on the screen for a moment', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const proc = fakeProcess(), pressed = [];
    const screen = new ScreenController({ mode: 'auto', exists: () => true, run: () => proc, read: () => ({ session: 'A' }), onButton: b => pressed.push(b) });
    screen.start();
    proc.stdout.emit('data', 'ready\n');
    proc.stdout.emit('data', 'button up\nbutton down\n');
    assert.deepEqual(pressed, ['up', 'down']);
    const last = () => JSON.parse(proc.stdin.lines.at(-1));
    screen.showVolume(70);
    assert.deepEqual(last(), { session: 'A', volume: 70 });
    t.mock.timers.tick(1400);
    screen.showVolume(75);
    t.mock.timers.tick(1400);
    assert.equal(last().volume, 75, 'the regular update does not hide it');
    t.mock.timers.tick(200);
    assert.deepEqual(last(), { session: 'A' });
    screen.stop();
});

test('screen.py: a short press tells at its release, a long one while held, a missed release counts as short', () => {
    const code = `
import queue, sys, threading, time
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import screen
def run(steps, down):
    events, told = queue.Queue(), []
    t = threading.Thread(target=screen.read_presses, args=(events, lambda p: down, lambda p: told.append(p), lambda p: told.append(-p))); t.start()
    for wait, event in steps: time.sleep(wait); events.put(event)
    t.join(); return told
print(run([(0, (23, 0)), (.1, (23, 1)), (.1, (24, 0)), (.9, (24, 1)), (.1, (23, 0)), (.1, (23, 1)), (0, None)], True))
print(run([(0, (23, 0)), (.9, None)], False))`;
    const out = execFileSync('python3', ['-c', code, join(import.meta.dirname, '..')], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(out, ['[23, -24, 23]', '[23]']);
});

test('screen.py: long presses turn the picture both ways, it is kept, and up stays the upper or right button', t => {
    const code = `
import sys
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import screen
angles = []
class Picture:
    def rotate(self, angle): return angle
class Panel:
    def show(self, image): angles.append(image)
screen.render = lambda state: Picture()
path = sys.argv[2]
s = screen.Screen(Panel(), path=path)
s.show({}); s.show({})
s.long(23); s.short(24); s.long(23); s.short(24); s.long(23); s.short(23)
print(angles, s.turn, screen.Screen(Panel(), path=path).turn)
s.long(24); s.long(24); s.long(24); print(s.turn); s.long(24); print(s.turn)
open(path, 'w').write('{"clockwise": 45}'); print(screen.load_turn(path))`;
    const out = execFileSync('python3', ['-c', code, join(import.meta.dirname, '..'), join(temp(t), 'screen.json')], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(out, ['button up', 'button up', 'button up', '[180, 90, 0, 270] 270 270', '0', '270', '0']);
});

test('screen.py: the red dots stand at the highest CPU and temperature of the last 10 minutes', t => {
    const code = `
import sys
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import screen
p = screen.Peak()
print([p.add(v, at) for v, at in ((20, 0), (90, 10), (30, 20), (None, 30), (40, 610), (10, 611), (10, 1300))])
class Picture:
    def rotate(self, angle): return self
class Panel:
    def show(self, image): pass
seen = []
screen.render = lambda state: (seen.append(state["peaks"]), Picture())[1]
s = screen.Screen(Panel(), path=sys.argv[2])
for cpu in (50, 8, 8): s.show({"cpu": cpu, "tempC": 48, "mem": 61})
print(seen)`;
    const out = execFileSync('python3', ['-c', code, join(import.meta.dirname, '..'), join(temp(t), 'screen.json')], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(out, ['[20, 90, 90, 90, 90, 40, 10]', "[{'cpu': 50, 'tempC': 48}, {'cpu': 50, 'tempC': 48}]"]);
});

test('screen.py: the panel is set up again every minute, also when nothing changed, but not while the volume shows', t => {
    const code = `
import sys
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import screen
log, now = [], [0]
screen.time.monotonic = lambda: now[0]
class Picture:
    def rotate(self, angle): return self
class Stub:
    def setup(self): log.append(f"setup {now[0]}")
    def show(self, image): log.append(f"show {now[0]}")
screen.render = lambda state: Picture()
s = screen.Screen(Stub(), path=sys.argv[2])
for at, state in ((0, {}), (30, {}), (59, {"volume": 40}), (61, {"volume": 50}), (62, {}), (64, {}), (121, {}), (122, {})):
    now[0] = at; s.show(state)
print(log)
# The whole reset on a panel: dark first, light again only after the picture
out = []
class Gpio:
    def gpio_write(self, chip, pin, value):
        if pin == screen.BACKLIGHT: out.append("light" if value else "dark")
p = screen.Panel.__new__(screen.Panel)
p.gpio, p.chip = Gpio(), 0
p.command = lambda code, data=None: out.append(hex(code))
screen.time.sleep = lambda seconds: None
screen.to_rgb565 = lambda image: b""
p.setup(); p.show(None)
print(out)`;
    const out = execFileSync('python3', ['-c', code, join(import.meta.dirname, '..'), join(temp(t), 'screen.json')], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(out, ["['show 0', 'show 59', 'show 61', 'setup 62', 'show 62', 'setup 122', 'show 122']",
        "['dark', '0x1', '0x11', '0x3a', '0x36', '0x21', '0x13', '0x29', '0x2a', '0x2b', '0x2c', 'light']"]);
});

test('screen.py: low power shows while it lasts, then as a mark; unknown shows nothing', t => {
    const code = `
import sys
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import screen
print([screen.power_state(f) for f in (None, 0, 0x50005, 0x50000, 0x1, 0x20000)])
answer = [None]
class Done:
    def __init__(self, stdout): self.stdout = stdout
def run(*args, **kw):
    if isinstance(answer[0], Exception): raise answer[0]
    return Done(answer[0])
screen.subprocess.run = run
for answer[0] in ("throttled=0x50005\\n", "throttled=0x50000\\n", "throttled=0x0\\n", "", "error", FileNotFoundError(), screen.subprocess.TimeoutExpired("vcgencmd", 1)):
    print(screen.read_power())
class Picture:
    def rotate(self, angle): return self
class Panel:
    def show(self, image): pass
seen, power = [], iter([None, None, "low", "low", "was"])
screen.render = lambda state: (seen.append(state["power"]), Picture())[1]
s = screen.Screen(Panel(), path=sys.argv[2], power=lambda: next(power))
for _ in range(5): s.show({"cpu": 5})
print(seen)`;
    const out = execFileSync('python3', ['-c', code, join(import.meta.dirname, '..'), join(temp(t), 'screen.json')], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(out, ["[None, None, 'low', 'was', 'low', None]", 'low', 'was', 'None', 'None', 'None', 'None', 'None', "[None, 'low', 'was']"]);
});

test('the DAC gets a moment of silence once, the other cards none, and a failure does no harm', () => {
    const done = new Set();
    const started = [];
    const run = (command, args) => {
        const proc = new EventEmitter();
        proc.stdin = Object.assign(new EventEmitter(), { end(data) { proc.data = data; } });
        started.push({ command, args, proc });
        return proc;
    };
    restDacs([JACK], { run, done });
    assert.equal(started.length, 0);
    restDacs([JACK, DAC], { run, done });
    restDacs([JACK, DAC], { run, done });
    assert.equal(started.length, 1);
    const [{ command, args, proc }] = started;
    assert.equal(command, 'aplay');
    assert.equal(args[args.indexOf('-D') + 1], 'plughw:CARD=sndrpihifiberry,DEV=0');
    assert.equal(proc.data.length, 38400);
    assert.ok(proc.data.every(byte => byte === 0));
    proc.stdin.emit('error', new Error('EPIPE'));
    proc.emit('error', new Error('no aplay'));
});

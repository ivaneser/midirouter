import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { listAudioCards, describeCards, isDacCard } from '../audio-devices.js';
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

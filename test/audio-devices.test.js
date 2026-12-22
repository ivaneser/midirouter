import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listAudioCards, captureDeviceFor, playbackDeviceFor, describeCards, isCardChoice, nativeCapture, sharedCapture } from '../audio-devices.js';
import { AudioCapture } from '../audio-capture.js';
import { AudioSettings } from '../audio-settings.js';
import { MetronomeController } from '../metronome-controller.js';
import { EventEmitter } from 'node:events';

// /proc/asound of a Pi 4 with a USB interface, a SEQTRAK and a MIDI-only keyboard.
function fakeProc(t) {
    const root = mkdtempSync(join(tmpdir(), 'asound-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, 'cards'), [
        ' 0 [Headphones     ]: bcm2835_headpho - bcm2835 Headphones',
        '                      bcm2835 Headphones',
        ' 2 [CODEC          ]: USB-Audio - USB Audio CODEC',
        '                      Burr-Brown from TI USB Audio CODEC at usb-0000:01:00.0-1.2, full speed',
        ' 3 [vc4hdmi0       ]: vc4-hdmi - vc4-hdmi-0',
        '                      vc4-hdmi-0',
        ' 5 [SEQTRAK        ]: USB-Audio - SEQTRAK',
        '                      Yamaha Corporation SEQTRAK at usb-0000:01:00.0-1.4, high speed',
        ' 6 [mk2            ]: USB-Audio - LPK25 mk2',
        '                      AKAI Professional LPK25 mk2 at usb-0000:01:00.0-1.3, full speed',
        '',
    ].join('\n'));
    const card = (n, entries) => { mkdirSync(join(root, `card${n}`)); for (const e of entries) writeFileSync(join(root, `card${n}`, e), ''); };
    card(0, ['id', 'pcm0p']);
    card(2, ['id', 'pcm0c', 'pcm0p', 'stream0']);
    card(3, ['id', 'pcm0p']);
    card(5, ['id', 'midi0', 'pcm0c', 'pcm0p']);
    card(6, ['id', 'midi0']);
    return root;
}

test('every card is listed with what it can do', t => {
    const cards = listAudioCards(fakeProc(t));
    assert.deepEqual(describeCards(cards), [
        { id: 'Headphones', name: 'bcm2835 Headphones', instrument: false, capture: false, playback: true },
        { id: 'CODEC', name: 'USB Audio CODEC', instrument: false, capture: true, playback: true },
        { id: 'vc4hdmi0', name: 'vc4-hdmi-0', instrument: false, capture: false, playback: true },
        { id: 'SEQTRAK', name: 'SEQTRAK', instrument: true, capture: true, playback: true },
        { id: 'mk2', name: 'LPK25 mk2', instrument: true, capture: false, playback: false },
    ]);
    assert.deepEqual(listAudioCards(join(fakeProc(t), 'missing')), []);
});

test('a chosen card resolves to its ALSA device, an instrument included', t => {
    const cards = listAudioCards(fakeProc(t));
    assert.equal(captureDeviceFor('card:SEQTRAK', cards), 'plughw:CARD=SEQTRAK,DEV=0');
    assert.equal(captureDeviceFor('card:Headphones', cards), null, 'the jack cannot record');
    assert.equal(captureDeviceFor('card:H2n', cards), null, 'not connected');
    assert.equal(playbackDeviceFor('card:Headphones', cards), 'hw:Headphones');
    assert.equal(playbackDeviceFor('card:SEQTRAK', cards), 'plughw:CARD=SEQTRAK,DEV=0');
    assert.equal(playbackDeviceFor('card:mk2', cards), null);
    assert.ok(isCardChoice('card:SEQTRAK'));
    assert.ok(!isCardChoice('card:a b') && !isCardChoice('auto') && !isCardChoice(null));
});

function fakeProcess() {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => setImmediate(() => proc.emit('close', null));
    return proc;
}

test('the capture records from the chosen card, and waits for one that is not connected', t => {
    let cards = [{ id: 'CODEC', name: 'USB Audio CODEC', number: 2, capture: [0], playback: [0], instrument: false }];
    const calls = [];
    const audio = new AudioCapture({
        device: null, channels: 1, sampleRate: 1000, retryMs: 10,
        readCards: () => 'card 2: CODEC [USB Audio CODEC], device 0: USB Audio [USB Audio]\n', isInstrument: () => false,
        listCards: () => cards,
        spawnProcess: (command, args) => { calls.push(args[args.indexOf('-D') + 1]); return fakeProcess(); },
    });
    t.after(() => audio.stop());
    audio.start();
    assert.deepEqual(calls, ['plughw:CARD=CODEC,DEV=0'], 'auto picks the interface');
    assert.equal(audio.setInput('card:SEQTRAK'), true);
    assert.equal(audio.status().state, 'no-device');
    assert.equal(audio.status().error, 'SEQTRAK is not connected');
    assert.equal(audio.status().input, 'card:SEQTRAK');
    cards = [...cards, { id: 'SEQTRAK', name: 'SEQTRAK', number: 5, capture: [0], playback: [0], instrument: true }];
    return new Promise(resolve => setTimeout(resolve, 40)).then(() => {
        assert.deepEqual(calls, ['plughw:CARD=CODEC,DEV=0', 'plughw:CARD=SEQTRAK,DEV=0'], 'the SEQTRAK opens once plugged in');
        assert.equal(audio.setInput('nonsense'), false);
        assert.equal(audio.setInput('auto'), true);
        assert.equal(calls.at(-1), 'plughw:CARD=CODEC,DEV=0');
    });
});

test('the chosen input is kept across restarts', t => {
    const dir = mkdtempSync(join(tmpdir(), 'audio-settings-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'audio-settings.json');
    const settings = new AudioSettings(path);
    assert.equal(settings.input, 'auto');
    assert.equal(settings.setInput('card:SEQTRAK'), 'card:SEQTRAK');
    assert.equal(settings.setInput('hw:0'), null);
    assert.equal(new AudioSettings(path).input, 'card:SEQTRAK');
});

test('the metronome plays on a chosen card, and on the default output while it is not connected', async () => {
    const metro = new MetronomeController();
    let cards = [{ id: 'Headphones', name: 'bcm2835 Headphones', number: 0, capture: [], playback: [0], instrument: false }];
    metro._listCards = () => cards;
    assert.equal(await metro.setOutput('card:SEQTRAK'), true);
    assert.equal(metro.output, 'card:SEQTRAK');
    assert.equal(metro.outputPresent(), false);
    assert.equal(metro.device, metro._defaultDevice);
    cards = [...cards, { id: 'SEQTRAK', name: 'SEQTRAK', number: 5, capture: [0], playback: [0], instrument: true }];
    await metro.refreshOutput();
    assert.equal(metro.device, 'plughw:CARD=SEQTRAK,DEV=0');
    assert.equal(metro.outputPresent(), true);
    assert.equal(await metro.setOutput('card:Headphones'), true);
    assert.equal(metro.device, 'hw:Headphones');
    assert.equal(await metro.setOutput('bogus'), false);
    assert.equal(await metro.setOutput('auto'), true);
    assert.equal(metro.device, metro._defaultDevice);
});

const STREAM = `Yamaha Corporation SEQTRAK at usb-1, full speed : USB Audio

Playback:
  Interface 1
    Altset 1
    Format: S16_LE
    Channels: 2
    Rates: 48000

Capture:
  Status: Running
    Interface = 2
    Altset = 1
  Interface 2
    Altset 1
    Format: S24_3LE
    Channels: 2
    Rates: 44100
`;
test('a card is shared at its own rate and format; one that will not share is opened alone', async t => {
    const root = mkdtempSync(join(tmpdir(), 'asound-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'SEQTRAK'));
    writeFileSync(join(root, 'SEQTRAK', 'stream0'), STREAM);
    assert.deepEqual(nativeCapture('SEQTRAK', 0, root), { format: 'S24_3LE', rate: 44100, channels: 2 });
    assert.equal(nativeCapture('CODEC', 0, root), null);
    const both = STREAM.replace(/Rates: 44100\n$/, 'Rates: 44100, 48000\n    Altset 2\n    Format: S16_LE\n    Channels: 2\n    Rates: 44100, 48000\n');
    writeFileSync(join(root, 'SEQTRAK', 'stream0'), both);
    assert.deepEqual(nativeCapture('SEQTRAK', 0, root), { format: 'S24_3LE', rate: 48000, channels: 2 });

    const own = () => ({ format: 'S24_3LE', rate: 44100, channels: 2 });
    const shared = sharedCapture('plughw:CARD=SEQTRAK,DEV=0', own);
    assert.match(shared.device, /type dsnoop .*card SEQTRAK device 0 .*format S24_3LE rate 44100 channels 2/);
    assert.equal(sharedCapture('default', own), null);
    assert.equal(sharedCapture('plughw:CARD=X,DEV=0', () => null), null);

    const procs = [], opened = [];
    const audio = new AudioCapture({
        input: 'card:S', listCards: () => [{ id: 'S', capture: [0] }], share: d => sharedCapture(d, own), retryMs: 1, filter: 'off',
        spawnProcess: (_, args) => {
            const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
            procs.push(p); opened.push(args[args.indexOf('-D') + 1]);
            return p;
        },
    });
    t.after(() => audio.stop());
    audio.start();
    assert.match(opened[0], /dsnoop/);
    assert.equal(audio.status().direct, null, 'not before audio comes');
    procs[0].stdout.emit('data', Buffer.alloc(8));
    assert.equal(audio.status().direct.rate, 44100);
    audio.setFilterLevel('light');
    assert.equal(audio.status().direct, null, 'filtered audio comes from the router');
    procs[0].emit('close');
    await new Promise(r => setTimeout(r, 15));
    assert.match(opened[1], /dsnoop/, 'it had worked: shared again');
    procs[1].emit('close');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(opened[2], 'plughw:CARD=S,DEV=0');
});

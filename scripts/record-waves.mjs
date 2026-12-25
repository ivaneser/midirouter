// Records every factory sample of an instrument once and keeps what it looks like (sample-peaks.js) in device_waves/<id>.json:
// the instrument gives its own samples (device-sampler.js, readWave), but not the factory ones. Run it on the Pi, from its folder:
//   node scripts/record-waves.mjs <port> <instrument id> <ALSA device> [first] [last]
//   node scripts/record-waves.mjs SEQTRAK yamaha_seqtrak plughw:CARD=SEQTRAK,DEV=0
// Every sample is loaded on pad 1 and HEARD while it is recorded; the DAW and the instrument must stand still. Afterwards, and
// when it is stopped (Ctrl+C), pad 1 gets back the sample and the settings it had. It goes on where it was stopped.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import midi from '@julusian/midi';
import { peaksOf } from '../sample-peaks.js';
import { driverFor } from '../sequencer-drivers.js';

const [port, id, device, first = '1', last] = process.argv.slice(2), RATE = 44100, NEAR = RATE * 0.03;
if (!device) { console.error('usage: record-waves.mjs <port> <instrument id> <ALSA device> [first] [last]'); process.exit(1); }
const folder = new URL('../device_waves/', import.meta.url), file = new URL(`${id}.json`, folder), pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const map = JSON.parse(readFileSync(new URL(`../device_maps/${id}.json`, import.meta.url), 'utf8')), names = map.samples, { sampler } = driverFor(map.sequencer);
let kept = { waves: [] };
try { kept = JSON.parse(readFileSync(file, 'utf8')); } catch { /* the first time */ }
const save = () => { mkdirSync(folder, { recursive: true }); const next = new URL(`${file}.tmp`); writeFileSync(next, `{"waves":[\n${Array.from({ length: names.length }, (_, i) => JSON.stringify(kept.waves[i] ?? null)).join(',\n')}\n]}\n`); renameSync(next, file); };

const input = new midi.Input(), output = new midi.Output();
const find = io => { for (let i = 0; i < io.getPortCount(); i++) if (io.getPortName(i).includes(port)) return i; throw new Error(`no MIDI port "${port}"`); };
input.ignoreTypes(false, true, true);
const link = driverFor(map.sequencer).link(bytes => output.sendMessage(Buffer.from(bytes)));
input.on('message', (_, bytes) => link.receive(Array.from(bytes)));
input.openPort(find(input)); output.openPort(find(output));

// The recording runs all the time; `heard` counts its samples, and a take is cut out of the newest ones.
let chunks = [], heard = 0, rest = Buffer.alloc(0);
const recorder = spawn('arecord', ['-q', '-D', device, '-t', 'raw', '-f', 'S16_LE', '-r', String(RATE), '-c', '2', '--period-size=256', '--buffer-size=16384']);
recorder.stderr.on('data', text => console.error(String(text).trim()));
recorder.on('exit', code => { if (!done) { console.error(`the recording ended (${code})`); stop = true; } });
recorder.stdout.on('data', data => {
    const all = Buffer.concat([rest, data]), frames = all.length >> 2, mono = new Int16Array(frames);
    for (let i = 0; i < frames; i++) mono[i] = (all.readInt16LE(i * 4) + all.readInt16LE(i * 4 + 2)) >> 1;
    rest = all.subarray(frames * 4);
    chunks.push(mono); heard += frames;
});
const cut = (from, to) => {   // samples `from` to `to` of the recording
    const out = new Int16Array(to - from);
    let at = heard - chunks.reduce((n, c) => n + c.length, 0);
    for (const chunk of chunks) { for (let i = Math.max(from, at); i < Math.min(to, at + chunk.length); i++) out[i - from] = chunk[i - at]; at += chunk.length; }
    return out;
};
let stop = false, done = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop = true; });
const onset = pcm => { const loud = pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0), at = pcm.findIndex(v => Math.abs(v) > Math.max(60, loud * 0.02)); return { loud, at }; };

/** Loads and plays a sample: { pcm (from the note on), length }. */
async function take(number) {
    const pad = await sampler.load(link, 0, number), length = Math.max(pad.end, pad.loopLength) + 1;
    await sampler.set(link, 0, { start: 0, end: length - 1, level: 100, pan: 0, pitch: 0, fine: 0, attack: 0, eqLow: 0, eqHigh: 0, loop: false, oneShot: true, muted: false }, length);
    await pause(120);
    chunks = chunks.slice(-1);
    const from = heard, note = pad.note;
    output.sendMessage([0x90 | sampler.channel - 1, note, 100]);
    const until = from + length + RATE * 0.25;
    while (heard < until && !stop) await pause(20);
    output.sendMessage([0x80 | sampler.channel - 1, note, 0]);
    return { pcm: cut(from, Math.min(heard, Math.round(until))), length };
}

const [before] = await sampler.read(link, [0]);
try {
    await pause(1000);
    if (!heard) throw new Error('nothing is recorded: is the ALSA device right and free?');
    // How long a note takes to be heard: from samples that begin at once (the earliest of a few are the kicks and snares).
    const drums = names.flatMap(({ name }, i) => (/kick|snare|rim|clap/i.test(name) ? [i + 1] : [])).slice(0, 7), delays = [];
    for (const number of drums.length ? drums : [1, 2, 3, 4, 5]) { const { pcm } = await take(number), { at, loud } = onset(pcm); if (loud > 300) delays.push(at); if (stop) break; }
    if (!stop && !delays.length) throw new Error('the instrument is not heard in the recording');
    const delay = delays.sort((a, b) => a - b)[delays.length >> 1];
    console.log('a note is heard after', delays.map(d => Math.round(d / RATE * 1000)).join(', '), 'ms');
    for (let number = Number(first); number <= Number(last ?? names.length) && !stop; number++) {
        if (kept.waves[number - 1]) continue;
        const { pcm, length } = await take(number), { at, loud } = onset(pcm);
        if (stop) break;
        if (loud < 100) { console.log(number, names[number - 1].name, 'is not heard'); continue; }
        const from = Math.abs(at - delay) < NEAR ? Math.min(at, delay) : delay;
        kept.waves[number - 1] = [length, peaksOf(pcm.subarray(from, from + length))];
        if (number % 20 === 0) { save(); console.log(number, 'of', last ?? names.length); }
    }
} finally {
    done = true;
    recorder.kill();
    const { pad, note, name, wave, empty, ...values } = before;
    if (!empty) {
        if (wave < names.length) { await sampler.load(link, 0, wave + 1); await sampler.set(link, 0, values, Math.max(values.end, values.loopLength) + 1); }
        else await sampler.put(link, 0, { wave, name, length: Math.max(values.end, values.loopLength) + 1 }, values);
    }
    const [now] = await sampler.read(link, [0]);
    console.log('pad 1 is as before:', JSON.stringify(now) === JSON.stringify(before));
    if (kept.waves.some(Boolean)) save();
    console.log('waves:', kept.waves.filter(Boolean).length, 'of', names.length);
}
process.exit();

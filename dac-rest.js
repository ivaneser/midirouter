/**
 * The driver of a DAC board lights the board's lamp at boot and puts it out only when something has finished
 * playing. A moment of silence, once per start of the router, does that: the DAC is off, lamp included, until
 * Pi out is switched on.
 */
import { spawn } from 'node:child_process';
import { isDacCard, playbackDeviceFor } from './audio-devices.js';

const RATE = 48000;
const SILENCE = Buffer.alloc(RATE / 5 * 4);   // 0.2 s of 16-bit stereo

const rested = new Set();

/** Called with the sound cards at the start and when they change; does nothing for a DAC that had its turn. */
export function restDacs(cards, { run = spawn, done = rested } = {}) {
    for (const card of cards.filter(isDacCard)) {
        if (done.has(card.id)) continue;
        done.add(card.id);
        const args = ['-q', '-D', playbackDeviceFor(`card:${card.id}`, [card]), '-t', 'raw', '-f', 'S16_LE', '-r', String(RATE), '-c', '2'];
        const proc = run('aplay', args, { stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 });
        proc.on('error', error => console.warn(`[DAC] ${error.message}`));   // no aplay: only the lamp stays on
        proc.on('close', code => { if (code === 0) console.log('[DAC] At rest until Pi out is switched on'); });
        proc.stdin.on('error', () => {});   // it ended meanwhile, for instance because the DAC plays already
        proc.stdin.end(SILENCE);
    }
}

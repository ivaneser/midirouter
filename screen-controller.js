/**
 * The small screen on the Pi's GPIO header: runs screen.py, which finds out whether the screen is fitted,
 * and feeds it the session's name and the load of the Pi. Without the screen (or SPI) nothing runs.
 * MIDIROUTER_SCREEN: auto (default) | on (do not check whether it is fitted) | off.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const SCREEN_ABSENT = 3;   // exit code of screen.py: no screen fitted
const EVERY_MS = 2000;
const RETRY_MS = 30000;
const MAX_FAILURES = 5;

// What the screen shows, from the DAW's state and a SystemStats sample.
export function screenState(daw, stats) {
    return {
        session: daw?.sessionName ?? null,
        cpu: stats?.cpu ?? null,
        tempC: stats?.tempC == null ? null : Math.round(stats.tempC),
        mem: stats?.mem?.usedPercent ?? null,
        disk: stats?.disk?.usedPercent ?? null,
    };
}

export class ScreenController {
    constructor({ read, mode = process.env.MIDIROUTER_SCREEN || 'auto', spi = '/dev/spidev0.0', exists = existsSync,
        run = () => spawn('python3', [join(import.meta.dirname, 'screen.py')], { stdio: ['pipe', 'pipe', 'pipe'] }) } = {}) {
        Object.assign(this, { read, mode, spi, exists, run, process: null, timer: null, retry: null, failures: 0, stopped: false });
    }

    /** Starts the screen when there can be one; returns whether it was tried. */
    start() {
        if (this.stopped || this.process || this.mode === 'off' || !this.exists(this.spi)) return false;
        const proc = this.process = this.run();
        let errors = '';
        proc.stdin.on('error', () => {});   // it ended meanwhile: 'close' tells
        proc.stderr.on('data', data => { errors = (errors + data).slice(-600); });
        proc.stdout.on('data', data => {
            if (!String(data).includes('ready') || this.timer) return;
            console.log('[SCREEN] Screen found: it shows the session and the load of the Pi');
            this.failures = 0;
            this._send();
            this.timer = setInterval(() => this._send(), EVERY_MS);
            this.timer.unref?.();
        });
        let ended = false;
        const end = (code, error) => {
            if (ended) return;
            ended = true;
            clearInterval(this.timer);
            this.timer = null;
            this.process = null;
            if (this.stopped) return;
            if (code === SCREEN_ABSENT) { console.log('[SCREEN] No screen fitted'); return; }
            console.warn(`[SCREEN] screen.py ended (${error || code}): ${errors.trim().split('\n').pop()}`);
            if (++this.failures >= MAX_FAILURES) return;
            this.retry = setTimeout(() => this.start(), RETRY_MS);
            this.retry.unref?.();
        };
        proc.on('error', error => end(null, error.message));
        proc.on('close', code => end(code));
        return true;
    }

    _send() {
        try { this.process?.stdin.write(`${JSON.stringify(this.read())}\n`); } catch { /* ended meanwhile */ }
    }

    /** Ends it: the screen goes dark when its input closes. */
    stop() {
        this.stopped = true;
        clearInterval(this.timer);
        clearTimeout(this.retry);
        this.process?.stdin.end();
    }
}

// Runs mcpi (Python, about 70 MB) only while its tools are used: started by the first call, stopped after a
// quiet time. An mcpi that already answers at the address (its own systemd service) is used and never stopped.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export class McpiProcess {
    constructor({ dir, url, idleMs = 30 * 60_000, startMs = 60_000, stopMs = 5000, pollMs = 250, spawnImpl = spawn, fetchImpl = fetch, log = console.log }) {
        Object.assign(this, { dir, url: new URL(url), idleMs, startMs, stopMs, pollMs, spawnImpl, fetchImpl, log });
        this.child = null;
        this.ready = false;        // the child answers
        this.starting = null;      // promise of the start under way
        this.stopping = null;      // promise of the stop under way
        this.active = 0;           // calls under way
        this.timer = null;
        this.busy = async () => false;   // work that goes on between calls (set by the upstream)
    }

    // Only a local mcpi with its Python modules can be started from here.
    static available(dir, url) {
        return ['127.0.0.1', 'localhost'].includes(new URL(url).hostname) && existsSync(join(dir, 'main.py')) && existsSync(join(dir, '.venv/bin/python'));
    }

    // 'up', 'down' (nothing listens) or 'slow' (something is there but does not answer yet)
    async health() {
        try {
            const response = await this.fetchImpl(new URL('/health', this.url), { signal: AbortSignal.timeout(2000) });
            await response.body?.cancel?.();
            return response.ok ? 'up' : 'slow';
        } catch (error) {
            return error?.cause?.code === 'ECONNREFUSED' ? 'down' : 'slow';
        }
    }

    async running() {
        if (this.stopping) return false;
        return this.ready || await this.health() === 'up';
    }

    // Runs `work` with mcpi up; the quiet time counts from the end of the last call.
    async use(work) {
        this.active++;
        clearTimeout(this.timer);
        try {
            await this.stopping;
            if (!this.ready) await (this.starting ??= this.#start().finally(() => { this.starting = null; }));
            return await work();
        } finally {
            this.active--;
            this.#arm();
        }
    }

    async #start() {
        const deadline = Date.now() + this.startMs;
        let state = await this.health();
        if (state === 'down') this.#spawn();
        while (state !== 'up') {
            if (Date.now() > deadline) { await this.stop(); throw new Error(`mcpi did not answer within ${this.startMs / 1000} s`); }
            await wait(this.pollMs);
            state = await this.health();
            if (state === 'down' && !this.child) throw new Error(`mcpi ended while starting (see ${join(this.dir, 'logs/mcpi.log')})`);
        }
        this.ready = !!this.child;
    }

    #spawn() {
        this.log('[MCPI] Starting');
        const child = this.spawnImpl(join(this.dir, '.venv/bin/python'), ['main.py', '--host', this.url.hostname, '--port', this.url.port || '80'], { cwd: this.dir, stdio: 'ignore' });
        this.child = child;
        const gone = why => {
            if (this.child !== child) return;
            this.child = null;
            this.ready = false;
            clearTimeout(this.timer);
            this.log(`[MCPI] Ended (${why})`);
        };
        child.once('exit', (code, signal) => gone(signal || code));
        child.once('error', error => gone(error.message));
    }

    #arm() {
        clearTimeout(this.timer);
        if (this.active || !this.ready) return;
        this.timer = setTimeout(() => this.#idle(), this.idleMs);
        this.timer.unref?.();
    }

    async #idle() {
        const busy = await this.busy().catch(() => false);
        if (this.active) return;               // a call came meanwhile: its end arms the timer
        if (busy) this.#arm(); else await this.stop();
    }

    stop() {
        const child = this.child;
        if (!child) return Promise.resolve();
        this.ready = false;
        clearTimeout(this.timer);
        return this.stopping ??= new Promise(resolve => {
            const force = setTimeout(() => child.kill('SIGKILL'), this.stopMs);
            const done = () => { clearTimeout(force); this.stopping = null; resolve(); };
            child.once('exit', done);
            child.once('error', done);
            child.kill('SIGTERM');
        });
    }
}

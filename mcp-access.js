/**
 * How an LLM reaches the MCP server: its addresses, a port of its own next to the page's, and the home Wi-Fi the Pi
 * joins while its access point stays on (wifi-ap/home-wifi.sh does that as root; see setup-wifi-permissions.sh).
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';

const AP_ADDRESS = '10.0.0.1';

/** [{ kind, address, url }], the one to use first: the cable when plugged in, else the home Wi-Fi; the Pi's own access point last. */
export function mcpAddresses(port, interfaces = networkInterfaces()) {
    const order = ['cable', 'home', 'other', 'zerotier', 'hotspot'];
    const found = [];
    for (const [name, addresses] of Object.entries(interfaces)) {
        for (const { address, family, internal } of addresses ?? []) {
            if (internal || family !== 'IPv4' || address.startsWith('169.254.')) continue;
            const kind = address === AP_ADDRESS ? 'hotspot' : /^zt/.test(name) ? 'zerotier' : /^wl/.test(name) ? 'home' : /^e/.test(name) ? 'cable' : 'other';
            found.push({ kind, address, url: `http://${address}:${port}/mcp` });
        }
    }
    return found.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** The MCP server on a port of its own; the page's port serves /mcp as well, whatever is chosen here. */
export class McpAccess {
    // fixedToken: from the environment (MIDIROUTER_MCP_TOKEN); the page cannot change that one.
    constructor({ path, pagePort, handle, fixedToken = null }) {
        Object.assign(this, { path, pagePort, handle, fixedToken: fixedToken || null, ownToken: null, wanted: null, port: null, error: null, server: null, queue: Promise.resolve() });
        try {
            const { port, token } = JSON.parse(readFileSync(path, 'utf8'));
            if (this._valid(port)) this.wanted = port;
            if (typeof token === 'string' && token) this.ownToken = token;
        } catch { /* none chosen yet */ }
    }

    /** What a client has to send as "Authorization: Bearer <token>", or null when none is needed. */
    get token() { return this.fixedToken ?? this.ownToken; }

    allows(authorization) {
        if (!this.token) return true;
        const given = Buffer.from(String(authorization ?? ''));
        const right = Buffer.from(`Bearer ${this.token}`);
        return given.length === right.length && timingSafeEqual(given, right);
    }

    /** on: a new token, which replaces the one before; off: none is needed. */
    setToken(on) {
        if (this.fixedToken) return;
        const before = this.ownToken;
        this.ownToken = on ? randomBytes(24).toString('base64url') : null;
        try { this._save(); } catch (error) { this.ownToken = before; this.error = `The token was not changed: ${error.message}`; }
    }

    _save() {
        writeFileSync(`${this.path}.tmp`, JSON.stringify({ ...(this.wanted ? { port: this.wanted } : {}), ...(this.ownToken ? { token: this.ownToken } : {}) }), { mode: 0o600 });
        renameSync(`${this.path}.tmp`, this.path);
    }

    _valid(port) { return Number.isInteger(port) && port >= 1024 && port <= 65535; }

    start() { return this.wanted && this.wanted !== this.pagePort ? this._inTurn(() => this._open(this.wanted)) : this.queue; }

    /** Resolves when it is done; `error` says why the port stayed as it was. */
    setPort(port) {
        return this._inTurn(async () => {
            if (!this._valid(port)) { this.error = 'The port must be a number from 1024 to 65535'; return; }
            if (port === (this.port ?? this.pagePort)) { this.error = null; return; }
            if (port === this.pagePort) { this._close(); this.error = null; }
            else if (!await this._open(port)) return;
            this.wanted = port;
            try { this._save(); } catch (error) { this.error = `The port works now but is not kept: ${error.message}`; }
        });
    }

    stop() { this._close(); }

    _inTurn(work) { return this.queue = this.queue.then(work).catch(error => { this.error = error.message; }); }

    _close() {
        this.server?.close();
        this.server?.closeAllConnections();
        this.server = null;
        this.port = null;
    }

    // The old port is closed only once the new one is open.
    _open(port) {
        return new Promise(resolve => {
            const server = createServer((req, res) => {
                if (req.url.split('?')[0] === '/mcp') { this.handle(req, res); return; }
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('The MCP server is at /mcp');
            });
            server.once('error', error => {
                this.error = error.code === 'EADDRINUSE' ? `Port ${port} is used by another program` : `Port ${port}: ${error.message}`;
                console.warn(`[MCP] ${this.error}`);
                resolve(false);
            });
            server.listen(port, '0.0.0.0', () => {
                this._close();
                Object.assign(this, { server, port, error: null });
                console.log(`[MCP] Also on port ${port}`);
                resolve(true);
            });
        });
    }
}

export const WIFI_HELPER = '/usr/local/lib/midirouter/home-wifi.sh';   // the copy that belongs to root

const AP_NAME = 'midirouter';   // as in wifi-ap/etc/hostapd.conf

export class HomeWifi {
    constructor({ run = spawn, helper = WIFI_HELPER, stateFile = '/run/midirouter-home-state', trialFile = '/run/midirouter-home-trial.conf',
        keptFile = '/etc/midirouter/home-wifi.conf', nameFile = '/etc/midirouter/ap-name', source = join(import.meta.dirname, 'wifi-ap') } = {}) {
        Object.assign(this, { spawn: run, helper, stateFile, trialFile, keptFile, nameFile, source, busy: false, given: '' });
    }

    /** Whether root's copy is there and is the one of this version. */
    ready() {
        try {
            return ['home-wifi.sh', 'home-lib.sh'].every(name => readFileSync(join(dirname(this.helper), name)).equals(readFileSync(join(this.source, name))));
        } catch { return false; }
    }

    /** The name of the Pi's own Wi-Fi. */
    apName() {
        let hex = '';
        try { hex = readFileSync(this.nameFile, 'utf8').trim(); } catch { /* the usual one */ }
        return /^([0-9a-f]{2}){1,32}$/.test(hex) ? Buffer.from(hex, 'hex').toString('utf8') : AP_NAME;
    }

    /** { ready, mode: off | trial | kept, state: looking | joined | failed | null, ap: whether the access point is wanted too, ssid, channel, message, apName }; ready: the page may change it. */
    status() {
        const values = {};
        try {
            for (const line of readFileSync(this.stateFile, 'utf8').split('\n')) {
                const at = line.indexOf('=');
                if (at > 0) values[line.slice(0, at)] = line.slice(at + 1);
            }
        } catch { /* nothing set, or not a Pi */ }
        const mode = existsSync(this.trialFile) ? 'trial' : existsSync(this.keptFile) ? 'kept' : 'off';
        return {
            ready: this.ready(), mode, state: mode === 'off' ? null : values.state ?? 'looking', ap: values.ap !== 'off',
            ssid: mode === 'off' ? '' : Buffer.from(values.ssid ?? '', 'hex').toString('utf8') || this.given, channel: Number(values.channel) || null, message: values.message ?? '', apName: this.apName(),
        };
    }

    /** action: set ({ ssid, password, ap }), keep, off, ap-off, ap-on, retry or name ({ ssid }, empty for the usual one). The password goes through stdin: a command line can be read by others. */
    run(action, { ssid, password, ap = true } = {}) {
        return new Promise((resolve, reject) => {
            if (!['set', 'keep', 'off', 'ap-off', 'ap-on', 'retry', 'name'].includes(action)) throw new Error('Unknown action');
            if (!this.ready()) throw new Error('Not set up on the Pi yet');
            if (this.busy) throw new Error('Still working on the last change');
            if (action === 'set') {
                if (typeof ssid !== 'string' || typeof password !== 'string' || /[\0\r\n]/.test(ssid + password)) throw new Error('Give the name and the password');
                const length = Buffer.byteLength(ssid);
                if (length < 1 || length > 32) throw new Error('The name must have 1 to 32 characters');
                if (!/^[\x20-\x7e]{8,63}$/.test(password)) throw new Error('The password must have 8 to 63 letters, digits or signs');
            }
            if (action === 'name' && (typeof ssid !== 'string' || /[\x00-\x1f\x7f]/.test(ssid) || ssid !== ssid.trim() || Buffer.byteLength(ssid) > 32)) {
                throw new Error('The name must have at most 32 characters (16 when they are not Latin) and no space at its ends');
            }
            this.busy = true;
            if (action === 'set') this.given = ssid;   // shown until the scripts tell
            const proc = this.spawn('sudo', ['-n', this.helper, action], { stdio: ['pipe', 'ignore', 'pipe'], timeout: 20000 });
            let errors = '';
            const done = error => { this.busy = false; if (error) reject(error); else resolve(); };
            proc.stderr.on('data', data => { errors = (errors + data).slice(-400); });
            proc.on('error', done);
            proc.on('close', code => done(code === 0 ? null : new Error(errors.trim().split('\n').pop() || 'The change failed')));
            proc.stdin.on('error', () => {});
            proc.stdin.end(action === 'set' ? `${ssid}\n${password}\n${ap === false ? 'n' : 'y'}\n` : action === 'name' ? `${ssid}\n` : '');
        });
    }
}

// ---------------------------------------------------------------------------
// `bluetooth-midi.js` — Find, pair and connect Bluetooth MIDI instruments.
//
// BlueZ, the system's Bluetooth service, does the MIDI itself: a connected
// instrument becomes an ordinary ALSA port named "<name> Bluetooth", which the
// router's hot-plug picks up like a USB one. This file only asks BlueZ to
// search, pair, connect and forget, through `busctl`.
// ---------------------------------------------------------------------------
import { execFile, spawn } from 'node:child_process';
import { deviceOfPort } from './frontend/js/synth-catalog.js';

/** The service every Bluetooth MIDI instrument offers. */
export const MIDI_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
const SCAN_SECONDS = 30;
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';

const clientName = port => String(port ?? '').split(':')[0].trim().toLowerCase();

/** ALSA port names as RtMidi gives them: "SEQTRAK:SEQTRAK Bluetooth 128:0". */
export const isBluetoothPort = name => / bluetooth(\s+\d+:\d+)?$/i.test(String(name ?? '').trim());

/** The same instrument: one device configuration fits both, or one name holds the other. */
function sameInstrument(a, b) {
    const known = deviceOfPort(a);
    if (known && known === deviceOfPort(b)) return true;
    const [x, y] = [clientName(a), clientName(b)];
    return Boolean(x && y) && (x.includes(y) || y.includes(x));
}

/**
 * Leaves out the Bluetooth port of an instrument that is also connected by cable. As two ports it would
 * be two instruments to the router, which would send each what the other plays: doubled and looping notes.
 */
export function withoutCableTwins(ports) {
    const cabled = ports.filter(port => !isBluetoothPort(port.name));
    return ports.filter(port => !isBluetoothPort(port.name) || !cabled.some(other => sameInstrument(port.name, other.name)));
}

/** busctl writes bytes outside plain ASCII as \303\251, and quotes as \". */
function unquote(token) {
    const plain = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v' };
    const bytes = token.slice(1, -1).replace(/[^\x00-\x7f]+/g, text => Buffer.from(text).toString('latin1'))
        .replace(/\\([0-7]{3}|x[0-9a-f]{2}|.)/gis, (_, code) => (/^[0-7]{3}$/.test(code) ? String.fromCharCode(parseInt(code, 8))
            : /^x../.test(code) ? String.fromCharCode(parseInt(code.slice(1), 16)) : plain[code] ?? code));
    return Buffer.from(bytes, 'latin1').toString();
}

/**
 * An answer of `busctl call`: its type, then its values in that order (`a{sv} 1 "Paired" b true`).
 * busctl's own JSON cannot be used: it fails on the manufacturer data of nearly every device in the air.
 */
export function parseBusctl(text) {
    const tokens = text.match(/"(?:[^"\\]|\\.)*"|[^\s"]+/gs) ?? [];
    let at = 0;
    const take = () => { if (at >= tokens.length) throw new Error('unexpected end of the answer'); return tokens[at++]; };
    // Length of the one complete type that starts at `i`.
    const typeEnd = (type, i) => {
        if (type[i] === 'a') return typeEnd(type, i + 1);
        if (type[i] !== '{' && type[i] !== '(') return i + 1;
        let depth = 0;
        do { if ('{('.includes(type[i])) depth++; else if ('})'.includes(type[i])) depth--; i++; } while (depth && i < type.length);
        return i;
    };
    const read = type => {
        if (type === 'v') return read(take());
        if (type[0] === '(') {
            const fields = [];
            for (let i = 1; i < type.length - 1;) { const end = typeEnd(type, i); fields.push(read(type.slice(i, end))); i = end; }
            return fields;
        }
        if (type[0] === 'a') {
            const count = Number(take());
            if (type[1] !== '{') return Array.from({ length: count }, () => read(type.slice(1)));
            return Object.fromEntries(Array.from({ length: count }, () => [read(type[2]), read(type.slice(3, -1))]));
        }
        const token = take();
        if ('sog'.includes(type)) return unquote(token);
        return type === 'b' ? token === 'true' : Number(token);
    };
    return read(take());
}

function busctl(args, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        execFile('busctl', [`--timeout=${Math.ceil(timeoutMs / 1000)}`, ...args], { timeout: timeoutMs + 2000, maxBuffer: 4 << 20 },
            (error, stdout, stderr) => (error ? reject(new Error(String(stderr || error.message).trim())) : resolve(stdout)));
    });
}

// Holds the search for as long as it runs: BlueZ ends a search when the program that asked for it leaves.
const startSearch = seconds => spawn('bluetoothctl', ['--timeout', String(seconds), 'scan', 'le'], { stdio: 'ignore' });

const ERRORS = [
    [/Authentication ?(Canceled|Failed|Rejected|Timeout)/i, 'The instrument refused the pairing. Start pairing on it again, then press Connect.'],
    [/UnknownObject|does ?n.t exist|does not exist/i, 'The instrument is out of sight. Search again.'],
    [/timed? ?out|abort|ConnectionAttemptFailed|le-connection|NotAvailable/i, 'The instrument did not answer. Check that it is in pairing mode, near, and not connected to a phone.'],
];
const explain = error => ERRORS.find(([pattern]) => pattern.test(error.message))?.[1] ?? `Bluetooth: ${error.message}`;

export class BluetoothMidi {
    constructor({ call = busctl, search = startSearch, changed = () => {} } = {}) {
        Object.assign(this, { call, search, changed });
        this.scan = null;     // the running search
        this.busy = null;     // address of the instrument being connected, disconnected or forgotten
        this.error = null;    // what went wrong last, for the page
    }

    async _objects() {
        const objects = parseBusctl(await this.call(['call', 'org.bluez', '/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects']));
        let adapter = null;
        const devices = [];
        for (const [path, interfaces] of Object.entries(objects)) {
            if (interfaces[ADAPTER]) adapter ??= { path, ...interfaces[ADAPTER] };
            if (interfaces[DEVICE]) devices.push({ path, ...interfaces[DEVICE] });
        }
        return { adapter, devices };
    }

    /** What the page shows. `ports`: names of the MIDI ports the router uses now. */
    async status(ports = []) {
        const base = { scanning: Boolean(this.scan), busy: this.busy, error: this.error };
        let found;
        try { found = await this._objects(); } catch { return { ...base, available: false, devices: [] }; }
        if (!found.adapter) return { ...base, available: false, devices: [] };
        const used = ports.filter(isBluetoothPort);
        const isMidi = d => (d.UUIDs ?? []).some(id => id.toLowerCase() === MIDI_SERVICE);
        // An instrument may name its services only once it is connected: the page also gives the others that have a name.
        const devices = found.devices
            .filter(d => isMidi(d) || (d.Name && !d.Paired && !d.Trusted && !d.Connected))
            .map(d => {
                const name = d.Alias || d.Name || d.Address;
                const connected = d.Connected === true;
                return {
                    id: d.Address, name, midi: isMidi(d), known: d.Paired === true || d.Trusted === true, connected,
                    inUse: connected && used.some(port => clientName(port) === name.trim().toLowerCase()),
                    cable: connected && ports.some(port => !isBluetoothPort(port) && sameInstrument(name, port)),
                };
            })
            .sort((a, b) => Number(b.known) - Number(a.known) || a.name.localeCompare(b.name));
        return { ...base, available: true, blocked: found.adapter.PowerState === 'off-blocked', devices };
    }

    /** Search for instruments for half a minute. */
    async startScan() {
        if (this.scan || this.busy) return;
        this.error = null;
        try {
            const { adapter } = await this._objects();
            if (!adapter) throw new Error('no Bluetooth on this computer');
            if (adapter.PowerState === 'off-blocked') return;   // the page says how to unblock it
            if (!adapter.Powered) await this.call(['set-property', 'org.bluez', adapter.path, ADAPTER, 'Powered', 'b', 'true']);
            if (this.scan || this.busy) return;
            const scan = this.scan = this.search(SCAN_SECONDS);
            const ended = error => {
                if (error) this.error = explain(error);
                if (this.scan === scan) this.scan = null;
                this.changed();
            };
            scan.once('error', ended);
            scan.once('exit', () => ended());
        } catch (error) {
            this.error = explain(error);
        } finally {
            this.changed();
        }
    }

    stopScan() {
        const scan = this.scan;
        this.scan = null;
        scan?.kill();
    }

    // One action on one instrument at a time.
    async _act(id, action) {
        if (this.busy) return;
        this.busy = id;
        this.error = null;
        this.changed();
        try {
            const { adapter, devices } = await this._objects();
            const device = devices.find(d => d.Address === id);
            if (!adapter || !device) throw new Error('UnknownObject');
            await action(device, adapter);
        } catch (error) {
            console.warn(`[BLUETOOTH] ${error.message}`);
            this.error = explain(error);
        } finally {
            this.busy = null;
            this.changed();
        }
    }

    /** Connects an instrument and remembers it (`Trusted`). */
    connect(id) {
        return this._act(id, async device => {
            this.stopScan();
            const ask = (method, timeoutMs) => this.call(['call', 'org.bluez', device.path, DEVICE, method], timeoutMs);
            // Connected first, not paired: some instruments refuse pairing altogether, and one that needs it is
            // paired by BlueZ when it asks. Pairing is the second try.
            try { await ask('Connect', 30000); } catch (error) {
                if (device.Paired || /UnknownObject|does ?n.t exist/i.test(error.message)) throw error;
                await ask('Pair', 30000);
                await ask('Connect', 30000);
            }
            await this.call(['set-property', 'org.bluez', device.path, DEVICE, 'Trusted', 'b', 'true']);
        });
    }

    disconnect(id) {
        return this._act(id, device => this.call(['call', 'org.bluez', device.path, DEVICE, 'Disconnect']));
    }

    forget(id) {
        return this._act(id, (device, adapter) => this.call(['call', 'org.bluez', adapter.path, ADAPTER, 'RemoveDevice', 'o', device.path]));
    }
}

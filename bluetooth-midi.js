// ---------------------------------------------------------------------------
// `bluetooth-midi.js` — Find, connect and remember Bluetooth MIDI instruments.
//
// BlueZ, the system's Bluetooth service, only searches (asked through `busctl`).
// The connection and the MIDI are our own program's, bluetooth/ble-midi.c, one
// for each instrument: BlueZ's MIDI sends notes to the wrong channel and stalls
// (see there). A connected instrument is an ordinary ALSA port named
// "<name> Bluetooth", which the router's hot-plug picks up like a USB one.
// ---------------------------------------------------------------------------
import { execFile, spawn } from 'node:child_process';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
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

const SOURCE = join(import.meta.dirname, 'bluetooth', 'ble-midi.c');
const PROGRAM = join(import.meta.dirname, 'bluetooth', 'ble-midi');
const KNOWN_FILE = join(import.meta.dirname, 'bluetooth-devices.json');
const CONNECT_SECONDS = 40;

const changedAt = path => { try { return statSync(path).mtimeMs; } catch { return 0; } };
let building = null;
/** Builds ble-midi when it is missing or older than its source. */
function build() {
    if (changedAt(PROGRAM) > changedAt(SOURCE)) return Promise.resolve();
    return building ??= new Promise((resolve, reject) => {
        const fresh = `${PROGRAM}.new`;
        execFile('cc', ['-O2', '-o', fresh, SOURCE, '-lasound'], { timeout: 120000 }, (error, _, stderr) => {
            building = null;
            if (error) return reject(new Error(`ble-midi could not be built: ${String(stderr || error.message).trim().split('\n')[0]}`));
            try { renameSync(fresh, PROGRAM); resolve(); } catch (problem) { reject(problem); }
        });
    });
}

// The program that holds the connection to one instrument; it writes its state as lines.
async function openLink({ id, type, name }) {
    await build();
    return spawn(PROGRAM, [id, type, name], { stdio: ['ignore', 'pipe', 'inherit'] });
}

/** The instruments connected before: [{ id, type, name, on }]; `on` is false after Disconnect. */
class KnownFile {
    constructor(path = KNOWN_FILE) { this.path = path; }
    read() { try { return JSON.parse(readFileSync(this.path, 'utf8')); } catch { return []; } }
    write(list) { writeFileSync(this.path, JSON.stringify(list, null, 2)); }
}

const ERRORS = [
    [/pairing failed|refused the connection/i, 'The instrument refused the connection. Start Bluetooth pairing on it again, then press Connect.'],
    [/UnknownObject|does ?n.t exist|does not exist/i, 'The instrument is out of sight. Search again.'],
    [/offers no MIDI|does not send MIDI/i, 'This device has no Bluetooth MIDI.'],
    [/timed? ?out|abort|no answer|refused|reset|host is down|unreachable/i, 'The instrument did not answer. Start Bluetooth pairing on it, and check that it is near and not connected to a phone.'],
];
const explain = error => ERRORS.find(([pattern]) => pattern.test(error.message))?.[1] ?? `Bluetooth: ${error.message}`;

export class BluetoothMidi {
    constructor({ call = busctl, search = startSearch, open = openLink, known = new KnownFile(), changed = () => {}, connectMs = CONNECT_SECONDS * 1000 } = {}) {
        Object.assign(this, { call, search, open, store: known, changed, connectMs });
        this.known = known.read();
        this.links = new Map();   // address -> { program, connected, stopped, waiting: [callback] }
        this.scan = null;         // the running search
        this.busy = null;         // address of the instrument being connected, disconnected or forgotten
        this.error = null;        // what went wrong last, for the page
    }

    /** Looks for the instruments that were connected before, for as long as the router runs. */
    start() {
        for (const device of this.known) if (device.on) this._link(device);
    }

    _save() {
        try { this.store.write(this.known); } catch (error) { console.error(`[BLUETOOTH] ${error.message}`); }
    }

    // Starts the program for an instrument; started again when it ends by itself.
    _link(device) {
        const link = { program: null, connected: false, stopped: false, waiting: new Set() };
        this.links.set(device.id, link);
        const tell = problem => { for (const callback of [...link.waiting]) callback(problem); };
        const onLine = line => {
            const [state, ...rest] = line.split(' ');
            if (state === 'connecting') return;
            const was = link.connected;
            link.connected = state === 'connected' || (state === 'error' && was);
            if (state === 'connected') tell(null);
            if (state === 'error') tell(new Error(rest.join(' ')));
            if (was !== link.connected || was) console.log(`[BLUETOOTH] ${device.name}: ${line}`);
            if (was !== link.connected) this.changed();
        };
        const run = async () => {
            if (link.stopped) return;
            let ended = false;
            const again = problem => {
                if (ended) return;
                ended = true;
                const was = link.connected;
                link.connected = false;
                if (problem) tell(problem);
                if (was) this.changed();
                if (!link.stopped) link.timer = setTimeout(run, 5000).unref();
            };
            try {
                const program = await this.open(device);
                link.program = program;
                if (link.stopped) program.kill();
                createInterface({ input: program.stdout }).on('line', onLine);
                program.once('error', again);
                program.once('exit', () => again(new Error('the connection program ended')));
            } catch (error) { again(error); }
        };
        run();
        return link;
    }

    _unlink(id) {
        const link = this.links.get(id);
        if (!link) return;
        link.stopped = true;
        clearTimeout(link.timer);
        this.links.delete(id);
        link.program?.kill();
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
        const describe = (id, name, midi, known) => {
            const connected = this.links.get(id)?.connected === true;
            return {
                id, name, midi, known, connected,
                looking: this.links.has(id) && !connected,
                inUse: connected && used.some(port => clientName(port) === name.trim().toLowerCase()),
                cable: connected && ports.some(port => !isBluetoothPort(port) && sameInstrument(name, port)),
            };
        };
        const isMidi = d => (d.UUIDs ?? []).some(id => id.toLowerCase() === MIDI_SERVICE);
        // An instrument may name its services only once it is connected: the page also gives the others that have a name.
        const others = found.devices.filter(d => !this.known.some(k => k.id === d.Address) && (isMidi(d) || (d.Name && !d.Paired && !d.Connected)));
        const devices = [...this.known.map(k => describe(k.id, k.name, true, true)),
            ...others.map(d => describe(d.Address, d.Alias || d.Name || d.Address, isMidi(d), false))]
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
            await action();
        } catch (error) {
            console.warn(`[BLUETOOTH] ${error.message}`);
            this.error = explain(error);
        } finally {
            this.busy = null;
            this.changed();
        }
    }

    // BlueZ must not hold the instrument: it takes one connection, and BlueZ would open its own MIDI port on it.
    async _takeFromBlueZ(id) {
        const { adapter, devices } = await this._objects();
        const device = devices.find(d => d.Address === id);
        if (adapter && device) await this.call(['call', 'org.bluez', adapter.path, ADAPTER, 'RemoveDevice', 'o', device.path]);
        return device;
    }

    /** Connects an instrument and remembers it: the router then connects it by itself whenever it is there. */
    connect(id) {
        return this._act(id, async () => {
            this.stopScan();
            const known = this.known.find(k => k.id === id);
            const seen = await this._takeFromBlueZ(id);
            if (!known && !seen) throw new Error('UnknownObject');
            const device = known ?? { id, type: seen.AddressType === 'random' ? 'random' : 'public', name: seen.Alias || seen.Name || id };
            if (this.links.get(id)?.connected) return;
            const link = this.links.get(id) ?? this._link(device);
            let answer, timer;
            try {
                await new Promise((resolve, reject) => {
                    answer = problem => (problem ? reject(problem) : resolve());
                    link.waiting.add(answer);
                    timer = setTimeout(() => reject(new Error('timed out')), this.connectMs);
                });
            } catch (error) {
                if (!known) this._unlink(id);
                throw error;
            } finally {
                clearTimeout(timer);
                link.waiting.delete(answer);
                if (known) known.on = true;
                else if (link.connected) this.known.push({ ...device, on: true });
                this._save();
            }
        });
    }

    disconnect(id) {
        return this._act(id, async () => {
            this._unlink(id);
            const known = this.known.find(k => k.id === id);
            if (known) { known.on = false; this._save(); }
        });
    }

    forget(id) {
        return this._act(id, async () => {
            this._unlink(id);
            this.known = this.known.filter(k => k.id !== id);
            this._save();
            await this._takeFromBlueZ(id);
        });
    }
}

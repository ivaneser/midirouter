// ---------------------------------------------------------------------------
// `echo-filter.js` — Drop messages a device merely sends back.
//
// Some devices (Yamaha SEQTRAK) return everything they receive over USB. Routed
// on like a performance, such an echo reaches every other synth, is recorded
// into clips and, sent to the device again, loops thousands of times a second.
//
// Every message sent to a port is remembered for a moment; the same message
// coming in from that port is its echo, and is dropped once. Only ports that
// have proved to echo are filtered, so a note played on an ordinary synth while
// a clip sends it the same note is never lost.
//
// Pure logic (no ports, no timers): the caller passes the time in ms.
// ---------------------------------------------------------------------------

/** An echo comes back within this time, with room for a busy event loop. */
const WINDOW_MS = 500;
/** Echoes minus unanswered messages needed to call a port an echoing one. */
const ECHOES_TO_LEARN = 4;
const MIN_SCORE = -8;

/** Clock and active sensing: constant streams, handled by the clock code. */
const isStream = (status) => status === 0xf8 || status === 0xfe;

/** Same message = same key. A note-off may come back in its other form (note-on, velocity 0). */
function messageKey(bytes) {
    const type = bytes[0] & 0xf0;
    if (type === 0x80 || (type === 0x90 && !bytes[2])) return `off ${bytes[0] & 0x0f} ${bytes[1]}`;
    return Array.prototype.join.call(bytes, ' ');
}

export class EchoFilter {
    constructor() {
        this._ports = new Map();   // port name -> { sent: [{key, at, counts}], score, echoes }
    }

    _port(name) {
        let port = this._ports.get(name);
        if (!port) this._ports.set(name, port = { sent: [], score: 0, echoes: false });
        return port;
    }

    /** Forget messages too old to be echoed; each one counts against the port echoing at all. */
    _expire(port, now) {
        let old = 0;
        while (old < port.sent.length && now - port.sent[old].at > WINDOW_MS) {
            if (port.sent[old].counts) port.score = Math.max(MIN_SCORE, port.score - 1);
            old++;
        }
        if (old) port.sent.splice(0, old);
    }

    /** Remember a message sent to a port. */
    sent(name, bytes, now) {
        if (isStream(bytes[0])) return;
        const port = this._port(name);
        this._expire(port, now);
        // Start/stop are too alike to tell an echo from a device's own transport, so they teach nothing.
        port.sent.push({ key: messageKey(bytes), at: now, counts: bytes[0] < 0xf8 });
    }

    /** Whether a message received from a port is the echo of one sent to it (and should be dropped). */
    isEcho(name, bytes, now) {
        if (isStream(bytes[0])) return false;
        const port = this._ports.get(name);
        if (!port) return false;
        this._expire(port, now);
        const key = messageKey(bytes);
        const index = port.sent.findIndex((message) => message.key === key);
        if (index === -1) return false;
        const [message] = port.sent.splice(index, 1);
        if (message.counts && ++port.score >= ECHOES_TO_LEARN) port.echoes = true;
        return port.echoes;
    }

    /** Whether the port has proved to send back what it receives. */
    echoes(name) {
        return !!this._ports.get(name)?.echoes;
    }

    /** The port is gone: another device may come back under its name. */
    forget(name) {
        this._ports.delete(name);
    }
}

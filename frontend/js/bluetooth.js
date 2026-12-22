/* === Bluetooth MIDI: search, connect and forget (in the Devices section) === */

const POLL_MS = 2000;
const OPEN_KEY = 'bluetooth-open';

/** What the block says about the search, in one line. */
export function bluetoothHint(status) {
    if (status.scanning) return 'Searching… Start Bluetooth pairing on the instrument now, and close its phone app: it talks to one device at a time.';
    if (!status.devices.some(device => device.midi)) return 'No Bluetooth instruments yet. Press Find, then start Bluetooth pairing on the instrument.';
    return 'A known instrument connects by itself; if it stays hidden, start Bluetooth pairing on it. Bluetooth carries MIDI only: its sound still needs a cable.';
}

export function deviceState(device, busy) {
    if (busy === device.id) return 'Working…';
    if (device.looking && device.known) return 'Looking for it…';
    if (!device.connected) return device.known ? 'Known, not connected' : 'Found';
    if (device.cable) return 'Connected, waiting: the cable is used while it is plugged in';
    return device.inUse ? 'Connected' : 'Connected, opening its MIDI port…';
}

/** `send(message)` sends to the router. Returns { show(status) } for its `bluetooth` messages. */
export function setupBluetooth({ send, doc = document }) {
    const box = doc.getElementById('bluetooth');
    const find = doc.getElementById('bluetooth-find');
    const hint = doc.getElementById('bluetooth-hint');
    const list = doc.getElementById('bluetooth-list');
    const connected = doc.getElementById('bluetooth-connected');
    const section = box.parentElement.closest('details');
    const ask = () => { if (section.open && !doc.hidden) send({ type: 'bluetooth-get' }); };
    // Folded or not is kept in this browser.
    try { box.open = localStorage.getItem(OPEN_KEY) === '1'; } catch { /* private browsing */ }
    box.addEventListener('toggle', () => { try { localStorage.setItem(OPEN_KEY, box.open ? '1' : '0'); } catch { /* private browsing */ } });
    section.addEventListener('toggle', ask);
    setInterval(ask, POLL_MS);
    find.addEventListener('click', event => {
        event.preventDefault();   // in the title a click would also fold the block
        box.open = true;
        send({ type: 'bluetooth-scan' });
    });

    let shown = '';
    function show(status) {
        const text = JSON.stringify(status);
        if (text === shown) return;   // nothing new: a button keeps its focus
        shown = text;
        box.hidden = !status.available;
        if (box.hidden) return;
        find.disabled = status.scanning || Boolean(status.busy) || status.blocked;
        find.textContent = status.scanning ? 'Searching…' : 'Find';
        connected.textContent = status.devices.filter(device => device.connected).map(device => `● ${device.name}`).join(', ');
        const code = Object.assign(doc.createElement('code'), { textContent: 'sudo rfkill unblock bluetooth' });
        hint.classList.toggle('error', Boolean(status.blocked || status.error));
        if (status.blocked) hint.replaceChildren('Bluetooth is switched off on the Pi. Run this there once: ', code);
        else hint.replaceChildren(status.error || bluetoothHint(status));
        const rowOf = device => {
            const row = Object.assign(doc.createElement('div'), { className: 'bluetooth-device' });
            const name = Object.assign(doc.createElement('strong'), { textContent: device.name });
            const state = Object.assign(doc.createElement('span'), { className: 'bluetooth-state', textContent: deviceState(device, status.busy) });
            const button = (label, type, title) => {
                const el = Object.assign(doc.createElement('button'), { type: 'button', className: 'device-config-button', textContent: label, title, disabled: Boolean(status.busy) || status.blocked });
                el.setAttribute('aria-label', `${label} ${device.name}`);
                el.addEventListener('click', () => send({ type, id: device.id }));
                return el;
            };
            row.append(name, state, device.connected || (device.looking && device.known)
                ? button('Disconnect', 'bluetooth-disconnect', 'Disconnect until you connect it again')
                : button('Connect', 'bluetooth-connect', 'Connect it now'));
            if (device.known) row.append(button('Forget', 'bluetooth-forget', 'Forget this instrument'));
            return row;
        };
        const others = status.devices.filter(device => !device.midi);
        const more = Object.assign(doc.createElement('details'), { className: 'devices-absent', open: list.querySelector('details')?.open ?? false });
        more.append(Object.assign(doc.createElement('summary'), { textContent: `Not announced as MIDI (${others.length})` }), ...others.map(rowOf));
        list.replaceChildren(...status.devices.filter(device => device.midi).map(rowOf), ...(others.length ? [more] : []));
    }
    return { show };
}

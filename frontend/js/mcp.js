/* === MCP: the addresses for an LLM, the port, and the Pi's home Wi-Fi === */

const POLL_MS = 3000;
const KINDS = { home: 'over the home Wi-Fi', cable: 'over the cable', zerotier: 'over ZeroTier, from anywhere', other: 'another network', hotspot: "only on the Pi's own Wi-Fi" };

/** The line about the home Wi-Fi: { text, error }. */
export function wifiText({ ready, mode, state, ssid, channel, message, ap = true }) {
    const name = ssid ? `“${ssid}”` : 'the home Wi-Fi';
    if (mode === 'off') return { text: ready ? "Not connected. Next to the Pi's own Wi-Fi it needs 5 GHz, channel 36, 40, 44 or 48; without it any channel does." : 'Not connected.', error: false };
    if (state === 'failed') return { text: `Not connected to ${name}: ${message}.${ap ? '' : " The Pi's own Wi-Fi is on instead."}${mode === 'trial' ? ' Within 5 minutes the Pi goes back to what was set before.' : ''}`, error: true };
    if (state !== 'joined') return { text: `Connecting to ${name}… The Pi's own Wi-Fi ${ap ? 'restarts meanwhile' : 'goes off'}.`, error: false };
    return { text: `Connected to ${name}, channel ${channel}.${ap ? '' : " The Pi's own Wi-Fi is off."}${mode === 'trial' ? ' On trial: press Keep within 5 minutes, or the Pi goes back by itself.' : ''}`, error: false };
}

/** What the page shows for the token without revealing it. */
export const tokenText = (token, revealed) => (!token ? 'None: anyone on the network can use it' : revealed ? token : '••••••••••••');

/** `send(message)` sends to the router. Returns { show(status), result(answer) } for its messages,
 *  connected() and disconnected(). `restarting()` is called when the Pi's Wi-Fi is about to restart. */
export function setupMcp({ send, restarting = () => {}, doc = document }) {
    const el = id => doc.getElementById(id);
    const section = el('mcp-addresses').closest('.mcp-details');
    const port = el('mcp-port');
    const name = el('mcp-wifi-name');
    const password = el('mcp-wifi-password');
    const ask = () => { if (section.open && !doc.hidden) send({ type: 'mcp-get' }); };
    section.addEventListener('toggle', ask);
    setInterval(ask, POLL_MS);
    el('mcp-port-form').addEventListener('submit', event => {
        event.preventDefault();
        send({ type: 'mcp-port', port: Number(port.value) });
        port.blur();
    });
    el('mcp-wifi-form').addEventListener('submit', event => {
        event.preventDefault();
        problem = '';
        send({ type: 'mcp-wifi', action: 'set', ssid: name.value, password: password.value, ap: el('mcp-wifi-both').checked });
        password.value = '';
    });
    let changing = false;   // the form for another network is open while one is set
    el('mcp-wifi-change').addEventListener('click', () => {
        changing = !changing;
        problem = '';
        el('mcp-wifi-both').checked = last.wifi.ap;
        password.value = '';
        show(last);
        if (changing) name.focus();
    });
    const apName = el('mcp-ap-name');
    let editing = false;   // typed, not sent yet: the status must not write over it
    apName.addEventListener('input', () => { editing = true; });
    el('mcp-ap-form').addEventListener('submit', event => {
        event.preventDefault();
        const ssid = apName.value.trim();
        const now = last.wifi.apName;
        if ((ssid || 'midirouter') !== now) {
            if (!confirm(`Rename the Pi's own Wi-Fi from “${now}” to “${ssid || 'midirouter'}”?\n\nIt restarts. Devices on it have to join the new name; the password stays the same.`)) return;
            problem = '';
            send({ type: 'mcp-wifi', action: 'name', ssid });
        }
        editing = false;
        apName.blur();
    });
    el('mcp-wifi-keep').addEventListener('click', () => send({ type: 'mcp-wifi', action: 'keep' }));
    el('mcp-wifi-retry').addEventListener('click', () => send({ type: 'mcp-wifi', action: 'retry' }));
    el('mcp-wifi-ap').addEventListener('click', () => {
        if (!last.wifi.ap) { send({ type: 'mcp-wifi', action: 'ap-on' }); return; }
        const address = last.addresses.find(({ kind }) => kind === 'home');
        const page = address ? `http://${new URL(address.url).hostname}:${last.pagePort}` : 'http://midirouter.local:3000';
        if (confirm(`Turn off the Pi's own Wi-Fi?\n\nJoin the home Wi-Fi with this device, open ${page} and press Keep there within 5 minutes. Otherwise the Pi's own Wi-Fi comes back.`)) send({ type: 'mcp-wifi', action: 'ap-off' });
    });
    el('mcp-wifi-off').addEventListener('click', () => {
        if (confirm("Forget the home Wi-Fi? The Pi's own Wi-Fi restarts, and the Pi leaves the home network.")) send({ type: 'mcp-wifi', action: 'off' });
    });

    let revealed = false;
    let token = null;
    const showToken = () => { el('mcp-token').textContent = tokenText(token, revealed); el('mcp-token-show').textContent = revealed ? 'Hide' : 'Show'; };
    el('mcp-token-show').addEventListener('click', () => { revealed = !revealed; showToken(); });
    el('mcp-token-copy').addEventListener('click', event => {
        const before = revealed;   // the copy takes what is on the page
        revealed = true;
        showToken();
        copy(token, el('mcp-token'), event.currentTarget);
        revealed = before;
        showToken();
    });
    el('mcp-token-new').addEventListener('click', () => {
        if (!confirm(token ? 'Make a new token? Programs with the old one are refused until they get the new one.' : 'Make a token? Programs that use the MCP server now are refused until they get it.')) return;
        revealed = true;
        send({ type: 'mcp-token', on: true });
    });
    el('mcp-token-off').addEventListener('click', () => { if (confirm('Remove the token? Anyone on the network can use the MCP server then.')) send({ type: 'mcp-token', on: false }); });
    el('mcp-address-copy').addEventListener('click', event => copy(el('mcp-address').textContent, el('mcp-address'), event.currentTarget));

    function copy(url, code, button) {
        const copied = () => { button.textContent = 'Copied'; setTimeout(() => { button.textContent = 'Copy'; }, 1500); };
        // The clipboard API needs https; the page is on http.
        if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(url).then(copied, () => {}); return; }
        const range = doc.createRange();
        range.selectNodeContents(code);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        if (doc.execCommand('copy')) copied();
    }

    let shown = '';
    let problem = '';
    let last = null;
    function show(status) {
        last = status;
        const text = JSON.stringify([status, problem, changing]);
        if (text === shown) return;   // nothing new: a button keeps its focus
        shown = text;
        const [main, ...others] = status.addresses;
        el('mcp-address').textContent = main?.url ?? 'The Pi is on no network';
        el('mcp-address-copy').hidden = !main;
        el('mcp-address-kind').textContent = main ? KINDS[main.kind] : '';
        token = status.token;
        showToken();
        for (const id of ['show', 'copy', 'off']) el(`mcp-token-${id}`).hidden = !token;
        if (status.tokenFixed) el('mcp-token-off').hidden = true;   // set on the Pi (MIDIROUTER_MCP_TOKEN)
        el('mcp-token-new').hidden = status.tokenFixed;
        el('mcp-others').hidden = !others.length;
        el('mcp-others').querySelector('summary').textContent = `Other addresses (${others.length})`;
        el('mcp-addresses').replaceChildren(...others.map(({ kind, url }) => {
            const row = Object.assign(doc.createElement('div'), { className: 'mcp-address' });
            const code = Object.assign(doc.createElement('code'), { textContent: url });
            const button = Object.assign(doc.createElement('button'), { type: 'button', className: 'device-config-button', textContent: 'Copy' });
            button.setAttribute('aria-label', `Copy ${url}`);
            button.addEventListener('click', () => copy(url, code, button));
            row.append(Object.assign(doc.createElement('span'), { textContent: KINDS[kind] ?? kind }), code, button);
            return row;
        }));
        if (doc.activeElement !== port) port.value = String(status.port);
        const portState = el('mcp-port-state');
        portState.classList.toggle('error', Boolean(status.error));
        portState.textContent = status.error || (status.port !== status.pagePort ? `Port ${status.pagePort} works too` : '');

        const { wifi } = status;
        el('mcp-wifi-network').textContent = wifi.ssid ? `: ${wifi.ssid}` : '';
        el('mcp-ap-network').textContent = `: ${wifi.apName}${wifi.ap || wifi.state !== 'joined' ? '' : ' (off)'}`;
        el('mcp-ap-form').hidden = !wifi.ready;
        const canTurnOff = wifi.state === 'joined' || !wifi.ap;
        el('mcp-ap-state').hidden = !wifi.ready || canTurnOff;
        el('mcp-ap-state').textContent = 'It can be turned off once the home Wi-Fi is connected.';
        if (!editing) apName.value = wifi.apName;
        const line = problem ? { text: problem, error: true } : wifiText(wifi);
        const state = el('mcp-wifi-state');
        state.classList.toggle('error', line.error);
        state.replaceChildren(line.text);
        if (!wifi.ready) state.append(' To set it here, run this on the Pi once: ', Object.assign(doc.createElement('code'), { textContent: 'sudo ~/myprojects/midirouter/setup-wifi-permissions.sh' }));
        el('mcp-wifi-form').hidden = !wifi.ready || (wifi.mode !== 'off' && wifi.state !== 'failed' && !changing);
        el('mcp-wifi-change').hidden = wifi.state !== 'joined' && !changing;   // after a failure the form is there anyway
        el('mcp-wifi-change').textContent = changing ? 'Cancel' : 'Change';
        el('mcp-wifi-change').title = changing ? '' : 'Try another home Wi-Fi; this one stays saved until you keep the other';
        el('mcp-wifi-buttons').hidden = !wifi.ready || wifi.mode === 'off';
        el('mcp-wifi-retry').hidden = wifi.state !== 'failed';
        el('mcp-wifi-ap').hidden = !canTurnOff;
        el('mcp-wifi-ap').textContent = wifi.ap ? 'Turn off' : 'Turn on';
        el('mcp-wifi-ap').title = wifi.ap ? 'Leave the Pi on the home Wi-Fi only' : "The Pi's own Wi-Fi next to the home Wi-Fi";
        el('mcp-wifi-keep').hidden = !(wifi.mode === 'trial' && wifi.state === 'joined');
    }

    function result({ ok, error, action }) {
        problem = ok ? '' : `Not done: ${error}`;
        if (ok && action !== 'keep') changing = false;
        if (ok && action !== 'keep') restarting();
        if (last) show(last);
        ask();
    }
    // What was shown may be out of date by now.
    function disconnected() {
        shown = '';
        const state = el('mcp-wifi-state');
        state.classList.add('error');
        state.textContent = "No connection to the Pi. After a change of its Wi-Fi it takes about half a minute; join its network or the home Wi-Fi with this device.";
        el('mcp-wifi-form').hidden = el('mcp-wifi-buttons').hidden = el('mcp-ap-form').hidden = el('mcp-ap-state').hidden = true;
    }
    return { show, result, connected: ask, disconnected };
}

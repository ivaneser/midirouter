/* === MCP: the addresses for an LLM, the port, and the Pi's home Wi-Fi === */

const POLL_MS = 3000;
const KINDS = { home: 'over the home Wi-Fi', cable: 'over the cable', zerotier: 'over ZeroTier, from anywhere', other: 'another network', hotspot: "only on the Pi's own Wi-Fi" };

/** The line about the home Wi-Fi: { text, error }. */
export function wifiText({ ready, mode, state, ssid, channel, message }) {
    const name = ssid ? `“${ssid}”` : 'the home Wi-Fi';
    if (mode === 'off') return { text: ready ? "Not connected. The Pi's own Wi-Fi stays on when you connect one. It needs 5 GHz, channel 36, 40, 44 or 48." : 'Not connected.', error: false };
    if (state === 'failed') return { text: `Not connected to ${name}: ${message}.`, error: true };
    if (state !== 'joined') return { text: `Connecting to ${name}… The Pi's own Wi-Fi restarts meanwhile.`, error: false };
    return { text: `Connected to ${name}, channel ${channel}.${mode === 'trial' ? ' On trial: press Keep within 5 minutes, or the Pi goes back by itself.' : ''}`, error: false };
}

/** What the page shows for the token without revealing it. */
export const tokenText = (token, revealed) => (!token ? 'None: anyone on the network can use it' : revealed ? token : '••••••••••••');

/** `send(message)` sends to the router. Returns { show(status), result(answer) } for its messages. */
export function setupMcp({ send, doc = document }) {
    const el = id => doc.getElementById(id);
    const section = el('mcp-addresses').closest('details');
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
        send({ type: 'mcp-wifi', action: 'set', ssid: name.value, password: password.value });
        password.value = '';
    });
    el('mcp-wifi-keep').addEventListener('click', () => send({ type: 'mcp-wifi', action: 'keep' }));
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
        const text = JSON.stringify([status, problem]);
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
        const line = problem ? { text: problem, error: true } : wifiText(wifi);
        const state = el('mcp-wifi-state');
        state.classList.toggle('error', line.error);
        state.replaceChildren(line.text);
        if (!wifi.ready) state.append(' To set it here, run this on the Pi once: ', Object.assign(doc.createElement('code'), { textContent: 'sudo ~/myprojects/midirouter/setup-wifi-permissions.sh' }));
        el('mcp-wifi-form').hidden = !wifi.ready || (wifi.mode !== 'off' && wifi.state !== 'failed');
        el('mcp-wifi-buttons').hidden = !wifi.ready || wifi.mode === 'off';
        el('mcp-wifi-keep').hidden = !(wifi.mode === 'trial' && wifi.state === 'joined');
    }

    function result({ ok, error }) {
        problem = ok ? '' : `Not done: ${error}`;
        if (last) show(last);
        ask();
    }
    return { show, result };
}

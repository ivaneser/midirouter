/* === Import and export of device configuration files (DEVICE-CONFIG.md) === */

const CONFIG_URL = '/devices/config';

function button(text, title, onClick) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'device-config-button';
    el.textContent = text;
    el.title = title;
    el.addEventListener('click', event => {
        event.preventDefault();   // in the section's title a click would also fold the section
        event.stopPropagation();
        onClick();
    });
    return el;
}

// A message under the section's title; `actions` are the buttons that answer it.
function say(text, { error = false, lines = [], actions = [] } = {}) {
    const box = document.getElementById('device-config-message');
    if (!box) return;
    const section = box.closest?.('details');
    if (section && text) section.open = true;
    box.hidden = !text;
    box.className = error ? 'device-config-message error' : 'device-config-message';
    const title = document.createElement('span');
    title.textContent = text;
    const list = document.createElement('ul');
    for (const line of lines.slice(0, 20)) list.appendChild(Object.assign(document.createElement('li'), { textContent: line }));
    if (lines.length > 20) list.appendChild(Object.assign(document.createElement('li'), { textContent: `and ${lines.length - 20} more` }));
    const close = () => say('');
    box.replaceChildren(title, ...(lines.length ? [list] : []), ...actions.map(([label, hint, run]) => button(label, hint, () => { close(); run?.(); })),
        ...(actions.length ? [] : [button('×', 'Close this message', close)]));
}

async function send(text, port, replace) {
    const query = new URLSearchParams();
    if (port) query.set('port', port);
    if (replace) query.set('replace', '1');
    try {
        const response = await fetch(`${CONFIG_URL}?${query}`, { method: 'POST', body: text });
        const answer = await response.json();
        if (response.status === 409) {
            return say('Use this file?', { lines: answer.conflicts, actions: [['Replace', 'Use the file', () => send(text, port, true)], ['Cancel', 'Change nothing']] });
        }
        if (!response.ok) return say(answer.error, { error: true, lines: answer.problems });
        const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
        const facts = [count(answer.controls, 'control'), ...(answer.presets ? [count(answer.presets, 'preset')] : [])].join(', ');
        const where = answer.connected.length ? '' : ` Connect the device to use it: its port name must contain ${answer.match.map(m => `"${m}"`).join(' or ')}.`;
        say(`"${answer.name}" is imported: ${facts}.${where}`, { lines: answer.warnings });
    } catch (error) {
        say(`The file could not be sent to the router: ${error.message}`, { error: true });
    }
}

/** Let the user pick a file and import it; `port`: for the device with this port name. */
export function importConfig(port) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (file) await send(await file.text(), port, false);
    });
    input.click();
}

async function exportConfig(query) {
    try {
        const response = await fetch(`${CONFIG_URL}?${new URLSearchParams(query)}`);
        if (!response.ok) throw new Error((await response.json()).error);
        const text = await response.text();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        link.download = `${JSON.parse(text).id}.midirouter.json`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    } catch (error) {
        say(`The configuration could not be exported: ${error.message}`, { error: true });
    }
}

function removeConfig(device) {
    say(`Remove the imported configuration "${device.name}" from the router?`, {
        lines: ['Export it first to keep the file.'],
        actions: [['Remove', 'Remove the configuration', async () => {
            try {
                const response = await fetch(`${CONFIG_URL}?${new URLSearchParams({ id: device.id })}`, { method: 'DELETE' });
                if (!response.ok) throw new Error((await response.json()).error);
                say(`"${device.name}" is removed.`);
            } catch (error) { say(`It could not be removed: ${error.message}`, { error: true }); }
        }], ['Cancel', 'Change nothing']],
    });
}

/**
 * The buttons in a device's title. `port`: the name of its output port, null for an imported device that is not
 * connected; `supported`: it has a configuration; `imported`: the one it uses was imported ({ id, name }).
 */
export function configButtons({ label, port, supported, imported }) {
    const box = document.createElement('div');
    box.className = 'device-config-buttons';
    const add = (text, title, run) => {
        const el = button(text, title, run);
        el.setAttribute('aria-label', `${label}: ${title}`);
        box.appendChild(el);
    };
    if (port) add('Import', 'Import a configuration file for this device', () => importConfig(port));
    if (supported) add('Export', 'Export the configuration file of this device', () => exportConfig(port ? { port } : { id: imported.id }));
    if (imported) add('Remove', 'Remove the imported configuration', () => removeConfig(imported));
    return box;
}

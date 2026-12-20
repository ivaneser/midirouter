import { DeviceConfigConflict, DeviceConfigError, MAX_CONFIG_BYTES } from './device-config.js';
import { classifySynthPortName } from './frontend/js/synth-catalog.js';

/**
 * Configuration files of devices for the page's Import and Export buttons:
 *   GET    /devices/config?port=<port name> | ?id=<imported id>   the file of that device
 *   POST   /devices/config[?port=<port name>][&replace=1]         import the file in the body
 *   DELETE /devices/config?id=<imported id>                       forget an imported device
 * 409 = it would replace something (send again with replace=1), 400 = the file is wrong (every problem is listed).
 */
export function handleDeviceConfigRequest(req, res, { catalog, ports, changed }) {
    const send = (status, body, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
        res.end(JSON.stringify(body));
    };
    const query = new URL(req.url, 'http://localhost').searchParams;
    const id = query.get('id'), port = query.get('port') || undefined;
    if (req.method === 'GET') {
        const model = id ? catalog.imported().find(d => d.id === id)?.model : classifySynthPortName(port).model;
        const config = model && catalog.exportDevice(model);
        if (!config) return send(404, { error: 'No configuration for this device.' });
        return send(200, config, { 'Content-Disposition': `attachment; filename="${config.id}.midirouter.json"` });
    }
    // Another web page must not change the router's devices.
    const origin = req.headers.origin;
    if (origin) {
        let host = null;
        try { host = new URL(origin).host; } catch { /* not an address */ }
        if (host !== req.headers.host) return send(403, { error: 'Cross-origin requests are not allowed' });
    }
    if (req.method === 'DELETE') {
        if (!catalog.removeDevice(id)) return send(404, { error: 'No imported device with this id.' });
        changed();
        return send(200, { ok: true, removed: id });
    }
    if (req.method !== 'POST') return send(405, { error: 'GET, POST or DELETE' });
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
        size += chunk.length;
        if (size <= MAX_CONFIG_BYTES) { chunks.push(chunk); return; }
        chunks.length = 0;
        if (!res.writableEnded) send(413, { error: 'The file is larger than 4 MB.' }, { Connection: 'close' });
    });
    req.on('end', () => {
        if (res.writableEnded) return;
        try {
            const result = catalog.importDevice(Buffer.concat(chunks).toString('utf8'), { port, replace: query.get('replace') === '1', ports: ports() });
            changed(result);
            send(200, result);
        } catch (error) {
            if (error instanceof DeviceConfigConflict) send(409, { conflicts: error.reasons });
            else if (error instanceof DeviceConfigError) send(400, { error: 'The file cannot be used.', problems: error.problems });
            else { console.error('[DEVICES] import failed:', error); send(500, { error: `Could not save the device: ${error.message}` }); }
        }
    });
}

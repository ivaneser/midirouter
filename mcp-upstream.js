// Client for the mcpi MCP server (audio capture and sound analysis, Python). The router's single
// /mcp endpoint forwards those tools, so an LLM client connects once. mcpi owns no MIDI ports;
// the MIDI tools it used to offer live in mcp-server.js. With `process` (mcpi-process.js) mcpi runs only
// while its tools are used; `toolsPath` keeps their list, so that they are offered while it does not run.
import { readFileSync, writeFileSync } from 'node:fs';

export const DEFAULT_UPSTREAM_TOOLS = [
    'record_audio', 'analyze_audio', 'start_recording', 'stop_recording', 'record_song',
    'profile_patch', 'profile_attached_synth', 'profile_device', 'probe_patch_params',
    'list_patch_sounds', 'get_patch_sound', 'get_patch_sample', 'refresh_patch_sample', 'render_patch_sample',
    'mcpi_guide',
];

const PROTOCOL = '2025-06-18';

// Streamable HTTP replies are either one JSON object or an SSE stream holding it.
async function readReply(response) {
    const text = await response.text();
    if ((response.headers.get('content-type') || '').includes('text/event-stream')) {
        const events = text.split(/\r?\n\r?\n/).map(chunk => chunk.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join(''));
        return JSON.parse(events.filter(Boolean).at(-1) || 'null');
    }
    return text ? JSON.parse(text) : null;
}

export function createUpstream({ url, allow = DEFAULT_UPSTREAM_TOOLS, token, timeoutMs = 120_000, fetchImpl = fetch, process = null, toolsPath = null } = {}) {
    if (!url) return null;
    let recording = false;   // between start_recording and stop_recording
    let session = null;      // Mcp-Session-Id once initialized
    let ready = null;        // initialize promise
    let nextId = 1;
    let toolsCache = null;   // { at, tools }

    const headers = extra => ({
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(session ? { 'Mcp-Session-Id': session } : {}),
        ...extra,
    });

    async function post(body) {
        return fetchImpl(url, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    }

    async function initialize() {
        const response = await post({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'midirouter', version: '0.1.0' } } });
        if (!response.ok) throw new Error(`mcpi initialize failed: HTTP ${response.status}`);
        session = response.headers.get('mcp-session-id');
        await readReply(response);
        await post({ jsonrpc: '2.0', method: 'notifications/initialized' }).then(r => r.body?.cancel?.());
    }

    async function request(method, params, retry = true) {
        try {
            await (ready ??= initialize().catch(error => { ready = null; throw error; }));
            const response = await post({ jsonrpc: '2.0', id: nextId++, method, params });
            if (response.status === 404 && retry) { session = null; ready = null; return request(method, params, false); }
            if (!response.ok) throw new Error(`mcpi HTTP ${response.status}`);
            const reply = await readReply(response);
            if (reply?.error) throw new Error(reply.error.message || 'mcpi error');
            return reply?.result;
        } catch (error) {
            if (retry && !String(error.message).startsWith('mcpi')) { ready = null; session = null; return request(method, params, false); }
            throw error;
        }
    }

    async function fetchTools() {
        const result = await request('tools/list', {});
        const tools = (result?.tools || []).filter(t => allow.includes(t.name));
        if (toolsPath && tools.length) {
            try { writeFileSync(toolsPath, JSON.stringify(tools)); } catch (error) { console.error('[MCPI] Tool list not kept:', error.message); }
        }
        return tools;
    }

    function keptTools() {
        try {
            const tools = JSON.parse(readFileSync(toolsPath, 'utf8'));
            return Array.isArray(tools) ? tools.filter(t => allow.includes(t?.name)) : [];
        } catch { return []; }
    }

    // Listing starts mcpi only when no list was ever kept.
    async function currentTools() {
        if (!process || await process.running()) return fetchTools();
        const kept = keptTools();
        return kept.length ? kept : process.use(fetchTools);
    }

    // A recording, or a synth being profiled in the background, goes on between the calls.
    if (process) process.busy = async () => {
        if (recording) return true;
        const reply = await request('tools/call', { name: 'profile_device', arguments: { action: 'status' } });
        const status = reply?.structuredContent ?? JSON.parse(reply?.content?.[0]?.text || '{}');
        return status.state === 'running';
    };

    return {
        has: name => allow.includes(name),
        // Forwarded tools; never throws: without mcpi the kept list, or none.
        async listTools() {
            if (toolsCache && Date.now() - toolsCache.at < 30_000) return toolsCache.tools;
            try {
                toolsCache = { at: Date.now(), tools: await currentTools() };
            } catch (error) {
                toolsCache = { at: Date.now() - 25_000, tools: process ? keptTools() : [] };   // retry in ~5s
            }
            return toolsCache.tools;
        },
        async callTool(name, args) {
            const call = () => request('tools/call', { name, arguments: args || {} });
            try {
                const reply = await (process ? process.use(call) : call());
                if (name === 'start_recording' && !reply?.isError) recording = true;
                if (name === 'stop_recording') recording = false;
                return reply;
            } catch (error) {
                return { isError: true, content: [{ type: 'text', text: `mcpi (audio/analysis backend at ${url}) is unavailable: ${error.message}` }] };
            }
        },
        stop: () => process?.stop(),
    };
}

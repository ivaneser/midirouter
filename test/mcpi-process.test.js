import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpiProcess } from '../mcpi-process.js';
import { createUpstream } from '../mcp-upstream.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const URL_ = 'http://127.0.0.1:8000/mcp';

// An mcpi that answers `bootMs` after it was spawned.
function fake(t, { idleMs = 40, bootMs = 10, external = false, dies = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'mcpi-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const state = { up: external, spawns: 0, kills: 0, calls: [], job: 'idle' };
    const spawnImpl = () => {
        state.spawns++;
        const child = new EventEmitter();
        const boot = setTimeout(() => { if (dies) child.emit('exit', 1); else state.up = true; }, bootMs);
        child.kill = () => { state.kills++; clearTimeout(boot); state.up = false; setTimeout(() => child.emit('exit', null, 'SIGTERM'), 5); };
        return child;
    };
    const fetchImpl = async (url, options = {}) => {
        if (!state.up) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        if (String(url).endsWith('/health')) return new Response('{}');
        const { id, method, params } = JSON.parse(options.body);
        const reply = result => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
        if (method === 'tools/list') return reply({ tools: [{ name: 'record_audio' }, { name: 'set_midi_cc' }] });
        if (method !== 'tools/call') return reply({});
        state.calls.push(params.name);
        if (params.name === 'analyze_audio') await wait(100);
        return reply(params.name === 'profile_device' ? { structuredContent: { state: state.job } } : { content: [] });
    };
    const make = () => {
        const process = new McpiProcess({ dir, url: URL_, idleMs, pollMs: 2, startMs: 300, spawnImpl, fetchImpl, log() {} });
        return createUpstream({ url: URL_, fetchImpl, process, toolsPath: join(dir, 'tools.json') });
    };
    return { state, make };
}

test('calls start mcpi once, the quiet time stops it, the next call starts it again', async t => {
    const { state, make } = fake(t), upstream = make();
    const replies = await Promise.all([upstream.callTool('record_audio'), upstream.callTool('record_audio')]);
    assert.ok(replies.every(r => !r.isError));
    assert.equal(state.spawns, 1);
    await wait(90);
    assert.equal(state.up, false, 'stopped after the quiet time');
    assert.ok(!(await upstream.callTool('record_audio')).isError);
    assert.equal(state.spawns, 2);
    await upstream.stop();
});

test('the tools are offered while mcpi does not run, without starting it again', async t => {
    const { state, make } = fake(t), first = make();
    assert.deepEqual((await first.listTools()).map(t => t.name), ['record_audio'], 'the first list ever starts it');
    await first.stop();
    assert.deepEqual((await make().listTools()).map(t => t.name), ['record_audio'], 'after a restart of the router');
    assert.equal(state.spawns, 1);
});

test('a long call, a recording and a background profile keep mcpi running', async t => {
    const { state, make } = fake(t), upstream = make();
    assert.ok(!(await upstream.callTool('analyze_audio')).isError);
    assert.equal(state.kills, 0, 'not stopped during the call');
    await upstream.callTool('start_recording');
    await wait(120);
    assert.equal(state.kills, 0, 'not during a recording');
    state.job = 'running';
    await upstream.callTool('stop_recording');
    await wait(120);
    assert.equal(state.kills, 0, 'not while a synth is profiled');
    state.job = 'finished';
    await wait(120);
    assert.equal(state.kills, 1);
});

test('an mcpi that runs by itself is used and never stopped', async t => {
    const { state, make } = fake(t, { external: true }), upstream = make();
    assert.ok(!(await upstream.callTool('record_audio')).isError);
    await wait(90);
    await upstream.stop();
    assert.deepEqual([state.spawns, state.kills, state.up], [0, 0, true]);
});

test('a call during the stop waits for it and starts mcpi again', async t => {
    const { state, make } = fake(t), upstream = make();
    await upstream.callTool('record_audio');
    const stopping = upstream.stop();
    assert.ok(!(await upstream.callTool('record_audio')).isError);
    await stopping;
    assert.equal(state.spawns, 2);
    await upstream.stop();
});

test('an mcpi that ends while starting gives an error, not a hang', async t => {
    const { make } = fake(t, { dies: true });
    const reply = await make().callTool('record_audio');
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /ended while starting/);
});

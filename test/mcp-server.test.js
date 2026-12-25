import { DEVICES, mapOf } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMcpServer } from '../mcp-server.js';
import { DeviceCatalog, encodeControlValue, findControl } from '../device-catalog.js';

const FREAK = { id: 'Arturia MicroFreak:Arturia MicroFreak MIDI 1 20:0', name: 'Arturia MicroFreak:Arturia MicroFreak MIDI 1 20:0' };
const NTS = { id: 'NTS-1 digital kit:NTS-1 digital kit _ SOUND 24:0', name: 'NTS-1 digital kit:NTS-1 digital kit _ SOUND 24:0' };

function setup(extra = {}) {
    const sent = [], daw = [], presets = [];
    const state = { deviceControls: [], devicePresets: [] };
    const ctx = {
        catalog: new DeviceCatalog(DEVICES),
        getOutputs: () => [FREAK, NTS],
        getChannel: () => 3,
        setChannel: () => true,
        getDawState: () => state,
        sendMidi: (target, bytes) => sent.push([target, bytes]),
        noteControl: (target, channel, cc, value) => state.deviceControls.push({ target, channel, cc, value }),
        selectPreset: (target, channel, index) => presets.push([target, channel, index]),
        presetName: () => null,
        waitPresetName: async () => 'Warm Pad',
        sendPerformance: (targets, bytes) => sent.push([targets, bytes]),
        daw: message => daw.push(message),
        listSessions: async () => ({ sessions: ['a'] }),
        sessionAction: async (type, name) => { daw.push({ type, name }); return name === 'missing' ? { ok: false, error: `no session "${name}"` } : { ok: true, name, notes: 4, overwritten: false }; },
        panic: () => daw.push('panic'),
        later: (ms, fn) => fn(),
        ...extra,
    };
    const server = createMcpServer(ctx);
    const call = async (name, args) => {
        const { body } = await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        const result = body.result;
        return { error: result.isError, data: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
    };
    return { server, call, sent, daw, presets, state };
}

test('initialize, tools/list and notifications follow the MCP handshake', async () => {
    const { server } = setup();
    const init = await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(init.body.result.protocolVersion, '2025-03-26');
    assert.deepEqual((await server.handlePost({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = await server.handlePost({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(list.body.result.tools.some(t => t.name === 'set_parameter'));
    assert.equal((await server.handlePost('{bad')).status, 400);
});

test('set_parameter sends a channel CC by name and keeps the UI state in step', async () => {
    const { call, sent, state } = setup();
    const result = await call('set_parameter', { device: 'microfreak', parameter: 'Filter Cutoff', value: 100 });
    assert.equal(result.data.cc, 23);
    assert.deepEqual(sent[0], [FREAK.id, [0xB2, 23, 100]]);
    assert.deepEqual(state.deviceControls[0], { target: FREAK.id, channel: 3, cc: 23, value: 100 });
    const params = await call('get_device_params', { device: 'microfreak', category: undefined });
    assert.equal(params.data.parameters.find(p => p.cc === 23).value, 100);
});

test('values are clamped and dropdowns take option labels', async () => {
    const nts = new DeviceCatalog(DEVICES).forPort(NTS.name).map.controls;
    const eg = findControl(nts, 14);
    assert.equal(encodeControlValue(eg, 'AR loop').display, 3);
    assert.throws(() => encodeControlValue(eg, 'nonsense'), /options/);
    assert.equal(encodeControlValue({ type: 'slider', min: 0, max: 127, cc: 1, name: 'x' }, 500).raw, 127);
    assert.equal(encodeControlValue({ type: 'slider', min: -64, max: 63, cc: 1, name: 'x' }, 0).raw, 64);
});

test('set_parameters rejects the whole batch when one name is unknown', async () => {
    const { call, sent } = setup();
    const bad = await call('set_parameters', { device: 'microfreak', values: { cutoff: 50, nope: 1 } });
    assert.ok(bad.error);
    assert.equal(sent.length, 0);
    const ok = await call('set_parameters', { device: 'microfreak', values: { 'Filter Cutoff': 50, resonance: 20 } });
    assert.equal(ok.data.applied.length, 2);
});

test('select_preset resolves catalog names, uses bank-aware indexes and reports the device name', async () => {
    const { call, presets } = setup();
    const byNumber = await call('select_preset', { device: 'microfreak', preset: 200 });
    assert.deepEqual(presets[0], [FREAK.id, 3, 199]);
    assert.equal(byNumber.data.name, 'Warm Pad');
    const byName = await call('select_preset', { device: 'microfreak', preset: 'NervousKeys' });
    assert.deepEqual(presets[1], [FREAK.id, 3, 0]);
    assert.equal(byName.data.preset, 1);
    assert.ok((await call('select_preset', { device: 'microfreak', preset: 513 })).error);
    assert.ok((await call('select_preset', { device: 'NTS', preset: 129 })).error);
});

test('list_presets filters the catalog; unsupported devices report an error', async () => {
    const { call } = setup();
    const found = await call('list_presets', { device: 'microfreak', query: 'nervous' });
    assert.equal(found.data.presets[0].preset, 1);
    assert.ok((await call('get_device_params', { device: 'nonexistent' })).error);
});

test('DAW tools post worker messages and play_notes schedules paired note on/off', async () => {
    const { call, daw, sent } = setup();
    await call('daw_set_tempo', { bpm: 128 });
    await call('daw_trigger_pad', { track: 0, slot: 2 });
    assert.deepEqual(daw, [{ type: 'daw_set_tempo', bpm: 128 }, { type: 'daw_pad_trigger', trackIdx: 0, slot: 2 }]);
    assert.ok((await call('daw_set_tempo', { bpm: 5 })).error);
    await call('play_notes', { device: 'microfreak', bpm: 120, notes: [{ note: 60, start: 0, duration: 1 }] });
    assert.deepEqual(sent.map(([, bytes]) => bytes), [[0x92, 60, 100], [0x82, 60, 0]]);
});

test('tools of the mcpi upstream are forwarded through the same endpoint', async () => {
    const calls = [];
    const upstream = {
        has: name => name === 'record_audio',
        listTools: async () => [{ name: 'record_audio', inputSchema: {} }, { name: 'set_parameter', inputSchema: {} }],
        callTool: async (name, args) => { calls.push([name, args]); return { content: [{ type: 'text', text: '{"rms":0.1}' }] }; },
    };
    const { server, call } = setup({ upstream });
    const list = (await server.handlePost({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools;
    assert.equal(list.filter(t => t.name === 'set_parameter').length, 1, 'own tool wins over upstream duplicate');
    assert.ok(list.some(t => t.name === 'record_audio'));
    assert.deepEqual((await call('record_audio', { seconds: 2 })).data, { rms: 0.1 });
    assert.deepEqual(calls, [['record_audio', { seconds: 2 }]]);
});

test('parts of a multitimbral instrument are separate devices with their own channels', async () => {
    const blofeld = { id: 'Waldorf Blofeld:Waldorf Blofeld MIDI 1 24:0', name: 'Waldorf Blofeld:Waldorf Blofeld MIDI 1 24:0' };
    const parts = [{ part: 1, channel: 1 }, { part: 3, channel: 9 }];
    const { call, sent } = setup({
        getOutputs: () => [blofeld],
        getParts: () => parts,
        getChannel: (name, part) => parts.find(p => p.part === part)?.channel ?? 1,
    });
    const listed = await call('list_devices', {});
    assert.deepEqual(listed.data.map(d => [d.part, d.channel, d.device]), [[1, 1, `${blofeld.name} part 1`], [3, 9, `${blofeld.name} part 3`]]);
    const set = await call('set_parameter', { device: 'blofeld part 3', parameter: 35, value: 2 });
    assert.equal(set.data.channel, 9);
    assert.deepEqual(sent[0][1].slice(0, 2), [0xB8, 35]);
    assert.ok((await call('set_parameter', { device: 'blofeld part 2', parameter: 35, value: 1 })).error, 'part 2 is not added');
});

test('DAW authoring tools validate input and forward worker messages', async () => {
    const { call, daw, state } = setup();
    state.tracks = [{ clips: [{}, {}] }];
    assert.equal((await call('daw_reset', {})).error, undefined);
    assert.deepEqual(daw.pop(), { type: 'daw_reset_arm_record' });
    await call('daw_set_layout', { tracks: 3, slots: 4 });
    assert.deepEqual(daw.pop(), { type: 'daw_set_layout', tracks: 3, slots: 4 });
    assert.ok((await call('daw_set_layout', {})).error);

    const notes = [{ note: 60, start: 0, duration: 1 }, { note: 64, start: 1, duration: 1, velocity: 90 }];
    const ok = await call('daw_set_clip', { track: 0, slot: 1, device: 'MicroFreak', notes });
    assert.equal(ok.data.channel, 3);
    assert.deepEqual(daw.pop(), { type: 'daw_set_clip', trackIdx: 0, slot: 1, channel: 3, bars: undefined, notes: [
        { note: 60, start: 0, dur: 1, velocity: 100 }, { note: 64, start: 1, dur: 1, velocity: 90 }] });
    assert.ok((await call('daw_set_clip', { track: 0, slot: 2, channel: 1, notes })).error);   // no such slot
    assert.ok((await call('daw_set_clip', { track: 0, slot: 0, notes })).error);               // no channel
    assert.ok((await call('daw_set_clip', { track: 0, slot: 0, channel: 1, notes: [{ note: 200, start: 0, duration: 1 }] })).error);

    await call('daw_track', { action: 'mute', track: 2 });
    assert.deepEqual(daw.pop(), { type: 'daw_mute_track', trackIdx: 2 });
    assert.ok((await call('daw_track', { action: 'solo' })).error);

    await call('daw_set_clock', { source: 'external', port: 'Keystep', output: false });
    assert.deepEqual(daw.splice(-2), [{ type: 'clock_source_select', kind: 'external', portName: 'Keystep' }, { type: 'daw_midi_clock_off' }]);
    assert.ok((await call('daw_set_clock', { source: 'external' })).error);

    await call('daw_set_metronome', { enabled: false, beats_per_measure: 3 });
    assert.deepEqual(daw.splice(-2), [{ type: 'daw_metronome_off' }, { type: 'daw_metronome_beats_per_measure', bpm: 3 }]);
    await call('daw_sessions', { action: 'delete', name: 'old' });
    assert.deepEqual(daw.pop(), { type: 'daw_delete_session', name: 'old' });
    assert.deepEqual((await call('daw_sessions', { action: 'save', name: 'new' })).data, { ok: true, action: 'save', name: 'new', notes: 4, overwritten: false });
    const missing = await call('daw_sessions', { action: 'load', name: 'missing' });
    assert.ok(missing.error);
    assert.match(missing.data, /no session "missing"/);
    assert.ok(!(await call('daw_trigger_pad', { track: 15, slot: 0 })).error, 'every track can be launched');
    assert.ok((await call('daw_trigger_pad', { track: 16, slot: 0 })).error);
});

test('DAWEngine.setClipNotes fills a clip, assigns the channel and rounds the length to bars', async () => {
    const { DAWEngine } = await import('../daw.js');
    const daw = new DAWEngine();
    const clip = daw.setClipNotes(1, 0, [{ note: 60, start: 0, dur: 1, velocity: 100 }, { note: 62, start: 4.5, dur: 1, velocity: 80 }], 7);
    assert.equal(clip.notes.length, 2);
    assert.equal(clip.notes[0].channel, 7);
    assert.equal(clip.length, 8);
    assert.equal(daw.tracks[1].channel, 7);
    assert.equal(daw.tracks[1].channelAssigned, true);
    assert.equal(daw.setClipNotes(99, 0, [], 1), null);
});

test('send_cc sends a validated raw control change and records it', async () => {
    const { call, sent, state } = setup();
    const ok = await call('send_cc', { device: 'MicroFreak', cc: 7, value: 90, channel: 2 });
    assert.equal(ok.data.cc, 7);
    assert.deepEqual(sent.pop(), [FREAK.id, [0xB1, 7, 90]]);
    assert.deepEqual(state.deviceControls.pop(), { target: FREAK.id, channel: 2, cc: 7, value: 90 });
    assert.ok((await call('send_cc', { device: 'MicroFreak', cc: 120, value: 1 })).error);
    assert.ok((await call('send_cc', { device: 'MicroFreak', cc: 7, value: 128 })).error);
});

test('send_sysex frames and validates a raw System Exclusive message', async () => {
    const { call, sent } = setup();
    const ok = await call('send_sysex', { device: 'MicroFreak', bytes: [0x3E, 0x13, 0x00, 0x20, 0x00, 0x01, 0x02, 0x03] });
    assert.equal(ok.data.length, 10);
    assert.deepEqual(sent.pop(), [FREAK.id, [0xF0, 0x3E, 0x13, 0x00, 0x20, 0x00, 0x01, 0x02, 0x03, 0xF7]]);
    await call('send_sysex', { device: 'MicroFreak', bytes: [0xF0, 1, 2, 0xF7] });
    assert.deepEqual(sent.pop(), [FREAK.id, [0xF0, 1, 2, 0xF7]]);
    assert.ok((await call('send_sysex', { device: 'MicroFreak', bytes: [0x3E, 128] })).error);
    assert.ok((await call('send_sysex', { device: 'MicroFreak', bytes: [0xF0, 0xF7] })).error);
    assert.ok((await call('send_sysex', { device: 'MicroFreak', bytes: [1, 0xF0, 2] })).error);
});

test('daw_set_clip accepts an optional channel per note', async () => {
    const { call, daw, state } = setup();
    state.tracks = [{ clips: [{}, {}] }];
    const ok = await call('daw_set_clip', { track: 0, slot: 1, channel: 1, notes: [{ note: 60, start: 0, duration: 1 }, { note: 62, start: 1, duration: 1, channel: 9 }] });
    assert.equal(ok.data.notes, 2);
    assert.equal(daw.pop().notes[1].channel, 9);
    assert.ok((await call('daw_set_clip', { track: 0, slot: 1, channel: 1, notes: [{ note: 60, start: 0, duration: 1, channel: 17 }] })).error);
});

const PFM = { id: 'PreenFM mk2:PreenFM mk2 MIDI 1 36:0', name: 'PreenFM mk2:PreenFM mk2 MIDI 1 36:0' };

// Mirrors the router: NRPN writes go to the worker and land in the shared DAW state.
function setupPfm() {
    const nrpn = [];
    const env = setup({
        getOutputs: () => [FREAK, PFM], getParts: () => [{ part: 1 }],
        sendNrpn: (target, channel, writes) => {
            nrpn.push([target, channel, writes]);
            const list = env.state.deviceNrpns ??= [];
            for (const { nrpn: number, raw } of writes) {
                const known = list.find(n => n.channel === channel && n.nrpn === number);
                if (known) known.raw = raw; else list.push({ target, channel, nrpn: number, raw });
            }
        },
    });
    return { ...env, nrpn };
}

test('set_nrpn_parameters encodes PreenFM2 values in the firmware numbering and scaling', async () => {
    const { call, nrpn, sent } = setupPfm();
    const ok = await call('set_nrpn_parameters', { device: 'PreenFM', values: { 'Op 3 Shape': 'Saw', 'Op 1 Frequency': 2.5, 'Matrix 1 Multiplier': -1.5, 'LFO 1 Phase': 0.25, 'Play Mode': 'Unison' } });
    assert.deepEqual(ok.data.applied.map(a => a.nrpn), [52, 46, 117, 196, 216]);
    // Op 3 Shape is row 13 encoder 0 (Saw = 1); Op 1 Frequency 2.5 -> 250; multiplier (-1.5 + 10) * 100 = 850;
    // LFO phases follow the step sequencers in NRPN numbering (49 * 4 = 196); Play Mode starts at 1 (Poly).
    assert.deepEqual(nrpn, [[PFM.id, 3, [{ nrpn: 52, raw: 1 }, { nrpn: 46, raw: 250 }, { nrpn: 117, raw: 850 }, { nrpn: 196, raw: 25 }, { nrpn: 216, raw: 2 }]]]);
    assert.equal(sent.length, 0, 'NRPNs do not go through the plain CC path');
    const state = await call('get_device_state', { device: 'PreenFM' });
    assert.equal(state.data.nrpnValues['Op 1 Frequency'], 2.5);
    assert.equal(state.data.nrpnValues['Matrix 1 Multiplier'], -1.5);
    const params = await call('get_device_nrpn_params', { device: 'PreenFM', category: 'operators' });
    assert.equal(params.data.parameters.find(p => p.name === 'Op 3 Shape').value.option, 'Saw');
    assert.equal((await call('list_devices', {})).data.find(d => d.model === 'PreenFM2').nrpnControls, 201);
});

test('set_nrpn_parameters checks every name first, clamps values and writes the patch name', async () => {
    const { call, nrpn } = setupPfm();
    assert.ok((await call('set_nrpn_parameters', { device: 'PreenFM', values: { 'IM 1': 2, 'No Such Thing': 1 } })).error);
    assert.equal(nrpn.length, 0);
    assert.ok((await call('set_nrpn_parameters', { device: 'MicroFreak', values: { x: 1 } })).error);
    const clamped = await call('set_nrpn_parameters', { device: 'PreenFM', values: { 'IM 1': 99 } });
    assert.equal(clamped.data.applied[0].value, 16);
    const named = await call('set_nrpn_parameters', { device: 'PreenFM', values: { 'Patch Name': 'Glass EP' } });
    assert.equal(named.data.applied[0].value, 'Glass EP');
    const writes = nrpn.pop()[2];
    assert.equal(writes.length, 12);
    assert.deepEqual(writes[0], { nrpn: 228, raw: 'G'.charCodeAt(0) });
    assert.deepEqual(writes[11], { nrpn: 239, raw: 32 });
    assert.equal((await call('get_device_state', { device: 'PreenFM' })).data.nrpnValues['Patch Name'], 'Glass EP');
});

test('set_nrpn_parameters from_init sends the whole init patch with the given values on top', async () => {
    const { call, nrpn } = setupPfm();
    const ok = await call('set_nrpn_parameters', { device: 'PreenFM', from_init: true, values: { 'Algorithm': 'Algo 14', 'op 2 frequency': 7 } });
    const writes = nrpn.pop()[2];
    const map = mapOf('preenfm2').controls_nrpn;
    assert.equal(ok.data.init, Object.keys(map.init).length - 2, 'Algorithm and Op 2 Frequency override their init values');
    assert.deepEqual(ok.data.applied.map(a => a.parameter), ['Algorithm', 'Op 2 Frequency']);
    assert.ok(writes.some(w => w.nrpn === 0 && w.raw === 13), 'Algo 14');
    assert.ok(writes.some(w => w.nrpn === 50 && w.raw === 700), 'Op 2 Frequency 7 replaces the init 1');
    assert.ok(!writes.some(w => w.nrpn === 50 && w.raw === 100));
    assert.ok(!writes.some(w => w.nrpn === 2), 'Voices is shared by the parts and left alone');
    assert.equal(writes.filter(w => w.nrpn >= 228 && w.nrpn < 240).length, 12, 'the init name');
    assert.equal(map.algorithms.length, 28);
    assert.deepEqual(map.algorithms[13].carriers, [1, 4]);
});

test('read_nrpn_patch decodes the patch the synth sends back, with its algorithm', async () => {
    const name = [...'GLASS EP    '].map((ch, i) => [228 + i, ch.charCodeAt(0)]);
    const { call } = setup({
        getOutputs: () => [FREAK, PFM], getParts: () => [{ part: 1 }],
        readNrpnPatch: async (target, channel) => (target === PFM.id && channel === 3 ? [[0, 13], [5, 55], [46, 50], [117, 850], ...name] : []),
    });
    const patch = await call('read_nrpn_patch', { device: 'PreenFM' });
    assert.equal(patch.data.name, 'GLASS EP');
    assert.deepEqual(patch.data.algorithm.carriers, [1, 4]);
    assert.deepEqual(patch.data.values['Algorithm'], { value: 13, option: 'Algo 14' });
    assert.equal(patch.data.values['IM 1 Velocity'], 0.55);
    assert.equal(patch.data.values['Op 1 Frequency'], 0.5);
    assert.equal(patch.data.values['Matrix 1 Multiplier'], -1.5);
    assert.ok((await call('read_nrpn_patch', { device: 'PreenFM', channel: 5 })).error, 'no answer is an error');
    assert.ok((await call('read_nrpn_patch', { device: 'MicroFreak' })).error);
});

test('daw_get_state gives one preset number, counted from 1, and no 0-based program', async () => {
    const { call, state } = setup();
    state.devicePresets = [{ target: 'Blofeld:Blofeld 20:0', channel: 2, preset: 59 }, { target: FREAK.id, channel: 3, preset: 1, presetName: 'Saved name' }];
    const { data } = await call('daw_get_state', {});
    assert.deepEqual(data.devicePresets.map(p => [p.preset, p.presetName]), [[59, 'Goldfinger Pad T'], [1, 'Saved name']]);
    assert.ok(data.devicePresets.every(p => !('program' in p)), 'no second numbering to mix up');
    assert.equal(state.devicePresets[0].presetName, undefined, 'the router state is not changed');
});

test('update_preset_info changes group, description and tags of a catalog preset and announces it', async () => {
    const { mkdtempSync, cpSync } = await import('node:fs');   // readFileSync is imported above
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = mkdtempSync(join(tmpdir(), 'catalog-'));
    cpSync(DEVICES, directory, { recursive: true });
    const announced = [];
    const { call } = setup({ catalog: new DeviceCatalog(directory), presetInfoChanged: (...args) => announced.push(args) });
    const done = await call('update_preset_info', { device: 'microfreak', preset: 1, group: ' Pad ', description: 'Soft  evolving pad', tags: ['warm', 'warm', ''] });
    assert.equal(done.data.group, 'Pad');
    assert.equal(done.data.description, 'Soft evolving pad');
    assert.deepEqual(done.data.tags, ['warm']);
    assert.equal(announced[0][1], 1);
    const listed = await call('list_presets', { device: 'microfreak', group: 'pad' });
    assert.equal(listed.data.presets[0].preset, 1);
    assert.equal((await call('update_preset_info', { device: 'microfreak', preset: 1, group: '' })).data.group, null);
    assert.ok((await call('update_preset_info', { device: 'microfreak', preset: 1 })).error);
    assert.ok((await call('update_preset_info', { device: 'microfreak', preset: 513, group: 'Pad' })).error);
    // the shipped catalog stays as it was; the correction is in the git-ignored learned/ folder
    assert.equal(JSON.parse(readFileSync(join(directory, 'presets', 'arturia_microfreak.json'), 'utf8')).presets['1'].group, undefined);
    assert.ok(JSON.parse(readFileSync(join(directory, 'learned', 'arturia_microfreak.info.json'), 'utf8')).presets['1']);
});

test('favourites are kept in learned/, not in the shipped catalog', async () => {
    const { mkdtempSync, cpSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = mkdtempSync(join(tmpdir(), 'catalog-'));
    cpSync(DEVICES, directory, { recursive: true });
    const catalog = new DeviceCatalog(directory);
    const shipped = () => readFileSync(join(directory, 'presets', 'preenfm2.json'), 'utf8');
    const before = shipped();
    assert.ok(catalog.setFavorite('preenfm2', 3, true));
    assert.ok(catalog.favorites('preenfm2').includes(3));
    assert.equal(catalog.setFavorite('preenfm2', 99999, true), false);
    assert.equal(shipped(), before);
    assert.ok(!before.includes('"favorite"'));
});

test('compact profile lists fewer, smaller tools and describe_tool still gives any definition', async () => {
    const { server } = setup();
    const list = async options => (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, options)).body.result.tools;
    const full = await list(), compact = await list({ compact: true });
    assert.ok(!compact.some(t => t.name === 'calibrate_latency') && full.some(t => t.name === 'calibrate_latency'));
    assert.ok(compact.some(t => t.name === 'describe_tool') && !full.some(t => t.name === 'describe_tool'));
    assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length * 0.7);
    assert.ok(!JSON.stringify(compact).includes('additionalProperties":false'));
    const init = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { compact: true })).body.result;
    assert.match(init.instructions, /calibrate_latency/);
    const call = (name, args) => server.handlePost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }).then(r => r.body.result);
    assert.equal(JSON.parse((await call('describe_tool', { name: 'calibrate_latency' })).content[0].text).name, 'calibrate_latency');
    assert.ok((await call('describe_tool', { name: 'nope' })).isError);
});

test('daw_set_song checks the clips and sends the order to the DAW', async () => {
    const { call, daw, state } = setup();
    state.tracks = [{ clips: [{ notes: 4 }, { notes: 2 }, { notes: 0 }] }];
    const ok = await call('daw_set_song', { track: 0, steps: [0, 1, 1] });
    assert.deepEqual(daw.at(-1), { type: 'daw_set_song', trackIdx: 0, steps: [0, 1, 1], play: true });
    assert.equal(ok.data.page, '01 > 02 > 02');
    await call('daw_set_song', { track: 0, steps: [0], play: false });
    assert.equal(daw.at(-1).play, false);
    assert.equal((await call('daw_set_song', { track: 0, steps: [] })).data.page, 'no song');
    assert.match((await call('daw_set_song', { track: 0, steps: [0, 2] })).data, /clip 2 is empty/);
    assert.match((await call('daw_set_song', { track: 0, steps: [3] })).data, /does not exist/);
    assert.ok((await call('daw_set_song', { track: 5, steps: [0] })).error);
});

test('daw_get_state leaves out the note events and signatures of the clips', async () => {
    const { call, state } = setup();
    state.tracks = [{ clips: [{ notes: 2, length: 16, sig: 7, events: [{ note: 60 }, { note: 62 }] }] }];
    const result = await call('daw_get_state', {});
    assert.deepEqual(result.data.tracks[0].clips[0], { notes: 2, length: 16 });
});

test('a Blofeld sound parameter without a CC (effect type) goes out as SysEx to the part', async () => {
    const blofeld = { id: 'Waldorf Blofeld:Waldorf Blofeld MIDI 1 24:0', name: 'Waldorf Blofeld:Waldorf Blofeld MIDI 1 24:0' };
    const parts = [{ part: 3, channel: 9 }];
    const { call, sent } = setup({ getOutputs: () => [blofeld], getParts: () => parts, getChannel: () => 9 });
    const set = await call('set_parameter', { device: 'blofeld part 3', parameter: 'FX2 Type', value: 'Reverb' });
    assert.equal(set.error, undefined, set.error);
    assert.deepEqual(sent.at(-1)[1], [0xF0, 0x3E, 0x13, 0x7F, 0x20, 2, 1, 16, 8, 0xF7], 'part 3 = location 2, parameter 144, Reverb = 8');
});

test('on a drum track with one sound the note sets its pitch; the answer warns when it is not its own', async () => {
    const SEQ = { id: 'SEQTRAK:SEQTRAK MIDI 1 24:0', name: 'SEQTRAK:SEQTRAK MIDI 1 24:0' };
    const asked = [];
    const { server, call, daw, state, sent } = setup({ getOutputs: () => [FREAK, SEQ], getParts: () => [{ part: 1, channel: 1 }, { part: 8, channel: 8 }], setPart: () => true, getChannel: (name, part) => part ?? 3,
        sequencer: async (target, op, args) => { asked.push(args); return { ok: true }; } });
    state.tracks = [{ clips: [{ notes: 0 }] }];
    const hit = (...notes) => notes.map((note, start) => ({ note, start, duration: 0.5 }));
    const pitches = message => message.notes.map(n => n.note);
    const devices = (await call('list_devices', {})).data;
    assert.deepEqual((devices.devices ?? devices).filter(d => d.name === SEQ.name).map(d => d.ownNote), [60, undefined]);
    const init = await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.match(init.body.result.instructions, /note 60/);
    const made = await call('daw_create_session', { name: 'Drums', instruments: [{ device: 'SEQTRAK', channel: 1 }, { device: 'SEQTRAK', channel: 8 }],
        tracks: [{ channel: 1, clips: [{ notes: hit(36, 60) }] }, { channel: 8, clips: [{ notes: hit(36) }] }] });
    assert.match(made.data.pitchChanged, /^1 note.*-24 semitones.*unnatural/, 'the melodic track does not count');
    assert.deepEqual(daw.filter(m => m.type === 'daw_set_clip').map(pitches), [[36, 60], [36]], 'notes stay as given');
    const near = await call('daw_set_clip', { track: 0, slot: 0, device: 'SEQTRAK', channel: 2, notes: hit(57, 60, 62) });
    assert.match(near.data.pitchChanged, /-3 to \+2 semitones.*Fine/);
    assert.deepEqual(pitches(daw.pop()), [57, 60, 62]);
    state.devicePresets = [{ target: SEQ.id, channel: 1, preset: 79 }];
    assert.equal((await call('daw_set_clip', { track: 0, slot: 0, channel: 1, notes: hit(60, 60) })).data.pitchChanged, undefined);
    assert.ok((await call('daw_set_clip', { track: 0, slot: 0, channel: 1, notes: hit(38) })).data.pitchChanged);
    state.devicePresets.push({ target: FREAK.id, channel: 1, preset: 1 });
    assert.equal((await call('daw_set_clip', { track: 0, slot: 0, channel: 1, notes: hit(38) })).data.pitchChanged, undefined, 'another instrument on the channel needs the real notes');
    assert.ok((await call('device_sequencer', { device: 'SEQTRAK', action: 'write', track: 1, pattern: 1, notes: hit(38) })).data.pitchChanged);
    assert.deepEqual(pitches(asked.pop()), [38]);
    assert.ok((await call('play_notes', { device: 'SEQTRAK', channel: 1, notes: hit(55) })).data.pitchChanged);
    assert.equal(sent[0][1][1], 55);
});

test('a clip takes no note that begins after its end', async () => {
    const { call, daw, state } = setup({ getParts: () => [], setPart: () => true });
    state.tracks = [{ clips: [{ notes: 0 }] }];
    state.metronomeBeatsPerMeasure = 3;
    const at = start => [{ note: 60, start, duration: 0.25 }];
    const set = args => call('daw_set_clip', { track: 0, slot: 0, channel: 1, ...args });
    assert.match((await set({ steps: 64, notes: at(16) })).data, /at beat 16.*16 beats long.*last bar at 13/);
    assert.ok((await set({ bars: 2, notes: at(6) })).error);
    assert.equal(daw.length, 0);
    assert.ok(!(await set({ steps: 64, notes: at(15.75) })).error);
    assert.ok(!(await set({ bars: 2, notes: at(5.5) })).error);
    assert.ok(!(await set({ notes: at(40) })).error, 'without a length the clip gets as long as its notes need');
    daw.length = 0;
    const made = await call('daw_create_session', { name: 'X', instruments: [{ device: 'microfreak', channel: 3 }], tracks: [{ channel: 3, clips: [{ notes: at(0) }, { steps: 64, notes: at(17.75) }] }] });
    assert.match(made.data, /track 1: clip 2: 1 note\(s\) begin after the end/);
    assert.ok((await call('daw_create_session', { name: 'X', beats_per_measure: 3, instruments: [{ device: 'microfreak', channel: 3 }], tracks: [{ channel: 3, clips: [{ bars: 1, notes: at(3) }] }] })).error, 'bars of the new session');
    assert.equal(daw.length, 0, 'nothing was changed');
});

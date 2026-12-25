import { DEVICES } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { DeviceCatalog } from '../device-catalog.js';
import { createMcpServer } from '../mcp-server.js';
import { PresetNames, bankSelectMessages, presetPosition } from '../preset-names.js';
import { controlsForPart, fixedTracks } from '../frontend/js/synth-catalog.js';
import { buildStages } from '../frontend/js/synth-stages.js';
import { planUniversal, formatValue } from '../frontend/js/universal-widgets.js';

const MAPS = DEVICES;
const PORT = { id: 'SEQTRAK:SEQTRAK MIDI 1 40:0', name: 'SEQTRAK:SEQTRAK MIDI 1 40:0' };
const catalog = new DeviceCatalog(MAPS);
const { map, presets } = catalog.forPort(PORT.name);
const named = name => map.controls.find(c => c.name === name);

test('every SEQTRAK control is placed once on every track that has it', () => {
    assert.equal(new Set(map.controls.map(c => c.cc ?? `sysex ${c.sndp}`)).size, map.controls.length, 'no CC twice');
    for (let part = 1; part <= 11; part++) {
        const own = controlsForPart(map.controls, part).filter(c => !c.header);   // volume and pan are in the header
        const placed = buildStages(own, map.ui).flatMap(s => s.modules).flatMap(m => m.groups).flatMap(g => g.controls.map(c => c.name));
        assert.deepEqual([...placed].sort(), own.map(c => c.name).sort(), `track ${part}`);
    }
});

test('SEQTRAK gets the filter and envelope graphs, and shows values in its own units', () => {
    const { widgets } = planUniversal(controlsForPart(map.controls, 8));
    assert.deepEqual(widgets.map(w => w.kind).sort(), ['u-env', 'u-filter']);
    const envelope = widgets.find(w => w.kind === 'u-env');
    assert.equal(envelope.held, false, 'the fall begins at the point of the attack, as in the envelope of a sample');
    assert.deepEqual([envelope.attack.cc, envelope.release.cc, envelope.decay], [73, 75, undefined]);
    assert.equal(formatValue(named('EQ Low'), 88), '+12 dB');
    assert.equal(formatValue(named('EQ High'), 63), '-0.5 dB');
    assert.equal(formatValue(named('Drum Pitch'), 40), '-24 st');
    assert.equal(formatValue(named('Filter Cutoff'), 64), '0');
});

test('SEQTRAK sounds: all 2032 are named, and each track covers exactly its engine', () => {
    assert.equal(Object.keys(presets.presets).length, 2032);
    const engines = { drum: fixedTracks('yamaha_seqtrak')[0], synth: fixedTracks('yamaha_seqtrak')[7], dx: fixedTracks('yamaha_seqtrak')[9] };
    for (const [number, preset] of Object.entries(presets.presets)) {
        const [first, last] = engines[preset.tags[0]].presets;
        assert.ok(number >= first && number <= last && preset.name && preset.group, `${number} ${preset.name}`);
    }
});

test('a SEQTRAK sound is chosen with both bank selects and a program change', () => {
    const bank = new PresetNames(MAPS).bankInfo(PORT.name);
    // The documented example: sound 858 on Synth 1 is CC 0 = 63, CC 32 = 6, program 89.
    assert.deepEqual(bankSelectMessages(bank, 8, 857), [[0xB7, 0, 63], [0xB7, 32, 6]]);
    assert.equal(presetPosition(bank, 857).program, 89);
});

test('MCP: SEQTRAK tracks have their own parameters and sounds; project controls go to channel 1', async () => {
    const sent = [], selected = [];
    const server = createMcpServer({
        catalog, getOutputs: () => [PORT], getChannel: (name, part) => part || 1,
        getParts: () => fixedTracks('yamaha_seqtrak').map((track, i) => ({ part: i + 1, channel: i + 1, track: track.name })),
        getDawState: () => ({}), presetName: () => null, sendMidi: (id, bytes) => sent.push(bytes), noteControl: (id, channel, cc) => sent.push(`note ch${channel} cc${cc}`),
        selectPreset: (id, channel, index) => selected.push([channel, index]), waitPresetName: async () => null, setPart: () => assert.fail('tracks are fixed'),
    });
    const call = async (name, args) => {
        const { result } = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body;
        return { error: result.isError, data: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
    };
    const devices = (await call('list_devices', {})).data;
    assert.deepEqual(devices.map(d => [d.part, d.track]).slice(6, 8), [[7, 'Perc 2'], [8, 'Synth 1']]);
    assert.deepEqual([1, 8, 10, 11].map(part => devices[part - 1].presetRange), [[1, 855], [856, 1932], [1933, 2032], null], 'what profiling may select');
    await call('set_parameter', { device: 'seqtrak part 8', parameter: 'Filter Cutoff', value: 100 });
    await call('set_parameter', { device: 'seqtrak part 8', parameter: 'Reverb 1', value: 5 });
    assert.deepEqual(sent, [[0xB7, 74, 100], 'note ch8 cc74', [0xB0, 110, 5], 'note ch1 cc110']);
    assert.ok((await call('set_parameter', { device: 'seqtrak part 1', parameter: 'ARP Template', value: 'Up' })).error, 'a drum track has no arpeggiator');
    assert.equal((await call('select_preset', { device: 'seqtrak part 8', preset: 858 })).data.name, 'Acid3');
    assert.deepEqual(selected, [[8, 857]]);
    assert.match((await call('select_preset', { device: 'seqtrak part 1', preset: 858 })).data, /Kick plays presets 1-855/);
    assert.ok((await call('select_preset', { device: 'seqtrak', channel: 11, preset: 1 })).error);
    assert.equal((await call('list_presets', { device: 'seqtrak part 10' })).data.total, 100);
    assert.equal((await call('list_presets', { device: 'seqtrak part 11' })).data.total, 0);
    for (const device of [{ device: 'seqtrak part 10' }, { device: 'seqtrak', channel: 10 }]) {
        sent.length = 0;
        assert.ok(!(await call('set_parameter', { ...device, parameter: 'Track FX Type', value: 'BEAT REPEAT' })).error);
        assert.deepEqual(sent, [[0xF0, 0x43, 0x10, 0x7F, 0x1C, 0x0C, 0x31, 0x29, 0x00, 0x0C, 0x7C, 0xF7]], 'effect type of the DX track');
    }
    assert.ok((await call('set_device_part', { device: 'seqtrak', part: 1, channel: 5 })).error);
});

test('SEQTRAK track effects: every effect has its own code, a group and names for the three sliders', () => {
    const fx = named('Track FX Type');
    assert.equal(fx.options.length, 86);
    for (const list of [fx.options, fx.values]) assert.equal(new Set(list).size, 86);
    for (const list of [fx.values, fx.optionGroups, fx.sliders]) assert.equal(list.length, 86);
    assert.deepEqual(fx.sliders[fx.options.indexOf('UNI COMP DOWN')], ['Ratio', 'Threshold', 'Make Up Gain']);
});

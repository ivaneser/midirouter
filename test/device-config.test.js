import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeviceCatalog } from '../device-catalog.js';
import { DeviceConfigConflict, DeviceConfigError, readDeviceConfig } from '../device-config.js';
import { handleDeviceConfigRequest } from '../device-config-http.js';
import { createMcpServer } from '../mcp-server.js';
import { PresetNames } from '../preset-names.js';
import { FIXED_PARTS, MAP_FILES, MULTITIMBRAL_PARTS, classifySynthPortName, registerDevices } from '../frontend/js/synth-catalog.js';

const guide = readFileSync(new URL('../DEVICE-CONFIG.md', import.meta.url), 'utf8');
const example = () => JSON.parse(/```json\n([\s\S]*?)```/.exec(guide)[1]);
const POLY = 'Poly-8:Poly-8 MIDI 1 28:0', FREAK = 'Arturia MicroFreak:Arturia MicroFreak MIDI 1 20:0';

function folder(t) {
    const directory = mkdtempSync(join(tmpdir(), 'device-maps-'));
    cpSync(new URL('../device_maps', import.meta.url).pathname, directory, { recursive: true, filter: path => !/user_|learned/.test(path) });
    t.after(() => { rmSync(directory, { recursive: true, force: true }); registerDevices([]); });
    return directory;
}

test('the example of the guide is imported, used for its port, kept after a restart and removed', t => {
    const directory = folder(t), catalog = new DeviceCatalog(directory);
    assert.equal(catalog.forPort(POLY), null);
    const result = catalog.importDevice(JSON.stringify(example()), { ports: [POLY, FREAK] });
    assert.deepEqual([result.controls, result.presets, result.connected, result.warnings], [7, 1, [POLY], []]);
    const entry = catalog.forPort(POLY);
    assert.equal(entry.map.controls.length, 7);
    assert.equal(entry.presets.presets[1].name, 'First sound');
    assert.equal(classifySynthPortName(FREAK).model, 'arturia-microfreak');

    registerDevices([]);
    assert.equal(new DeviceCatalog(directory).forPort(POLY).map.model, 'Poly-8', 'a new process reads it from the folder');
    const names = new PresetNames(directory);
    assert.deepEqual(names.bankInfo(POLY), { programs: 200, cc: 32, size: 100 });

    assert.equal(catalog.removeDevice('example-poly-8'), true);
    assert.equal(catalog.removeDevice('example-poly-8'), false);
    assert.equal(catalog.forPort(POLY), null);
    assert.ok(!existsSync(join(directory, 'presets', 'user_example-poly-8.json')));
});

test('every built-in device is exported to a file that imports without problems and gives the same controls', t => {
    const catalog = new DeviceCatalog(folder(t));
    for (const model of Object.keys(MAP_FILES)) {
        const before = catalog.exportDevice(model);
        const text = JSON.stringify(before);
        const ports = [before.match[0]];
        const controls = catalog.forPort(ports[0]).map.controls.length, parts = MULTITIMBRAL_PARTS[model], fixed = FIXED_PARTS[model];
        assert.throws(() => catalog.importDevice(text, { ports }), DeviceConfigConflict, `${model} would replace the built-in one`);
        const result = catalog.importDevice(text, { ports, replace: true });
        assert.equal(result.controls, controls, model);
        const own = classifySynthPortName(ports[0]).model;
        assert.equal(own, `user_${model}`);
        assert.equal(MULTITIMBRAL_PARTS[own], parts);
        assert.deepEqual(FIXED_PARTS[own], fixed);
        assert.deepEqual(catalog.exportDevice(own), before, `${model}: the file comes back unchanged`);
        assert.ok(catalog.removeDevice(model));
        assert.equal(classifySynthPortName(ports[0]).model, model, 'the built-in one is used again');
    }
});

test('a file imported for a port is used for it, also when its names do not fit', t => {
    const catalog = new DeviceCatalog(folder(t));
    const bare = example().map;   // only the control map, as in device_maps/
    assert.throws(() => catalog.importDevice(bare), /match must list/);
    const result = catalog.importDevice(bare, { port: 'Strange Box:Strange Box MIDI 1 30:0', ports: ['Strange Box:Strange Box MIDI 1 30:0'] });
    assert.deepEqual([result.id, result.match, result.connected.length], ['example-poly-8', ['strange box'], 1]);
    assert.throws(() => catalog.importDevice(example(), { port: 'Other:Other MIDI 1 31:0' }), error => error instanceof DeviceConfigConflict && error.reasons.length === 2);
    catalog.importDevice(example(), { port: 'Other:Other MIDI 1 31:0', replace: true });
    assert.ok(catalog.forPort('Other:Other MIDI 1 33:0') && catalog.forPort(POLY));
});

test('all problems of a file are reported at once and nothing is stored', t => {
    const directory = folder(t), catalog = new DeviceCatalog(directory);
    const broken = example();
    broken.match = ['x'];
    broken.map.controls[0].cc = 200;
    broken.map.controls[1].type = 'knob';
    broken.map.controls[2].min = -100;
    broken.map.controls[6].values = [0];
    broken.map.presetName.bankSelectCc = 'x';
    broken.presets = { 0: { name: 'zero' } };
    assert.throws(() => catalog.importDevice(broken), error => error instanceof DeviceConfigError && error.problems.length === 7);
    assert.deepEqual(catalog.imported(), []);
    for (const wrong of ['{', '[]', '{}', { ...example(), version: 9 }, { ...example(), format: 'x' }, { ...example(), id: '../evil' }, { ...example(), parts: [{ name: 'A', presets: [5, 1] }] },
        { ...example(), map: { ...example().map, controls: [null] } }, { ...example(), map: { ...example().map, sysex: { parameterChange: [240, 'evil', 247] } } }]) {
        assert.throws(() => readDeviceConfig(wrong), DeviceConfigError, JSON.stringify(wrong).slice(0, 60));
    }
    writeFileSync(join(directory, 'user_damaged.json'), '{');
    assert.ok(new DeviceCatalog(directory).forPort(FREAK), 'a damaged file does not stop the router');
    assert.ok(new PresetNames(directory).bankInfo(FREAK));
});

test('HTTP: import asks before it replaces, export gives the file, other sites are refused', async t => {
    const catalog = new DeviceCatalog(folder(t));
    let changes = 0;
    const server = createServer((req, res) => handleDeviceConfigRequest(req, res, { catalog, ports: () => [POLY], changed: () => changes++ }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/devices/config`;
    const post = (query, body, headers) => fetch(`${url}?${query}`, { method: 'POST', body, headers });
    assert.equal((await fetch(`${url}?port=${encodeURIComponent(POLY)}`)).status, 404);
    assert.equal((await post('', JSON.stringify(example()), { Origin: 'http://evil.example' })).status, 403);
    const bad = await post('', '{}');
    assert.equal(bad.status, 400);
    assert.ok((await bad.json()).problems.length);
    assert.equal(changes, 0);
    assert.equal((await post('', JSON.stringify(example()))).status, 200);
    const again = await post('', JSON.stringify(example()));
    assert.equal(again.status, 409);
    assert.match((await again.json()).conflicts[0], /replaces the imported configuration/);
    assert.equal((await post('replace=1', JSON.stringify(example()))).status, 200);
    const file = await fetch(`${url}?port=${encodeURIComponent(POLY)}`);
    assert.match(file.headers.get('content-disposition'), /example-poly-8\.midirouter\.json/);
    assert.deepEqual((await file.json()).match, ['poly-8']);
    assert.equal((await post('', 'x'.repeat(4_100_000))).status, 413);
    assert.equal((await fetch(`${url}?id=example-poly-8`, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(`${url}?id=example-poly-8`, { method: 'DELETE' })).status, 404);
    assert.equal(changes, 3);
});

test('MCP: a model reads the guide, sends a file, corrects it and controls the new instrument', async t => {
    const sent = [], changed = [];
    const server = createMcpServer({
        catalog: new DeviceCatalog(folder(t)), getOutputs: () => [{ id: POLY, name: POLY }, { id: FREAK, name: FREAK }], getChannel: () => 2, getParts: () => [],
        getDawState: () => ({ deviceControls: [], devicePresets: [] }), sendMidi: (target, bytes) => sent.push([target, bytes]), noteControl() {}, devicesChanged: result => changed.push(result),
    });
    const call = async (name, args = {}) => {
        const { body } = await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        return body.result.isError ? { error: body.result.content[0].text } : JSON.parse(body.result.content[0].text);
    };
    assert.match((await call('get_device_config_guide')).guide, /midirouter-device/);
    assert.deepEqual((await call('list_device_configs')).withoutConfig, [POLY]);
    const config = example();
    config.map.controls[0].cc = 300;
    assert.match((await call('import_device_config', { config })).error, /"Filter Cutoff": cc must be 0-119/);
    config.map.controls[0].cc = 43;
    const imported = await call('import_device_config', { config });
    assert.deepEqual([imported.imported, imported.connected], [true, [POLY]]);
    assert.equal(changed.length, 1);
    await call('set_parameter', { device: 'poly-8', parameter: 'Filter Cutoff', value: 99 });
    assert.deepEqual(sent, [[POLY, [0xB1, 43, 99]]]);
    assert.match((await call('import_device_config', { config })).error, /replace: true/);
    assert.equal((await call('export_device_config', { device: 'poly-8' })).presetsLeftOut, 1);
    assert.equal((await call('export_device_config', { id: 'waldorf-blofeld' })).parts, 16);
    assert.ok((await call('remove_device_config', { id: 'waldorf-blofeld' })).error);
    assert.deepEqual(await call('remove_device_config', { id: 'example-poly-8' }), { removed: 'example-poly-8' });
    assert.equal(changed.length, 2);
});

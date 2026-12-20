import { LIBRARY } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeviceCatalog } from '../device-catalog.js';
import { DeviceConfigConflict, DeviceConfigError, readDeviceConfig } from '../device-config.js';
import { handleDeviceConfigRequest } from '../device-config-http.js';
import { createMcpServer } from '../mcp-server.js';
import { PresetNames } from '../preset-names.js';
import { deviceOfPort, registerDevices } from '../frontend/js/synth-catalog.js';

const guide = readFileSync(new URL('../DEVICE-CONFIG.md', import.meta.url), 'utf8');
const example = () => JSON.parse(/```json\n([\s\S]*?)```/.exec(guide)[1]);
const POLY = 'Poly-8:Poly-8 MIDI 1 28:0', FREAK = 'Arturia MicroFreak:Arturia MicroFreak MIDI 1 20:0';

function folder(t, library = true) {
    const directory = mkdtempSync(join(tmpdir(), 'devices-'));
    t.after(() => { rmSync(directory, { recursive: true, force: true }); registerDevices([]); });
    if (library) new DeviceCatalog(directory).importLibrary(LIBRARY);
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
    assert.equal(deviceOfPort(FREAK).id, 'arturia_microfreak');

    registerDevices([]);
    assert.equal(new DeviceCatalog(directory).forPort(POLY).map.model, 'Poly-8', 'a new process reads it from the folder');
    assert.deepEqual(new PresetNames(directory).bankInfo(POLY), { programs: 200, cc: 32, size: 100 });

    assert.equal(catalog.removeDevice('example-poly-8'), true);
    assert.equal(catalog.removeDevice('example-poly-8'), false);
    assert.equal(catalog.forPort(POLY), null);
    assert.ok(!existsSync(join(directory, 'presets', 'example-poly-8.json')));
});

test('a router starts empty; every library file imports by the ordinary import, and comes back unchanged from the export', t => {
    const catalog = new DeviceCatalog(folder(t, false));
    assert.deepEqual(catalog.devices(), []);
    for (const file of readdirSync(LIBRARY)) {
        const text = readFileSync(join(LIBRARY, file), 'utf8'), config = JSON.parse(text);
        assert.equal(`${config.id}.json`, file);
        const port = `${config.match[0].toUpperCase()} MIDI 1 20:0`;
        assert.deepEqual(catalog.importDevice(text, { ports: [port] }).connected, [port], file);
        assert.deepEqual(catalog.exportDevice(config.id), config, file);
        assert.throws(() => catalog.importDevice(text), DeviceConfigConflict, 'a second import asks first');
        assert.ok(catalog.removeDevice(config.id), 'and it can be removed like any other');
        assert.equal(deviceOfPort(port), null);
    }
});

test('the library is imported once: what the user removed or replaced stays so, the rest follows its file', t => {
    const library = mkdtempSync(join(tmpdir(), 'library-'));
    t.after(() => rmSync(library, { recursive: true, force: true }));
    for (const name of ['korg_nts1', 'arturia_microfreak', 'modal_craft_synth_v2']) copyFileSync(join(LIBRARY, `${name}.json`), join(library, `${name}.json`));
    const directory = folder(t, false), catalog = new DeviceCatalog(directory);
    assert.equal(catalog.importLibrary(library).length, 3);
    assert.deepEqual(catalog.importLibrary(library), [], 'nothing to do at the next start');
    catalog.removeDevice('korg_nts1');
    const own = catalog.exportDevice('arturia_microfreak');
    own.name = 'My Freak';
    catalog.importDevice(own, { replace: true });
    for (const name of readdirSync(library)) {
        const config = JSON.parse(readFileSync(join(library, name)));
        config.map.controls[0].name = 'Renamed';
        writeFileSync(join(library, name), JSON.stringify(config));
    }
    writeFileSync(join(library, 'broken.json'), '{');
    assert.deepEqual(new DeviceCatalog(directory).importLibrary(library), ['modal_craft_synth_v2']);
    catalog.reload();
    assert.equal(catalog.forPort('Craft Synth 2.0').map.controls[0].name, 'Renamed');
    assert.equal(deviceOfPort('NTS-1 digital kit'), null);
    assert.equal(deviceOfPort(FREAK).name, 'My Freak');
});

test('a library file is imported only when its instrument is connected for the first time', t => {
    const directory = folder(t, false), catalog = new DeviceCatalog(directory);
    const state = () => JSON.parse(readFileSync(join(directory, '.library.json'), 'utf8')).files;
    assert.deepEqual(catalog.importLibrary(LIBRARY, []), []);
    assert.deepEqual([catalog.devices(), state()], [[], {}]);
    assert.ok(catalog.inLibrary().some(d => d.id === 'arturia_microfreak'));
    assert.deepEqual(catalog.importLibrary(LIBRARY, [FREAK, 'Some Keyboard']), ['arturia_microfreak']);
    assert.ok(catalog.forPort(FREAK).map.controls.length);
    assert.ok(!catalog.inLibrary().some(d => d.id === 'arturia_microfreak'));
    assert.deepEqual(catalog.importLibrary(LIBRARY, []), []);
    assert.deepEqual(catalog.devices().map(d => d.id), ['arturia_microfreak'], 'unplugged, it stays known');
    assert.equal(catalog.cache.size, 0, 'but its map is not kept in memory');
    catalog.removeDevice('arturia_microfreak');
    assert.deepEqual(new DeviceCatalog(directory).importLibrary(LIBRARY, [FREAK]), [], 'removed while connected, it stays away');
    assert.deepEqual(catalog.importLibrary(LIBRARY, []), []);
    assert.deepEqual(catalog.importLibrary(LIBRARY, [FREAK]), ['arturia_microfreak'], 'connected anew, it is back');
});

test('a port that already has a configuration of the user gets none from the library', t => {
    const catalog = new DeviceCatalog(folder(t, false));
    catalog.importDevice({ ...example(), match: ['microfreak'] });
    assert.deepEqual(catalog.importLibrary(LIBRARY, [FREAK]), []);
    assert.equal(deviceOfPort(FREAK).id, 'example-poly-8');
    catalog.removeDevice('example-poly-8');
    assert.deepEqual(catalog.importLibrary(LIBRARY, [FREAK]), ['arturia_microfreak']);
});

test('a router that had imported the whole library keeps what is connected or replaced', t => {
    const directory = folder(t), catalog = new DeviceCatalog(directory);
    const path = join(directory, '.library.json');
    writeFileSync(path, JSON.stringify(JSON.parse(readFileSync(path, 'utf8')).files));   // as it was written before
    catalog.removeDevice('korg_nts1');
    const own = catalog.exportDevice('preenfm2');
    catalog.importDevice({ ...own, name: 'My FM' }, { replace: true });
    catalog.importLibrary(LIBRARY, [FREAK]);
    assert.deepEqual(catalog.devices().map(d => d.id).sort(), ['arturia_microfreak', 'preenfm2']);
    assert.deepEqual(catalog.importLibrary(LIBRARY, [FREAK, 'Blofeld:Blofeld 20:0', 'NTS-1 digital kit']), ['korg_nts1', 'waldorf_blofeld']);
});

test('a file imported for a port is used for it, also when its names do not fit', t => {
    const catalog = new DeviceCatalog(folder(t));
    const bare = example().map;   // only the control map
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
    assert.equal(catalog.forPort(POLY), null);
    for (const wrong of ['{', '[]', '{}', { ...example(), version: 9 }, { ...example(), format: 'x' }, { ...example(), id: '../evil' }, { ...example(), parts: [{ name: 'A', presets: [5, 1] }] },
        { ...example(), map: { ...example().map, controls: [null] } }, { ...example(), map: { ...example().map, sysex: { parameterChange: [240, 'evil', 247] } } }]) {
        assert.throws(() => readDeviceConfig(wrong), DeviceConfigError, JSON.stringify(wrong).slice(0, 60));
    }
    writeFileSync(join(directory, 'damaged.json'), '{');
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
    assert.match((await again.json()).conflicts[0], /replaces the configuration/);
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
    assert.equal((await call('export_device_config', { id: 'waldorf_blofeld' })).parts, 16);
    assert.ok((await call('remove_device_config', { id: 'unknown' })).error);
    assert.deepEqual(await call('remove_device_config', { id: 'waldorf_blofeld' }), { removed: 'waldorf_blofeld' });
    assert.deepEqual(await call('remove_device_config', { id: 'example-poly-8' }), { removed: 'example-poly-8' });
    assert.equal(changed.length, 3);
});

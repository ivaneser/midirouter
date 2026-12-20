import { DEVICES, catalog } from '../testing/devices.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { deviceOfPort, fixedTracks, partCount, registerDevices, registeredDevices } from '../frontend/js/synth-catalog.js';

test('a port is matched with its configuration by a part of its name, in upper or lower case', () => {
    for (const name of ['Craft Synth', 'craft synth', 'CRAFT SYNTH 2.0:Craft Synth 2.0 MIDI 1 20:0']) assert.equal(deviceOfPort(name)?.id, 'modal_craft_synth_v2');
    for (const name of ['NTS-1 digital kit', 'KORG NTS-1 DIGITAL KIT']) assert.equal(deviceOfPort(name)?.id, 'korg_nts1');
    for (const name of ['Some Random MIDI Port', '', null, undefined]) assert.equal(deviceOfPort(name), null);
});

test('parts come from the configuration: a count, fixed tracks or none', () => {
    assert.deepEqual([partCount('waldorf_blofeld'), fixedTracks('waldorf_blofeld')], [16, null]);
    assert.deepEqual([partCount('yamaha_seqtrak'), fixedTracks('yamaha_seqtrak')[0].name], [11, 'Kick']);
    assert.deepEqual([partCount('korg_nts1'), fixedTracks('korg_nts1')], [0, null]);
});

test('without configurations the router knows no instrument', t => {
    const all = registeredDevices();
    t.after(() => registerDevices(all));
    registerDevices([]);
    assert.equal(deviceOfPort('Blofeld:Blofeld 20:0'), null);
    assert.equal(catalog.forPort('Blofeld:Blofeld 20:0'), null);
});

test('no instrument of the library is named in the code (comments may give examples)', () => {
    const names = /blofeld|waldorf|seqtrak|yamaha|preen|nts-?1|korg|microfreak|arturia|craft.?synth/i;
    const root = new URL('../', import.meta.url);
    const files = ['', 'frontend/js/'].flatMap(dir => readdirSync(new URL(dir, root)).filter(f => /^(?!test-).*\.m?js$/.test(f)).map(f => dir + f));
    const found = [];
    for (const file of files) {
        readFileSync(new URL(file, root), 'utf8').split('\n').forEach((line, i) => {
            const code = line.replace(/^\s*(\/\/|\*|\/\*).*/, '').replace(/\s\/\/ .*/, '').replace(/\/\*.*?\*\//g, '');
            if (names.test(code)) found.push(`${file}:${i + 1} ${line.trim().slice(0, 80)}`);
        });
    }
    assert.deepEqual(found, []);
});

test('the Blofeld has a catalog of all 1024 preset names for the preset drop-down and list_presets', async () => {
    const { DeviceCatalog } = await import('../device-catalog.js');
    const { join } = await import('node:path');
    const entry = new DeviceCatalog(DEVICES).forPort('Blofeld:Blofeld 36:0');
    const presets = entry.presets.presets;
    assert.equal(Object.keys(presets).length, entry.map.presetName.programs);
    assert.equal(presets['1'].name, 'With Love');
    assert.equal(presets['1024'].name, 'Zwitscher 1');
    assert.ok(Object.values(presets).every(p => typeof p.name === 'string' && p.name.length));
});

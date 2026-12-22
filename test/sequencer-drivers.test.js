import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAWEngine } from '../daw.js';
import { DeviceSequencers } from '../device-sequencers.js';
import { DRIVERS, driverFor } from '../sequencer-drivers.js';

const note = (n, start, dur = 0.5) => ({ note: n, start, dur, velocity: 90 });

// Another instrument's sequencer: 4 patterns on 16 tracks, up to 64 beats, kept in memory (no SysEx).
function memoryDriver() {
    const tracks = new Map();   // track -> [{ steps, notes }] by pattern
    const selected = new Map();
    const at = track => tracks.get(track) ?? tracks.set(track, Array.from({ length: 4 }, () => ({ steps: 16, notes: [] }))).get(track);
    return {
        tracks, selected,
        limits: { patterns: 4, tracks: 16, maxBeats: 64 },
        link: () => ({ receive: () => false }),
        status: async () => ({ playing: false }),
        async readPatterns(link, track, patterns) {
            return { selected: selected.get(track) ?? 0, patterns: (patterns ?? [selected.get(track) ?? 0]).map(pattern => ({ pattern, ...structuredClone(at(track)[pattern]) })) };
        },
        async writePatterns(link, list, { keep }) {
            await keep({ tracks: list.map(({ track }) => ({ track, patterns: structuredClone(at(track)) })) });
            const written = [];
            for (const { track, clips } of list) {
                for (const clip of clips) {
                    at(track)[clip.pattern] = { steps: Math.round(clip.length * 4), notes: clip.notes.map(({ note: n, start, dur, velocity }) => ({ note: n, start, dur, velocity })) };
                    written.push({ track: track + 1, pattern: clip.pattern + 1 });
                }
                selected.set(track, clips[0].pattern);
            }
            return { written };
        },
        async restorePatterns(link, copy) { for (const { track, patterns } of copy.tracks) tracks.set(track, patterns); },
        problem: clips => (clips.length > 4 ? 'four patterns at most' : null),
        selectNow: (link, track, pattern) => selected.set(track, pattern),
    };
}

test('export and import work the same with any sequencer the router has a driver for', async t => {
    const driver = memoryDriver();
    DRIVERS['memory-test'] = driver;
    const folder = mkdtempSync(join(tmpdir(), 'patterns-'));
    t.after(() => { delete DRIVERS['memory-test']; rmSync(folder, { recursive: true, force: true }); });
    assert.equal(driverFor('memory-test'), driver);
    assert.equal(driverFor('toString'), null, 'only real entries are drivers');

    const daw = new DAWEngine();
    const port = 'Groovebox:Groovebox MIDI 1 24:0';
    const hub = new DeviceSequencers({ daw, folder, protocolOf: p => (p === port ? 'memory-test' : undefined), send: () => {} });
    const run = (op, args) => hub.run(port, op, args);
    while (daw.tracks[0].clips.length < 3) daw.addClip(0);
    daw.setClipNotes(0, 0, [note(36, 0)], 14);
    daw.setClipNotes(0, 1, [note(38, 2)], 14, 2);
    await run('send_tracks', { tracks: [0] });
    assert.deepEqual(driver.tracks.get(13).map(p => p.steps), [16, 32, 16, 16], 'channel 14 is track 14 of the instrument');
    assert.equal(daw.getState().tracks[0].onDevice, 'current');
    assert.equal(daw.getState().tracks[0].onDeviceName, 'Groovebox', 'the instrument is remembered by name, not by port address');
    assert.equal(hub.instrument(['Other:x 1:0', port, 'Groovebox2:y 2:0'], 'Groovebox'), port);

    driver.tracks.get(13)[3] = { steps: 64, notes: [note(41, 12)] };   // a pattern made on the instrument
    const { imported } = await run('import_tracks', { tracks: [0] });
    assert.deepEqual(imported[0].clips.map(c => [c.pattern, c.clip, c.beats]), [[1, 1, 4], [2, 2, 8], [4, 3, 16]]);
    assert.deepEqual(daw.tracks[0].clips[2].notes.map(n => [n.note, n.start, n.channel]), [[41, 12, 14]]);
    assert.equal(daw.getState().tracks[0].onDevice, null, 'clip 3 is pattern 4 there, not 3: the router plays the track');

    hub.selectPattern(port, 14, 2);
    assert.equal(driver.selected.get(13), 2);
    await assert.rejects(run('set_part_type', { part: 1, value: 1 }), /no types to change/);
    await assert.rejects(run('enable_replies', {}), /cannot do "enable_replies"/);
});

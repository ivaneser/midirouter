import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIDIRouterWorker } from '../worker-midi.js';
import { DAWEngine } from '../daw.js';

test('the header lists the sessions last loaded or saved, whatever the file times are', t => {
    const directory = mkdtempSync(join(tmpdir(), 'session-recent-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker.daw = new DAWEngine();
    worker.outputs = new Map();
    worker._sessionsDir = () => directory;
    for (const method of ['_stopAllClipPlayback', '_clearStaleRecordingFeedback', '_refreshPadLeds', '_syncPadClock', '_broadcastState']) worker[method] = () => {};

    for (const name of ['a', 'b', 'c', 'd']) worker._saveSession(name);
    worker._loadSession('a');
    worker._loadSession('c');
    assert.deepEqual(worker._listSessions().recent, ['c', 'a', 'd']);
    utimesSync(join(directory, 'b.json'), new Date(), new Date(Date.now() + 60000));   // rewritten by something else
    assert.deepEqual(worker._listSessions().recent, ['c', 'a', 'd']);
    assert.ok(!worker._listSessions().sessions.includes('.recent'));

    worker._deleteSession('c');
    assert.equal(worker._loadSession('missing').ok, false);
    assert.deepEqual(worker._listSessions().recent, ['a', 'd', 'b'], 'deleted and failed sessions are not listed');
});

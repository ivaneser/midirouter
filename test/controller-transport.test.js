import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ControllerEngine } from '../controller-engine.js';
import { MIDIRouterWorker } from '../worker-midi.js';

test('the transport buttons of a controller act on the press, not again on the release', () => {
    const profile = JSON.parse(readFileSync(new URL('../controller_profiles/launchkey-mini-mk3.json', import.meta.url)));
    const engine = new ControllerEngine([profile]);
    const worker = Object.create(MIDIRouterWorker.prototype);
    worker.daw = { playing: false };
    worker._trackPlayTimers = new Map();
    worker._mappings = new Map();
    worker.outputs = new Map();
    worker._clockMaster = { source: null, activeOutputs: [] };
    worker.controllerEngine = { inputEvent: (name, bytes) => engine.inputEvent('Launchkey Mini MK3 DAW', bytes) };
    const sent = [];
    worker.handleDawControl = message => sent.push(message.type);
    for (const { channel, number } of profile.transport) {
        worker._onIncomingMessage('Launchkey', 0, [0xb0 | channel - 1, number, 127]);
        worker._onIncomingMessage('Launchkey', 0, [0xb0 | channel - 1, number, 0]);
    }
    assert.deepEqual(sent, ['daw_start_transport', 'daw_stop_transport', 'daw_toggle_session_record', 'daw_toggle_loop']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpServer } from '../mcp-server.js';

// The router's capture as the MCP sees it: a choice, its state and the cards.
function setup() {
    const cards = [
        { id: 'Headphones', name: 'bcm2835 Headphones', capture: false, playback: true, instrument: false },
        { id: 'SEQTRAK', name: 'SEQTRAK', capture: true, playback: true, instrument: true },
        { id: 'H2n', name: 'H2n', capture: true, playback: false, instrument: false },
    ];
    const state = { input: 'auto', set: [] };
    const server = createMcpServer({
        catalog: { devices: () => [] }, getOutputs: () => [],
        audioInput: {
            get: () => ({ input: state.input, inputState: { state: 'running', device: 'plughw:CARD=H2n,DEV=0' }, cards }),
            set: choice => { state.set.push(choice); state.input = choice; return choice; },
        },
    });
    const call = async args => {
        const { result } = (await server.handlePost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'audio_input', arguments: args } })).body;
        return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    return { state, call };
}

test('audio_input shows the input every recording tool hears, with the cards that can record', async () => {
    const { call } = setup();
    assert.deepEqual(await call({}), {
        input: 'auto', state: 'running', device: 'plughw:CARD=H2n,DEV=0',
        cards: [{ id: 'SEQTRAK', name: 'SEQTRAK', instrument: true }, { id: 'H2n', name: 'H2n' }],
    });
});

test('audio_input chooses a card by id or name, or auto; a card that cannot record is refused', async () => {
    const { state, call } = setup();
    assert.equal((await call({ input: 'seqtrak' })).input, 'card:SEQTRAK');
    assert.equal((await call({ input: 'card:H2n' })).input, 'card:H2n');
    assert.equal((await call({ input: 'auto' })).input, 'auto');
    assert.match(await call({ input: 'Headphones' }), /no sound card that can record is called "Headphones"; there are: SEQTRAK, H2n/);
    assert.deepEqual(state.set, ['card:SEQTRAK', 'card:H2n', 'auto']);
});

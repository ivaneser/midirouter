import { readFileSync, readdirSync } from 'node:fs';

// Every ALSA sound card, read from /proc/asound (no process to start, so it can be polled for hot-plug):
// [{ id, name, number, capture: [device numbers], playback: [device numbers], instrument }].
// `instrument` marks a card that also has a MIDI port: a synth or a groovebox such as the SEQTRAK.
export function listAudioCards(root = process.env.MIDIROUTER_ASOUND || '/proc/asound') {   // the variable: a stand-in folder for tests
    let text;
    try { text = readFileSync(`${root}/cards`, 'utf8'); } catch { return []; }
    const cards = [];
    for (const m of text.matchAll(/^\s*(\d+)\s+\[([^\]]+)\]:\s*\S+\s+-\s+([^\n]*)$/gm)) {
        const number = Number(m[1]);
        const id = m[2].trim();
        let entries = [];
        try { entries = readdirSync(`${root}/card${number}`); } catch { /* gone meanwhile */ }
        const devices = kind => entries
            .map(e => e.match(/^pcm(\d+)([cp])$/))
            .filter(e => e && e[2] === kind)
            .map(e => Number(e[1]))
            .sort((a, b) => a - b);
        cards.push({
            id,
            name: m[3].trim() || id,
            number,
            capture: devices('c'),
            playback: devices('p'),
            instrument: entries.some(e => /^midi\d+$/.test(e)),
        });
    }
    return cards;
}

// A choice of card is kept as `card:<id>`: the id (CODEC, SEQTRAK, Headphones) stays the same when the card
// is plugged in again, while its number can change.
export const isCardChoice = choice => typeof choice === 'string' && /^card:[\w.-]{1,40}$/.test(choice);
export const cardOfChoice = choice => (isCardChoice(choice) ? choice.slice(5) : null);

// The Pi's own 3.5 mm jack.
export const isJackCard = card => /headphones|bcm2835/i.test(`${card.id} ${card.name}`);

// A DAC board on the Pi's GPIO header (I2S): its driver only makes a card when the board is fitted.
export const isDacCard = card => !card.instrument && card.playback?.length > 0
    && /hifiberry|iqaudio|allo-?(boss|piano|katana)|pcm51\d\d|snd_?rpi_?/i.test(`${card.id} ${card.name}`);

// The ALSA device that records from a chosen card, or null when it is not connected or cannot record.
export function captureDeviceFor(choice, cards) {
    const card = cards.find(c => c.id === cardOfChoice(choice));
    if (!card?.capture.length) return null;
    return `plughw:CARD=${card.id},DEV=${card.capture[0]}`;
}

// The ALSA device that plays on a chosen card, or null. The jack is opened directly (hw:) as before, the
// rest through plughw, which converts to the formats and rates the card takes.
export function playbackDeviceFor(choice, cards) {
    const card = cards.find(c => c.id === cardOfChoice(choice));
    if (!card?.playback.length) return null;
    return isJackCard(card) ? `hw:${card.id}` : `plughw:CARD=${card.id},DEV=${card.playback[0]}`;
}

// The card an ALSA device name plays on (plughw:CARD=X,DEV=0 or hw:X), or null.
export const cardOfDevice = device => String(device ?? '').match(/^(?:plug)?hw:(?:CARD=)?([^,]+)/)?.[1] ?? null;

// What the page shows in its lists.
export function describeCards(cards) {
    return cards.map(({ id, name, capture, playback, instrument }) => ({
        id, name, instrument, capture: capture.length > 0, playback: playback.length > 0,
        ...(isDacCard({ id, name, instrument, playback }) ? { dac: true } : {}),
    }));
}

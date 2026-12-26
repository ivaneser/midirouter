// Own audio as a sound of an instrument: in its list of drum or synth sounds, played over the keys, not on a pad.
//
// It speaks the protocol "patterns-7f1c0c" (device-sequencer.js). Captured from the instrument's own app (2.0.0) and
// compared with github.com/jaeggerr/seqtrak-docs (MIT). A sound is the audio and its waveform (device-sampler.js) and then
// a "sound content" of 1792 bytes: device-sound.bin, as a SEQTRAK gave back a sound its app had made, without a name.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { SequencerError, TRACKS, assertStill, trackSound } from './device-sequencer.js';
import { CONTENT_MODE, FIRST_OWN, SOME_NUMBER, pack, sendContent } from './device-sampler.js';

const TEMPLATE = readFileSync(new URL('./device-sound.bin', import.meta.url));
const NAME = 0x08, TYPE = 0x6d, CATEGORY = 0x6e, WAVE = 0x1e8;   // found by comparing sounds the app had made
const HEADER = 3, SOUND = 7, SOME_SOUND = 4103;                  // the instrument gives the sound a number itself
const FREE_SOUNDS = [1, 0x10, 9], TRIES = 2;
export const NAME_LENGTH = 28;
// A drum track plays its sound as it is on this note only (oneSound).
export const FIXED_NOTES = { drum: 60 };

// The categories in the order of their numbers in the instrument.
export const SOUND_TYPES = {
    drum: ['kick', 'snare', 'rim', 'clap', 'snap', 'closed hi-hat', 'open hi-hat', 'shaker', 'ride', 'crash', 'tom', 'bell', 'conga', 'world', 'sfx'],
    synth: ['bass', 'synth lead', 'piano', 'keyboard', 'organ', 'pad', 'strings', 'brass', 'woodwind', 'guitar', 'world', 'mallet', 'bell', 'rhythmic', 'sfx'],
};

// The factory presets of each type (the tracks that play them play its own sounds of that type), and the names of the categories
// in the preset catalog. DX sounds have the categories of the synth sounds.
const SYNTH_GROUPS = ['Bass', 'Synth Lead', 'Piano', 'Keyboard', 'Organ', 'Pad', 'Strings', 'Brass', 'Woodwind', 'Guitar', 'World', 'Mallet', 'Bell', 'Rhythmic', 'SFX'];
const LISTS = [
    { type: 'drum', range: [1, 855], groups: ['Kick', 'Snare', 'Rim', 'Clap', 'Snap', 'Closed HiHat', 'Open HiHat', 'Shaker / Tambourine', 'Ride', 'Crash', 'Tom', 'Bell', 'Conga / Bongo', 'World', 'SFX'] },
    { type: 'synth', range: [856, 1932], groups: SYNTH_GROUPS },
    { type: 'dx', range: [1933, 2032], groups: SYNTH_GROUPS },
];
// Own sounds as presets: bank 32 is the first of 16 with them, so the first is preset 32 * 128 + 1.
export const OWN_PRESETS = [4097, 6144];
const ENTRY = 228, ENTRY_NAME = 25, ENTRY_NAME_LENGTH = 100;

// Seven bytes in eight: the first holds their high bits. The text ends at the first zero.
function textOf(packed) {
    const bytes = packed.flatMap((_, i) => (i % 8 ? [] : packed.slice(i + 1, i + 8).map((b, k) => b | (packed[i] >> (6 - k) & 1) << 7)));
    return Buffer.from(bytes).toString('utf8').split('\0')[0].trim();
}

/** The instrument's own sounds: [{ preset, name, type, group, range (the factory presets of the tracks that play it) }]. */
export async function ownSounds(link) {
    const found = [];
    for (const [engine, { type, range, groups }] of LISTS.entries()) {
        for (const [category, group] of groups.entries()) {
            const bytes = await link.list([0x0c, 0x10 | engine, category]);
            for (let at = 0; at + ENTRY <= bytes.length; at += ENTRY) {
                const preset = (bytes[at] << 7 | bytes[at + 1]) + 1;
                if (preset >= OWN_PRESETS[0] && preset <= OWN_PRESETS[1]) found.push({ preset, name: textOf(bytes.slice(at + ENTRY_NAME, at + ENTRY_NAME + ENTRY_NAME_LENGTH)), type, group, range });
            }
        }
    }
    return found.sort((a, b) => a.preset - b.preset);
}

// Removing is known from the instrument's own app (its name for the address: RemoveSoundAddress) and was tried on a SEQTRAK: the others
// keep their numbers and the audio of the sound goes with it. Nothing is taken for granted:
// the sound must be the one that was meant, no track may play it, and the list is compared afterwards.
const REMOVE = [1, 0x41, 0], REMOVE_MS = 3000, LOOKS = 5;

/** Removes one of the instrument's own sounds for good: { preset, name } as ownSounds gives them. */
export async function removeSound(link, { preset, name }) {
    await assertStill(link);
    const before = await ownSounds(link), wanted = before.find(s => s.preset === preset && s.name === name);
    if (!wanted) throw new SequencerError(`The instrument has no sound "${name}" of its own with the number ${preset} (any more)`);
    for (let track = 0; track < TRACKS; track++) if (await trackSound(link, track) === preset) throw new SequencerError(`Track ${track + 1} plays "${name}": choose another sound there first`);
    let code = 0, after;
    await link.write(CONTENT_MODE, [1]);
    try {
        await pause(link);
        // Not answered: the list tells whether it is gone. It is never sent twice.
        try { code = (await link.transfer(REMOVE, [(preset - 1) >> 7, (preset - 1) & 127], REMOVE_MS)).result; } catch (error) { if (!error.unanswered) throw error; }
    } finally {
        await link.write(CONTENT_MODE, [0]);
        await pause(link);
    }
    for (let i = 0; i < LOOKS; i++) {
        after = await ownSounds(link);
        if (code || !after.some(s => s.preset === preset)) break;
        await pause(link);
    }
    const lost = before.filter(s => s !== wanted && !after.some(a => a.preset === s.preset && a.name === s.name));
    if (lost.length) throw new SequencerError(`The list of the instrument is not as expected: ${lost.map(s => `"${s.name}"`).join(', ')} is not in its place any more. Look at it there before you delete more`);
    if (after.some(s => s.preset === preset)) throw new SequencerError(`The instrument did not delete "${name}"${code ? ` (code ${code})` : ''}`);
    return { preset, name, freeSounds: await freeSounds(link) };
}
const pause = link => new Promise(resolve => setTimeout(resolve, link.settleMs));

/** A name as the instrument can show it: Latin letters without their accents. It may be empty. */
export const cleanName = text => String(text).normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^ -~]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_LENGTH).trim();

/** What is wrong with a sound that is to be made, or null. */
export function soundProblem({ type, category, name, note }) {
    if (!Object.hasOwn(SOUND_TYPES, type)) return `type must be ${Object.keys(SOUND_TYPES).join(' or ')}`;
    if (!SOUND_TYPES[type].includes(category)) return `category of a ${type} sound must be one of: ${SOUND_TYPES[type].join(', ')}`;
    if (typeof name !== 'string' || !/^[!-~][ -~]*$/.test(name) || name.length > NAME_LENGTH) return `the name of a sound is up to ${NAME_LENGTH} Latin letters, digits and signs`;
    if (!Number.isInteger(note) || note < 0 || note > 127) return 'note must be 0 to 127: the note that is heard in the audio';
    return null;
}

export function soundContent({ type, category, name }) {
    const sound = Buffer.from(TEMPLATE), text = Buffer.alloc(NAME_LENGTH);
    text.write(name, 'latin1');
    for (let i = 0; i < NAME_LENGTH; i += 7) { sound[NAME + i / 7 * 8] = 0; text.copy(sound, NAME + i / 7 * 8 + 1, i, i + 7); }
    sound[TYPE] = Object.keys(SOUND_TYPES).indexOf(type);
    sound[CATEGORY] = SOUND_TYPES[type].indexOf(category);
    sound.writeUInt16LE(SOME_NUMBER - FIRST_OWN, WAVE);
    return sound;
}

/** How many more sounds of its own the instrument takes. */
export const freeSounds = link => link.byte(FREE_SOUNDS);

/** Makes a sound of `pcm` (Int16Array, mono, 44100) that plays it as it is on `note`. The number the instrument gave it. */
export async function sendSound(link, pcm, wanted) {
    const problem = soundProblem(wanted);
    if (problem) throw new SequencerError(problem);
    const before = await freeSounds(link);
    if (!before) throw new SequencerError('The instrument has no room for more sounds of its own');
    const last = { kind: SOUND, number: SOME_SOUND, data: [0, 1, 0, 0, ...pack(randomBytes(16)), ...Array(104).fill(0), 0, 1, ...pack(soundContent(wanted))] };
    for (let i = 1; ; i++) {
        let failed = null, answer;
        try { answer = await sendContent(link, pcm, { root: wanted.note, header: HEADER, number: SOME_SOUND, last }); }
        catch (error) { failed = error; }
        const free = failed instanceof SequencerError || !failed ? await freeSounds(link) : before;
        if (!failed && free === before - 1) return { sound: answer.last, freeSounds: free };
        // Never twice: a sound may be there although its answer was lost.
        if (free < before) throw new SequencerError('The instrument has a new sound, but did not confirm all of it: check it there before you send it again');
        // An answer is lost now and then; a refusal stays one.
        if (!failed?.unanswered || i === TRIES) throw failed ?? new SequencerError('The instrument accepted the sound, but does not have it');
    }
}

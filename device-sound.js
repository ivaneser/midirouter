// Own audio as a sound of an instrument: in its list of drum or synth sounds, played over the keys, not on a pad.
//
// It speaks the protocol "patterns-7f1c0c" (device-sequencer.js). Captured from the instrument's own app (2.0.0) and
// compared with github.com/jaeggerr/seqtrak-docs (MIT). A sound is the audio and its waveform (device-sampler.js) and then
// a "sound content" of 1792 bytes: device-sound.bin, as a SEQTRAK gave back a sound its app had made, without a name.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { SequencerError } from './device-sequencer.js';
import { FIRST_OWN, SOME_NUMBER, pack, sendContent } from './device-sampler.js';

const TEMPLATE = readFileSync(new URL('./device-sound.bin', import.meta.url));
const NAME = 0x08, TYPE = 0x6d, CATEGORY = 0x6e, WAVE = 0x1e8;   // found by comparing sounds the app had made
const HEADER = 3, SOUND = 7, SOME_SOUND = 4103;                  // the instrument gives the sound a number itself
const FREE_SOUNDS = [1, 0x10, 9], TRIES = 2;
export const NAME_LENGTH = 28;

// The categories in the order of their numbers in the instrument.
export const SOUND_TYPES = {
    drum: ['kick', 'snare', 'rim', 'clap', 'snap', 'closed hi-hat', 'open hi-hat', 'shaker', 'ride', 'crash', 'tom', 'bell', 'conga', 'world', 'sfx'],
    synth: ['bass', 'synth lead', 'piano', 'keyboard', 'organ', 'pad', 'strings', 'brass', 'woodwind', 'guitar', 'world', 'mallet', 'bell', 'rhythmic', 'sfx'],
};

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

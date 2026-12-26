// The sequencers inside instruments that the router can export DAW clips to and import them from. A device file names its
// sequencer's protocol in `sequencer`; each protocol has a driver here. The router's own logic (which clip is which pattern,
// export and import, copies, pattern switches from the DAW and its songs) lives in device-sequencers.js and works with any of them.
//
// A sampler without a sequencer has a driver here too: its device file names the protocol in `sampler`, and the driver has `link` and
// `sampler`, `sounds` or both. An instrument with both protocols may name two drivers; samplerDriverFor() finds the one for audio.
//
// A driver:
//   limits: { patterns, tracks, maxBeats }   patterns per track, tracks (one per MIDI channel, from 1), longest pattern
//   link(send, options)            the request/reply channel; link.receive(bytes) is true for an answer it was waiting for
//   status(link)                   { playing, ... } of the instrument
//   readPatterns(link, track, patterns)   track and patterns from 0 (patterns omitted: the selected one) ->
//                                  { selected, patterns: [{ pattern, steps (16ths), notes: [{ note, start, dur, velocity, chance? }] }] }
//   writePatterns(link, tracks, { tempo, keep })   tracks: [{ track, clips: [{ pattern, length (beats), notes }] }]; keep(copy) first
//   restorePatterns(link, copy)    puts back what keep() was given
//   problem(clips)                 why clips cannot go into one track, or null
//   selectNow(link, track, pattern)   switches the pattern that plays (timed by the DAW)
// Who plays is the instrument's transport: running, it plays its own patterns; stopped (the router sends it no Start),
// it sounds the notes it is sent. No driver function is needed for it.
// Optional: muteNow(link, track, on), trackSound(link, track) -> the preset the track plays (from 1) or null, enableReplies(link), partType(link, track), setPartType(link, track, value), snapshot(link, track),
//   trackState(link, track) -> { effects: { sndp }, controls: { cc: value }, sound }, quietState(link, tracks) (what it never tells by
//   itself), unasked(bytes) -> { control: { part, cc, value } } | { changed: { part } } | { partType: { part, value } } | { sound: { part } } | { songMode } | { scene } | null.
// Tracks that can cut each other off, such as two hats: setChoke(link, track, on) -> { track: on } of the track and its partner (on: only
//   when both are of one type), chokePairs: [[track, track]] (from 1);
//   quietState gives the same of all of them as `chokes`.
// A song of scenes (limits.scenes, limits.sceneSteps): readScenes(link) -> { project, songMode, scenes: [{ steps (0: automatic),
//   patterns, solo, muted, elements }] }, writeScenes(link, scenes, { project, was, keep }), inSongMode(link), assertNoSongMode(link), setSongMode(link, on); while songMode is on the
//   instrument chooses the patterns of its scenes, except on the tracks that play a song of the DAW.
// Tracks with one sound (oneSound: { type, note }): a track of that type (the `value` of a type in the device file) plays `note` with the
//   sound as it is; every other note is that sound transposed, which the instrument shows as a changed pitch of the step.
// Pads and sounds: the numbers and names of the driver are the only place where the limits of an instrument stand. Audio comes to send()
// mono, 16 bit, at `sampleRate`, at most `maxSeconds` long. For putting audio on pads a driver needs pads, channel, firstNote, maxSeconds,
// sampleRate, status, read, send and put (which cuts the name to what the instrument shows); for sounds types, nameLength, maxSeconds,
// sampleRate, cleanName, problem and send. The others are for the other actions of the pads and of the list of sounds.
// A sampler track (sampler): { pads, channel (from 1), firstNote, status(link) -> { freeSamples, ... }, read(link, pads) -> the pads [{ pad, note (both as people count), name, wave, empty, start, end, loopLength (in samples), ... }], set(link, pad, values, length), load(link, pad, number),
//   mute(link, pads) -> all pads (exactly these are silent now),
//   maxSeconds, sampleRate, send(link, pcm) -> { wave, length } (own audio into the instrument), put(link, pad, { wave, length, name }, values),
//   wave(link, wave) -> Int16Array (own audio out of the instrument) or null }.
// Own audio as a sound of the instrument, played over the keys (sounds): { types: { <type>: [categories] }, nameLength, maxSeconds, sampleRate, free(link),
//   cleanName(text) -> a name it can show (may be empty), fixedNotes: { <type>: the one note on which it plays unchanged } (types played over the keys: left out),
//   presets: [first, last] (the preset numbers of such sounds), list(link) -> [{ preset, name, type, group, range (the factory presets of the tracks that play it) }],
//   remove(link, { preset, name }) -> { preset, name, freeSounds },
//   problem({ type, category, name, note }) -> text or null (note: always the one heard in the audio), send(link, pcm, { type, category, name, note }) -> { sound (its number), freeSounds } }.
import * as p7f1c0c from './device-sequencer.js';
import * as state7f1c0c from './device-state.js';
import * as sampler7f1c0c from './device-sampler.js';
import * as sound7f1c0c from './device-sound.js';

export { SequencerError } from './device-sequencer.js';

// The protocol named by the model bytes 7F 1C 0C of its System Exclusive messages (device-sequencer.js).
const patterns7f1c0c = {
    limits: { patterns: p7f1c0c.PATTERNS, tracks: p7f1c0c.TRACKS, maxBeats: p7f1c0c.MAX_STEPS / 4, scenes: p7f1c0c.SCENES, sceneSteps: p7f1c0c.SCENE_STEPS },
    link: (send, options) => new p7f1c0c.SequencerLink(send, options),
    oneSound: { type: p7f1c0c.DRUM_TYPE, note: 60 },
    status: p7f1c0c.status,
    enableReplies: p7f1c0c.enableReplies,
    async readPatterns(link, track, patterns) {
        const read = await p7f1c0c.readPatterns(link, track, patterns);
        return { ...read, patterns: read.patterns.map(p => ({ ...p, notes: p7f1c0c.notesOf(p.events) })) };
    },
    writePatterns: p7f1c0c.writePatterns,
    restorePatterns: p7f1c0c.restorePatterns,
    problem: p7f1c0c.clipProblem,
    selectNow: p7f1c0c.selectNow,
    muteNow: p7f1c0c.muteNow,
    partType: p7f1c0c.partType,
    setPartType: p7f1c0c.setPartType,
    snapshot: p7f1c0c.snapshot,
    trackState: state7f1c0c.trackState,
    quietState: state7f1c0c.quietState,
    setChoke: state7f1c0c.setChoke,
    chokePairs: state7f1c0c.CHOKE_PAIRS,
    trackSound: p7f1c0c.trackSound,
    unasked: bytes => p7f1c0c.unasked(bytes) ?? state7f1c0c.toldControl(bytes),
    readScenes: p7f1c0c.readScenes,
    inSongMode: p7f1c0c.inSongMode,
    assertNoSongMode: p7f1c0c.assertNoSongMode,
    setSongMode: p7f1c0c.setSongMode,
    writeScenes: p7f1c0c.writeScenes,
    sampler: { pads: sampler7f1c0c.PADS, channel: sampler7f1c0c.TRACK + 1, firstNote: sampler7f1c0c.FIRST_NOTE, status: sampler7f1c0c.samplerStatus, read: sampler7f1c0c.readPads, set: sampler7f1c0c.setPad, mute: sampler7f1c0c.mutePads, load: sampler7f1c0c.loadSample,
        maxSeconds: sampler7f1c0c.MAX_SAMPLE_SECONDS, sampleRate: sampler7f1c0c.SAMPLE_RATE, send: sampler7f1c0c.sendWave, put: sampler7f1c0c.putWave, wave: sampler7f1c0c.readWave },
    sounds: { types: sound7f1c0c.SOUND_TYPES, nameLength: sound7f1c0c.NAME_LENGTH, cleanName: sound7f1c0c.cleanName, fixedNotes: sound7f1c0c.FIXED_NOTES, maxSeconds: sampler7f1c0c.MAX_SAMPLE_SECONDS, sampleRate: sampler7f1c0c.SAMPLE_RATE, free: sound7f1c0c.freeSounds, presets: sound7f1c0c.OWN_PRESETS, list: sound7f1c0c.ownSounds, remove: sound7f1c0c.removeSound, problem: sound7f1c0c.soundProblem, send: sound7f1c0c.sendSound },
};

export const DRIVERS = { 'patterns-7f1c0c': patterns7f1c0c };
export const SEQUENCERS = Object.keys(DRIVERS).filter(name => DRIVERS[name].limits);
export const driverFor = protocol => (Object.hasOwn(DRIVERS, protocol ?? '') ? DRIVERS[protocol] : null);
const takesAudio = driver => Boolean(driver?.sampler || driver?.sounds);
/** The protocols a device file may name in `sampler`. */
export const samplerProtocols = () => Object.keys(DRIVERS).filter(name => takesAudio(DRIVERS[name]));
/** The driver that takes audio for an instrument, by its map: that of `sampler`, else that of `sequencer`. Null: none. */
export function samplerDriverFor(map) {
    const driver = driverFor(map?.sampler ?? map?.sequencer);
    return takesAudio(driver) ? driver : null;
}

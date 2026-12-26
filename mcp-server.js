import { MAX_SECONDS, SampleError, pcmOf } from './samples.js';
import { RATE, analyze, sliceAudio } from './frontend/js/sample-slice.js';
import { buildSysexParamBytes, controlsForPart, deviceOfPort, fixedPart, fixedTracks, partCount } from './frontend/js/synth-catalog.js';
import { deviceChannelKey, validMidiChannel } from './frontend/js/device-channels.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureLag } from './latency-calibration.js';
import { PARTS, ROOT_NOTE, cutPart } from './preset-recording.js';
import { DeviceConfigConflict, DeviceConfigError } from './device-config.js';
import { driverFor, samplerDriverFor } from './sequencer-drivers.js';
import { resolveOutput, findControl, encodeControlValue, decodeControlValue, nrpnControls, encodeNrpnValue, decodeNrpnValue } from './device-catalog.js';

// Minimal MCP server (Streamable HTTP, JSON responses, stateless). It exposes the "MIDI devices"
// section of the UI -- ports, channels, instrument parameters, presets -- and the DAW transport
// to an LLM. Everything goes through `ctx`, which wraps the same router paths the browser uses,
// so the router stays the only owner of the MIDI ports.
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'midirouter', version: '0.1.0' };
const MAX_NOTES = 256;
const MAX_PLAY_SECONDS = 120;

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const DEVICE = { type: 'string', description: 'Output port: id, full name, or a unique part of the name (see list_devices)' };
const NOTE = { type: 'integer', minimum: 0, maximum: 127, description: 'MIDI note. On a drum track with one sound (ownNote in list_devices) it is the pitch of that sound: use ownNote (60) as the standard, see there' };
const CHANNEL = { type: 'integer', minimum: 1, maximum: 16, description: 'MIDI channel 1-16; defaults to the channel set for the device in the UI' };
const SCENES = { type: 'array', maxItems: 16, items: obj({ clips: { type: 'array', maxItems: 16, items: { type: 'integer', minimum: -1, maximum: 15 }, description: '0-based clip for each track in order, -1 silent' }, elements: { type: 'integer', minimum: 0, maximum: 127, description: 'As read' } }, ['clips']) };

export const TOOLS = [
    { name: 'list_devices', description: 'List connected MIDI outputs with model, receive channel, current preset, the first and last preset that can be selected (presetRange) and whether a control map is available. ownNote: this drum track holds one sound, and the note number only sets its pitch: write ownNote (60) for every hit, that is the sound as it was made. Drum map numbers (36 kick, 38 snare, 42 hat) are wrong there: they play it 18-24 semitones too low. Another note is a deliberate change of pitch: use it sparingly, for single accents, fills or tuned percussion, and carefully, 1-5 semitones from ownNote (55-65); further away the sound becomes unnatural. Tracks without ownNote are melodic and take ordinary notes.', inputSchema: obj({}) },
    { name: 'get_device_params', description: 'Control map of a device: every parameter with CC number, range or options, category, description and its current value.', inputSchema: obj({ device: DEVICE, category: { type: 'string', description: 'Only this category (osc, filter, amp, env, fx, mod, ...)' } }, ['device']) },
    { name: 'get_device_state', description: 'Values of a device (by parameter name) plus its current preset. An instrument whose settings the router reads gives its real ones, front-panel changes included; of the others these are the last values sent. The note in the answer tells which.', inputSchema: obj({ device: DEVICE, channel: CHANNEL }, ['device']) },
    { name: 'set_parameter', description: 'Set one parameter by name or CC number. Sliders take the displayed value (signed ranges allowed), dropdowns an option label or index, toggles true/false. The UI knob moves too.', inputSchema: obj({ device: DEVICE, parameter: { type: ['string', 'integer'] }, value: { type: ['number', 'string', 'boolean'] }, channel: CHANNEL }, ['device', 'parameter', 'value']) },
    { name: 'set_parameters', description: 'Set several parameters at once: values maps parameter name (or CC number) to value.', inputSchema: obj({ device: DEVICE, values: { type: 'object', additionalProperties: { type: ['number', 'string', 'boolean'] } }, channel: CHANNEL }, ['device', 'values']) },
    { name: 'get_device_nrpn_params', description: 'NRPN parameter map of a device that has one (every patch parameter, for example operator shapes, full envelopes, matrix sources and destinations), with what its configuration adds: a sound-design guide, FM algorithms (carriers and which operator modulates which through which IM), an init patch. Values are in the synth\'s own units; value is what the router last sent since the preset changed (saved with DAW sessions).', inputSchema: obj({ device: DEVICE, category: { type: 'string', description: 'Only this category (engine, modindex, mixer, operators, envelopes, matrix, lfo, freeenv, stepseq, filter, arp, ...)' } }, ['device']) },
    { name: 'set_nrpn_parameters', description: 'Set NRPN parameters (see get_device_nrpn_params): values maps parameter name (or NRPN number) to value. Sliders take the value in the synth\'s units, dropdowns an option label or value, text a string. from_init sends the whole init patch first (values override it), so a sound is built from scratch whatever was loaded. All names are checked before anything is sent.', inputSchema: obj({ device: DEVICE, values: { type: 'object', additionalProperties: { type: ['number', 'string'] } }, from_init: { type: 'boolean' }, channel: CHANNEL }, ['device', 'values']) },
    { name: 'read_nrpn_patch', description: 'Read the patch the synth is playing now, when the device can send its parameters back (patchRequest in its configuration): name, algorithm with its carriers and modulation connections, and every parameter value. Use it to study a preset before rebuilding a sound, or to check what a patch really is after editing.', inputSchema: obj({ device: DEVICE, channel: CHANNEL, category: { type: 'string', description: 'Only parameters of this category' }, raw: { type: 'boolean', description: 'Return the raw [nrpn, value] pairs instead of decoded values (used to profile presets)' } }, ['device']) },
    { name: 'send_cc', description: 'Send a raw Control Change (cc 1-119 except 32) for things outside the control map, e.g. part volume (7), pan (10, 64 = centre). Prefer set_parameter when the control is listed.', inputSchema: obj({ device: DEVICE, cc: { type: 'integer', minimum: 1, maximum: 119 }, value: { type: 'integer', minimum: 0, maximum: 127 }, channel: CHANNEL }, ['device', 'cc', 'value']) },
    { name: 'send_sysex', description: 'Send a raw System Exclusive message to a device, for settings that have no CC and are not in its control map. bytes: the data bytes 0-127, with or without the leading 0xF0 and trailing 0xF7 (added when missing). Starts and ends are validated; no reply is read.', inputSchema: obj({ device: DEVICE, bytes: { type: 'array', minItems: 1, maxItems: 512, items: { type: 'integer', minimum: 0, maximum: 247 } } }, ['device', 'bytes']) },
    { name: 'list_presets', description: 'Preset catalog of a device (preset number, name, group, tags, description) when one is available; supports a name filter. Sounds the user made or loaded into the instrument (device_sampler action "sound") are at the end, with own: true. preset counts from 1 across all banks, as in the UI: pass it unchanged to select_preset.', inputSchema: obj({ device: DEVICE, query: { type: 'string' }, group: { type: 'string', description: 'Only presets of this sound group' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, ['device']) },
    { name: 'update_preset_info', description: 'Correct the catalog entry of a preset when list_presets shows a wrong description or sound group (for example after listening to it with select_preset and record_audio): group is the sound category (Pad, Bass, Lead, Keys, Organ, FX, ...; use a group already shown by list_presets when one fits), description a short plain text, tags a list of words. Give only what changes; an empty string (or [] for tags) removes it. The name is not changed: it belongs to the device. Saved on this machine only (not in git) and shown in the web page at once.', inputSchema: obj({ device: DEVICE, preset: { type: ['integer', 'string'], description: 'Number from list_presets (counted from 1) or catalog name' }, group: { type: 'string', maxLength: 32 }, description: { type: 'string', maxLength: 300 }, tags: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 24 } } }, ['device', 'preset']) },
    { name: 'select_preset', description: 'Set the preset of a synth on a MIDI channel (default: the device\'s channel); it is kept for that synth and channel and saved with the DAW session. Switch preset: Bank Select + Program Change. preset is the number from list_presets (counted from 1 across all banks, as in the UI; do not subtract 1 or split it into bank and program) or a catalog name. Use this, not Program Change or Bank Select messages, to choose sounds. Returns the preset name when the device reports it.', inputSchema: obj({ device: DEVICE, preset: { type: ['integer', 'string'] }, channel: CHANNEL }, ['device', 'preset']) },
    { name: 'set_device_channel', description: 'Set the MIDI channel the router uses for UI/MCP messages to a device.', inputSchema: obj({ device: DEVICE, channel: CHANNEL }, ['device', 'channel']) },
    { name: 'panic', description: 'All notes off on every output.', inputSchema: obj({}) },
    { name: 'daw_get_state', description: 'DAW state: tempo, transport, record mode, tracks and clips; tracks[].queued is true for a clip chosen while the transport is stopped (it starts with Play); tracks[].song is the song of the track (steps are 0-based clip numbers, -1 a pause of one bar, mode off/fill/play, pos the step playing). In devicePresets, preset is the same number as in the UI, list_presets, select_preset and daw_create_session (counted from 1).', inputSchema: obj({}) },
    { name: 'daw_set_tempo', description: 'Set DAW tempo in BPM (20-300).', inputSchema: obj({ bpm: { type: 'number', minimum: 20, maximum: 300 } }, ['bpm']) },
    { name: 'daw_set_record_mode', description: 'Record mode: none (play), replace or overdub.', inputSchema: obj({ mode: { enum: ['none', 'replace', 'overdub'] } }, ['mode']) },
    { name: 'daw_transport', description: 'Start, pause or stop the DAW transport. Pause keeps the position (play carries on from it); stop starts over.', inputSchema: obj({ action: { enum: ['play', 'pause', 'stop'] } }, ['action']) },
    { name: 'daw_trigger_pad', description: 'Press a clip pad (0-based track and slot): starts/stops recording or playback according to the record mode. While the transport is stopped a pressed clip is only queued (tracks[].queued in daw_get_state) and sounds when daw_transport play starts every queued clip together. While a song plays, pressing a clip by hand ends the song (its order is kept) and switches to that clip.', inputSchema: obj({ track: { type: 'integer', minimum: 0, maximum: 15 }, slot: { type: 'integer', minimum: 0, maximum: 15 } }, ['track', 'slot']) },
    { name: 'daw_sessions', description: 'List, save, load or delete DAW sessions (clips plus instrument presets and parameter values). Saving under an existing name replaces it (overwritten: true in the answer).', inputSchema: obj({ action: { enum: ['list', 'save', 'load', 'delete'] }, name: { type: 'string' } }, ['action']) },
    { name: 'daw_reset', description: 'Reset the DAW session: stop playback and transport, erase all clips, restore the default 6 tracks x 2 clips and Play mode. Does not change device presets or channels.', inputSchema: obj({}) },
    { name: 'daw_set_layout', description: 'Set the number of tracks (1-16) and/or clips per track (1-16). Stops playback; existing clips beyond the new size are dropped.', inputSchema: obj({ tracks: { type: 'integer', minimum: 1, maximum: 16 }, slots: { type: 'integer', minimum: 1, maximum: 16 } }) },
    { name: 'daw_set_track_channel', description: 'Set the MIDI channel a track plays on, also for an empty track; its recorded notes move to that channel. A track holds only a channel and notes: the sound belongs to the synth on that channel (select_preset with device and channel). Give channel, or a device to use its channel ("<device> part 2" for a part). Arming the track later lets the next recording take the channel of the incoming notes.', inputSchema: obj({ track: { type: 'integer', minimum: 0, maximum: 15 }, channel: CHANNEL, device: DEVICE }, ['track']) },
    { name: 'daw_create_session', description: 'Make a whole new DAW session in one call and save it: choose the sound of each synth on its MIDI channel, create the tracks (each plays one channel) with their melodies as clips, and save under name. Replaces the current DAW session (save it first with daw_sessions if it matters). A track may carry a song (clip order, see daw_set_song), and scenes may combine the clips of the tracks (see daw_scenes); nothing of the session before stays. See list_devices and list_presets for devices and sounds. Several instruments of a multitimbral synth go on different channels. Everything is checked before anything changes.', inputSchema: obj({
        name: { type: 'string', description: 'Session name: Latin letters, digits, space, . _ -' }, tempo: { type: 'number', minimum: 20, maximum: 300 }, beats_per_measure: { type: 'integer', minimum: 1, maximum: 16 }, overwrite: { type: 'boolean', description: 'Replace a session of the same name' },
        instruments: { type: 'array', minItems: 1, maxItems: 32, items: obj({ device: DEVICE, channel: CHANNEL, preset: { type: ['integer', 'string'], description: 'Preset number exactly as in list_presets (counted from 1) or preset name' } }, ['device', 'channel']) },
        tracks: { type: 'array', minItems: 1, maxItems: 16, items: obj({ channel: CHANNEL, clips: { type: 'array', maxItems: 16, items: obj({ bars: { type: 'integer', minimum: 1, maximum: 64 }, steps: { type: 'integer', minimum: 1, maximum: 128, description: 'Length in 16th steps instead of whole bars (as a pattern of an instrument\'s own sequencer, 1-128)' }, notes: { type: 'array', minItems: 1, maxItems: 1024, items: obj({ note: NOTE, start: { type: 'number', minimum: 0, description: 'Beats from the clip start' }, duration: { type: 'number', exclusiveMinimum: 0, description: 'Beats' }, velocity: { type: 'integer', minimum: 1, maximum: 127 }, probability: { type: 'integer', minimum: 1, maximum: 100, description: 'Percent chance the note plays on each pass (default 100)' } }, ['note', 'start', 'duration']) } }, ['notes']) }, song: { type: 'array', maxItems: 256, items: { anyOf: [{ type: 'integer', minimum: -1, maximum: 15 }, { type: 'string', enum: ['00'] }] }, description: 'Optional song: 0-based numbers of this track\'s clips in the order they play round and round, e.g. [0, 1, 1, 2]; "00" (or -1) is a pause of one bar, e.g. [0, "00", "00", 1]. Start it later with daw_set_song' } }, ['channel']) },
        scenes: { ...SCENES, description: 'Optional scenes, in the order their song plays them: for each a clip number (0-based) or -1 for every track in the order of tracks. Start one with daw_scenes launch, or all one after another with daw_scenes song' },
    }, ['name', 'instruments', 'tracks']) },
    { name: 'daw_set_clip', description: 'Write a looping clip without recording. Give device (its channel is used) or channel. notes: [{note, start beats, duration beats, velocity, probability %}], beat 0 = clip start, so the 4th bar of 4/4 begins at beat 12; a note must begin before the end of the clip. Length rounds up to whole bars (or set bars, or steps: 1-128 16ths for any length). Start it with daw_trigger_pad once daw_transport play is running.', inputSchema: obj({
        track: { type: 'integer', minimum: 0, maximum: 15 }, slot: { type: 'integer', minimum: 0, maximum: 15 }, device: DEVICE, channel: CHANNEL, bars: { type: 'integer', minimum: 1, maximum: 64 }, steps: { type: 'integer', minimum: 1, maximum: 128, description: 'Length in 16th steps instead of whole bars (as a pattern of an instrument\'s own sequencer, 1-128)' },
        notes: { type: 'array', maxItems: 1024, items: obj({ note: NOTE, start: { type: 'number', minimum: 0 }, duration: { type: 'number', exclusiveMinimum: 0 }, velocity: { type: 'integer', minimum: 1, maximum: 127 }, channel: { type: 'integer', minimum: 1, maximum: 16, description: 'Optional per-note MIDI channel, so one clip can drive several parts' }, probability: { type: 'integer', minimum: 1, maximum: 100, description: 'Percent chance the note plays on each pass (default 100)' } }, ['note', 'start', 'duration']) },
    }, ['track', 'slot', 'notes']) },
    { name: 'daw_clear_clip', description: 'Erase one clip (stops it first).', inputSchema: obj({ track: { type: 'integer', minimum: 0, maximum: 15 }, slot: { type: 'integer', minimum: 0, maximum: 15 } }, ['track', 'slot']) },
    { name: 'daw_scenes', description: 'Scenes: fixed combinations of clips, one for each track, started together (daw_get_state shows them as scenes). action "set": scenes is the whole list anew; "launch": start scene (0-based): every track changes to its clip at the same moment, when the longest clip that plays ends; -1 silences the track; a track that plays its own song (daw_set_song) keeps following it; "song": with on true the scenes play one after another by themselves, round and round (each as long as its longest clip), from the scene that plays or the first, and the songs of the tracks are off; on false: the songs that were on start again together when the scene ends, the other tracks go on with the clips of the scene, and scenes are launched by hand again. With the transport stopped the clips are queued for Play. device_sequencer send_scenes / import_scenes exchange them with an instrument that has scenes.', inputSchema: obj({ action: { type: 'string', enum: ['set', 'launch', 'song'] }, on: { type: 'boolean' }, scene: { type: 'integer', minimum: 0, maximum: 15 }, scenes: SCENES }, ['action']) },
    { name: 'daw_set_song', description: 'Song of a track: the order in which it plays its clips, round and round. steps: 0-based clip numbers of the track (the same slot as daw_set_clip and daw_trigger_pad; the page shows them from 01), e.g. [0, 1, 1, 2] plays clip 0, clip 1 twice, clip 2, then starts over; [] forgets the song. Only clips with notes. Each step plays its clip once through. "00" (or -1) is a pause: the track plays nothing for one bar; several in a row make a longer one, e.g. [0, "00", "00", 1] (the page shows 00×2; daw_get_state gives -1). A song needs at least one clip. On the page a song can also be recorded live: Song on a track while the transport plays, then each pass of the clip it plays adds that clip, and each bar it is silent (after Pause or stopping the clip) a pause. play (default true) starts it at once, or queues it when the transport is stopped, so daw_transport play starts it with the other queued clips; pressing a clip by hand leaves the song. Either the tracks play songs of their own or the scenes play theirs: starting a song here ends the song of the scenes (daw_scenes), and the songs it had switched off come back too. It is saved with the session and shown in daw_get_state as tracks[].song.', inputSchema: obj({ track: { type: 'integer', minimum: 0, maximum: 15 }, steps: { type: 'array', maxItems: 256, items: { anyOf: [{ type: 'integer', minimum: -1, maximum: 15 }, { type: 'string', enum: ['00'] }] } }, play: { type: 'boolean' } }, ['track', 'steps']) },
    { name: 'device_sequencer', description: 'The sequencer inside an instrument (list_devices shows sequencer: { patterns, tracks, maxBeats } where there is one, with its limits): it keeps patterns and plays them itself; the same actions work for every instrument whose sequencer the router knows. action: "status" (project, tempo, playing, followsMidiClock); "read" the patterns of a track; "write" notes into one pattern; "send_tracks" writes DAW tracks (their clips with notes become patterns 1, 2, ... of the instrument track with the same channel; a session started with Play on the instrument then lets it play them, the router following and silent there; a session started with daw_transport play plays every track from the router, the instrument only sounding the notes and not starting its sequencer); "replace_project" makes the whole project chosen on the instrument anew from daw_tracks (a session just loaded): every pattern of every instrument track is overwritten, the clips with notes of the DAW track with that channel become patterns 1, 2, ..., every other pattern is emptied, and the DAW tempo is set (set_tempo:false keeps the tempo of the instrument); one copy of the old project is kept (restore); the samples kept with the session go on the pads of its sampler (samples, samplesError; stop the DAW first), the scenes of the DAW, if any, become its scenes (scenesError tells why not; restore_scenes puts the old ones back); its song mode is left meanwhile and entered again at the end (songModeLeft: true when that failed); takes a minute or more; ask the user first; "take_back" forgets that the tracks are on the instrument (the router plays them always); "import_tracks" reads all patterns of the instrument track with the channel of each DAW track back into its clips (pattern k into the clip sent as pattern k, further patterns into empty clips; a sent pattern that is empty now empties its clip; overwrites those clips, writes nothing to the instrument, needs its sequencer stopped) (the track stays on the instrument when pattern k lands in the k-th clip with notes); "import_project" reads the whole project chosen on the instrument into the session: every pattern with notes of every instrument track becomes the clip with its number on the DAW track of that channel (a track is added when there is none), with its sound and the tempo (set_tempo:false keeps the tempo of the DAW), and its scenes become the scenes of the DAW; the other clips and the songs of the tracks on the channels of the instrument are deleted, so save the session or ask the user first; needs the DAW and its sequencer stopped; "restore" puts back what was there before the last write (or the copy named in backup); "play" / "stop" only this instrument; "enable_replies" switches on its USB setting Transmit System Exclusive, without which nothing can be read or written (ask the user first). Writing replaces the pattern in the project that is chosen on the instrument, after keeping a copy, and needs its sequencer stopped. With sequencer protocol patterns-7f1c0c: 6 patterns of at most 32 beats per track; drum tracks (1-7) keep one note per 16th step and a note probability as the nearest of 100, 88, 75, 63, 50, 38, 25, 13 %; other tracks of the instrument have no probability (chanceLeftOut counts such notes). The router gives the MIDI clock to all devices. Play on any device starts the whole session: the router starts too, sends Start to the other devices, switches clips, and leaves every track on the channels of devices with patterns of their own to them (exported or not); Stop there stops it. daw_transport play starts no device: every track plays from the router. "choke" (track, on) lets two tracks of a pair cut each other off, as an open and a closed hat do: only the hats 1 and 2 and the percs 1 and 2 of an instrument that has such pairs, only while both have the same track type, and the switch is one for both (another track is refused, with the tracks that have it); for the pads of the sampler see device_sampler; "set_track_type" makes a track that can change its type (list_devices gives its trackTypes, for example Drum and Synth) the type in track_type: the instrument deletes all patterns of that track (a copy is kept, see restore) and loads the first preset of the new type; its presets (presetRange) follow the type. Ask the user first. With scenes in its limits the instrument has a song: scenes (a pattern for every track) it plays in their order when the user puts it in song mode. "send_scenes" makes them anew from the scenes of the DAW (see daw_scenes; a copy is kept; export the tracks first, its sequencer stopped; its song mode is left for the writing and entered again; the instrument saves its project by itself), "import_scenes" reads them into the DAW instead of its scenes, "restore_scenes" puts the copy back on the instrument.', inputSchema: obj({
        device: DEVICE, action: { enum: ['status', 'read', 'write', 'send_tracks', 'replace_project', 'import_tracks', 'import_project', 'take_back', 'restore', 'play', 'stop', 'enable_replies', 'set_track_type', 'choke', 'send_scenes', 'import_scenes', 'restore_scenes'] },
        on: { type: 'boolean', description: 'choke: true or false' },
        track_type: { type: 'string', description: 'set_track_type: one of the trackTypes list_devices gives for the track' },
        track: { type: 'integer', minimum: 1, maximum: 16, description: 'read, write: track of the instrument, from 1; may be left out when device names a part' },
        patterns: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'integer', minimum: 1, maximum: 6 }, description: 'read: pattern numbers; default the selected one' },
        pattern: { type: 'integer', minimum: 1, maximum: 6, description: 'write: pattern number' }, beats: { type: 'number', minimum: 0.25, maximum: 32, description: 'write: length; default whole bars of 4' },
        notes: { type: 'array', maxItems: 1024, items: obj({ note: NOTE, start: { type: 'number', minimum: 0 }, duration: { type: 'number', exclusiveMinimum: 0 }, velocity: { type: 'integer', minimum: 1, maximum: 127 }, probability: { type: 'integer', minimum: 1, maximum: 100, description: 'Percent chance the note plays on each pass (default 100)' } }, ['note', 'start', 'duration']), description: 'write: as in daw_set_clip' },
        daw_tracks: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'integer', minimum: 0, maximum: 15 }, description: 'send_tracks, replace_project, import_tracks, take_back: 0-based DAW tracks' }, set_tempo: { type: 'boolean', description: 'send_tracks: also give the instrument the DAW tempo (replace_project does unless false); import_project: false keeps the DAW tempo' },
        backup: { type: 'string', description: 'restore: name returned by a write' },
    }, ['device', 'action']) },
    { name: 'daw_stop_clip', description: 'Stop the clip playing on a track.', inputSchema: obj({ track: { type: 'integer', minimum: 0, maximum: 15 } }, ['track']) },
    { name: 'daw_track', description: 'Track controls: add_track, remove_track, add_clip (append a clip to the track), arm, mute or solo (arm/mute/solo toggle).', inputSchema: obj({ action: { enum: ['add_track', 'remove_track', 'add_clip', 'arm', 'mute', 'solo'] }, track: { type: 'integer', minimum: 0, maximum: 15 } }, ['action']) },
    { name: 'daw_set_loop_bars', description: 'Master loop length in bars (1-64); every clip then repeats for exactly this long.', inputSchema: obj({ bars: { type: 'integer', minimum: 1, maximum: 64 } }, ['bars']) },
    { name: 'preset_to_sampler', description: 'Take one clean note of a synth preset and put it into a sampler (any connected one: list_devices shows sampler): on a pad, or as a sound played over the keys. The synth need not be connected: the note is cut out of the recording that exists of the preset (list_patch_sounds). Give pad OR type; with neither nothing is sent and the answer has a download address of the WAV, with its root note in it, for any other sampler. It changes the project or the sounds of the user: ask first unless they asked for it. Sending needs the DAW and the sequencer of the instrument stopped.', inputSchema: obj({
        source: { type: 'string', description: 'The instrument of the preset, as in list_patch_sounds' }, preset: { type: ['integer', 'string'], description: 'Its number (from 1) or name' },
        part: { type: 'string', enum: PARTS, description: 'note (default): MIDI 60 alone. chord: the whole recording, 48, 52, 55, 60 one after another, NOT together' },
        device: { type: 'string', description: 'The sampler; may be left out when only one is connected' },
        pad: { type: 'integer', minimum: 1, description: 'Put it on this pad' },
        type: { type: 'string', description: 'Or make it a sound of this kind (sampler.sounds in list_devices)' }, category: { type: 'string', description: 'Of the sound; a wrong one is answered with the list. Default: the first' },
        title: { type: 'string', description: 'Name in the sampler (default: the preset name)' },
        name: { type: 'string', description: 'Keep it in the router too, as an own sample of this name' }, replace: { type: 'boolean', description: 'May replace the own sample of this name' },
        normalize: { type: 'boolean', description: 'false: leave it as loud as it is (default true: -1 dB)' },
    }, ['source', 'preset']) },
    { name: 'device_sampler', description: 'The sampler track inside an instrument (list_devices shows sampler: { pads, channel, firstNote } where there is one) and the own samples of the router. The pads: "read" them (sample, level, pan, pitch, points and so on; own: a sample of the user); "find" factory samples by words in query (name or group), "load" one by its number on a pad; "set" values of a pad; "undo" the last sample put on a pad. A DAW session keeps what is on the pads (saved with daw_sessions, audio of own samples too): "restore" puts the samples of the open session back on the pads, for example after the project on the instrument was deleted or changed (stop the DAW and the sequencer first; missing audio is told in failed); a save leaves those it had when most pads have other samples that did not come through the router, and "keep" then keeps what is on them now (it replaces the kept ones: ask first). The own samples (mono, up to 3 minutes each, cut here): "list"; "record" what the router hears, from the first sound until 1.5 s of silence (start the sound within max_seconds, for example with play_notes in a parallel call, or ask the user to play); "import" a WAV file as wav_base64 (large files: POST the WAV to http://<router>:3000/samples?name=<name>); "analyze" tells its length, level and hits (time, strength 0-1), to decide where to cut; "slice" cuts it by method "hits" (count strongest), "equal" (count parts), "beats" (beats long at bpm) or "at" (seconds where pieces begin, or [from, to] for each) and gives the pieces; with pad they go to the instrument, on the pads from pad on; "send" puts one piece (from, to in seconds; without them all of it) on one pad; "sound" makes one piece a new sound in the list of the instrument instead, which plays over the keys (type drum or synth, category, note: the note heard in the audio, title: its name): no pad and no track changes, the user picks it on the instrument, so ask first unless they asked for it; "preset_sample" takes the recording that exists of a preset of any profiled synth (list_patch_sounds: choose there by description; source is its instrument, preset its number or name; the synth need not be connected) and puts it on pad, cut to what a pad holds, or without pad (or with name) keeps it as an own sample; from and to choose a piece for the pad. It is the whole recording: four notes one after another (MIDI 48, 52, 55, 60), not together. For one clean note of a preset, on a pad or as a sound, use the tool preset_to_sampler instead. "preset_note" makes a new recording of any one note: it selects preset (none: the sound it has now) on source, a connected output (channel), turns its arpeggiator off, plays the one note (default 60) for hold seconds, records it from the audio input as an own sample (name) and puts the synth back to the preset it had, which drops unsaved changes of its sound: ask first; with type it also makes the recording a sound of device (type, category, title, as in "sound"). The synth must be heard on the audio input (audio_input) and nothing else may sound; "delete_sound" deletes such a sound from the instrument for good (a sound of the user that list_presets shows with own: true; other projects and sessions may use it, and it cannot be put back: always ask the user first, naming it); "delete" one (ask the user first). What to bring is the same for all three places: a WAV of 8-32 bit or float, any rate, mono or stereo (other formats: convert first, for example with ffmpeg); the router makes it mono, 16 bit, 44100 Hz, at -1 dB. A pad and a sound each hold up to 16 s; cut away silence before the beginning with from, or the key answers late. How the places differ: a pad plays its sample on its one note (melody: use a synth sound; values set it, loop and oneShot too; its name may have any letters); a drum sound is one hit, note stays 60; a synth sound is played over the keys, so bring one single steady note without a chord or melody, and give the note that is heard in it, or it plays out of tune; sounds do not loop and take no values. Sending needs the DAW and the sequencer of the instrument stopped and takes about 2 s for a second of audio. Play a pad with play_notes on the channel and note of the pad. The instrument keeps the pads only when the user saves the project on it: say so. Changing a pad changes the project of the user: ask first unless they asked for it.', inputSchema: obj({
        device: { ...DEVICE, description: 'The instrument; not needed for list, record, import, analyze, delete and slice without pad' },
        action: { type: 'string', enum: ['read', 'find', 'load', 'set', 'undo', 'restore', 'keep', 'list', 'record', 'import', 'analyze', 'slice', 'send', 'sound', 'delete', 'delete_sound', 'preset_sample', 'preset_note'] },
        source: { type: 'string', description: 'preset_sample: instrument as in list_patch_sounds; preset_note: the output that plays, as device in the other tools' }, preset: { type: ['integer', 'string'], description: 'preset_sample, preset_note: number (from 1) or name' }, channel: { ...CHANNEL, description: 'preset_note: channel of source' }, hold: { type: 'number', minimum: 0.1, maximum: 12, description: 'preset_note: seconds the key is held (default 3); a sound does not loop, so it cannot last longer than this and its release' }, velocity: { type: 'integer', minimum: 1, maximum: 127, description: 'preset_note: default 100' },
        sound: { type: ['integer', 'string'], description: 'delete_sound: number or name of an own sound, from list_presets' },
        pad: { type: 'integer', minimum: 1, maximum: 16 }, sample: { type: 'integer', description: 'load: number of the factory sample (find)' }, query: { type: 'string' },
        values: { type: 'object', description: 'set, send, slice: level 0-127, pan -63..63, pitch -24..24 (semitones), fine -64..63, attack 0-127, release 0-127, choke 0-127 (a pad cuts off the sound of the other pads with the same number; 0: off, the pads sound together; the same number on all pads: every sample stops the one before it), eqLow / eqHigh -12..12 (dB), start / end / loopLength (seconds), loop, oneShot (true: a note plays it to the end; false: while it is held), muted' },
        name: { type: 'string', description: 'Name of the own sample' }, replace: { type: 'boolean', description: 'record, import, preset_sample, preset_note: may replace the sample of this name' }, title: { type: 'string', description: 'send, slice, sound, preset_sample: name in the instrument instead of the name of the sample (a sound: up to 28 Latin letters)' },
        type: { type: 'string', enum: ['drum', 'synth'], description: 'sound, preset_note: the list it goes to' }, category: { type: 'string', description: 'sound: such as kick, snare, bass, piano, pad (a wrong one is answered with the list)' }, note: { type: 'integer', minimum: 0, maximum: 127, description: 'sound: the MIDI note heard in the audio; preset_note: the note to play (default 60, C4)' },
        wav_base64: { type: 'string', description: 'import: a WAV file, 8-32 bit or float, any rate, mono or stereo, up to 3 minutes' }, max_seconds: { type: 'number', minimum: 1, maximum: 180 },
        method: { type: 'string', enum: ['hits', 'equal', 'beats', 'at'] }, count: { type: 'integer', minimum: 1, maximum: 64 }, bpm: { type: 'number' }, beats: { type: 'number' }, at: { type: 'array', description: '[0.5, 1.2] or [[0.5, 0.9], [1.2, 1.6]]' },
        from: { type: 'number' }, to: { type: 'number' }, normalize: { type: 'boolean', description: 'false: leave it as loud as it is (default true: the loudest piece at -1 dB, the others as loud to it as they were)' },
    }, ['action']) },
    { name: 'audio_input', description: 'The sound card the router records from: the source of record_audio, record_song, analyze_audio, render_patch_sample and calibrate_latency (all of them hear this input), and of the listen page. Without input: the current choice, its state and the sound cards that can record. input: "auto" (the router picks a USB interface) or a card from that list by id or name (as the list gives them); the same as the Input list of the Audio panel, for every page.', inputSchema: obj({ input: { type: 'string', maxLength: 60, description: 'auto, or a sound card id or name' } }) },
    { name: 'daw_set_clock', description: 'Master clock. source: internal (the router is clock master) or external (follow the MIDI input named port). output: send MIDI clock to devices on or off.', inputSchema: obj({ source: { enum: ['internal', 'external'] }, port: { type: 'string', description: 'Input port name for external source' }, output: { type: 'boolean' } }) },
    { name: 'daw_set_metronome', description: 'Metronome on/off and beats per measure (1-16), which sets the bar length.', inputSchema: obj({ enabled: { type: 'boolean' }, beats_per_measure: { type: 'integer', minimum: 1, maximum: 16 } }) },
    { name: 'calibrate_latency', description: 'Measure how far a melody played through the DAW lags the metronome click and set the Audio offset so they sound together. Needs the audio input to hear both the click and the synth (mixed into the interface input). It plays a test note on every beat in a temporary clip (the device gets a plain sine sound for the test and its preset is selected again afterwards), records the input, finds the click and note onsets, applies the correction and measures again. Takes about 15 s per round. Set apply:false to only measure.', inputSchema: obj({ device: DEVICE, channel: CHANNEL, note: { type: 'integer', minimum: 36, maximum: 84, description: 'Test note, default 57 (A3, 220 Hz)' }, bpm: { type: 'number', minimum: 60, maximum: 180, description: 'Default 120' }, rounds: { type: 'integer', minimum: 1, maximum: 5, description: 'Measure-correct rounds, default 3' }, apply: { type: 'boolean', description: 'Default true: change the Audio offset' }, from_offset: { type: 'integer', minimum: -200, maximum: 200, description: 'Start the first round at this Audio offset (ms) instead of the current one, to check that the measurement follows it' } }, ['device']) },
    { name: 'daw_set_quantize', description: 'Quantize grid for recorded takes in beats: 0 (off), 0.125, 0.25, 0.5, 1 or 2.', inputSchema: obj({ beats: { enum: [0, 0.125, 0.25, 0.5, 1, 2] } }, ['beats']) },
    { name: 'set_device_part', description: 'Add or move a part of a multitimbral instrument (e.g. part 2 on channel 6), or remove it. Afterwards address it as "<device> part <n>".', inputSchema: obj({ device: DEVICE, part: { type: 'integer', minimum: 1, maximum: 16 }, channel: CHANNEL, remove: { type: 'boolean' } }, ['device', 'part']) },
    { name: 'get_device_config_guide', description: 'How to write a device configuration file: the JSON format that teaches the router a new MIDI instrument (port names, controls with CC numbers, layout, parts, presets), with an example. Read it before import_device_config.', inputSchema: obj({}) },
    { name: 'import_device_config', description: 'Add a new instrument to the router from a configuration file (see get_device_config_guide), so it gets its panel in the UI and its parameters and presets in these tools. Nothing is sent to the instrument. Every problem in the file is reported at once. device: use the configuration for this connected port, also when its name is not listed in match. If it would replace an existing configuration, nothing is changed and the reason is returned: repeat with replace true only when the user wants that.', inputSchema: obj({ config: { type: ['object', 'string'], description: 'The configuration as an object, or the JSON text of the file' }, device: DEVICE, replace: { type: 'boolean' } }, ['config']) },
    { name: 'export_device_config', description: 'The configuration file of an instrument: a starting point for a similar one, or to keep in a library. The preset list and stored patches can be long and are left out unless presets is true (presetsLeftOut tells how many).', inputSchema: obj({ device: DEVICE, id: { type: 'string', description: 'Instead of device: the id from list_device_configs, also for an instrument that is not connected' }, presets: { type: 'boolean' } }) },
    { name: 'list_device_configs', description: 'Instruments the router has a configuration for, with the port names they are recognized by and the connected ports that use them; also connected outputs without any. inLibrary: instruments whose configuration is imported by itself when they are connected.', inputSchema: obj({}) },
    { name: 'remove_device_config', description: 'Remove the configuration of an instrument from the router. Export it first when the user may want it back; one that is in the router\'s library comes back by itself when the instrument is connected anew.', inputSchema: obj({ id: { type: 'string' } }, ['id']) },
    { name: 'play_notes', description: 'Play timed notes on a device now. An armed DAW recording captures them. notes: [{note 0-127, start beats, duration beats, velocity 1-127}].', inputSchema: obj({
        device: DEVICE, channel: CHANNEL, bpm: { type: 'number', minimum: 20, maximum: 300 },
        notes: { type: 'array', maxItems: MAX_NOTES, items: obj({ note: NOTE, start: { type: 'number', minimum: 0 }, duration: { type: 'number', exclusiveMinimum: 0 }, velocity: { type: 'integer', minimum: 1, maximum: 127 } }, ['note', 'start', 'duration']) },
    }, ['device', 'notes']) },
];

// Compact profile (/mcp?profile=compact): the rarely needed tools are left out of tools/list (they can still be
// called by name; describe_tool gives the full definition) and every definition loses what an LLM can do without.
const ADVANCED_TOOLS = new Set([
    'calibrate_latency', 'send_sysex', 'set_device_part', 'daw_reset', 'daw_set_layout', 'daw_track', 'daw_clear_clip',
    'daw_stop_clip', 'daw_trigger_pad', 'daw_scenes', 'daw_set_loop_bars', 'daw_set_clock', 'daw_set_metronome', 'daw_set_quantize',
    'daw_set_record_mode', 'profile_patch', 'profile_device', 'profile_attached_synth', 'probe_patch_params',
    'refresh_patch_sample', 'render_patch_sample', 'get_patch_sample', 'start_recording', 'stop_recording',
    'device_sequencer', 'device_sampler', 'get_device_config_guide', 'import_device_config', 'export_device_config', 'list_device_configs', 'remove_device_config',
]);
const DESCRIBE_TOOL = { name: 'describe_tool', description: 'Full description and input schema of any tool by name, including the advanced tools left out of this list.', inputSchema: obj({ name: { type: 'string' } }, ['name']) };

function compactTool(tool) {
    const shrink = value => {
        if (Array.isArray(value)) return value.map(shrink);
        if (!value || typeof value !== 'object') return value;
        const out = {};
        for (const [key, inner] of Object.entries(value)) {
            if (key === 'title' || (key === 'additionalProperties' && inner === false) || (key === 'required' && Array.isArray(inner) && !inner.length)) continue;
            out[key] = key === 'description' && typeof inner === 'string' ? shortDescription(inner) : shrink(inner);
        }
        return out;
    };
    return shrink(tool);
}
function shortDescription(text) {
    if (text === DEVICE.description) return 'Output (see list_devices)';
    if (text === CHANNEL.description) return 'MIDI channel; default: the device\'s';
    return text;
}

class ToolError extends Error {}

// A song step as the tools take it: a 0-based clip number, or "00" (or -1) for a pause of one bar (-1 in the DAW).
const songStep = step => (step === '00' || step === -1 ? -1 : step);

export function createMcpServer(ctx) {
    const outputs = () => ctx.getOutputs();
    // "<device> part 3" selects part 3 of a multitimbral instrument (its own channel).
    const resolve = device => {
        const match = /^(.*?)[\s#:_-]*part[\s#:_-]*(\d{1,2})$/i.exec(String(device ?? '').trim());
        const output = resolveOutput(outputs(), match ? match[1] : device);
        if (!match) return output;
        const part = Number(match[2]);
        if (!partCount(ctx.catalog.forPort(output.name)?.model)) throw new ToolError(`"${output.name}" is not multitimbral`);
        if (!ctx.getParts(output.name).some(p => p.part === part)) throw new ToolError(`part ${part} is not added; add it in the UI or use list_devices`);
        return { ...output, part };
    };
    const channelFor = (output, channel) => {
        if (channel === undefined) return ctx.getChannel(output.name, output.part);
        if (!validMidiChannel(channel)) throw new ToolError('channel must be 1-16');
        return channel;
    };
    const catalogFor = output => {
        const entry = ctx.catalog.forPort(output.name);
        if (!entry) throw new ToolError(`no control map for "${output.name}" (list_device_configs shows the known instruments; import_device_config adds one)`);
        return entry;
    };
    // The sounds the user made or loaded into the instrument: presets beside the catalog.
    const ownSounds = output => ctx.ownSounds?.(output.name) ?? [];
    const playsOwn = (track, sound) => !track || String(track.presets) === String(sound.range);
    // A preset given by number or catalog name -> its 1-based global number.
    // A fixed track (found by its part or channel) takes only the presets of its own engine.
    const presetNumber = (output, preset, channel) => {
        const entry = ctx.catalog.forPort(output.name);
        const track = fixedPart(output.name, output.part ?? channel);
        let number = preset;
        if (typeof preset === 'string' && !/^\d+$/.test(preset.trim())) {
            const wanted = preset.trim().toLowerCase();
            const matches = [...Object.entries(entry?.presets?.presets || {}), ...ownSounds(output).filter(s => playsOwn(track, s)).map(s => [s.preset, s])].filter(([, p]) => p.name.toLowerCase() === wanted);
            if (matches.length !== 1) throw new ToolError(matches.length ? `preset name "${preset}" is not unique; use its number` : `unknown preset "${preset}" (use list_presets)`);
            number = Number(matches[0][0]);
        }
        number = Number(number);
        const own = ownSounds(output).find(s => s.preset === number);
        if (own && track?.presets && !playsOwn(track, own)) throw new ToolError(`${track.name} does not play ${own.type} sounds`);
        if (own && (!track || track.presets)) return number;
        const limit = entry?.map.presetName?.programs ?? 128;
        if (!Number.isInteger(number) || number < 1 || number > limit) throw new ToolError(`preset must be 1-${limit}${ownSounds(output).length ? ' or one of its own sounds in list_presets' : ''}`);
        if (track && !track.presets) throw new ToolError(`${track.name} has no presets to select`);
        if (track && (number < track.presets[0] || number > track.presets[1])) throw new ToolError(`${track.name} plays presets ${track.presets[0]}-${track.presets[1]} only`);
        return number;
    };
    // Notes as the tools take them -> as the DAW stores them.
    // The note with which a drum track of one sound plays that sound as it is, or null on every other track. Another note
    // would transpose the sound (a drum map's kick, 36, two octaves down) and mark the step as changed.
    const ownNote = (output, part) => {
        const own = driverFor(ctx.catalog.forPort(output.name)?.map.sequencer)?.oneSound;
        const track = own && fixedPart(output.name, part);
        const type = track?.types?.find(t => t.name === track.type) ?? track?.types?.[0];
        return type?.value === own?.type && type ? own.note : null;
    };
    // The same for what plays on a channel: `sounds` are the sounds of the session ({ output, channel }). Null when an
    // instrument that needs the real notes plays there too.
    const ownNoteOf = sounds => channel => {
        const notes = sounds.filter(s => s.channel === channel).map(s => ownNote(s.output, channel));
        return notes.length && notes.every(n => n !== null) ? notes[0] : null;
    };
    const sessionSounds = () => (ctx.getDawState()?.devicePresets ?? []).flatMap(p => {
        const output = outputs().find(o => deviceChannelKey(o.id) === deviceChannelKey(p.target));
        return output ? [{ output, channel: p.channel }] : [];
    });
    // What to tell of notes (as cleaned) that transpose the one sound of a drum track, or {}. `own(channel)`: see ownNoteOf;
    // `channel` is that of the notes without one of their own. The notes stay as given: a changed pitch may be meant.
    const NATURAL = 5;
    const pitchHint = (notes, own, channel) => {
        const shifts = notes.map(n => { const note = own(n.channel ?? channel); return note === null ? 0 : n.note - note; }).filter(Boolean);
        if (!shifts.length) return {};
        const signed = n => (n > 0 ? `+${n}` : `${n}`), low = Math.min(...shifts), high = Math.max(...shifts);
        const far = shifts.some(n => Math.abs(n) > NATURAL);
        return { pitchChanged: `${shifts.length} note(s) on drum tracks with one sound play it transposed (${low === high ? signed(low) : `${signed(low)} to ${signed(high)}`} semitones); 60 is its own pitch.`
            + (far ? ` More than ${NATURAL} semitones sounds unnatural: if these are drum map numbers (36, 38, 42), write the notes again as 60.` : ' Fine if it is meant.') };
    };
    const cleanNotes = notes => notes.map(n => {
        const velocity = n?.velocity === undefined ? 100 : n.velocity;
        if (!Number.isInteger(n?.note) || n.note < 0 || n.note > 127 || !(n.start >= 0) || !(n.duration > 0) || !Number.isInteger(velocity) || velocity < 1 || velocity > 127) {
            throw new ToolError('each note needs note 0-127, start >= 0, duration > 0 and velocity 1-127');
        }
        if (n.channel !== undefined && !validMidiChannel(n.channel)) throw new ToolError('note channel must be 1-16');
        if (n.probability !== undefined && !(Number.isInteger(n.probability) && n.probability >= 1 && n.probability <= 100)) throw new ToolError('probability must be 1-100 (percent)');
        const clean = { note: n.note, start: n.start, dur: n.duration, velocity };
        if (n.channel !== undefined) clean.channel = n.channel;
        if (n.probability !== undefined && n.probability < 100) clean.chance = n.probability;
        return clean;
    });
    const checkSteps = (steps, bars) => {
        if (steps === undefined) return;
        if (!Number.isInteger(steps) || steps < 1 || steps > 128) throw new ToolError('steps must be 1-128 (16th steps)');
        if (bars !== undefined) throw new ToolError('give bars or steps, not both');
    };
    // A clip of a given length holds no note that begins after its end: it would never be heard as meant.
    const checkInside = (notes, { bars, steps }, beatsPerBar) => {
        const length = steps !== undefined ? steps / 4 : bars !== undefined ? bars * beatsPerBar : Infinity;
        const late = notes.filter(n => n.start >= length);
        if (late.length) throw new ToolError(`${late.length} note(s) begin after the end of the clip (the first at beat ${late[0].start}). The clip is ${length} beats long and beats count from 0: notes begin at 0 to below ${length}, its last bar at ${Math.max(0, length - beatsPerBar)}. Move them or make the clip longer`);
    };
    // Everything daw_create_session needs, checked before anything changes.
    const checkScenes = (scenes, tracks) => {
        if (!Array.isArray(scenes) || scenes.length > 16) throw new ToolError('scenes must be a list of up to 16 scenes');
        scenes.forEach((scene, i) => {
            if (!Array.isArray(scene?.clips)) throw new ToolError(`scene ${i}: clips must be a list with a clip number for each track`);
            scene.clips.forEach((slot, track) => {
                if (slot !== -1 && !tracks?.[track]?.clips?.[slot]) throw new ToolError(`scene ${i}: track ${track} has no clip ${slot}`);
            });
        });
    };
    const planSession = ({ instruments, tracks, beats_per_measure: beatsPerBar = 4 }) => {
        if (!Array.isArray(instruments) || !instruments.length || instruments.length > 32) throw new ToolError('instruments must hold 1-32 entries');
        if (!Array.isArray(tracks) || !tracks.length || tracks.length > 16) throw new ToolError('tracks must hold 1-16 entries');
        const used = new Map();   // output name -> Map(part or 0 -> channel) as it will be
        const sounds = instruments.map((entry, i) => {
            try {
                const match = /^(.*?)[\s#:_-]*part[\s#:_-]*(\d{1,2})$/i.exec(String(entry?.device ?? '').trim());
                const output = resolveOutput(outputs(), match ? match[1] : entry?.device);
                const { channel } = entry;
                if (!validMidiChannel(channel)) throw new ToolError('channel must be 1-16');
                const count = partCount(ctx.catalog.forPort(output.name)?.model);
                if (match && !count) throw new ToolError(`"${output.name}" is not multitimbral`);
                const taken = used.get(output.name) ?? new Map();
                used.set(output.name, taken);
                let part = 0;
                if (count) {
                    // The part named, else the one already on this channel, else the part with the channel's number, else a free one.
                    const existing = ctx.getParts(output.name);
                    const busy = number => taken.has(number) || existing.some(p => p.part === number);
                    part = match ? Number(match[2])
                        : existing.find(p => p.channel === channel && !taken.has(p.part))?.part
                        ?? [channel, ...Array.from({ length: count }, (_, n) => n + 1)].find(n => n <= count && !busy(n));
                    if (!part || part < 1 || part > count) throw new ToolError(`"${output.name}" has parts 1-${count}; name a free one ("${output.name} part 1")`);
                }
                if (taken.has(part) && taken.get(part) !== channel) throw new ToolError(`"${output.name}"${part ? ` part ${part}` : ''} is listed on two channels`);
                // A synth holds one sound per channel.
                if ([...taken.values()].includes(channel)) throw new ToolError(`"${output.name}" is listed twice for channel ${channel}`);
                taken.set(part, channel);
                const number = entry.preset === undefined ? null : presetNumber(output, entry.preset, channel);
                return { output, part, channel, number };
            } catch (error) { throw new ToolError(`instrument ${i + 1}: ${error.message}`); }
        });
        const plan = tracks.map((track, t) => {
            try {
                if (!validMidiChannel(track?.channel)) throw new ToolError('channel must be 1-16');
                const clips = track.clips ?? [];
                if (!Array.isArray(clips) || clips.length > 16) throw new ToolError('clips must hold 0-16 entries');
                const song = (track.song ?? []).map(songStep);
                if (!Array.isArray(song) || song.length > 256 || song.some(step => !Number.isInteger(step) || step < -1 || step >= clips.length)) throw new ToolError(`song must list up to 256 clip numbers, 0-${clips.length - 1} (0-based, in this track's clips), or "00" for a pause of one bar`);
                if (song.length && !song.some(step => step >= 0)) throw new ToolError('a song needs at least one clip, not only pauses');
                return { channel: track.channel, song, clips: clips.map((clip, c) => {
                    if (!Array.isArray(clip?.notes) || !clip.notes.length || clip.notes.length > 1024) throw new ToolError('each clip needs 1-1024 notes');
                    if (clip.bars !== undefined && (!Number.isInteger(clip.bars) || clip.bars < 1 || clip.bars > 64)) throw new ToolError('bars must be 1-64');
                    checkSteps(clip.steps, clip.bars);
                    const notes = cleanNotes(clip.notes);
                    try { checkInside(notes, clip, beatsPerBar); } catch (error) { throw new ToolError(`clip ${c + 1}: ${error.message}`); }
                    return { bars: clip.bars, steps: clip.steps, notes };
                }) };
            } catch (error) { throw new ToolError(`track ${t + 1}: ${error.message}`); }
        });
        return { sounds, plan };
    };
    const rawValues = (output, channel) => {
        const key = deviceChannelKey(output.id);
        const values = new Map(Object.entries(ctx.readControls?.(output.id, channel) ?? {}).map(([cc, value]) => [Number(cc), value]));
        for (const c of ctx.getDawState()?.deviceControls || []) {
            if (deviceChannelKey(c.target) === key && c.channel === channel) values.set(c.cc, c.value);
        }
        return values;
    };
    // What every tool shows and takes: `preset`, counted from 1 across all banks. The 0-based index used inside
    // the router (bank * size + Program Change) never leaves it, so a client cannot mix the two up.
    const currentPreset = (output, channel) => {
        const key = deviceChannelKey(output.id);
        const found = (ctx.getDawState()?.devicePresets || []).find(p => deviceChannelKey(p.target) === key && p.channel === channel);
        if (!found) return null;
        const index = found.preset - 1;
        return { preset: found.preset, name: ctx.presetName(output.id, channel, index) ?? found.presetName ?? presetCatalogName(output, index) };
    };
    // A preset name may hold signs that the name of a sample may not.
    const sampleName = text => String(text).normalize('NFC').replace(/[^\p{L}\p{N} _().#+-]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 40).trim() || 'Preset';
    const seconds = (samples, rate = RATE) => Math.round(samples / rate * 1000) / 1000;
    // The pads as the tools show them: the points in seconds; `rate` is the sampler's.
    const showPads = (pads, rate) => pads.map(({ sample: number, start, end, loopLength, length, canUndo, ...p }) => (p.empty ? { pad: p.pad, note: p.note, empty: true } : { ...p, empty: undefined, ...(number ? { sample: number } : { own: true }), start: seconds(start, rate), end: seconds(end + 1, rate), loopLength: seconds(loopLength + 1, rate), length: seconds(length, rate) }));
    const checkPad = (pad, pads) => { if (!Number.isInteger(pad) || pad < 1 || pad > pads) throw new ToolError(`pad must be 1-${pads}`); };
    const inList = sounds => `It is in the list of the instrument: tell the user its type and category.${sounds.list ? ' list_presets shows it (own: true) in a second or two, for select_preset.' : ''}`;
    // What mcpi has recorded of a preset: { called (its name), pcm, about: { source, preset, presetName } }.
    const PHRASE = 'MIDI 48, 52, 55, 60 one after another, not together';
    const presetRecording = async (source, preset) => {
        const byNumber = /^\d+$/.test(String(preset).trim());
        const reply = await ctx.upstream.callTool('get_patch_sample', { instrument: String(source).trim().toLowerCase(), ...(byNumber ? { preset: Number(preset) } : { name: String(preset) }) });
        const audio = reply?.content?.find(c => c.type === 'audio'), text = reply?.content?.find(c => c.type === 'text')?.text;
        if (reply?.isError || !audio) throw new ToolError(`no recording of preset "${preset}" of "${source}": ${text?.slice(0, 300) ?? 'mcpi gave none'}`);
        const about = (() => { try { return JSON.parse(text); } catch { return {}; } })(), called = about.name ?? String(preset);
        return { called, pcm: await pcmOf(Buffer.from(audio.data, 'base64')), about: { source: about.instrument ?? source, preset: about.preset, presetName: called } };
    };
    const checkRecording = (source, preset) => {
        if (!ctx.upstream) throw new ToolError('the recordings of the presets are kept by mcpi, which this router does not use');
        if (!source || preset === undefined) throw new ToolError('source (instrument) and preset are needed: see list_patch_sounds');
    };
    // The instrument that takes audio, by name or the only one there is: { output, sampler, sounds } of its driver, either may be missing.
    const samplerNamed = device => {
        const found = device === undefined ? outputs().filter(o => samplerDriverFor(ctx.catalog.forPort(o.name)?.map)) : [resolve(device)];
        if (found.length > 1) throw new ToolError(`several samplers are connected, name one as device: ${found.map(o => `"${o.name}"`).join(', ')}`);
        const driver = found.length ? samplerDriverFor(ctx.catalog.forPort(found[0].name)?.map) : null;
        if (!driver) throw new ToolError(`${found.length ? `"${found[0].name}" has no sampler the router knows` : 'no sampler the router knows is connected'}: without device, pad and type you get the WAV with its root note`);
        return { output: found[0], sampler: driver.sampler, sounds: driver.sounds };
    };
    const kindsOf = types => Object.entries(types).map(([type, categories]) => `${type}${categories.length ? ` (category: ${categories.join(', ')})` : ''}`).join('; ');
    const presetCatalogName = (output, index) => ctx.catalog.forPort(output.name)?.presets?.presets?.[String(index + 1)]?.name ?? ownSounds(output).find(s => s.preset === index + 1)?.name ?? null;

    const sendControl = (output, channel, control, value) => {
        const { display, raw } = encodeControlValue(control, value);
        // A sound parameter with no CC goes out as SysEx to the part.
        if (control.cc === undefined && control.sndp !== undefined) {
            const sysex = catalogFor(output).map.sysex;
            if (!sysex) throw new ToolError(`${control.name} has no MIDI message`);
            ctx.sendMidi(output.id, buildSysexParamBytes(sysex, control.sndp, raw, (output.part || (fixedPart(output.name, channel) ? channel : 1)) - 1));
            return { parameter: control.name, sysex: control.sndp, value: display, raw };
        }
        channel = control.channel ?? channel;   // a control of the whole instrument has a channel of its own
        ctx.sendMidi(output.id, [0xB0 | (channel - 1), control.cc, raw]);
        ctx.noteControl(output.id, channel, control.cc, raw);
        return { parameter: control.name, cc: control.cc, value: display, raw };
    };

    // NRPN values the router last sent on this channel (Map nrpn -> raw); the worker forgets them on a
    // preset change and saves them with the session.
    const nrpnValues = (output, channel) => {
        const key = deviceChannelKey(output.id);
        const values = new Map();
        for (const n of ctx.getDawState()?.deviceNrpns || []) {
            if (deviceChannelKey(n.target) === key && n.channel === channel) values.set(n.nrpn, n.raw);
        }
        return values;
    };
    const nrpnFor = output => {
        const controls = nrpnControls(catalogFor(output).map);
        if (!controls.length) throw new ToolError(`"${output.name}" has no NRPN parameter map`);
        return controls;
    };

    // First and last preset that can be selected (of a fixed track: those of its own engine); null: none.
    // A device without a configuration has none known. A catalog names every preset of the synth, so it ends the range.
    const presetRange = (entry, name, part) => {
        if (!entry) return null;
        const track = fixedPart(name, part);
        if (track) return track.presets ? [...track.presets] : null;
        const programs = entry.map.presetName?.programs ?? 128;
        const named = Object.keys(entry.presets?.presets || {}).map(Number);
        return [1, named.length ? Math.min(programs, Math.max(...named)) : programs];
    };

    const handlers = {
        list_devices() {
            const samplerOf = entry => {
                const { sampler, sounds } = samplerDriverFor(entry?.map) ?? {};
                if (!sampler && !sounds) return {};
                const { pads, channel, firstNote } = sampler ?? {}, maxSeconds = (sampler ?? sounds).maxSeconds;
                return { sampler: { pads, channel, firstNote, maxSeconds, ...(sounds ? { sounds: Object.keys(sounds.types), ...(sounds.maxSeconds === maxSeconds ? {} : { soundSeconds: sounds.maxSeconds }) } : {}) } };
            };
            return outputs().flatMap(o => {
                const entry = ctx.catalog.forPort(o.name);
                const info = (unit, part) => {
                    const channel = ctx.getChannel(o.name, part);
                    const nrpn = nrpnControls(entry?.map).length;
                    const typed = part ? fixedPart(o.name, part) : null;
                    return { id: o.id, name: o.name, ...(part ? { part, device: `${o.name} part ${part}` } : {}), ...(typed?.types ? { trackType: typed.type ?? null, trackTypes: typed.types.map(t => t.name) } : {}), ...(part && ownNote(o, part) !== null ? { ownNote: ownNote(o, part) } : {}), model: entry?.map.model ?? null, channel, preset: currentPreset(unit, channel)?.preset ?? null, presetName: currentPreset(unit, channel)?.name ?? null, controls: entry?.map.controls.length ?? 0, ...(nrpn ? { nrpnControls: nrpn } : {}), ...(driverFor(entry?.map.sequencer) ? { sequencer: { ...driverFor(entry.map.sequencer).limits } } : {}), ...samplerOf(entry), presetCatalog: Boolean(entry?.presets), presetRange: presetRange(entry, o.name, part) };
                };
                if (partCount(entry?.model)) return ctx.getParts(o.name).map(({ part, track }) => ({ ...info({ ...o, part }, part), ...(track ? { track, controls: controlsForPart(entry.map.controls, part).length } : {}) }));
                return [info(o)];
            });
        },
        get_device_params({ device, category }) {
            const output = resolve(device);
            const { map } = catalogFor(output);
            const channel = ctx.getChannel(output.name, output.part);
            const raw = rawValues(output, channel);
            return {
                device: output.name, model: map.model, channel,
                parameters: controlsForPart(map.controls, output.part).filter(c => !category || c.category === category).map(c => ({
                    name: c.name, cc: c.cc, type: c.type, category: c.category, min: c.min, max: c.max, unit: c.unit,
                    options: c.options, description: c.description, zones: c.zones, value: decodeControlValue(c, (c.channel ? rawValues(output, c.channel) : raw).get(c.cc)) ?? null,
                })),
            };
        },
        get_device_state({ device, channel }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            const { map } = catalogFor(output);
            const raw = rawValues(output, ch);
            const values = {};
            for (const c of controlsForPart(map.controls, output.part)) if (!c.channel && raw.has(c.cc)) values[c.name] = decodeControlValue(c, raw.get(c.cc));
            const raws = nrpnValues(output, ch);
            const nrpn = {};
            if (raws.size) for (const c of nrpnControls(map)) {
                const value = decodeNrpnValue(c, raws);
                if (value !== undefined) nrpn[c.name] = value;
            }
            return { device: output.name, channel: ch, preset: currentPreset(output, ch)?.preset ?? null, presetName: currentPreset(output, ch)?.name ?? null, values, ...(Object.keys(nrpn).length ? { nrpnValues: nrpn } : {}), note: ctx.readControls?.(output.id, ch) ? 'Values are as the instrument has them, front-panel changes included.' : 'Values are what the router last sent; front-panel changes are not visible.' };
        },
        get_device_nrpn_params({ device, category }) {
            const output = resolve(device);
            const controls = nrpnFor(output);
            const channel = ctx.getChannel(output.name, output.part);
            const raws = nrpnValues(output, channel);
            const { description, guide, algorithms, init } = catalogFor(output).map.controls_nrpn;
            return {
                device: output.name, model: catalogFor(output).map.model, channel,
                description, guide, algorithms, init,
                parameters: controls.filter(c => !category || c.category === category).map(c => ({
                    name: c.name, nrpn: c.nrpn, type: c.type, category: c.category, min: c.min, max: c.max, maxLength: c.maxLength, unit: c.unit,
                    options: c.options, description: c.description, value: decodeNrpnValue(c, raws) ?? null,
                })),
            };
        },
        set_nrpn_parameters({ device, values, from_init, channel }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            const controls = nrpnFor(output);
            const entries = Object.entries(values || {});
            if (!entries.length && !from_init) throw new ToolError('values is empty');
            const init = from_init ? Object.entries(catalogFor(output).map.controls_nrpn.init || {}) : [];
            if (from_init && !init.length) throw new ToolError(`"${output.name}" has no init patch`);
            // Resolve and encode everything first so a typo does not leave a half-applied sound; a value given
            // for a parameter replaces its init value.
            const planned = new Map();
            for (const [ref, value] of [...init, ...entries]) {
                const control = findControl(controls, ref, 'nrpn');
                planned.set(control.name, { control, ...encodeNrpnValue(control, value) });
            }
            ctx.sendNrpn(output.id, ch, [...planned.values()].flatMap(p => p.writes));
            const given = new Set(entries.map(([ref]) => findControl(controls, ref, 'nrpn').name));
            const applied = [...planned.values()].filter(({ control }) => !from_init || given.has(control.name))
                .map(({ control, display }) => ({ parameter: control.name, nrpn: control.nrpn, value: display }));
            return { device: output.name, channel: ch, ...(from_init ? { init: planned.size - given.size } : {}), applied };
        },
        async read_nrpn_patch({ device, channel, category, raw }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            const controls = nrpnFor(output);
            const raws = new Map(await ctx.readNrpnPatch(output.id, ch));
            if (!raws.size) throw new ToolError(`no patch came back from "${output.name}" on channel ${ch} (is its MIDI output connected?)`);
            if (raw) return { device: output.name, channel: ch, raw: [...raws] };
            const values = {};
            for (const c of controls) {
                if (category && c.category !== category) continue;
                const value = decodeNrpnValue(c, raws);
                if (value !== undefined) values[c.name] = value;
            }
            const algorithmControl = controls.find(c => c.name === 'Algorithm');
            const number = algorithmControl ? decodeNrpnValue(algorithmControl, raws)?.value + 1 : undefined;
            const algorithm = catalogFor(output).map.controls_nrpn.algorithms?.find(a => a.algorithm === number);
            const nameControl = controls.find(c => c.type === 'text');
            return { device: output.name, channel: ch, name: nameControl ? decodeNrpnValue(nameControl, raws) ?? null : null, ...(algorithm ? { algorithm } : {}), values };
        },
        set_parameter({ device, parameter, value, channel }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            return { device: output.name, channel: ch, ...sendControl(output, ch, findControl(controlsForPart(catalogFor(output).map.controls, output.part ?? (fixedTracks(catalogFor(output).model) && ch)), parameter), value) };
        },
        set_parameters({ device, values, channel }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            const { map } = catalogFor(output);
            const entries = Object.entries(values || {});
            if (!entries.length) throw new ToolError('values is empty');
            // Resolve every parameter before sending so a typo does not leave a half-applied sound.
            const planned = entries.map(([ref, value]) => [findControl(controlsForPart(map.controls, output.part ?? (fixedTracks(catalogFor(output).model) && ch)), ref), value]);
            planned.forEach(([control, value]) => encodeControlValue(control, value));
            return { device: output.name, channel: ch, applied: planned.map(([control, value]) => sendControl(output, ch, control, value)) };
        },
        list_presets({ device, query, group, offset = 0, limit = 50 }) {
            const output = resolve(device);
            const entry = catalogFor(output);
            if (!entry.presets) return { device: output.name, presets: [], note: 'No preset catalog; presets are numbered 1-128 by Program Change.' };
            const wanted = String(query ?? '').toLowerCase();
            const track = output.part && fixedPart(output.name, output.part);
            const all = Object.entries(entry.presets.presets)
                .map(([number, p]) => ({ preset: Number(number), name: p.name, group: p.group, tags: p.tags, description: p.description }))
                .filter(p => !track || (p.preset >= (track.presets?.[0] ?? Infinity) && p.preset <= track.presets[1]))
                .concat(ownSounds(output).filter(s => !track || (track.presets && playsOwn(track, s))).map(({ preset, name, type, group }) => ({ preset, name, group, type, own: true })))
                .filter(p => !group || String(p.group ?? '').toLowerCase() === String(group).toLowerCase())
                .filter(p => !wanted || `${p.name} ${(p.tags || []).join(' ')} ${p.description || ''}`.toLowerCase().includes(wanted));
            return { device: output.name, total: all.length, offset, presets: all.slice(offset, offset + limit) };
        },
        update_preset_info({ device, preset, group, description, tags }) {
            const output = resolve(device);
            const entry = catalogFor(output);
            const number = presetNumber(output, preset);
            const clean = text => String(text).replace(/\s+/g, ' ').trim();
            const changes = {};
            if (group !== undefined) changes.group = clean(group).slice(0, 32);
            if (description !== undefined) changes.description = clean(description).slice(0, 300);
            if (tags !== undefined) {
                if (!Array.isArray(tags)) throw new ToolError('tags must be a list of words');
                changes.tags = [...new Set(tags.map(clean).filter(Boolean))].slice(0, 12);
            }
            if (!Object.keys(changes).length) throw new ToolError('give group, description and/or tags');
            const file = entry.model;
            const info = ctx.catalog.setPresetInfo(file, number, changes);
            if (!info) throw new ToolError(`"${output.name}" has no catalog entry for preset ${number}`);
            ctx.presetInfoChanged?.(file, number, info);
            return { device: output.name, preset: number, ...info };
        },
        get_device_config_guide() {
            return { guide: readFileSync(new URL('./DEVICE-CONFIG.md', import.meta.url), 'utf8') };
        },
        import_device_config({ config, device, replace }) {
            const port = device === undefined ? undefined : resolveOutput(outputs(), device).name;
            const ports = outputs().map(o => o.name);
            let result;
            try { result = ctx.catalog.importDevice(config, { port, replace: replace === true, ports }); } catch (error) {
                if (error instanceof DeviceConfigConflict) throw new ToolError(`Not imported. ${error.message} Repeat with replace: true if the user wants this.`);
                if (error instanceof DeviceConfigError) throw new ToolError(`Not imported, the configuration has problems: ${error.message}`);
                throw error;
            }
            ctx.devicesChanged?.(result);
            return { imported: true, ...result, ...(result.connected.length ? {} : { note: 'No connected output has this name: the instrument is listed as not connected until one appears.' }) };
        },
        export_device_config({ device, id, presets }) {
            if ((device === undefined) === (id === undefined)) throw new ToolError('give device or id');
            const config = ctx.catalog.exportDevice(id ?? deviceOfPort(resolveOutput(outputs(), device).name)?.id);
            if (!config) throw new ToolError(`no configuration for "${device ?? id}" (see list_device_configs)`);
            const count = Object.keys(config.presets ?? {}).length;
            if (presets === true || !count) return config;
            delete config.presets;
            delete config.patches;
            return { presetsLeftOut: count, ...config };
        },
        list_device_configs() {
            const ports = outputs().map(o => o.name);
            return {
                devices: ctx.catalog.devices().map(({ id, name, match, parts }) => ({
                    id, name, match, ...(parts ? { parts: Array.isArray(parts) ? parts.map(p => p.name) : parts } : {}), connected: ports.filter(p => deviceOfPort(p)?.id === id),
                })),
                withoutConfig: ports.filter(p => !deviceOfPort(p)),
                inLibrary: ctx.catalog.inLibrary(),
            };
        },
        remove_device_config({ id }) {
            if (!ctx.catalog.removeDevice(id)) throw new ToolError(`no configuration "${id}" (see list_device_configs)`);
            ctx.devicesChanged?.();
            return { removed: id };
        },
        async describe_tool({ name }) {
            const tool = (await allTools()).find(t => t.name === name);
            if (!tool) throw new ToolError(`unknown tool "${name}"`);
            return tool;
        },
        async select_preset({ device, preset, channel }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            const entry = ctx.catalog.forPort(output.name);
            const number = presetNumber(output, preset, ch);
            const index = number - 1;
            ctx.selectPreset(output.id, ch, index);
            const reported = await ctx.waitPresetName(output.id, ch, index, 1500);
            return { device: output.name, channel: ch, preset: number, name: reported ?? presetCatalogName(output, index), nameSource: reported ? 'device' : (presetCatalogName(output, index) ? 'catalog' : 'none') };
        },
        send_cc({ device, cc, value, channel }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            if (!Number.isInteger(cc) || cc < 1 || cc > 119 || cc === 32) throw new ToolError('cc must be 1-119 (not 32)');
            if (!Number.isInteger(value) || value < 0 || value > 127) throw new ToolError('value must be 0-127');
            ctx.sendMidi(output.id, [0xB0 | (ch - 1), cc, value]);
            if (cc !== 0) ctx.noteControl(output.id, ch, cc, value);
            return { device: output.name, channel: ch, cc, value };
        },
        send_sysex({ device, bytes }) {
            const output = resolve(device);
            if (!Array.isArray(bytes) || bytes.length < 1 || bytes.length > 512 || !bytes.every(Number.isInteger)) throw new ToolError('bytes must be 1-512 integers');
            const data = bytes[0] === 0xF0 ? bytes.slice(1) : bytes;
            const body = data[data.length - 1] === 0xF7 ? data.slice(0, -1) : data;
            if (!body.length || body.some(b => b < 0 || b > 127)) throw new ToolError('data bytes must be 0-127 (0xF0 only first, 0xF7 only last)');
            const message = [0xF0, ...body, 0xF7];
            ctx.sendMidi(output.id, message);
            return { device: output.name, length: message.length, bytes: message };
        },
        set_device_channel({ device, channel }) {
            const output = resolve(device);
            if (!validMidiChannel(channel) || !ctx.setChannel(output.name, channel, output.part)) throw new ToolError('channel must be 1-16');
            return { device: output.name, channel };
        },
        panic() { ctx.panic(); return { ok: true }; },
        daw_get_state() {
            // The note events of every clip are for the piano roll; here the number of notes is enough.
            const stripped = state => (state?.tracks ? { ...state, tracks: state.tracks.map(t => ({ ...t, clips: t.clips?.map(({ events, sig, ...clip }) => clip) })) } : state);
            const state = stripped(ctx.getDawState());
            if (!state?.devicePresets) return state;
            return { ...state, devicePresets: state.devicePresets.map(({ target, channel, preset, presetName }) => ({
                target, channel, preset,
                presetName: ctx.presetName(target, channel, preset - 1) ?? presetName ?? presetCatalogName({ name: target }, preset - 1),
            })) };
        },
        daw_set_tempo({ bpm }) {
            if (!Number.isFinite(bpm) || bpm < 20 || bpm > 300) throw new ToolError('bpm must be 20-300');
            ctx.daw({ type: 'daw_set_tempo', bpm }); return { ok: true, bpm };
        },
        daw_set_record_mode({ mode }) {
            if (!['none', 'replace', 'overdub'].includes(mode)) throw new ToolError('mode must be none, replace or overdub');
            ctx.daw({ type: 'daw_set_record_mode', mode }); return { ok: true, mode };
        },
        daw_transport({ action }) {
            if (!['play', 'pause', 'stop'].includes(action)) throw new ToolError('action must be play, pause or stop');
            ctx.daw({ type: { play: 'daw_start_transport', pause: 'daw_pause_transport', stop: 'daw_stop_transport' }[action] }); return { ok: true, action };
        },
        daw_trigger_pad({ track, slot }) {
            if (!Number.isInteger(track) || track < 0 || track > 15 || !Number.isInteger(slot) || slot < 0 || slot > 15) throw new ToolError('track 0-15, slot 0-15');
            ctx.daw({ type: 'daw_pad_trigger', trackIdx: track, slot }); return { ok: true, track, slot };
        },
        async daw_sessions({ action, name }) {
            if (action === 'list') return ctx.listSessions();
            if (typeof name !== 'string' || !/^[\w .-]{1,64}$/.test(name)) throw new ToolError('name is required (letters, digits, space, . _ -)');
            const types = { save: 'daw_save_session', load: 'daw_load_session', delete: 'daw_delete_session' };
            if (!types[action]) throw new ToolError('action must be list, save, load or delete');
            const result = await ctx.sessionAction(types[action], name);
            if (!result.ok) throw new ToolError(`could not ${action} the session: ${result.error}`);
            return { ok: true, action, name: result.name, ...(action === 'save' ? { notes: result.notes, overwritten: result.overwritten } : {}) };
        },
        daw_reset() { ctx.daw({ type: 'daw_reset_arm_record' }); return { ok: true }; },
        async daw_create_session({ name, tempo = 120, beats_per_measure = 4, instruments, tracks, scenes = [], overwrite = false }) {
            if (typeof name !== 'string' || !/^[\w .-]{1,64}$/.test(name) || name.startsWith('.') || name !== name.trim()) throw new ToolError('name is required (Latin letters, digits, space, . _ -)');
            if (!Number.isFinite(tempo) || tempo < 20 || tempo > 300) throw new ToolError('tempo must be 20-300');
            if (!Number.isInteger(beats_per_measure) || beats_per_measure < 1 || beats_per_measure > 16) throw new ToolError('beats_per_measure must be 1-16');
            const { sounds, plan } = planSession({ instruments, tracks, beats_per_measure });
            checkScenes(scenes, plan);
            if (ctx.getDawState()?.recording) throw new ToolError('stop recording first');
            const { sessions = [] } = await ctx.listSessions();
            if (!overwrite && sessions.includes(name)) throw new ToolError(`session "${name}" already exists: use another name or overwrite: true`);

            ctx.daw({ type: 'daw_reset_arm_record' });
            ctx.daw({ type: 'daw_forget_sounds' });   // only the sounds chosen here belong to the new session
            ctx.daw({ type: 'daw_set_tempo', bpm: tempo });
            ctx.daw({ type: 'daw_metronome_beats_per_measure', bpm: beats_per_measure });
            const chosen = [];
            for (const { output, part, channel, number } of sounds) {
                if (part) ctx.setPart(output.name, part, channel, false);
                else ctx.setChannel(output.name, channel);
                const result = { device: output.name, ...(part ? { part } : {}), channel };
                if (number !== null) {
                    ctx.selectPreset(output.id, channel, number - 1);
                    const reported = await ctx.waitPresetName(output.id, channel, number - 1, 1500);
                    Object.assign(result, { preset: number, presetName: reported ?? presetCatalogName(output, number - 1) });
                }
                chosen.push(result);
            }
            ctx.daw({ type: 'daw_set_layout', tracks: plan.length, slots: Math.max(2, ...plan.map(t => t.clips.length)) });
            plan.forEach((track, trackIdx) => {
                ctx.daw({ type: 'daw_set_track_channel', trackIdx, channel: track.channel });
                track.clips.forEach((clip, slot) => ctx.daw({ type: 'daw_set_clip', trackIdx, slot, channel: track.channel, bars: clip.bars, ...(clip.steps !== undefined ? { steps: clip.steps } : {}), notes: clip.notes }));
                ctx.daw({ type: 'daw_set_song', trackIdx, steps: track.song, play: false });   // none: that of the session before is forgotten
            });
            ctx.daw({ type: 'daw_scene_song', on: false });
            ctx.daw({ type: 'daw_scenes', scenes });
            const saved = await ctx.sessionAction('daw_save_session', name);
            if (!saved.ok) throw new ToolError(`the session was built but not saved: ${saved.error}`);
            const moved = pitchHint(plan.flatMap(t => t.clips.flatMap(c => c.notes.map(n => ({ ...n, channel: n.channel ?? t.channel })))), ownNoteOf(sounds));
            const silent = [...new Set(plan.map(t => t.channel))].filter(ch => !sounds.some(s => s.channel === ch));
            return { ok: true, name: saved.name, overwritten: saved.overwritten, notes: saved.notes, tempo, instruments: chosen,
                tracks: plan.map((t, track) => ({ track, channel: t.channel, clips: t.clips.length, ...(t.song.length ? { song: t.song } : {}) })),
                ...(scenes.length ? { scenes: scenes.length } : {}),
                ...(silent.length ? { warning: `no instrument listed for channel ${silent.join(', ')}` } : {}),
                ...moved, next: 'daw_transport play, then daw_trigger_pad for each track and slot (or daw_scenes launch). Each synth must receive on its channel.' };
        },
        daw_set_song({ track, steps, play = true }) {
            if (!Number.isInteger(track) || track < 0 || track > 15) throw new ToolError('track must be 0-15');
            if (!Array.isArray(steps) || steps.length > 256) throw new ToolError('steps must be a list of up to 256 clip numbers');
            const clips = ctx.getDawState()?.tracks?.[track]?.clips;
            if (!clips) throw new ToolError(`no track ${track}`);
            steps = steps.map(songStep);
            if (steps.length && !steps.some(step => step !== -1)) throw new ToolError('a song needs at least one clip, not only pauses');
            steps.forEach((step, i) => {
                if (step === -1) return;   // a pause of one bar
                if (!Number.isInteger(step) || step < 0 || step >= clips.length) throw new ToolError(`step ${i + 1}: clip ${step} does not exist (track ${track} has clips 0-${clips.length - 1})`);
                if (!(clips[step].notes > 0)) throw new ToolError(`step ${i + 1}: clip ${step} is empty (write it with daw_set_clip first)`);
            });
            ctx.daw({ type: 'daw_set_song', trackIdx: track, steps, play: play !== false });
            return { ok: true, track, steps, playing: play !== false && steps.length > 0, page: steps.length ? steps.map(step => (step === -1 ? '00' : String(step + 1).padStart(2, '0'))).join(' > ') : 'no song', note: 'the page numbers clips from 01' };
        },
        daw_scenes({ action, scene, scenes, on }) {
            const state = ctx.getDawState();
            if (action === 'song') {
                if (typeof on !== 'boolean') throw new ToolError('on must be true or false');
                if (on && !state?.scenes?.length) throw new ToolError('there are no scenes yet');
                ctx.daw({ type: 'daw_scene_song', on });
                return { ok: true, song: on };
            }
            if (action === 'launch') {
                if (!state?.scenes?.[scene]) throw new ToolError(`there is no scene ${scene}`);
                ctx.daw({ type: 'daw_launch_scene', scene });
                return { ok: true, launched: scene, queued: !state.playing };
            }
            if (action !== 'set' || !Array.isArray(scenes)) throw new ToolError('give action "set" with up to 16 scenes, "launch" with a scene, or "song" with on');
            checkScenes(scenes, state?.tracks);
            ctx.daw({ type: 'daw_scenes', scenes });
            return { ok: true, scenes: scenes.length };
        },
        daw_set_layout({ tracks, slots }) {
            if (tracks === undefined && slots === undefined) throw new ToolError('give tracks and/or slots');
            for (const [key, v, max] of [['tracks', tracks, 16], ['slots', slots, 16]]) {
                if (v !== undefined && (!Number.isInteger(v) || v < 1 || v > max)) throw new ToolError(`${key} must be 1-${max}`);
            }
            ctx.daw({ type: 'daw_set_layout', tracks, slots }); return { ok: true, tracks, slots };
        },
        daw_set_clip({ track, slot, device, channel, bars, steps, notes }) {
            const state = ctx.getDawState();
            const clips = state?.tracks?.[track]?.clips;
            if (!clips) throw new ToolError(`no track ${track} (see daw_get_state / daw_set_layout)`);
            if (!clips[slot]) throw new ToolError(`track ${track} has no slot ${slot} (it has ${clips.length})`);
            if (!Array.isArray(notes) || notes.length > 1024) throw new ToolError('notes must hold 0-1024 entries');
            let ch = channel;
            if (device !== undefined) ch = channelFor(resolve(device), channel);
            if (!validMidiChannel(ch)) throw new ToolError('give device or channel (1-16)');
            if (bars !== undefined && (!Number.isInteger(bars) || bars < 1 || bars > 64)) throw new ToolError('bars must be 1-64');
            checkSteps(steps, bars);
            // The instrument named, or whatever has a sound on the channel.
            const own = ownNoteOf(device !== undefined ? [{ output: resolve(device), channel: ch }] : sessionSounds());
            const clean = cleanNotes(notes);
            checkInside(clean, { bars, steps }, state.metronomeBeatsPerMeasure || 4);
            ctx.daw({ type: 'daw_set_clip', trackIdx: track, slot, channel: ch, bars, ...(steps !== undefined ? { steps } : {}), notes: clean });
            return { ok: true, track, slot, channel: ch, notes: clean.length, ...pitchHint(clean, own, ch) };
        },
        daw_set_track_channel({ track, channel, device }) {
            const state = ctx.getDawState();
            if (!state?.tracks?.[track]) throw new ToolError(`no track ${track} (see daw_get_state / daw_set_layout)`);
            if (state.recording?.track === track) throw new ToolError('that track is recording: stop recording first');
            let ch = channel;
            if (device !== undefined) ch = channelFor(resolve(device), channel);
            if (!validMidiChannel(ch)) throw new ToolError('give channel (1-16) or device');
            ctx.daw({ type: 'daw_set_track_channel', trackIdx: track, channel: ch });
            // Clips are sent by channel: every synth listening on it plays this track.
            const players = outputs().filter(o => ctx.catalog.forPort(o.name)
                && (ctx.getChannel(o.name) === ch || (ctx.getParts?.(o.name) || []).some(p => p.channel === ch))).map(o => o.name);
            return { ok: true, track, channel: ch, played_by: players };
        },
        async device_sequencer({ device, action, track, patterns, pattern, beats, notes, daw_tracks, set_tempo, backup, track_type, on }) {
            const output = resolve(device);
            const driver = driverFor(catalogFor(output).map.sequencer);
            if (!driver) throw new ToolError(`"${output.name}" has no sequencer the router can write to`);
            const { patterns: PATTERNS, tracks: TRACKS, maxBeats } = driver.limits;
            const part = track ?? output.part;
            const fixed = fixedTracks(catalogFor(output).model);
            if (action === 'choke') {
                if (typeof on !== 'boolean' || !part) throw new ToolError('choke needs track and on (true or false)');
                if (!ctx.setChoke) throw new ToolError('this router cannot switch the choke');
                const { ok, error, chokes } = await ctx.setChoke(output.id, part, on);
                if (!ok) throw new ToolError(error);
                return { device: output.name, chokes };
            }
            if (action === 'set_track_type') {
                const types = fixed?.[part - 1]?.types;
                if (!types) throw new ToolError(`track ${part ?? '(none given)'} of "${output.name}" cannot change its type`);
                if (!types.some(t => t.name === track_type)) throw new ToolError(`track_type must be one of ${types.map(t => t.name).join(', ')}`);
                if (!ctx.changePartType) throw new ToolError('this router cannot change track types');
                const result = await ctx.changePartType(output.id, part, track_type);
                if (!result.ok) throw new ToolError(result.error);
                const { ok, ...rest } = result;
                return { device: output.name, track: part, ...rest };
            }
            let args = {};
            if (action === 'read' || action === 'write') {
                const last = Math.min(fixed?.length ?? 16, TRACKS);
                if (!Number.isInteger(part) || part < 1 || part > last) throw new ToolError(`track must be 1-${last}`);
                args = { track: part };
            }
            if (action === 'read' && patterns !== undefined) {
                if (!Array.isArray(patterns) || !patterns.length || !patterns.every(p => Number.isInteger(p) && p >= 1 && p <= PATTERNS)) throw new ToolError(`patterns must be numbers 1-${PATTERNS}`);
                args.patterns = [...new Set(patterns)];
            }
            if (action === 'write') {
                if (!Number.isInteger(pattern) || pattern < 1 || pattern > PATTERNS) throw new ToolError(`pattern must be 1-${PATTERNS}`);
                if (!Array.isArray(notes) || notes.length > 1024) throw new ToolError('notes must hold 0-1024 entries');
                const clean = cleanNotes(notes);
                const end = clean.reduce((max, n) => Math.max(max, n.start + (n.dur ?? n.duration)), 0);
                const length = beats ?? Math.max(4, Math.ceil((end - 0.001) / 4) * 4);
                if (!(length >= 0.25 && length <= maxBeats) || !Number.isInteger(length * 4)) throw new ToolError(`a pattern is 0.25-${maxBeats} beats long, in steps of 0.25`);
                if (clean.some(n => n.start >= length)) throw new ToolError('a note starts after the end of the pattern');
                args = { ...args, pattern, beats: length, notes: clean };
            }
            if (action === 'replace_project') {
                const tracks = daw_tracks ?? [];
                if (!Array.isArray(tracks) || !tracks.every(t => ctx.getDawState()?.tracks?.[t])) throw new ToolError('daw_tracks must list existing DAW tracks, from 0');
                args = { tracks: [...new Set(tracks)], tempo: set_tempo !== false };
            }
            if (action === 'import_project') args = { tempo: set_tempo !== false };
            if (action === 'send_tracks' || action === 'import_tracks' || action === 'take_back') {
                if (!Array.isArray(daw_tracks) || !daw_tracks.length || !daw_tracks.every(t => ctx.getDawState()?.tracks?.[t])) throw new ToolError('daw_tracks must list existing DAW tracks, from 0');
                if (action === 'take_back') {
                    for (const trackIdx of daw_tracks) ctx.daw({ type: 'daw_track_from_device', trackIdx });
                    return { ok: true, daw_tracks };
                }
                args = action === 'import_tracks' ? { tracks: [...new Set(daw_tracks)] } : { tracks: [...new Set(daw_tracks)], tempo: set_tempo === true };
            }
            if ((action === 'restore' || action === 'restore_scenes') && backup !== undefined) args = { backup };
            const { ok, error, ...result } = await ctx.sequencer(output.id, action, args);
            if (!ok) throw new ToolError(error);
            return { device: output.name, ...result, ...(action === 'write' ? pitchHint(args.notes, () => ownNote(output, part)) : {}) };
        },
        async preset_to_sampler({ source, preset, part = 'note', device, pad, type, category, title, name, replace, normalize }) {
            checkRecording(source, preset);
            if (!PARTS.includes(part)) throw new ToolError(`part must be ${PARTS.join(' or ')}`);
            if (pad !== undefined && type !== undefined) throw new ToolError('give pad or type, not both: a sound goes to the list of the instrument, not on a pad');
            if (category !== undefined && type === undefined) throw new ToolError('category goes with type');
            const target = pad !== undefined || type !== undefined ? samplerNamed(device) : null, sounds = type !== undefined ? target.sounds : null, takes = sounds ?? target?.sampler;
            if (pad !== undefined) {
                if (!target.sampler) throw new ToolError(`"${target.output.name}" has no pads: give type, ${kindsOf(target.sounds.types)}`);
                checkPad(pad, target.sampler.pads);
            }
            let sound = null;
            if (type !== undefined) {
                if (!sounds) throw new ToolError(`"${target.output.name}" takes no sounds: give pad, 1-${target.sampler.pads}`);
                if (!Object.hasOwn(sounds.types, type)) throw new ToolError(`"${target.output.name}" takes the types ${kindsOf(sounds.types)}`);
                // The driver is told the note that is heard; on which key a type plays is its own affair.
                sound = { type, category: category ?? sounds.types[type][0], title: title ?? sounds.cleanName('Preset'), note: ROOT_NOTE };
                const problem = sounds.problem({ ...sound, name: sound.title });
                if (problem) throw new ToolError(problem);
            }
            const { called, pcm: whole, about } = await presetRecording(source, preset), piece = await cutPart(whole, part, takes?.maxSeconds);
            if (!piece) throw new ToolError(`the recording of "${called}" is silent${part === 'note' ? ` where note ${ROOT_NOTE} should be` : ''}`);
            const { pcm } = piece, kept = !target || name ? ctx.samples.save(name ?? sampleName(`${source} ${called} ${part}`), pcm, { replace, rootNote: ROOT_NOTE }) : null;
            if (kept) ctx.samplesChanged();
            const answer = { ...about, part, notes: part === 'note' ? `MIDI ${ROOT_NOTE} alone` : PHRASE, rootNote: ROOT_NOTE, seconds: seconds(pcm.length), from: seconds(piece.from), to: seconds(piece.to),
                start: { true: 'detected', false: 'assumed: the attack was not clear, so it is cut where it usually is; listen to it' }[piece.detected],
                end: { natural: 'natural', limit: 'cut by the limit of the instrument while it sounded', recording: 'the recording itself stops while it sounds' }[piece.end],
                ...(kept ? { kept: kept.name, download: ctx.sampleUrl?.(kept.name) ?? `/samples?name=${encodeURIComponent(kept.name)}` } : {}) };
            if (!target) return { ...answer, hint: 'Nothing was sent. The WAV has its root note in it; give pad or type to send it to a sampler.' };
            try {
                if (sound) {
                    const made = await ctx.sendAsSound(target.output.name, { name: called, pcm, ...sound, title: title ?? (sounds.cleanName(called) || sound.title), normalize });
                    return { device: target.output.name, ...answer, ...made, playNote: sounds.fixedNotes?.[type] ?? ROOT_NOTE, ...(category === undefined && sounds.types[type].length > 1 ? { otherCategories: sounds.types[type].slice(1) } : {}), hint: inList(sounds) };
                }
                const { pads, ...result } = await ctx.sendToPads(target.output.name, { name: called, pcm, pad, normalize, title });
                return { device: target.output.name, ...answer, pads: showPads(pads, target.sampler.sampleRate), ...result, hint: 'Play the pad with its note. The instrument keeps it only when the user saves the project on it.' };
            } catch (error) { throw kept ? new ToolError(`it is kept as the sample "${kept.name}", but was not sent: ${error.message}`) : error; }
        },
        async device_sampler({ device, action, pad, sample, query, values, name, replace, title, wav_base64, max_seconds = 30, method, count, bpm, beats, at, from, to, normalize, type, category, note, sound, source, preset, channel, hold = 3, velocity = 100 }) {
            let rate = RATE;   // of the sampler, once it is known
            const sampler = () => {
                const output = resolve(device), entry = catalogFor(output), { sampler: driver, sounds } = samplerDriverFor(entry.map) ?? {};
                if (!driver) throw new ToolError(`"${output.name}" has no pads the router knows`);
                rate = driver.sampleRate;
                return { output, entry, driver, sounds, list: entry.map.samples ?? [] };
            };
            const onPad = driver => checkPad(pad, driver.pads), show = pads => showPads(pads, rate);
            // Points are given in seconds and kept in samples; an end is the last sample that plays.
            const inSamples = given => Object.fromEntries(Object.entries(given ?? {}).map(([key, v]) => [key, ['start', 'end', 'loopLength'].includes(key) && Number.isFinite(v) ? Math.max(0, Math.round(v * rate) - (key === 'start' ? 0 : 1)) : v]));
            const ask = async (output, op, args) => {
                const { ok, error, ...result } = await ctx.sequencer(output.id, op, args);
                if (!ok) throw new ToolError(error);
                if (op !== 'sampler_read') ctx.padsChanged(output.name, op, { ok, ...result });
                return { device: output.name, ...result, pads: show(result.pads) };
            };
            try {
                switch (action) {
                    case 'read': { const { output, driver } = sampler(); if (pad !== undefined) onPad(driver); return await ask(output, 'sampler_read', { pad }); }
                    case 'find': {
                        const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean), { list } = sampler();
                        const found = list.map((s, i) => ({ sample: i + 1, ...s })).filter(s => words.every(w => `${s.name} ${s.group ?? ''}`.toLowerCase().includes(w)));
                        return { found: found.length, samples: found.slice(0, 100), groups: words.length ? undefined : [...new Set(list.map(s => s.group))] };
                    }
                    case 'load': { const { output, driver } = sampler(); onPad(driver); return await ask(output, 'sampler_load', { pad, sample }); }
                    case 'set': { const { output, driver } = sampler(); onPad(driver); return await ask(output, 'sampler_set', { pad, values: inSamples(values) }); }
                    case 'undo': { const { output, driver } = sampler(); onPad(driver); return await ask(output, 'sampler_undo', { pad }); }
                    case 'restore': case 'keep': return await ask(sampler().output, `sampler_${action}`);
                    case 'list': return { samples: ctx.samples.list() };
                    case 'record': return await ctx.recordSample(name, { maxSeconds: Math.max(1, Math.min(MAX_SECONDS, max_seconds)), replace });
                    case 'import': {
                        if (typeof wav_base64 !== 'string') throw new ToolError('wav_base64 must be the WAV file');
                        const kept = await ctx.samples.import(name, Buffer.from(wav_base64, 'base64'), { replace });
                        ctx.samplesChanged();
                        return kept;
                    }
                    case 'delete': { const removed = ctx.samples.remove(name); ctx.samplesChanged(); return { deleted: removed.name }; }
                    case 'delete_sound': {
                        const { output } = sampler(), wanted = String(sound ?? '').trim().toLowerCase();
                        const found = ownSounds(output).filter(s => String(s.preset) === wanted || s.name.toLowerCase() === wanted);
                        if (found.length !== 1) throw new ToolError(found.length ? `"${sound}" is not unique: use its number` : `no own sound "${sound ?? ''}" (list_presets shows them with own: true)`);
                        const { ok, error, ...result } = await ctx.deleteOwnSound(output.name, found[0]);
                        if (!ok) throw new ToolError(error);
                        return { device: output.name, deleted: result.name, preset: result.preset, freeSounds: result.freeSounds };
                    }
                    case 'preset_sample': {
                        checkRecording(source, preset);
                        const target = pad !== undefined ? sampler() : null;
                        if (target) onPad(target.driver);
                        const { called, pcm, about } = await presetRecording(source, preset), length = pcm.length / RATE;
                        const kept = !target || name ? ctx.samples.save(name ?? sampleName(`${source} ${called}`), pcm, { replace }) : null;
                        if (kept) ctx.samplesChanged();
                        const answer = { ...about, seconds: seconds(pcm.length), notes: PHRASE, kept: kept?.name };
                        if (!target) return answer;
                        const begin = Math.round((from ?? 0) * RATE), end = Math.min(pcm.length, Math.round((to ?? length) * RATE), begin + target.driver.maxSeconds * RATE);
                        if (!(begin >= 0 && begin < end && (to ?? 0) <= length + 0.001)) throw new ToolError(`from and to must be inside the recording: 0-${seconds(pcm.length)} s`);
                        const { pads, ...result } = await ctx.sendToPads(target.output.name, { name: called, pcm, slices: [{ from: begin, to: end }], pad, normalize, title, values: inSamples(values) });
                        return { device: target.output.name, ...answer, from: seconds(begin), to: seconds(end), pads: show(pads), ...result };
                    }
                    case 'preset_note': {
                        const played = note ?? 60;
                        if (!Number.isInteger(played) || played < 0 || played > 127) throw new ToolError('note must be 0-127');
                        if (!(hold >= 0.1 && hold <= 12)) throw new ToolError('hold must be 0.1-12 seconds');
                        if (!Number.isInteger(velocity) || velocity < 1 || velocity > 127) throw new ToolError('velocity must be 1-127');
                        if (!source) throw new ToolError('source is needed: the output of the synth that plays (list_devices)');
                        const output = resolve(source), ch = channelFor(output, channel), entry = ctx.catalog.forPort(output.name);
                        if (!ctx.getDawState()?.tracks) { ctx.daw({ type: 'daw_state_request' }); await new Promise(done => setTimeout(done, 500)); }
                        const before = currentPreset(output, ch), number = preset === undefined ? null : presetNumber(output, preset, ch);
                        const change = number !== null && number !== before?.preset;
                        // Its project holds the sound with all its settings, which another preset would replace.
                        if (change && entry?.map.sequencer) throw new ToolError(`choose the preset on the track of "${output.name}" first (select_preset): it is part of the project there, and the router would not put the sound of the track back as it was`);
                        const presetName = number !== null ? presetCatalogName(output, number - 1) : before?.name;
                        const label = sampleName(name ?? `${presetName ?? output.name.split(':')[0]} ${played}`);
                        if (!replace && ctx.samples.list().some(s => s.name.toLowerCase() === label.toLowerCase())) throw new ToolError(`there is a sample "${label}" already: give another name, or replace: true`);
                        const target = type !== undefined ? sampler() : null;
                        const sounds = target?.sounds;
                        const wanted = target && { type, category, title: title ?? label.slice(0, sounds?.nameLength), note: sounds?.fixedNotes?.[type] ?? played };
                        if (target) {
                            const problem = sounds ? sounds.problem({ ...wanted, category: category ?? sounds.types[type]?.[0], name: wanted.title }) : 'the router cannot make sounds in this instrument';
                            if (problem) throw new ToolError(problem);
                        }
                        const daw = ctx.getDawState();
                        if (daw?.playing || daw?.recording) throw new ToolError('stop the DAW first: nothing else may sound, and the instrument takes a sound only while it is stopped');
                        for (const one of new Map([[output.id, entry], ...(target ? [[target.output.id, target.entry]] : [])])) {
                            if (one[1]?.map.sequencer && (await ctx.sequencer(one[0], 'status')).playing) throw new ToolError('stop the sequencer of the instrument first');
                        }
                        const wait = ms => new Promise(done => ctx.later(ms, done));
                        const undo = [];
                        let kept;
                        try {
                            if (change) { await handlers.select_preset({ device: source, channel: ch, preset: number }); await wait(600); }
                            // A running arpeggiator would record a melody. One whose state is unknown stays as it is, unless a preset brought it.
                            const raw = rawValues(output, ch);
                            for (const control of controlsForPart(entry?.map.controls ?? [], output.part).filter(c => c.category === 'arp' && Number.isInteger(c.cc) && !c.channel)) {
                                const off = control.type === 'toggle' ? false : control.options?.find(o => /^(arp )?off$/i.test(String(o)));
                                if (off === undefined) continue;
                                const now = raw.get(control.cc);
                                if (!change && now === undefined) continue;
                                const { raw: sent } = sendControl(output, ch, control, off);
                                if (!change && sent !== now) undo.push([control, now]);
                            }
                            ctx.sendMidi(output.id, [0xB0 | (ch - 1), 123, 0]);
                            await wait(800);   // the end of what sounded before
                            kept = await ctx.recordSample(label, { maxSeconds: 15.5, replace, rootNote: played, listening: () => {
                                ctx.sendPerformance([output.id], [0x90 | (ch - 1), played, velocity]);
                                ctx.later(hold * 1000, () => ctx.sendPerformance([output.id], [0x80 | (ch - 1), played, 0]));
                            } });
                        } finally {
                            ctx.sendPerformance([output.id], [0x80 | (ch - 1), played, 0]);
                            for (const [control, value] of undo) { ctx.sendMidi(output.id, [0xB0 | (ch - 1), control.cc, value]); ctx.noteControl(output.id, ch, control.cc, value); }
                            if (change && before) await handlers.select_preset({ device: source, channel: ch, preset: before.preset });
                        }
                        const answer = { source: output.name, channel: ch, preset: number ?? before?.preset, presetName, note: played, sample: kept.name, seconds: kept.seconds,
                            synthNow: !change ? 'as it was' : before ? `preset ${before.preset} again` : `preset ${number}: which one it had before is not known` };
                        if (!target) return { ...answer, hint: 'Listen or analyze it; then "sound" with this note makes it a synth sound, "send" puts it on a pad.' };
                        try { return { ...answer, device: target.output.name, ...(await ctx.sendAsSound(target.output.name, { name: kept.name, ...wanted, normalize })), hint: inList(sounds) }; }
                        catch (error) { throw new ToolError(`the note is kept as the sample "${kept.name}", but did not become a sound: ${error.message}`); }
                    }
                    case 'analyze': return { name, ...analyze(ctx.samples.read(name)) };
                    case 'slice': case 'send': case 'sound': {
                        const whole = action !== 'slice', target = whole || pad !== undefined ? sampler() : null;
                        if (target && action !== 'sound') onPad(target.driver);
                        const pcm = ctx.samples.read(name), length = pcm.length / RATE;
                        if (whole && !((from ?? 0) >= 0 && (to ?? length) <= length + 0.001 && (from ?? 0) < (to ?? length))) throw new ToolError(`from and to must be inside the sample: 0-${seconds(pcm.length)} s`);
                        const slices = whole ? [{ from: Math.round((from ?? 0) * RATE), to: Math.min(pcm.length, Math.round((to ?? length) * RATE)) }] : sliceAudio(pcm, { method, count, bpm, beats, at });
                        const pieces = slices.map(s => ({ from: seconds(s.from), to: seconds(s.to) }));
                        if (!target) return { name, pieces };
                        if (action === 'sound') return { device: target.output.name, ...(await ctx.sendAsSound(target.output.name, { name, slice: slices[0], type, category, title, note, normalize })), hint: inList(target.sounds) };
                        const { pads, ...result } = await ctx.sendToPads(target.output.name, { name, slices, pad, normalize, title, values: inSamples(values) });
                        return { device: target.output.name, pieces, pads: show(pads), ...result, note: 'The instrument has them in the project chosen on it, and forgets them when that project is deleted. Saving the DAW session (daw_sessions) keeps the samples with it.' };
                    }
                    default: throw new ToolError('unknown action');
                }
            } catch (error) {
                if (error instanceof SampleError || error instanceof RangeError) throw new ToolError(error.message);
                throw error;
            }
        },
        daw_clear_clip({ track, slot }) {
            if (!Number.isInteger(track) || track < 0 || track > 15 || !Number.isInteger(slot) || slot < 0 || slot > 15) throw new ToolError('track 0-15, slot 0-15');
            ctx.daw({ type: 'daw_clear_clip', trackIdx: track, slot }); return { ok: true, track, slot };
        },
        daw_stop_clip({ track }) {
            if (!Number.isInteger(track) || track < 0 || track > 15) throw new ToolError('track 0-15');
            ctx.daw({ type: 'daw_stop_clip', trackIdx: track }); return { ok: true, track };
        },
        daw_track({ action, track }) {
            const types = { add_track: 'daw_add_track', remove_track: 'daw_remove_track', add_clip: 'daw_add_clip', arm: 'daw_arm_track', mute: 'daw_mute_track', solo: 'daw_solo_track' };
            if (!types[action]) throw new ToolError(`action must be one of ${Object.keys(types).join(', ')}`);
            if (action !== 'add_track' && (!Number.isInteger(track) || track < 0 || track > 15)) throw new ToolError('track 0-15 is required');
            ctx.daw({ type: types[action], trackIdx: track }); return { ok: true, action, track };
        },
        daw_set_loop_bars({ bars }) {
            if (!Number.isInteger(bars) || bars < 1 || bars > 64) throw new ToolError('bars must be 1-64');
            ctx.daw({ type: 'daw_set_master_loop_bars', bars }); return { ok: true, bars };
        },
        daw_set_clock({ source, port, output }) {
            if (source === undefined && output === undefined) throw new ToolError('give source and/or output');
            if (source !== undefined) {
                if (!['internal', 'external'].includes(source)) throw new ToolError('source must be internal or external');
                if (source === 'external' && typeof port !== 'string') throw new ToolError('external source needs port (an input name)');
                ctx.daw({ type: 'clock_source_select', kind: source, portName: port });
            }
            if (output !== undefined) ctx.daw({ type: output ? 'daw_midi_clock_on' : 'daw_midi_clock_off' });
            return { ok: true, source, port, output };
        },
        daw_set_metronome({ enabled, beats_per_measure: beats }) {
            if (enabled === undefined && beats === undefined) throw new ToolError('give enabled and/or beats_per_measure');
            if (enabled !== undefined) ctx.daw({ type: enabled ? 'daw_metronome_on' : 'daw_metronome_off' });
            if (beats !== undefined) {
                if (!Number.isInteger(beats) || beats < 1 || beats > 16) throw new ToolError('beats_per_measure must be 1-16');
                ctx.daw({ type: 'daw_metronome_beats_per_measure', bpm: beats });
            }
            return { ok: true, enabled, beats_per_measure: beats };
        },
        audio_input({ input } = {}) {
            const audio = ctx.audioInput;
            if (!audio) throw new ToolError('the router has no audio capture here');
            const view = () => {
                const { input: chosen, inputState, cards } = audio.get();
                return { input: chosen, state: inputState?.state, device: inputState?.device, ...(inputState?.error ? { error: inputState.error } : {}),
                    cards: cards.filter(card => card.capture).map(({ id, name, instrument }) => ({ id, name, ...(instrument ? { instrument } : {}) })) };
            };
            if (input === undefined) return view();
            const wanted = String(input).trim();
            let choice = 'auto';
            if (wanted.toLowerCase() !== 'auto') {
                const cards = audio.get().cards.filter(card => card.capture);
                const id = wanted.replace(/^card:/i, '');
                const exact = cards.find(card => card.id.toLowerCase() === id.toLowerCase() || String(card.name).toLowerCase() === id.toLowerCase());
                const partial = cards.filter(card => `${card.id} ${card.name}`.toLowerCase().includes(id.toLowerCase()));
                const card = exact ?? (partial.length === 1 ? partial[0] : null);
                if (!card) throw new ToolError(partial.length > 1 ? `"${wanted}" matches several cards: ${partial.map(c => c.id).join(', ')}` : `no sound card that can record is called "${wanted}"; there are: ${cards.map(c => c.id).join(', ') || 'none'}`);
                choice = `card:${card.id}`;
            }
            if (!audio.set(choice)) throw new ToolError(`cannot record from ${choice}`);
            return view();
        },

        async calibrate_latency({ device, channel, note = 57, bpm = 120, rounds = 3, apply = true, from_offset }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            const audio = ctx.audio;
            const release = audio?.hold?.() ?? (() => {});   // the router records only while someone needs it
            const refuse = message => { release(); throw new ToolError(message); };
            await audio?.ready?.();
            if (!audio || audio.status().state !== 'live') refuse(`the audio input is not live (${audio?.status().state ?? 'no capture'}): connect the interface that hears the click and the synth`);
            if (!ctx.getDawState()?.tracks) { ctx.daw({ type: 'daw_state_request' }); await new Promise(done => setTimeout(done, 500)); }
            const start = ctx.getDawState();
            if (!start?.tracks) refuse('no DAW state yet');
            if (start.recording) refuse('stop recording first');
            let track = -1, slot = -1;
            start.tracks.forEach((t, i) => { if (track < 0 && !t.playing) { const k = t.clips.findIndex(c => !c.notes); if (k >= 0) { track = i; slot = k; } } });
            if (track < 0) refuse('no empty clip slot to play the test in; clear one');
            const sleep = ms => new Promise(done => setTimeout(done, ms));
            const beatSec = 60 / bpm, barSec = 4 * beatSec;
            const noteHz = 440 * 2 ** ((note - 69) / 12);
            const current = currentPreset(output, ch);
            const before = { tempo: start.tempo, metronome: start.metronomeEnabled, beats: start.metronomeBeatsPerMeasure, volume: start.metronomeVolume, playing: start.playing, audioOffset: start.audioOffsetMs ?? 0 };
            const log = [];
            let offset = Number.isInteger(from_offset) ? Math.max(-200, Math.min(200, from_offset)) : before.audioOffset;
            let saved = null;
            try {
                if (nrpnControls(catalogFor(output).map).length) {
                    // What the synth plays now, to put back afterwards (the router may not know which preset it came from).
                    saved = (await ctx.readNrpnPatch(output.id, ch)).map(([nrpn, raw]) => ({ nrpn, raw }));
                    // A pure sine: nothing near the click's 1-2 kHz to confuse the measurement.
                    handlers.set_nrpn_parameters({ device, channel: ch, from_init: true, values: { Algorithm: 0, Voices: 1, 'IM 1': 0, 'IM 2': 0, 'IM 3': 0, 'Mix 1': 0.9, 'Op 1 Frequency': 1,
                        'Op 1 Attack Time': 0.005, 'Op 1 Attack Level': 1, 'Op 1 Decay Time': 0, 'Op 1 Decay Level': 1, 'Op 1 Sustain Time': 0, 'Op 1 Sustain Level': 1, 'Op 1 Release Time': 0.1, 'Op 1 Release Level': 0 } });
                    await sleep(3000);   // the patch is sent paced; let it land
                }
                ctx.daw({ type: 'daw_metronome_volume', volume: 0.9 });   // the click is far quieter than the note on the input; make it stand out
                handlers.daw_set_tempo({ bpm });
                handlers.daw_set_metronome({ enabled: true, beats_per_measure: 4 });
                handlers.daw_set_clip({ track, slot, channel: ch, bars: 1, notes: [0, 1, 2, 3].map(b => ({ note, start: b, duration: 0.25, velocity: 110 })) });
                if (!before.playing) handlers.daw_transport({ action: 'play' });
                await sleep(500);
                for (let round = 1; round <= rounds; round++) {
                    handlers.daw_stop_clip({ track });
                    await sleep(300);
                    ctx.daw({ type: 'daw_audio_offset', ms: offset });
                    await sleep(200);
                    handlers.daw_trigger_pad({ track, slot });
                    await sleep(Math.round(barSec * 2 * 1000) + 800);   // the clip starts on a bar line; let it settle
                    const seconds = 8;
                    await sleep(seconds * 1000);
                    const captured = audio.snapshot(seconds);
                    try { writeFileSync(join(tmpdir(), 'midirouter-calibration.pcm'), captured); } catch { /* the copy is only for diagnosis */ }
                    const result = measureLag(captured, { sampleRate: audio.status().sampleRate, channels: audio.status().channels, noteHz, beatSec });
                    if (!result.clicks) throw new ToolError('no click was heard on the audio input: mix the click output into the interface input and raise its level');
                    if (!result.notes) throw new ToolError('the test note was not heard on the audio input: check the synth output reaches it');
                    if (result.lagMs === null) throw new ToolError(`heard ${result.clicks} clicks and ${result.notes} notes but could not pair them (the lag may exceed half a beat)`);
                    const step = { round, audioOffsetMs: offset, lagMs: Math.round(result.lagMs * 10) / 10, jitterMs: Math.round(result.jitterMs * 10) / 10, pairs: result.pairs, detail: result.detail.slice(0, 12) };
                    log.push(step);
                    if (!apply || Math.abs(result.lagMs) < 2) break;
                    offset = Math.max(-200, Math.min(200, Math.round(offset - result.lagMs)));
                    if (round === rounds) break;
                }
            } finally {
                release();
                try {
                    if (before.volume) ctx.daw({ type: 'daw_metronome_volume', volume: before.volume });
                    handlers.daw_stop_clip({ track });
                    await sleep(200);
                    handlers.daw_clear_clip({ track, slot });
                    if (!before.playing) handlers.daw_transport({ action: 'stop' });
                    handlers.daw_set_tempo({ bpm: before.tempo });
                    handlers.daw_set_metronome({ enabled: before.metronome, beats_per_measure: before.beats });
                    if (!apply) ctx.daw({ type: 'daw_audio_offset', ms: before.audioOffset });
                    if (saved?.length) { ctx.sendNrpn(output.id, ch, saved); await sleep(2500); }
                    else if (current) await handlers.select_preset({ device, channel: ch, preset: current.preset });
                } catch (error) { log.push({ cleanupError: error.message }); }
            }
            const measured = log.filter(l => l.lagMs !== undefined);
            const last = measured[measured.length - 1];
            const final = apply ? offset : before.audioOffset;
            if (apply) ctx.daw({ type: 'daw_audio_offset', ms: final });
            const settled = last && Math.abs(last.lagMs) < 2;
            if (last) ctx.daw({ type: 'daw_calibration_result', result: { audioOffsetMs: last.audioOffsetMs, lagMs: last.lagMs, jitterMs: last.jitterMs, applied: apply && settled, device: output.name } });
            return { device: output.name, channel: ch, rounds: log, audioOffsetMs: final, previousAudioOffsetMs: before.audioOffset, applied: apply,
                note: apply ? (settled ? 'The last round measured the note within 2 ms of the click at this offset (the offset shown is the one measured in that round).' : 'Not within 2 ms in the last round: the offset was moved by the last measured lag and was not measured again. Run again to verify.') : 'Measured only; the offset was left as it was.',
                restored: saved?.length ? 'the patch the synth played before' : (current ? `preset ${current.preset}` : null) };
        },
        daw_set_quantize({ beats }) {
            if (![0, 0.125, 0.25, 0.5, 1, 2].includes(beats)) throw new ToolError('beats must be 0, 0.125, 0.25, 0.5, 1 or 2');
            ctx.daw({ type: 'daw_quantize_grid', beats }); return { ok: true, beats };
        },
        set_device_part({ device, part, channel, remove }) {
            const output = resolveOutput(outputs(), device);
            if (!partCount(ctx.catalog.forPort(output.name)?.model)) throw new ToolError(`"${output.name}" is not multitimbral`);
            if (fixedPart(output.name, 1)) throw new ToolError(`the tracks of "${output.name}" are fixed: track N is always on channel N`);
            if (!ctx.setPart(output.name, part, remove ? undefined : channel, !!remove)) throw new ToolError('part must be 1-16' + (remove ? '' : ' and channel 1-16 is required'));
            return { device: output.name, part, channel: remove ? null : channel, removed: !!remove, parts: ctx.getParts(output.name) };
        },
        play_notes({ device, channel, bpm = 120, notes }) {
            const output = resolve(device);
            const ch = channelFor(output, channel);
            if (!Array.isArray(notes) || !notes.length || notes.length > MAX_NOTES) throw new ToolError(`notes must hold 1-${MAX_NOTES} entries`);
            if (!Number.isFinite(bpm) || bpm < 20 || bpm > 300) throw new ToolError('bpm must be 20-300');
            const seconds = 60 / bpm;
            let end = 0;
            const events = [];
            for (const n of notes) {
                if (!Number.isInteger(n?.note) || n.note < 0 || n.note > 127 || !(n.start >= 0) || !(n.duration > 0)) throw new ToolError('each note needs note 0-127, start >= 0 and duration > 0');
                const velocity = n.velocity === undefined ? 100 : n.velocity;
                if (!Number.isInteger(velocity) || velocity < 1 || velocity > 127) throw new ToolError('velocity must be 1-127');
                events.push([n.start * seconds, [0x90 | (ch - 1), n.note, velocity]], [(n.start + n.duration) * seconds, [0x80 | (ch - 1), n.note, 0]]);
                end = Math.max(end, (n.start + n.duration) * seconds);
            }
            if (end > MAX_PLAY_SECONDS) throw new ToolError(`melody longer than ${MAX_PLAY_SECONDS}s`);
            // Note-offs sort before note-ons at equal times so repeated notes retrigger cleanly.
            events.sort((a, b) => a[0] - b[0] || (a[1][0] & 0xF0) - (b[1][0] & 0xF0));
            for (const [at, bytes] of events) ctx.later(at * 1000, () => ctx.sendPerformance([output.id], bytes));
            return { device: output.name, channel: ch, notes: notes.length, seconds: Math.round(end * 100) / 100, ...pitchHint(notes, () => ownNote(output, ch)) };
        },
    };

    async function allTools() {
        const own = new Set(TOOLS.map(t => t.name));
        const forwarded = ctx.upstream ? (await ctx.upstream.listTools()).filter(t => !own.has(t.name)) : [];
        return [...TOOLS, ...forwarded];
    }

    async function callTool(name, args) {
        const handler = handlers[name];
        if (!handler && ctx.upstream?.has(name)) return ctx.upstream.callTool(name, args);
        if (!handler) return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
        try {
            const result = await handler(args || {});
            return { content: [{ type: 'text', text: JSON.stringify(result ?? null, null, 2) }] };
        } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
    }

    async function handleMessage(message, options = {}) {
        if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
            return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
        }
        if (message.id === undefined) return null;   // notification
        const reply = result => ({ jsonrpc: '2.0', id: message.id, result });
        switch (message.method) {
            case 'initialize': {
                const requested = message.params?.protocolVersion;
                return reply({
                    protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: SERVER_INFO,
                    instructions: 'Control MIDI instruments connected to the midirouter: list_devices, then get_device_params / list_presets to choose sounds, select_preset and set_parameter(s) to apply them; devices with nrpnControls expose every patch parameter through get_device_nrpn_params / set_nrpn_parameters (from_init builds a sound from scratch) and read_nrpn_patch (what the synth is playing). DAW tools record and play clips; daw_create_session builds and saves a whole session (sounds per synth and channel, tracks, melodies, songs) in one call; daw_set_song makes a track play its clips in an order, round and round (a song); daw_scenes starts a clip on every track at once. On drum tracks with ownNote (list_devices) write every hit as note 60, the sound\'s own pitch, not as drum map numbers; another note transposes the sound, so shift it rarely and only by a few semitones. preset_to_sampler puts a note of any recorded synth preset into a sampler. device_sequencer writes clips into the sequencer of an instrument that has one, which then plays them itself. All MIDI goes through the router.' + (options.compact ? ` Not listed, but callable (schema: describe_tool): ${[...ADVANCED_TOOLS].join(', ')}.` : ''),
                });
            }
            case 'ping': return reply({});
            case 'tools/list': {
                const tools = await allTools();
                if (!options.compact) return reply({ tools });
                return reply({ tools: [...tools.filter(t => !ADVANCED_TOOLS.has(t.name)).map(compactTool), compactTool(DESCRIBE_TOOL)] });
            }
            case 'tools/call': return reply(await callTool(message.params?.name, message.params?.arguments));
            default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
        }
    }

    // Returns { status, body } for a parsed or raw JSON-RPC POST body.
    async function handlePost(raw, options = {}) {
        let payload;
        try { payload = typeof raw === 'string' ? JSON.parse(raw) : raw; }
        catch { return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } }; }
        if (Array.isArray(payload)) {
            const replies = (await Promise.all(payload.map(message => handleMessage(message, options)))).filter(Boolean);
            return replies.length ? { status: 200, body: replies } : { status: 202 };
        }
        const reply = await handleMessage(payload, options);
        return reply ? { status: 200, body: reply } : { status: 202 };
    }

    return { handlePost, callTool };
}

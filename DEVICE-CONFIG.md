# Device configuration files

A configuration file teaches the router one MIDI instrument: how its port is recognized, its controls, their
layout, its parts and its presets. It is one JSON file, so files can be kept in a library and shared.

The router itself knows no instrument: everything about a synth is in its file, and all instruments are equal. The files
in [library/](library/) are only configurations that already exist.

- **Page, section Devices:** each connected device, also one without a configuration yet, has *Import*
  (use a file for exactly this port) and *Export*. Configurations whose device is not plugged in are under
  *Not connected*, where they can also be removed (*Remove*).
- **MCP:** `get_device_config_guide` (this text), `import_device_config`, `export_device_config`,
  `list_device_configs`, `remove_device_config`.

Importing needs no restart. A configuration with the same `id`, or one that fits the same port, is never replaced
without asking.

## Where they are kept

| Place | Content |
|---|---|
| `library/*.json` | Ready configuration files, in git. A file is imported when its instrument is connected for the first time. |
| `device_maps/` | The devices of this router (not in git): `<id>.json` the control map with its `device` header, `presets/`, `patches/`, and `learned/` with names read from the device, corrections and favourites. |

Until then a library file takes no room in the router's memory or device list; of the imported devices, only the maps
of those in use are kept in memory. After the import a library device is like any other: when it was replaced on
the router it stays so (a file imported by hand counts as that, even the one from `library/`: after an update import it again); when it was left as it is, it follows its file after an update. A removed one comes back when its
instrument is connected anew.
To add an instrument for every router, put its exported file into `library/`. `MIDIROUTER_DEVICES` and
`MIDIROUTER_LIBRARY` name other folders.

## Example

```json
{
  "format": "midirouter-device",
  "version": 1,
  "id": "example-poly-8",
  "name": "Example Poly-8",
  "match": ["poly-8"],
  "map": {
    "manufacturer": "Example",
    "model": "Poly-8",
    "controls": [
      { "cc": 43, "name": "Filter Cutoff", "type": "slider", "min": 0, "max": 127, "category": "filter" },
      { "cc": 44, "name": "Filter Resonance", "type": "slider", "min": 0, "max": 127, "category": "filter" },
      { "cc": 16, "name": "Amp Attack", "type": "slider", "min": 0, "max": 127, "category": "env" },
      { "cc": 17, "name": "Amp Decay", "type": "slider", "min": 0, "max": 127, "category": "env" },
      { "cc": 18, "name": "Amp Sustain", "type": "slider", "min": 0, "max": 127, "category": "env" },
      { "cc": 19, "name": "Amp Release", "type": "slider", "min": 0, "max": 127, "category": "env" },
      { "cc": 50, "name": "Osc 1 Wave", "type": "dropdown", "options": ["Square", "Triangle", "Saw"], "values": [0, 64, 127], "category": "osc" }
    ],
    "presetName": { "programs": 200, "bankSize": 100, "bankSelectCc": 32 }
  },
  "presets": { "1": { "name": "First sound", "group": "Bass" } }
}
```

The instrument is invented. Take the real numbers from the instrument's MIDI implementation chart, never guess
them. Leave out what is not known.

## Top level

| Field | Meaning |
|---|---|
| `format`, `version` | `"midirouter-device"`, `1`. |
| `id` | 1-48 lowercase letters, digits, `-` and `_`; made from the name when missing. A file with the same id replaces the earlier import. |
| `name` | Shown in the list; default: manufacturer and model. |
| `match` | Parts of the MIDI **port name** (upper and lower case are equal, at least 3 characters). The first import that fits a port is used. May be missing when the file is imported for a port (*Import* at the device, `device` in MCP). |
| `parts` | Multitimbral instruments: a number 2-16 (the user adds parts and sets their channels), or a list of fixed tracks `{ "name": "Kick", "presets": [1, 200] }` where track N is on MIDI channel N. `presets` is the range its engine plays, `null` when its sound is not chosen by preset. A track that can change its engine lists `types`: `[{ "name": "Drum", "value": 1, "presets": [1, 855] }, { "name": "Synth", "value": 2, "presets": [856, 1932] }]` (2-8 types, `value` is what the instrument's protocol sends); its header then has a type switch, and it offers the presets of the type it has. Needs `sequencer` in the map, the protocol that reads and changes the type. |
| `savedSounds` | `true` for an instrument without presets of its own: the user saves the controls' values under a name instead. |
| `map` | The control map (below), required. |
| `presets` | Preset number, counted from 1 across all banks, to `{ name, group, description, tags }`; only `name` is required. |
| `presetSource` | Where the preset list comes from (credits, license). |
| `patches` | The NRPN values of every preset, so its knobs show without asking the device: `{ nrpns: [numbers], patches: { "1": [values] } }`. |

## Controls (`map.controls`)

Each control needs `name`, `type` and `cc` (0-119).

| Field | Meaning |
|---|---|
| `type` | `slider`, `dropdown` or `toggle` (sends 127 / 0). |
| `min`, `max` | Displayed range of a slider: within 0 to 127, or signed within -64 to 63 (64 is added when it is sent). |
| `default`, `center` | Where the knob starts. |
| `options`, `values` | Labels of a dropdown and the CC value each one sends; without `values` the option's index plus `min` is sent. |
| `category` | Group: `osc`, `mix`, `filter`, `env`, `lfo`, `mod`, `amp`, `fx`, `arp`, ... |
| `unit`, `description` | Shown text. |
| `primary` | `true`: one main control of its group. |
| `channel` | The control always uses this MIDI channel (a global setting). |
| `optionGroups`, `sliders`, `placeholder` | For a dropdown: headings of the list and what the sliders of an effect control (one entry per option each), and the text shown until a choice is known. A slider that such a list names has `sliderOf` (the dropdown's name) and `slider` (its number from 1). |
| `displayScale` | What one step is worth in the shown `unit`, such as 0.5 for dB. |
| `parts` | Only these parts have the control (list of numbers). |
| `header` | Short label (`"Vol"`, `"Pan"`): the control is shown in the title of each part. |
| `mute` | `true` on the toggle (with `header`) that mutes a part: the title then has a Mute and a Solo circle. Solo mutes all other parts. |
| `sndp` | Instead of `cc`: parameter number sent by SysEx with the template `map.sysex.parameterChange`. Its tokens: `location` (part - 1), `high` / `low` (the number's two 7-bit halves), `block` (`location + 16 * high`: an address block per part, the next one per 128 numbers), `value` / `valueHigh` / `valueLow`; `+n` adds n. |

The page draws graphs by itself when the names tell what belongs together: "... Attack / Decay / Sustain / Release",
"Filter Cutoff / Resonance", "LFO 1 Speed / Shape", "Osc 1 Wave", "... Level". Use such names.
`map.ui` (optional) arranges the groups in `stages` with `modules`; `controlStyle: "bars"`, there or in one module, shows bars instead of knobs; `map.controls_nrpn`, `map.sysex` and `map.presetName.reply` are described in
DEVICE-MAPPING.md. The files in `library/` are complete examples (`export_device_config` gives them too).

## What else a device can do (optional, in `map`)

| Field | Meaning |
|---|---|
| `controls_nrpn.parameters` | Parameters by NRPN number: `nrpn`, `name`, `type`, `min`, `max`, `scale`, `options`. |
| `controls_nrpn.patchRequest` | `{ nrpn, value }`: the NRPN write that makes the device send its whole patch back as NRPN writes. Without it the patch cannot be read. |
| `controls_nrpn.algorithms`, `guide`, `init` | FM algorithms for the picker, a sound-design text and an init patch for MCP clients. |
| `patterns` (on `Arp Pattern`) | Rhythms as 16-step bit masks, bit 0 = first step; further values are patterns stored on the device. |
| `sketches` (on `Filter Type`) | The curve drawn for each option: `lp`, `hp`, `bp`, `band`, `notch`, `peak`, `low`, `high`, `tilt`, `allpass`, `sat`, `fold`, `wrap`, `crush`, `reso`, `flat`, `off`, `other`. |
| `sequencer` | The protocol of the instrument's own sequencer, when the router can export DAW clips into its patterns and import them back: `"patterns-7f1c0c"`, the SEQTRAK's (device-sequencer.js). Each protocol has a driver in sequencer-drivers.js; see *Sequencer drivers* below. |
| `sampler` | The protocol that puts audio into the instrument's sampler, when it is not the one of `sequencer` or there is none. See *Sampler drivers* below. Without it the driver of `sequencer` is used, if it takes audio. |
| `samples` | The factory samples of the instrument's sampler track, `[{ "name": "Shaker 19", "group": "Shaker" }]` in the order of their numbers (from 1). Needs `sequencer` or `sampler`. With a `sequencer` protocol whose driver has a `sampler`, the page shows the pads in the card of the sampler track (the track without `presets`), and MCP has the tool `device_sampler`. |
| `ccFunctions` | The CCs of `volume`, `pan`, `cutoff`, `resonance`, for controllers whose profile names such functions (`ccFunctions` in `controller_profiles/`). |

## Preset selection (`map.presetName`)

`programs` is the number of presets (default 128), `bankSize` the presets per bank (default 128), `bankSelectCc` the
controller that carries the bank number (0 or 32) and `bankSelectPrefix` controllers sent before it, such as
`[{ "cc": 0, "value": 63 }]`. The names can be read from the instrument with `request` and `reply`.

## Checks

The file may have 4 MB. Every problem is reported in one answer with the control it belongs to, and nothing is stored
until the file is right. Importing sends nothing to the instrument.

## Sequencer drivers

A track's **Export to …** and **Import from …** buttons, pattern switching from DAW clips and songs, and the MCP tool `device_sequencer` work with every instrument whose `sequencer` protocol has a driver in `sequencer-drivers.js`. The router decides:
- which clip becomes which pattern (the clips with notes, in order: patterns 1, 2, …);
- which instrument track belongs to a DAW track (the one on its MIDI channel);
- the copies kept before a write;
- when a pattern is switched.

A driver only speaks the instrument's protocol:

| Part | What it does |
|------|--------------|
| `limits` | `{ patterns, tracks, maxBeats, scenes?, sceneSteps? }`: patterns per track, tracks (one per MIDI channel, from 1), the longest pattern in beats, and with scenes how many and how long. `list_devices` shows them as `sequencer`. |
| `link(send, options)` | The request and reply channel; its `receive(bytes)` returns true for an answer it was waiting for. |
| `status(link)` | `{ playing, … }` of the instrument. |
| `readPatterns(link, track, patterns)` | `{ selected, patterns: [{ pattern, steps, notes }] }`. Track and patterns count from 0; notes are `{ note, start, dur, velocity, chance? }` in beats. |
| `writePatterns(link, tracks, { tempo, keep })` | Writes `[{ track, clips: [{ pattern, length, notes }] }]`, after giving `keep()` a copy of what was there. Every pattern has the length of its clip afterwards; what the instrument cannot hold is adapted or left out and counted. For the SEQTRAK see DEVICE-MAPPING.md, *Clips in its sequencer*. |
| `restorePatterns(link, copy)` | Puts that copy back, as much of it as possible. |
| `problem(clips)` | Why these clips cannot go into one track, or null. |
| `selectNow(link, track, pattern)` | Switches the playing pattern at once; the DAW times it. |
| `sampler` | Optional, for a sampler track: `{ pads, channel, firstNote, maxSeconds, sampleRate, status, read, set, mute, load, send, put, wave }`, described in `sequencer-drivers.js`; `device-sampler.js` is the SEQTRAK's. |
| `sounds` | Optional, for own audio as a sound of the instrument, played over the keys: `{ types, nameLength, maxSeconds, sampleRate, cleanName, fixedNotes, free, presets, list, remove, problem, send }`, described in `sequencer-drivers.js`; `device-sound.js` is the SEQTRAK's. |
| `oneSound` | Optional, `{ type, note }`: a track of this type (the `value` in the device file) has one sound that every note transposes; `note` is its own pitch. MCP tells it as `ownNote`. |
| `trackState`, `quietState` | Optional: the settings of a track (effects, control values, preset), and what the instrument never reports by itself (mutes, project). |
| `readScenes`, `writeScenes`, `inSongMode`, `setSongMode`, `assertNoSongMode` | Optional, for an instrument with a song of scenes. |

Also optional: `enableReplies`, `partType` / `setPartType` / `snapshot` (tracks that change their type), `trackSound`, `muteNow`, `setChoke` / `chokePairs`, and `unasked(bytes)` (what the instrument reports on its own). The comment at the top of `sequencer-drivers.js` has the exact forms.

To add a sequencer:
1. Write its driver.
2. Add it to `DRIVERS` under a protocol name.
3. Put that name in the device file's `sequencer`.

### Sampler drivers

A sampler the router can send audio to has a driver in the same `DRIVERS`: `link`, and `sampler` (pads), `sounds`, or both. It needs no
sequencer. The MCP tool `preset_to_sampler` then works with it; all limits come from the driver. To add one:

1. Write what it can do (exact forms: the comment at the top of `sequencer-drivers.js`):
   - pads, in `sampler`: `pads`, `channel`, `firstNote`, `maxSeconds`, `sampleRate`, `status`, `read`, `send`, `put`;
   - sounds, in `sounds`: `types` (each with its categories, or `[]`), `nameLength`, `maxSeconds`, `sampleRate`, `cleanName`, `problem`,
     `send`, and `fixedNotes` for types that play unchanged on one key only. `list` is optional: with it `list_presets` shows them.
2. Add it to `DRIVERS` under a protocol name.
3. Put that name in the device file's `sampler`.

`send` gets mono 16 bit audio at `sampleRate`, not longer than `maxSeconds`. A driver should itself refuse while the instrument plays;
the router checks only the DAW. The other pad functions (`set`, `mute`, `load`, `wave`) serve `device_sampler` and the page, which
shows pads only for a `sequencer` protocol. A sampler without a driver needs nothing here: `preset_to_sampler` gives a WAV with its root note.


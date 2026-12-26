# MCP endpoint

midirouter serves one MCP endpoint, `POST /mcp` (Streamable HTTP, JSON responses), on the same
port as the UI (3000). An LLM client connects only here.

```bash
claude mcp add --transport http midirouter http://<pi>:3000/mcp
```

The page's MCP section shows the address, sets a further port for MCP alone (1024-65535; `/mcp` on the page's port stays)
and makes a token. With a token, made there or given as `MIDIROUTER_MCP_TOKEN=secret`, every request needs
`Authorization: Bearer secret`. Requests with a foreign `Origin` header are rejected.

`/mcp?profile=compact` lists fewer tools with shorter schemas, for models with little context. The tools left out can still be
called; `describe_tool` gives their description.

The descriptions of the tools (`TOOLS` in `mcp-server.js`) are what a model works by; this file only gives the overview.

## Tools owned by midirouter

| Tool | Purpose |
|---|---|
| `list_devices` | Connected outputs: model, channel, current preset, control count; of an instrument with tracks also their types, `ownNote`, sequencer and sampler |
| `get_device_params` | Control map with CC, range/options, description, value zones, current value |
| `get_device_state` | Values of the device plus its preset: read from an instrument with a sequencer the router knows, otherwise the last ones sent |
| `set_parameter` / `set_parameters` | Set parameters by name or CC; open UI knobs follow |
| `get_device_nrpn_params` / `set_nrpn_parameters` / `read_nrpn_patch` | Every patch parameter of a device with an NRPN map (PreenFM2): `from_init` builds a sound from scratch, `read_nrpn_patch` reads what the synth plays |
| `send_cc` | Raw Control Change outside the control map (part volume 7, pan 10) |
| `send_sysex` | Raw System Exclusive (data bytes; F0/F7 added), e.g. Blofeld effect types |
| `update_preset_info` | Correct a preset's sound group, description and tags for this machine only (`device_maps/learned/`, not in git; the name stays the device's); the web page follows at once |
| `list_presets` / `select_preset` | Preset catalog (`presets` of its configuration), Bank Select + Program Change, name via SysEx readback; one numbering everywhere, see below |
| `set_device_channel` | Same per-device channel as the UI selector |
| `set_device_part` | Add, move or remove a part of a multitimbral instrument |
| `play_notes` | Timed notes; captured by an armed DAW recording |
| `panic` | All notes off |
| `daw_get_state`, `daw_set_tempo`, `daw_set_record_mode`, `daw_transport`, `daw_trigger_pad`, `daw_sessions` | State, tempo, record mode, transport, pads, sessions (list/save/load/delete) |
| `daw_create_session` | One call: sounds per synth and channel, tracks with melodies, their songs, and scenes, saved under a name (replaces the current session) |
| `daw_reset`, `daw_set_layout`, `daw_set_clip`, `daw_clear_clip`, `daw_stop_clip`, `daw_track` | Build a session without recording: reset, size the grid, write clips from note lists (a note may carry `probability` in percent; a clip may be `steps` 16ths long, 1-128, instead of whole bars), mute/solo/arm |
| `daw_set_track_channel` | The MIDI channel a track plays on (also for an empty track); the sound is set per synth and channel with `select_preset` |
| `daw_set_song` | A track's song: the order of its clips (0-based slots; `"00"` is a bar of pause) played round and round; `[]` forgets it. Also `song` per track in `daw_create_session`. Starting one ends the song of the scenes |
| `daw_scenes` | Scenes: a clip (0-based slot, `-1` silent) for every track, started together. `set` the whole list (up to 16; also `scenes` in `daw_create_session`), `launch` one, `song` on/off: they play one after another, each as long as its longest clip, while the songs of the tracks are off |
| `daw_set_loop_bars`, `daw_set_clock`, `daw_set_metronome`, `daw_set_quantize` | Master loop length, clock source (internal/external) and clock output, metronome, quantize grid |
| `audio_input` | Shows and chooses the sound card the router records from, which every recording tool hears |
| `calibrate_latency` | Measures how far a synth lags the click and sets the Audio offset |
| `device_sequencer` | The sequencer inside an instrument (SEQTRAK), see below |
| `preset_to_sampler` | One note of a recorded synth preset onto a pad or into the sounds of any sampler with a driver, or as a WAV with its root note, see below |
| `device_sampler` | The sampler track inside an instrument (SEQTRAK: 7 pads) and the router's own samples, see below |
| `get_device_config_guide` | The format of a device configuration file with an example ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)) |
| `import_device_config` | Add a new instrument from such a file (`config`: object or JSON text; `device`: for this port; `replace`). All problems are reported at once, nothing is sent to the instrument |
| `export_device_config` | The configuration file of an instrument (`presets: true` with its preset list) |
| `list_device_configs` / `remove_device_config` | Known instruments and outputs without a configuration / remove one |

**Preset numbers.** Every tool takes and returns one number, `preset`: counted from 1 across all banks, the same as
in the web page and the catalogs (Blofeld 1-1024, A001 = 1, E048 = 560). Bank Select and the 0-based Program Change
are worked out by the router and never appear in the tools. When another program sends Bank Select + Program Change
through the router, the router converts them to the same number.

**Parts.** Multitimbral instruments appear once per added part in `list_devices`; address a part as `device: "Blofeld part 3"`
(it uses that part's channel).

**Values** use the UI semantics: sliders take displayed values (signed ranges allowed), dropdowns an
option label or index, toggles true/false. Everything is clamped to the map range.

## Notes of clips

- **Drum tracks with one sound** (SEQTRAK tracks of the type Drum; `ownNote: 60` in `list_devices`): the note is only the pitch
  of that sound. Write every hit as 60. Drum map numbers (36 kick, 38 snare, 42 hat) play the sound 18-24 semitones too low. Another
  note is a deliberate change of pitch: rarely, and by 1-5 semitones.
- Notes go through as given. When some are transposed on such a track, the answer says so in `pitchChanged`
  (`daw_create_session`, `daw_set_clip`, `play_notes`, `device_sequencer` `write`), and warns above 5 semitones. There is no
  warning when another instrument has a sound on the same channel.
- A note that begins after the end of a clip with a given `bars` or `steps` is refused, and nothing is changed. Without a length
  the clip grows to whole bars. Beats count from 0: the 4th bar of 4/4 begins at beat 12.

## Build and play a session

`daw_create_session` does it in one call. Step by step: `daw_reset` → `daw_set_layout` → `select_preset` / `set_parameters` per
synth and channel → `daw_set_track_channel` per track → `daw_set_clip` per track and slot (give `device` so the clip uses its
channel) → `daw_set_tempo` → `daw_transport play` → `daw_trigger_pad` for each clip → `daw_sessions save`; optionally
`daw_set_song` per track (0-based slots, e.g. `[0, 1, 1, 2]`; the page shows clip numbers from 01), or `daw_scenes` to combine
clips of several tracks and change them together.

With the transport stopped, `daw_trigger_pad` and `daw_set_song` only queue clips (`tracks[].queued`); `daw_transport play` then starts them all together. `daw_transport pause` stops where it is (state `paused: true`), `play` carries on from the same beat, `stop` starts over.

## `device_sequencer`

The instrument must have *USB MIDI Transmit System Exclusive* on (`enable_replies`) and its sequencer stopped. A copy of what was
there is kept before each write.

| Action | |
|---|---|
| `status`, `read`, `play`, `stop` | Its state, the patterns of a track, its own transport |
| `write`, `send_tracks` | Notes into one pattern; whole DAW tracks (the clips with notes become patterns 1, 2, ... of the track with the same channel) |
| `replace_project` | The whole project anew from the session: patterns, tempo, scenes, samples of the pads; every other pattern is emptied |
| `import_tracks`, `import_project` | The way back: patterns into the clips of DAW tracks, or the whole project into the session |
| `restore`, `restore_scenes` | Put the copy back |
| `take_back` | Forget that tracks are on the instrument: the router plays them always |
| `send_scenes`, `import_scenes` | The scenes alone |
| `set_track_type` | Make a track that can change its type (`trackTypes` in `list_devices`; SEQTRAK tracks 1-7: Drum or Synth) the other type. The instrument deletes that track's patterns (a copy is kept for `restore`) and the first preset of the type is chosen; `presetRange` follows the type |
| `choke` | Two tracks of a pair cut each other off (SEQTRAK: hats 1 and 2, percs 1 and 2, only while both have the same type) |

The answer to a write tells for each pattern `steps`, `notes`, `unchanged`, `dropped` (notes that did not fit) and `chanceLeftOut`
(probabilities the track cannot hold). What fits and what is changed on the way: [DEVICE-MAPPING.md](DEVICE-MAPPING.md), *Clips in its sequencer*.

## `preset_to_sampler`

Cuts one note (MIDI 60) out of the recording mcpi has of a preset and puts it into a sampler. The synth need not be connected.

- `source` and `preset`: as in `list_patch_sounds`. `part`: `note` (default), or `chord`, the whole phrase 48, 52, 55, 60 one after another.
- Where: `pad`, or `type` (with `category`) for a sound in the instrument's own list. `list_devices` shows what each sampler takes
  (`sampler`: `pads`, `firstNote`, `channel`, `maxSeconds`, `sounds`); a wrong `type` or `category` is answered with the possible ones.
- `device`: may be left out when one sampler is connected.
- Without `pad` and `type` nothing is sent: the note is kept as an own sample and `download` is the address of the WAV. Its root note
  is in the file (`smpl` chunk), for samplers loaded by card, USB or their own app. With `pad` or `type`, `name` keeps it as well.
- `title`: the name in the sampler. `replace`: overwrite the own sample `name`. `normalize: false`: leave the level.

The answer has `rootNote`, `from` and `to` (seconds in the recording), `start` (detected or assumed), `end` (natural, or cut) and, for a
sound, `playNote`, the key on which it sounds as recorded. The limits come from the driver of the sampler
([DEVICE-CONFIG.md](DEVICE-CONFIG.md), *Sampler drivers*).

## `device_sampler`

- **Pads:** `read`, `find` and `load` factory samples, `set` values (also `choke` groups), `undo`.
- **Own samples:** `list`, `record` what the router hears, `import` a WAV, `analyze` (length, level, hits), `slice` by hits, equal
  parts, beats or given points, straight onto the pads with `pad`, `send` one piece, `delete`. Large files go over HTTP:
  `curl --data-binary @loop.wav 'http://<router>:3000/samples?name=Loop'` (WAV, up to 3 minutes; kept in `samples/`).
- **Sounds:** `sound` makes a piece a new Drum or Synth sound in the instrument's own list (type, category, the note heard in it, a
  Latin name up to 28 letters); `delete_sound` deletes such a sound from the instrument.
- **From a preset:** `preset_sample` puts the recording mcpi has of a preset (`list_patch_sounds`; the synth need not be there)
  on a pad, or among the own samples (without `pad`, or with `name` too). It is the whole recording: MIDI 48, 52, 55, 60 one after
  another, not together; `from` and `to` choose a piece. For one clean note use `preset_to_sampler`.
  `preset_note` plays and records one note of a preset on a connected synth, puts the synth's
  preset back, and with `type` makes it a sound in the instrument's list.
- Sending needs the DAW and the instrument's sequencer stopped. The instrument has its pads in the project chosen on it and forgets
  them when it is deleted. Saving the DAW session keeps the samples of the pads with it, and `replace_project` sends them along;
  `restore` puts them back alone, `keep` replaces the kept ones by what is on the pads now.

## Tools forwarded from mcpi

Audio capture and sound analysis (`record_audio`, `analyze_audio`, `profile_patch`,
`render_patch_sample`, ...) run in the Python project `mcpi`, which midirouter calls as an upstream
MCP server (`MCPI_URL`, default `http://127.0.0.1:8000/mcp`, `MCPI_TOKEN` optional,
`MCPI_URL=` to disable). The list is fixed in `mcp-upstream.js`.

mcpi runs only while it is needed (`mcpi-process.js`): the first call of one of these tools starts it (8-9 s on a
Pi 3 A+), and 10 minutes after the last call (`MCPI_IDLE_MINUTES`) it is stopped, but not during a recording
(`start_recording`) or while `profile_device` works. It is looked for next to the router (`MCPI_DIR`, default `../mcpi`).
Its tool list is kept in `mcpi-tools.json`, so the tools are offered while it does not run. An mcpi that already answers at
the address, such as its own `mcpi.service`, is used and never stopped: to save the memory, disable that service
(`sudo systemctl disable --now mcpi`). Clients that call port 8000 directly do not start it.
Started this way it has the environment of the router: `MCPI_...` settings made for `mcpi.service` must also be given
to `midirouter.service`. `MCPI_AUDIO_DEVICE` is not needed: mcpi gets its audio from the router (`audio_input`) unless
`MCPI_AUDIO_SOURCE=alsa`.

mcpi sends its MIDI through midirouter (`MCPI_MIDI_VIA=midirouter`, the default there), so only the router touches the ports.

## Data

Everything about an instrument, its presets included, comes from its configuration file ([DEVICE-CONFIG.md](DEVICE-CONFIG.md));
`description` and `zones` of a control are for the LLM only.

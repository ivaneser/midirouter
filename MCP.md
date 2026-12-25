# MCP endpoint

midirouter serves one MCP endpoint, `POST /mcp` (Streamable HTTP, JSON responses), on the same
port as the UI (3000). An LLM client connects only here.

```bash
claude mcp add --transport http midirouter http://<pi>:3000/mcp
```

Optional hardening: a token, made in the page's MCP section (which also shows the address and sets a port of its own) or given as
`MIDIROUTER_MCP_TOKEN=secret`, requires `Authorization: Bearer secret`.
Requests with a foreign `Origin` header are rejected.

## Tools owned by midirouter

| Tool | Purpose |
|---|---|
| `list_devices` | Connected outputs: model, channel, current preset, control count |
| `get_device_params` | Control map with CC, range/options, description, value zones, current value |
| `get_device_state` | Values of the device plus its preset: read from an instrument with a sequencer the router knows, otherwise the last ones sent |
| `set_parameter` / `set_parameters` | Set parameters by name or CC; open UI knobs follow |
| `send_cc` | Raw Control Change outside the control map (part volume 7, pan 10) |
| `send_sysex` | Raw System Exclusive (data bytes; F0/F7 added), e.g. Blofeld effect types |
| `update_preset_info` | Correct a preset's sound group, description and tags for this machine only (`device_maps/learned/`, not in git; the name stays the device's); the web page follows at once |
| `list_presets` / `select_preset` | Preset catalog (`presets` of its configuration), Bank Select + Program Change, name via SysEx readback; one numbering everywhere, see below |
| `set_device_channel` | Same per-device channel as the UI selector |
| `play_notes` | Timed notes; captured by an armed DAW recording |
| `daw_*` | State, tempo, record mode, transport, pads, sessions (list/save/load/delete) |
| `daw_reset`, `daw_set_layout`, `daw_set_clip`, `daw_clear_clip`, `daw_stop_clip`, `daw_track` | Build a session without recording: reset, size the grid, write clips from note lists (a note may carry `probability` in percent; a clip may be `steps` 16ths long, 1-128, instead of whole bars), mute/solo/arm |
| `device_sequencer` `set_track_type` | Make a track that can change its type (`trackTypes` in `list_devices`; SEQTRAK tracks 1-7: Drum or Synth) the other type. The instrument deletes that track's patterns (a copy is kept for `restore`) and the first preset of the type is chosen; `presetRange` follows the type |
| `daw_set_loop_bars`, `daw_set_clock`, `daw_set_metronome`, `daw_set_quantize` | Master loop length, clock source (internal/external) and clock output, metronome, quantize grid |
| `daw_create_session` | One call: sounds per synth and channel, tracks with melodies, their songs, and scenes, saved under a name (replaces the current session) |
| `daw_set_track_channel` | The MIDI channel a track plays on (also for an empty track); the sound is set per synth and channel with `select_preset` |
| `daw_set_song` | A track's song: the order of its clips (0-based slots) played round and round; `[]` forgets it. Also `song` per track in `daw_create_session`. Starting one ends the song of the scenes |
| `daw_scenes` | Scenes: a clip (0-based slot, `-1` silent) for every track, started together. `set` the whole list (up to 16; also `scenes` in `daw_create_session`), `launch` one, `song` on/off: they play one after another, each as long as its longest clip, while the songs of the tracks are off. `device_sequencer` `replace_project` / `import_project` take them to and from an instrument with scenes |
| `device_sequencer` | The sequencer inside an instrument (SEQTRAK): read patterns, write notes or whole DAW tracks into them, restore the copy kept before each write, start and stop it. A note's `probability` (percent) goes to drum steps as the nearest of the instrument's eight levels. The instrument must have *USB MIDI Transmit System Exclusive* on and its sequencer stopped |
| `device_sampler` | The sampler track inside an instrument (SEQTRAK: 7 pads) and the router's own samples. Pads: `read`, `find` and `load` factory samples, `set` values, `undo`. Own samples: `list`, `record` what the router hears, `import` a WAV, `analyze` (length, level, hits), `slice` by hits, equal parts, beats or given points, straight onto the pads with `pad`, `send` one piece, `sound` makes a piece a new Drum or Synth sound in the instrument's own list (type, category, the note heard in it, a Latin name up to 28 letters; only the instrument's app deletes it), `delete`. `preset_sample` puts the recording mcpi has of a preset (`list_patch_sounds`; a chord, the synth need not be there) on a pad or among the own samples; `preset_note` plays and records one note of a preset on a connected synth, puts the synth's preset back, and with `type` makes it a sound in the instrument's list. Large files go over HTTP: `curl --data-binary @loop.wav 'http://<router>:3000/samples?name=Loop'` (WAV, up to 3 minutes; kept in `samples/`). Sending needs the DAW and the instrument's sequencer stopped; the instrument has its pads in the project chosen on it and forgets them when it is deleted. Saving the DAW session keeps the samples of the pads with it, and `replace_project` of `device_sequencer` sends them along; `restore` puts them back alone, `keep` replaces the kept ones by what is on the pads now. |
| `set_device_part` | Add, move or remove a part of a multitimbral instrument |

**Preset numbers.** Every tool takes and returns one number, `preset`: counted from 1 across all banks, the same as
in the web page and the catalogs (Blofeld 1-1024, A001 = 1, E048 = 560). Bank Select and the 0-based Program Change
are worked out by the router and never appear in the tools. When another program sends Bank Select + Program Change
through the router, the router converts them to the same number.

Typical flow to build and play a session: `daw_reset` → `daw_set_layout` → `select_preset` / `set_parameters` per synth and channel
→ `daw_set_track_channel` per track
→ `daw_set_clip` per track and slot (give `device` so the clip uses its channel) → `daw_set_tempo` → `daw_transport play`
→ optionally `daw_set_song` per track to play its clips in an order, round and round (0-based slots, e.g. `[0, 1, 1, 2]`; the page shows clip numbers from 01), or `daw_scenes` to combine clips of several tracks and change them together
→ `daw_trigger_pad` for each clip → `daw_sessions save`.
With the transport stopped, `daw_trigger_pad` and `daw_set_song` only queue clips (`tracks[].queued`); `daw_transport play` then starts them all together. `daw_transport pause` stops where it is (state `paused: true`), `play` carries on from the same beat, `stop` starts over.
| `panic` | All notes off |
| `get_device_config_guide` | The format of a device configuration file with an example ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)) |
| `import_device_config` | Add a new instrument from such a file (`config`: object or JSON text; `device`: for this port; `replace`). All problems are reported at once, nothing is sent to the instrument |
| `export_device_config` | The configuration file of an instrument (`presets: true` with its preset list) |
| `list_device_configs` / `remove_device_config` | Known instruments and outputs without a configuration / remove one |

Multitimbral instruments appear once per added part in `list_devices`; address a part as `device: "Blofeld part 3"` (it uses that part's channel).

Values use the UI semantics: sliders take displayed values (signed ranges allowed), dropdowns an
option label or index, toggles true/false. Everything is clamped to the map range.

## Tools forwarded from mcpi

Audio capture and sound analysis (`record_audio`, `analyze_audio`, `profile_patch`,
`render_patch_sample`, ...) run in the Python project `mcpi`, which midirouter calls as an upstream
MCP server (`MCPI_URL`, default `http://127.0.0.1:8000/mcp`, `MCPI_TOKEN` optional,
`MCPI_URL=` to disable). The list is fixed in `mcp-upstream.js`. If mcpi is not running those
tools are simply absent. mcpi sends its MIDI through midirouter (`MCPI_MIDI_VIA=midirouter`, the
default there), so only the router touches the ports.

## Data

* Everything about an instrument comes from its configuration file ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)); `description` and `zones` of a control are for the LLM only.
* Presets are numbered from 1 in the file's `presets`.

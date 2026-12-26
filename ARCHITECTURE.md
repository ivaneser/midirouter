# MIDI Router architecture

## Runtime

| Component | Responsibility |
|---|---|
| `server.js` | HTTP/static files, WebSocket clients, worker lifecycle, UI command translation, host shutdown |
| `worker-midi.js` | Opens RtMidi ports, routes MIDI, schedules clip notes, records input, manages clock and LED feedback |
| `daw.js` | Tracks/clips, recording sessions, quantization, transport and metronome beat events |
| `clock-master.js` / `external-midi-clock.js` | Selected clock source, fanout, external tempo and phase tracking |
| `metronome-controller.js` / `metronome.py` | Child-process IPC, local ALSA audio clicks and Pi out |
| `controller-engine.js`, `cc-mapper.js` | Controller profiles; a controller's knobs as the CCs of the instrument they reach |
| `route-midi.js`, `echo-filter.js`, `alsa-subscriptions.js` | Where a message goes, echoes of instruments, lost ALSA subscriptions |
| `device-catalog.js`, `device-config.js`, `device-config-http.js` | Configuration files of instruments: check, import, export, library |
| `device-channel-settings.js`, `preset-names.js`, `preset-store.js`, `user-presets.js` | Channels and parts, preset names read or learned, sounds saved for instruments without presets |
| `sequencer-drivers.js`, `device-sequencers.js` | The drivers of instruments' own sequencers and samplers, and what is the same for all: export, import, copies |
| `device-sequencer.js`, `device-state.js`, `device-sampler.js`, `device-sound.js` | The SEQTRAK's protocol: patterns and scenes, settings, sampler pads, own sounds |
| `samples.js`, `kept-pads.js`, `sample-peaks.js`, `audio-record.js`, `preset-recording.js` | The router's own samples, the pads kept with a session, waveforms, recording of one sound, cutting a note or the phrase out of mcpi's preset recordings |
| `audio-*.js` | Capture, noise filter, Opus, WebRTC (the costly part in `audio-worker.js`, a thread), sound cards, settings |
| `listen-server.js`, `listen/` | The listen-only page |
| `mcp-server.js`, `mcp-access.js`, `mcp-upstream.js` | MCP tools; address, port, token and home Wi-Fi; tools forwarded from mcpi |
| `mcpi-process.js` | starts mcpi for a call of its tools and stops it after a quiet time |
| `bluetooth-midi.js` / `bluetooth/ble-midi.c` | Bluetooth MIDI instruments |
| `screen-controller.js` / `screen.py`, `output-volume.js`, `dac-rest.js` | The small screen with its buttons, the volume of the output card, the DAC at rest |
| `frontend/js/app.js` | WebSocket connection and frontend message dispatch |
| `frontend/js/daw-ui.js`, `scenes.js`, `piano-roll.js`, `midi-keyboard.js` | Clips, songs, transport and sessions; scenes; editing; playing |
| `frontend/js/device-manager.js`, `sampler.js`, `own-samples.js` | Device cards and parameter panels; the pads; own samples and sounds |
| `frontend/js/connected-devices.js` | Input/output pairing, inventory deduplication and display names |
| `frontend/js/synth-catalog.js` | Registry of the imported devices, parts, CC and SysEx encoding (the server uses it too) |
| `frontend/js/synth-stages.js`, `synth-layout.js`, `*-widgets.js`, `midi-knob.js` | Arrangement of the controls, graphs, knobs |

The Node.js processes use ES modules. MIDI ports use `@julusian/midi` (RtMidi),
WebSocket transport uses `ws`, and the Pi metronome requires Python 3 and ALSA
`aplay`. The HTTP server starts before MIDI initialization so its UI remains
reachable if hardware initialization fails.

## Routing and recording

Input callbacks enter `_onIncomingMessage`. Clock and transport messages are
handled separately from performance notes. Only the selected external master
supplies timing; notes from other inputs can still be recorded. Note recording
is independent of the controller pad-learning registry and rejects timestamps
before the scheduled recording start.

With no custom mappings, messages use all-to-all routing with controller output
exclusions. Configured mappings use the shared `computeRoutingStep` decision path
in `route-midi.js`, including route filters and CC mapping. JSON controller
profiles define pads, transport actions and feedback; see [CONTROLLERS.md](CONTROLLERS.md).

The worker handles hot-plug enumeration and ALSA subscription recovery. Inventory
contains complete port IDs; frontend display-name cleanup does not rewrite them.

## Clip scheduling and progress

Internal playback stores each active clip's `originMs`, `loopBeats`,
`msPerBeat` and audio offset. Note callbacks schedule against absolute deadlines.
External playback stores `startTick`, `loopTicks`, note events and pending note-offs.
Each clip repeats according to its own length.

`_clipPlaybackProgress()` derives normalized progress from those active playback
records. Internal progress uses the captured playback offset; external progress
uses the master's tick count and the tick-rounded offset. Queued or stopped clips
do not report progress. A clip whose slot has changed does not report stale progress.

The worker includes `clipProgress: [{ trackIdx, slot, progress }]` in both
`daw_progress.payload` and `daw_state.state`. The server forwards progress and
converts state to the frontend payload. Transport progress normally updates every
50 ms. The frontend updates fill transforms without rebuilding clip buttons;
wrapping snaps to the left instead of animating backwards. Clip bars also work
while an existing clip loops during overdubbing.

Recording converts wall time to grid time by subtracting the audio offset.
Playback adds that offset once. Finished takes start looping at the shifted
stop boundary. See [AUDIO-LATENCY.md](AUDIO-LATENCY.md).

## Instrument controls

A panel is built from the instrument's configuration file ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)); the code knows no instrument by name.
Its `ui` block arranges the groups; without one they follow oscillators, tone shaping, envelopes, effects, modulation and
performance controls. Knobs keep a native range input for keyboard/screen-reader
support; dragging changes values without a jump on initial touch. Shift enables
fine adjustment. Rendering never sends MIDI; user changes send to the output ID
of the paired device card, on the channel chosen for the device or part.

A value set through the router is remembered for the session (`_rememberDeviceControl` in the worker). What an instrument tells by itself
goes another way (`_deviceMoved` → `device_controls_moved` → `showControl`): every page shows it, and only a value
the session already has is updated. Where values come from, and what an export writes into an instrument:
[DEVICE-MAPPING.md](DEVICE-MAPPING.md).

## Persistence and setup

- `sessions/*.json`: session content via `DAWEngine.toData()` / `loadData()` (clips, songs, scenes), with presets, the values set, parts and the samples of the pads.
- The open session itself is only in memory: a restart of the server loses what was not saved.
- `settings.json`: audio and click offsets, the last calibration, clock source and output card.
- `controller_profiles/*.json`: controller input, transport and feedback definitions.
- `library/*.json`: configuration files of instruments; the code itself knows none of them.
- `device_maps/`: the instruments of this router, imported from such files (not in git).
- `device_patterns/`: copies of what was in an instrument before the router wrote there, the last 30 of each.
- `midirouter.service`: server autostart; the worker owns the metronome process.
- `setup-shutdown-permissions.sh`: validates the service user's exact shutdown rule
  with `visudo`, then installs it as root with mode `0440`.

## Power-off behavior and current limitations

The web Power off button sends `shut-down`. `performShutdown()` stops the router,
closes clients and runs `sudo /sbin/shutdown -h now`. Bootstrap, autostart setup and
the legacy installer provision permission for their configured service user.

SIGINT currently invokes the same host-power-off function (`MIDIROUTER_NO_POWEROFF=1` only ends the server); SIGTERM ends the process
without it, and systemd starts it again. A failed power-off
request is logged after clients disconnect; the server still exits and the
`Restart=always` unit can restart it. Permission installation does not change
this failure behavior. Do not interpret a disconnected UI as proof of host shutdown.

Software tests cover scheduling, CC encoding, device pairing, knob gestures,
progress rendering and mocked sudoers installation. Physical iOS Safari behavior,
Pi audio timing and every instrument parameter remain hardware validation tasks.

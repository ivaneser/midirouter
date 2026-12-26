# MIDI Router / Looper (midirouter)

Web app + server on a Raspberry Pi for real-time MIDI routing and clip recording.
Controlled from a browser/smartphone over WebSocket; works with physical USB-MIDI devices.

## Features

### 1. MIDI router (all-to-all)
Automatically detects input and output MIDI ports and connects them all to each other in real time. Controllers, synthesizers, loopback — everything works right after connecting. **Hot-plug**: devices connect/disconnect without restarting the server.

### 2. DAW / Clip mode (Ableton Live style)
Turns the router into a mini DAW: each **MIDI channel = track**, a recorded pattern = **clip**. Controlled with the keys of the controller (LaunchKey, nanoPAD2 and any other):

| Concept | Implementation |
|---|---|
| Track (channel) | MIDI channel 1–16 (6 tracks by default; "+" after the last track adds one, max 16) |
| Clip slot | a recorded pattern on a channel |
| Empty pad → record, press again → stop | toggle; releasing the pad does nothing |
| After recording: Play / Overdub | what a take does when it stops: loop / loop, and each press records a layer |
| Clip length | its own whole number of bars (snapped up), or a number of 16th steps (1-128) set in the piano roll |
| Recorded notes | tied to the tempo and quantized to the grid |
| Song of a track | the order in which it plays its clips, round and round, with pauses |
| Scene | one clip for each track, started together (up to 16); **Song** plays the scenes one after another |
| Sessions | save/load clips, songs, scenes, presets and the knob values set from the router (`sessions/*.json`) |

How to play is under [Controls](#controls); the page has a **Quick guide**. Clips are edited in the **Piano roll**, the **Keyboard** plays an instrument from the page.

An LLM can do all this over MCP: [MCP.md](MCP.md).

**An instrument's own sequencer and sampler (SEQTRAK).** Clips, scenes or the whole session are written into its patterns and read back,
single tracks change between Drum and Synth, its pads get factory or own samples, and own audio becomes a sound in its list. What an
export changes on the way, and what is not verified on hardware: [DEVICE-MAPPING.md](DEVICE-MAPPING.md).

**Controller profiles:** input ports, pads, transport buttons and LED responses are defined by JSON files in `controller_profiles/`. The Launchkey Mini MK3 profile is enabled; an example for nanoPAD2 is in `controller_profiles/examples/` and needs to be checked against the device settings. Regular keys stay on the MIDI route to the synthesizers. For a new controller see [CONTROLLERS.md](CONTROLLERS.md).

### 3. Audio metronome → Raspberry Pi headphones
The Python metronome `metronome.py` generates clicks through ALSA `aplay` straight to the Raspberry Pi audio output. The Node.js worker controls it together with the DAW transport, tempo and bar size. Clicks go only to the audio output; synthesizers receive notes and MIDI Clock over MIDI, but never metronome notes.

### 4. MIDI Clock — syncing external devices
On Play the MIDI Clock (24 PPQN) starts; on Stop `0xFC` is sent. The clock goes to the MIDI outputs of the synthesizers and to the controllers selected in the profile's `midiClockOutput`. In the Launchkey Mini MK3 profile the DAW port receives the clock to sync the blinking LEDs.

Incoming MIDI Clock also works as an external master: Start/Continue/Stop control the transport, the tempo and clip phase follow the bars, and notes are played on the 24 pulses per beat. A source without Start automatically starts the transport on the first pulse. While an external clock is arriving, the internal generator is paused; after losing the clock for more than 750 ms the router returns to the internal tempo. For the Launchkey, enable MIDI Clock Output in the controller settings.

### 5. Controller LEDs
The profile defines the MIDI messages for clip states: **playing**, **recorded**, **recording**, **off**. For other devices, Note, CC or SysEx bytes can be defined in JSON.

Launchkey Mini MK3 (DAW port, colours via Note On velocity): **playing** — the last activated playing clip: blinking cyan (ch2, vel 37); **active** — other playing clips: steady cyan (ch1, vel 37); **idle** — stopped but recorded: pulsing cyan (ch3, vel 37); **recording** — blinking red (ch2, vel 5); **off** — note off. LKM3 channels: ch1 — steady colour, ch2 — blinking (period 1 beat), ch3 — pulsing (period 2 beats).

### 6. MIDI device list
Open the section **Devices** to see connected ports and expand instrument parameters.
Matching input/output entries share one card, and parameter controls target the
output ID. Repeated ALSA name prefixes are shortened for display; distinct devices
and DAW/performance ports remain identifiable. Raw port IDs are kept for routing.

Instruments with a ready configuration file in `library/` (any other gets one of its own):

| Instrument | File | Special |
|---|---|---|
| Arturia MicroFreak | `arturia_microfreak.json` | 512 presets |
| Korg NTS-1 digital kit | `korg_nts1.json` | no presets: your sounds are saved on the router |
| Modal Craft Synth 2.0 | `modal_craft_synth_v2.json` | |
| PreenFM2 | `preenfm2.json` | 4 parts, every patch parameter over NRPN, reads the patch back |
| Waldorf Blofeld | `waldorf_blofeld.json` | up to 16 parts, 1024 presets |
| Yamaha SEQTRAK | `yamaha_seqtrak.json` | 11 tracks, sequencer and sampler, reads its settings back |

Continuous parameters use rotary knobs or bars: drag, hold Shift for fine control,
or use keyboard arrows. Most instruments cannot be asked for their values, so the readouts
show what was sent last. Selectors and switches are used for discrete parameters. Opening a
panel sends no MIDI. Bipolar knobs start at zero with the pointer centered; for
-64..63 controls, displayed zero sends MIDI value 64.

Groups follow sound design: sound/oscillators → filter/amplifier → envelopes
(including cycling envelope) → effects → modulation → performance controls.
See [DEVICE-MAPPING.md](DEVICE-MAPPING.md) for map formats and supported parameters, and
[DEVICE-CONFIG.md](DEVICE-CONFIG.md) for adding an instrument from a configuration file (import and export in the page and over MCP).

#### Bluetooth MIDI instruments
Devices → **Bluetooth MIDI** → **Find**, start Bluetooth pairing on the instrument, then **Connect**. Our own program `bluetooth/ble-midi.c` (built at the first use) holds the connection and makes it an ordinary MIDI port, which the router picks up within a few seconds; the MIDI of BlueZ itself sends notes to the wrong channel and stalls. The Pi remembers the instrument and connects it again whenever it is there (start pairing on the instrument if it hides without it). Bluetooth carries MIDI only, not the instrument's sound, with a delay that varies a little. An instrument that is also plugged in by cable is used through the cable: its Bluetooth port is left out, because as two ports it would be sent its own notes. On a Pi set up before this, switch Bluetooth on once with `sudo rfkill unblock bluetooth` (it stays on after a restart).

### 7. Responsive session workspace
The dark interface adapts to phone, tablet and desktop widths. Controls have touch
sized targets, safe-area spacing and visible keyboard focus. Timing settings start
collapsed below 700px and expanded on larger screens; either can be toggled manually.
The title is the name of the open session. The sections can be reordered by their grips.

Each **playing clip has a progress bar** that fills left to right over its own loop
length and restarts at the end. Bars follow the worker playback origin and audio
shift, or external MIDI ticks. Clips of different lengths progress independently;
queued clips do not advance before playback begins, and stopped clips show no bar.

## Quick start

### Install on a fresh Raspberry Pi
You need a Raspberry Pi with a 64-bit processor (used on a Pi 4 and a Pi 3 A+), an SD card and an internet connection.

1. **Flash the card** with [Raspberry Pi Imager](https://www.raspberrypi.com/software/): choose
   **Raspberry Pi OS Lite (64-bit)**. In the settings set a user name and password, switch **SSH** on,
   and enter your Wi-Fi. The 32-bit system is not supported.
2. **Log in** from another computer, with the user name and host name you chose:
   ```bash
   ssh pi@<ip-pi>
   ```
3. **Run the installer**:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/ivaneser/midirouter/main/bootstrap.sh -o /tmp/bootstrap.sh
   sudo bash /tmp/bootstrap.sh
   ```
   It installs everything the router needs, starts it at boot and restarts the Pi. It can be run again safely.
4. **Open** `http://<ip-pi>:3000` in a browser on the same network and connect the instruments over USB.
5. **Check** the installation, after the restart:
   ```bash
   bash ~/myprojects/midirouter/verify.sh
   ```

Optional parts are chosen in step 3, or later by running the installer again:

| Command | Adds |
|---|---|
| `sudo AP=1 bash /tmp/bootstrap.sh` | the Pi's own Wi-Fi **midirouter**, password **midirouter** (the same on every Pi: see [wifi-ap/README.md](wifi-ap/README.md)) |
| `sudo MCPI=1 bash /tmp/bootstrap.sh` | [mcpi](https://github.com/ivaneser/mcpi): recording and sound analysis for LLM programs |

The settings can be combined: `sudo AP=1 MCPI=1 bash /tmp/bootstrap.sh`. After the first run the installer is also at
`~/myprojects/midirouter/bootstrap.sh`.

**mcpi is a private repository.** With `MCPI=1` the installer makes a key for this Pi, shows its public part and waits.
Add it under *Settings → Deploy keys* of the mcpi repository (read access is enough) and press Enter. This needs
administrator rights there; the router works without mcpi. Nothing has to be started afterwards: the router runs mcpi
when its tools are used and stops it after 10 idle minutes.

**Update** (save the open session first, a restart loses it):
```bash
cd ~/myprojects/midirouter && git pull && npm install --omit=dev && sudo systemctl restart midirouter
```

All settings, what is installed, and help when something does not start: [BOOT.md](BOOT.md).

### Daily start (if autostart is not needed)
```bash
cd ~/myprojects/midirouter
npm start          # start server.js
# open http://<ip-pi>:3000
```

### Check that it works
```bash
sudo systemctl status midirouter.service   # server status
sudo journalctl -u midirouter.service -n 30 # logs
aconnect -i                                 # list of MIDI ports
```

Requirements: Raspberry Pi running Linux, a USB-MIDI controller/synthesizer, ALSA (`/dev/snd`), alsa-utils, Python 3. The `midirouter` service user must have access to the `audio` group.

The project runs on a Pi 4 and on a Pi 3A+ (with a DAC board and the small screen); timing and
memory use have not been measured on the 3A+. Use a headless OS and open the
web UI on another device; a powered USB hub can supply multiple instruments.

**Audio input and output:** the **Audio** panel lists every sound card the Pi sees, refreshed every 2 seconds as cards are plugged in or out.
- **Input** is the card the router records from, for everyone who listens, records or analyses. *Auto* takes the USB audio interface and leaves out cards with a MIDI port (synths). An instrument with audio over USB, such as the SEQTRAK, can be chosen by name. The choice is saved in `audio-settings.json`.
- The metronome always plays on the Pi's own headphone jack. **Output** is where *Pi out* plays: *Auto* (a DAC board on the Pi's header when one is fitted, else the headphone jack), the DAC, the jack, HDMI or any USB card. The choice is saved in `settings.json`.
- A chosen card that is not connected stays chosen and is marked *not connected*: the input waits for it, and the output plays on the jack until it returns.

**ALSA device for headphones:**
- The metronome automatically looks for `hw:Headphones` or `headphones` through `aplay -L`.
- To force a choice, set `MIDIR_METRONOME_DEVICE`, for example `hw:0,0`, in the service environment.

## Controls
- **After recording:** Play / Overdub.
- **Tempo + Tap:** in the expandable Timing settings of the Launcher.
- **Clock:** clock master, audio and click offsets, calibration. **Devices:** instrument knobs, presets, channels.
- **Power off:** asks for confirmation, then requests Raspberry Pi shutdown. Setup
  installs the required sudoers rule; see [SETUP.md](SETUP.md). **Ctrl-C (SIGINT) in a manual run of the server does the same**;
  `MIDIROUTER_NO_POWEROFF=1` prevents it. See the limitations in [ARCHITECTURE.md](ARCHITECTURE.md).
- **Clips per track:** 2 by default; "+" under a track adds an empty clip (max 16); "×" in a clip's corner removes it, and on a track's only clip removes the whole track. Long-press (≈600 ms) a recorded clip to clear it.
- **Sessions:** Save / Load — sessions on disk in `sessions/*.json`; a dialog asks for the name. The icons beside them write the whole session into an instrument with its own sequencer, or read it from there.
- **Routing:** routes between single ports ([AUTO-CONNECT.md](AUTO-CONNECT.md)), saved in `config.json`.

### How to play (LaunchKey or any MIDI controller)
1. Empty pad = **record**: press it — recording starts; press the same pad again — recording stops.
2. The take ends at the bar line, and **After recording** decides what follows:
   - **Play** — the take starts looping; press = stop, another press = play again.
   - **Overdub** — it keeps looping; a press records a new layer on top, the next one ends the layer. On a stopped clip, a press starts it with a new layer.
3. Pressing a **new empty clip in the same group** stops the current clip and starts recording into the new one.
4. **Launchkey transport buttons:** Play (CC115) — toggles the transport (MIDI Clock + metronome + active clips), Stop (CC116) — stops everything, Record (CC117) — turns Session Record on/off without deleting clips. When switched on, the transport and metronome start; press an empty pad to choose the clip to record. If the transport was stopped by Record, the transport starts without a count-in and the first take starts at the next bar line. Pressing Record again finishes the take at the nearest bar boundary. Loop (CC118) switches the length of the global cycle.

### Pad lights (LaunchKey Mini MK3 RGB)
The pads light up through Note On on the **Launchkey DAW Port** (bottom row of Session mode — notes 112–119, top row — 96–103):
- **Blinking cyan** (ch2, vel 37) — the last activated clip, playing in a loop.
- **Steady cyan** (ch1, vel 37) — other playing clips.
- **Pulsing cyan** (ch3, vel 37) — clip recorded but stopped.
- **Blinking red** (ch2, vel 5) — recording in progress.
- **Off** — empty clip (or after a Reset).

LKM3 channels: ch1 — steady colour, ch2 — blinking (period = 1 beat), ch3 — pulsing (period = 2 beats); the colour is chosen by the Note On velocity. An identical noteOn is not sent again — otherwise the LKM3 flickers the LED.

## Project structure
```
midirouter/
├── *.js                   # The server, the MIDI worker and their modules: see ARCHITECTURE.md
├── metronome.py, screen.py # Audio out (clicks, Pi out) and the small screen, run by the router
├── bluetooth/             # Our own Bluetooth MIDI program (C)
├── frontend/, listen/     # The page, and the listen page
├── controller_profiles/   # Pads, transport and LEDs of controllers
├── library/               # Configuration files of instruments, imported when one is first connected
├── device_waves/          # Outlines of factory samples (scripts/record-waves.mjs)
├── bootstrap.sh, setup-*.sh, verify.sh # Setup and check of a Pi: see BOOT.md
├── wifi-ap/               # The Pi's own Wi-Fi and the home Wi-Fi
├── test/, testing/        # Tests and a simulated SEQTRAK: see DEVELOPMENT.md
└── docs/                  # FM synthesis guide and recipes (Russian)
```

Made at run time and not in git: `device_maps/` (the instruments of this router), `sessions/`, `samples/`, `user_presets/`,
`device_patterns/` (copies of what was in the instruments), `settings.json`, `audio-settings.json`, `mcp-settings.json`,
`device-channels.json`, `ui-layout.json`, `screen-settings.json`, `bluetooth-devices.json`.

## Listen page

A separate, listen-only page for many devices: `http://<pi>/` (port 80; on the hotspot `http://10.0.0.1/`).
One big round play button in the middle shows the voice level; a psychedelic visualization that follows the
sound is drawn around it. It serves only that page and the live audio of the USB audio interface, nothing of
the DAW or MIDI controls, and each device just opens its own stream.

- **Sound quality** (top left, remembered on each device): **Compressed** is Opus over WebRTC and starts at once;
  **Lossless · 3 s / 10 s** plays the captured samples themselves (48 kHz 16-bit stereo, about 1.5 Mbit/s each,
  no noise filter), that many seconds behind. The main UI offers the same in its **Buffer** list.

- Opening port 80 needs a permission the service has only once its unit includes `CAP_NET_BIND_SERVICE`
  (it is in `midirouter.service`). Install it with
  `sudo cp midirouter.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl restart midirouter.service`.
  Until then the page falls back to port 8080 and logs that.
- The hotspot redirects all web traffic to the main UI; `wifi-ap/start-ap.sh` leaves `10.0.0.1:80` alone
  so the listen page is reachable there (restart the access point to apply it).
- **Noise filter:** the audio from the interface passes through one noise filter on the Pi, shared by everyone who
  listens (this page, the headphone jack, the main UI's Listen button), so it costs the same however many
  listen. It learns the steady hiss and removes it (also while music plays), then mutes the pauses. It is on
  by default (**Light**: about 6-8 dB less hiss; **Strong**: about 10-14 dB) and is chosen in the main UI on port 3000,
  in the **Audio** section (Off / Light / Strong); the listen page has no control for it. The choice is kept in
  `audio-settings.json`; `MIDIROUTER_AUDIO_FILTER=off|light|strong` sets the level it starts from. Analysis
  (mcpi) reads the untouched capture with `/audio/live?raw=1`.
- `LISTEN_PORT=8080` picks another port, `LISTEN_PORT=off` turns the page off. `MIDIROUTER_AUDIO=off` stops
  the router from opening the audio interface at all.

## Autostart when the Pi boots
The service is already set up by `bootstrap.sh`. If you need to do it manually:
```bash
sudo bash enable-autostart.sh
# Uses the invoking user and current repository path; also installs power-off permission.
```

## Documentation
- [BOOT.md](BOOT.md) — a fresh Pi in one command; [SETUP.md](SETUP.md) — manual setup, permissions, macOS
- [ARCHITECTURE.md](ARCHITECTURE.md) — modules, scheduling, stored data
- [AUTO-CONNECT.md](AUTO-CONNECT.md) — ports and routing
- [DEVICE-MAPPING.md](DEVICE-MAPPING.md) — instrument panels, values, presets, export to the SEQTRAK
- [DEVICE-CONFIG.md](DEVICE-CONFIG.md) — format of device configuration files and sequencer drivers
- [CONTROLLERS.md](CONTROLLERS.md) — controller profiles
- [MCP.md](MCP.md) — the MCP server for LLM programs
- [METRONOME.md](METRONOME.md), [AUDIO-LATENCY.md](AUDIO-LATENCY.md) — clock, clicks, offsets
- [wifi-ap/README.md](wifi-ap/README.md) — the Pi's own Wi-Fi and the home Wi-Fi
- [DEBUGGING.md](DEBUGGING.md), [DEVELOPMENT.md](DEVELOPMENT.md) — diagnosis, working on the code
- Historical: [SPEC.md](SPEC.md) (the first plan), [KNOWLEDGE-BASE.md](KNOWLEDGE-BASE.md) (dated investigations), [TODO-NES-RECORDING.md](TODO-NES-RECORDING.md)

## Dependencies
- `@julusian/midi` (RtMidi), `ws` (WebSocket)
- `werift` (WebRTC) and `opusscript` (Opus) for the live audio

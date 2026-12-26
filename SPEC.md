# The first plan: MIDI router / looper for Raspberry Pi 4

> **Historical.** This is what the project set out to be, not what it is. Current behaviour is in [README.md](README.md),
> [ARCHITECTURE.md](ARCHITECTURE.md) and the documents listed there. The plan's CC tables, WebSocket protocol, file structure
> and stages were removed, because the project went another way; they are in the git history of this file.

## Overview

A web app and server on a Raspberry Pi 4 that routes MIDI between physical ports in real time, records and loops MIDI clips
with precise timing, and is controlled from a phone, tablet or browser.

The server is the only part with access to MIDI (Node.js, `@julusian/midi`, ALSA). The page is plain JavaScript and talks to it over
WebSocket, so it also works where the browser has no Web MIDI, such as iOS Safari.

## Requirements and what became of them

| Planned | Now |
|---|---|
| Find the ports and show them | Done, with hot-plug |
| Drag an input onto an output to make a route; 1:N and N:1; filter by channel; switch a route off | Everything is connected to everything by default; the section Routing narrows it ([AUTO-CONNECT.md](AUTO-CONNECT.md)) |
| Learning mode: find the synthesizers with test notes | Built, later removed |
| Looper with at least 8 slots, loop, overdub, quantization | The DAW: up to 16 clips per track, scenes, songs. The planned *Replace* recording mode does not exist |
| Virtual controls for each synthesizer from its CC/NRPN map | Done, from configuration files: [DEVICE-CONFIG.md](DEVICE-CONFIG.md), `library/*.json` |
| Tap tempo, MIDI clock out | Done ([METRONOME.md](METRONOME.md)) |
| Presets of routes | `config.json`; whole DAW sessions are saved separately |
| Binary MIDI over WebSocket, REST for presets | Not used: the WebSocket carries JSON |

## Quality goals

Goals of the plan; they have not been measured systematically.

| Parameter | Goal |
|---|---|
| Routing latency | under 5 ms inside the Pi |
| Loop accuracy | jitter under 1 ms |
| Stability | runs 24/7 without a restart |
| Reaction of the page | under 50 ms on the local network |

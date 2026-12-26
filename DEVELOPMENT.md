# Development notes

## Working on the code

- **Tests:** `npm test` runs everything in `test/` (Node's own runner); one file: `node --test test/daw.test.js`. No MIDI hardware is needed.
  When everything runs in parallel on a busy machine, `test/pre-record-metronome.test.js` can fail by its timing; run it alone before
  looking for a bug.
- **Servers started by tests** use a devices folder of their own (`testing/devices.js`) and `MIDIROUTER_NO_POWEROFF=1`, because SIGINT
  switches the computer off otherwise. `MIDIR_NO_HARDWARE=1` keeps the worker away from real MIDI ports.
- **A simulated SEQTRAK** (`testing/virtual-seqtrak.js`) answers the sequencer, sampler and settings requests like the documented
  instrument, with its traps (patterns 4-6 refused in normal mode, one note per drum step, lost answers). What passes only there is not
  verified on hardware; say so in the documentation.
- **No instrument names in the code.** What is special about an instrument belongs in its device file, its protocol in a sequencer
  driver ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)). A test in `test/synth-catalog.test.js` checks it; comments may give examples.
- **Page modules** are imported with a version, `./daw-ui.js?v=105`: raise it wherever a changed file is imported, up to
  `app.js` and `style.css` in `frontend/index.html`, or browsers keep the old one.
- **Settings an instrument tells of** are shown but not remembered; only values set through the router belong to a session
  ([DEVICE-MAPPING.md](DEVICE-MAPPING.md), *Values*).
- **Restart after a change:** `.agents/skills/restart-server/SKILL.md`.

## Decisions that must not be undone

These were bugs once:

- **Port enumeration is two-phase** (`_enumeratePorts`): all new ports are opened before old ones are closed, and any failure
  leaves everything as it was. Otherwise one ALSA error empties the outputs and nothing is routed.
- **Every RtMidi object is an ALSA sequencer client**, and their number is limited (`Cannot allocate memory`). The hot-plug check reuses one
  pair of objects, every 5 seconds, up to 30 after errors.
- **Only the worker owns `metronome.py`.** The old `metronome.service` holds the sound card and must stay removed.
- **All Notes Off** goes out at the start and when an input disappears, not at every enumeration (it is audible).
- **Only ports with "pad" in their name learn pads by themselves**, and only without a controller profile, so that keyboard notes
  stay notes.
- **Recording takes notes from every input**, the clock master included; it does not depend on `controllerInputs`.

## Open questions

- ALSA raw MIDI instead of RtMidi and the sequencer: no client limit, but no port names either.
- `udev` or `inotify` on `/dev/snd/` instead of asking every 5 seconds.

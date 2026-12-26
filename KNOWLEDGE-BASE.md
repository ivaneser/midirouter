# MIDI Router — dated investigations

What was found out, when, and why the code is as it is. This is history: line numbers are left out, and names may have changed.
Current behaviour is in [README.md](README.md), [ARCHITECTURE.md](ARCHITECTURE.md),
[DEVICE-MAPPING.md](DEVICE-MAPPING.md), [METRONOME.md](METRONOME.md) and [SETUP.md](SETUP.md); troubleshooting is in
[DEBUGGING.md](DEBUGGING.md).

## Export to the SEQTRAK (2026-12-25)

The rules that came out of this are in [DEVICE-MAPPING.md](DEVICE-MAPPING.md), "Clips in its sequencer".

- **"The export changes the factory sounds."** It did not change sounds or effects: the session had been written with
  General MIDI drum numbers. On a drum track with one sound the note only transposes, and 60 is the sound's own pitch, so
  the drums played 18–24 semitones low. Notes are not converted automatically, because a shifted pitch can be
  meant; the MCP server states the rule and reports `pitchChanged`.
- **Purple steps** are probably the same thing (a step with its own pitch), not automation. No parameter locks were found in
  the selected patterns of tracks 1–7. That the colour goes away with note 60 has not been looked at on the instrument.
- **Values** the instrument reports are shown but not kept in the session. Kept values are sent again when the session is
  loaded, so only what was set through the router is kept.
- **Lost notes.** The length of the pattern is now compared with the clip's and changed; a repeated note is shortened so
  that it does not overlap itself; two hits of one drum in one step are spread with the instrument's micro timing.

Checked on the instrument: writing and reading back pitch 60, and the shortened repeated notes.
Not checked on the instrument: doubled hits with micro timing, the length change, putting the old pattern back after a
failed write, live sync of knobs, mute and sound, and whether the FILTER knob is CC 74 or an insertion effect.

## External clock master silent after replug (2026-10-16)

**Seen:** the NTS-1 was the clock master and sent clock (about 100 BPM), but the tempo stayed at 120.

**Cause:** `aconnect -l` showed no subscription from the NTS-1 to the router. The input was still open in the worker, so nothing
looked wrong in the state. ALSA had dropped the subscription on replug, and the hot-plug code reopens an input only
when its port index changes.

**Fix:** `_verifyInputConnections()` in `worker-midi.js` reopens every input that lost its subscription
(`alsa-subscriptions.js` parses `aconnect -l`). Verified live: after `aconnect -d 20:0 130:0` the next check restored it.

The recording of NTS-1 notes, examined at the same time, is in [TODO-NES-RECORDING.md](TODO-NES-RECORDING.md).

## Overdub keeps the loop playing (2026-10)

- On a playing clip the existing layers go on; each finished note sounds from the next pass.
- On a stopped clip with notes, the clip starts looping while the new take records.
- `recordEvent()` in `daw.js` calls `_onNoteRecorded`, and the worker adds the note to the live loop (`_scheduleOverdubNote()`).

Not verified on hardware.

## DAW pads: recording started and stopped at once (2025-09-23)

**Cause:** a note of the Launchkey's DAW port was handled twice in one message, so `triggerPad()` ran twice: the first call
started the recording, the second stopped it. In the same way a clip was switched on and off.

**Fix:** a DAW-port note is handled exactly once. Keep it so when changing `_handleMidiMessage()`.

The Launchkey also sent note 96 on that port; only 112–127 are its pads.

## Earlier fixes

- **Loopback ports** are kept out of the inputs (feedback), but allowed as outputs: `_filterPorts(device, direction)`.
- **Metronome notes** went to every instrument. The click is audio only (`metronome.py`); notes of the engine reach the page
  as events.
- **Clock from a controller's DAW port** was ignored, because system real-time messages were filtered out with the rest. They are
  handled before that filter.
- **`metronome.service`** is obsolete: the worker starts the Python process itself, and `bootstrap.sh` removes the service.

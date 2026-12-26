# DEBUGGING & KNOWN ISSUES

## Common errors and fixes

### 1. `open /dev/snd/seq failed: Permission denied`
**Cause:** the user is not in the `audio` or `plugdev` group.
**Fix:**
```bash
sudo usermod -aG audio $USER
sudo usermod -aG plugdev $USER
# Log out and back in! (logout/login)
```

### 2. ALSA UMP Mode — ports are not visible through `aconnect`
**Symptom:** `aconnect -o` shows only `Midi Through`, even though the modules are loaded.
**Cause:** ALSA 1.2+ runs in Universal MIDI Ports mode; legacy endpoints are hidden.
**Fix:**
```bash
# Create the UMP-disable config:
sudo bash -c 'echo "options snd-seq enable_ump=0" > /etc/modprobe.d/snd-seq-ump.conf'
# A system reboot is required!
```

### 3. `ERR_MODULE_NOT_FOUND: Cannot find package 'ws'`
**Cause:** `node_modules` is excluded from git and is not installed locally.
**Fix:**
```bash
npm install
```

### 4. Ctrl-C switches the Raspberry Pi off
SIGINT takes the same path as the page's *Power off* (`performShutdown()` in `server.js`): the clients are closed, then
`sudo /sbin/shutdown -h now` runs. For a manual run or a test set `MIDIROUTER_NO_POWEROFF=1`; to restart the service see
`.agents/skills/restart-server/SKILL.md`.

### 5. `[MIDI TX] NO OUTPUTS` / `NO ROUTE for ...`
No instrument is connected, or routes are set in the section *Routing* and this input has none: see [AUTO-CONNECT.md](AUTO-CONNECT.md).

### 6. External clock master silent after a device replug
**Symptom:** the clock master is selected in the UI (e.g. NTS-1), the device sends clock, but the router tempo stays at the internal value (e.g. 120 BPM) and clips do not follow the master.
**Cause:** the router's RtMidi input for the device stays "open", but the kernel dropped its ALSA subscription when the device was unplugged. RtMidi subscribes only in `openPort()`, so nothing receives the clock. Before the fix only *outputs* had a subscription watchdog.
**Diagnosis:**
```bash
aseqdump -p "NTS-1"        # does the device send Clock? (~24 per beat)
aconnect -l                # device port must show "Connecting To: <RtMidi Input client>"
```
If the device has no `Connecting To:` into an `RtMidi Input Client`, the input is dead.
**Fix:** `_verifyInputConnections()` in `worker-midi.js` checks every open input in the hot-plug loop and reopens stale inputs (logs `Input lost ALSA subscription`). Parsing lives in `alsa-subscriptions.js`; tests in `test/input-subscription.test.js`.

## Export to the SEQTRAK

What an export does with the notes: [DEVICE-MAPPING.md](DEVICE-MAPPING.md), *Clips in its sequencer*. A failed action is logged with its reason:

```bash
journalctl -u midirouter.service | grep SEQUENCER     # [SEQUENCER] send_tracks: <why>
```

| Symptom | Cause and way out |
|---|---|
| No answer from the instrument | *USB MIDI Transmit System Exclusive* is off: switch it on (MCP `device_sequencer` `enable_replies`) |
| Refused | Its sequencer plays or records, or another request is still running. Its song mode is left for the writing and entered again; when that fails: hold ALL and press PROJECT↑ |
| "reads back differently", "The old patterns were put back" | Nothing of this export is on the instrument. Read the reason before trying again |
| Drums sound unnatural or too low; purple steps on the instrument (probably the same, not verified on hardware) | The notes of the clip are not 60. Every other note transposes the one sound of the track. Set them to 60 in the piano roll or with `daw_set_clip`, and export again |
| Knobs or presets change when a session is loaded | The session holds values (`deviceControls` in `sessions/<name>.json`) and sends them. Sessions saved before 2026-12-25 may hold hundreds the instrument only told of |
| Notes are missing | `dropped` in the answer: two hits in one step without room beside it, or notes past the end of the clip |
| The old content is wanted back | The copies are in `device_patterns/<instrument>/`; MCP `device_sequencer` `restore`, with the project of the copy chosen on the instrument |

## MIDI device diagnostics

### NTS-1 sends clock but ribbon notes are not recorded

The original NTS-1 supports ribbon-keyboard note transmission over USB MIDI;
its 3.5 mm MIDI connector is an input. See Korg's
[MIDI connectivity guide](https://cdn.korg.com/us/support/download/files/40b4cf13fa40a3f9f821559b794dd9f5.pdf)
and [MIDI implementation chart](https://cdn.korg.com/us/support/download/files/8b4225f3349d609272fcf7ac868212cc.pdf).
Clock messages alone do not establish that the instrument sends note messages.

On the Raspberry Pi, inspect the instrument directly:

```bash
aseqdump -l
aseqdump -p 20:0  # example: replace 20:0 with the NTS-1 source port listed above
```

Touch and release the ribbon while monitoring. Look for `Note on` and `Note off`
(or Note On with velocity zero), alongside Clock. If notes are absent here,
the router has no note events to record; investigate the instrument/USB MIDI
path. This check does not require changing the clock master.

If notes appear, record an empty pad after its count-in. Incoming performance
notes from every input now enter the recording path, including the clock
master and synths with no controller profile. Previously this path required
membership in `controllerInputs`, so stale registration could accept a synth's
clock while discarding its notes. The clock-master filter applies only to
timing and transport messages. Recording still rejects notes before its
scheduled start; notes from other inputs remain recordable under an NTS-1 clock.

Software regression coverage: `test/synth-master-recording.test.js` exercises
master and non-master notes, both release encodings, the count-in gate, clock
continuity, and subscription recovery without controller registration.

### Checking that the ALSA modules are loaded
```bash
lsmod | grep snd_seq
# Should show: snd_seq_dummy, snd_seq_virmidi, snd_seq_midi, ...
```

### Checking ports
```bash
aconnect -o          # Output ports
aconnect -i          # Input ports
aconnect -l          # All connections
```

### Checking through RtMidi (Node.js)
The script `test-midi-detection.js`:
```bash
node test-midi-detection.js
# Shows all ports visible through @julusian/midi
```

### Viewing sequencer devices
```bash
cat /proc/asound/seq/devices
```

## Server debug modes
Not next to the running service, which holds the ports.

```bash
MIDIROUTER_NO_POWEROFF=1 node server.js 2>&1 | tee midirouter.log   # Ctrl-C only ends it
MIDI_DEBUG=1             # logs every MIDI message received and sent
MIDIR_NO_HARDWARE=1      # opens no MIDI ports
```

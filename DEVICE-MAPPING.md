# Connected devices and instrument controls

To add an instrument without changing the code, or to share one, see [DEVICE-CONFIG.md](DEVICE-CONFIG.md):
the same map in a file that the page and the MCP server import and export.

## Port identity and display names

The worker opens each ALSA/RtMidi port and sends its full name/ID to the server.
Port indices and ALSA addresses can change after reconnection. Hot-plug handling
reopens moved ports; clock-master rebinding compares stable names without the
trailing ALSA address.

The frontend keeps input and output inventories for routing and clock selection.
`connected-devices.js` removes repeated inventory IDs and pairs matching input/output
names (ignoring case and repeated whitespace) into a single device card. The pair
uses its **output ID** for parameter messages. It does not merge two distinct IDs
within the same direction. Same-name instances are paired one-to-one.

Cards shorten repeated ALSA prefixes, for example:

| Raw port name | Display name |
|---|---|
| `NTS-1 digital kit:NTS-1 digital kit _ SOUND 20:0` | `NTS-1 digital kit · SOUND` |
| `Launchkey Mini MK3:Launchkey Mini MK3 DAW 24:1` | `Launchkey Mini MK3 · DAW` |

When cleaned names collide, an address or ID distinguishes them. Separate DAW and
performance ports remain separate cards. Raw names/IDs remain unchanged for routing;
full names and input/output direction are available in the card title.

## Enabled parameter panels

Open the section **Devices**, then tap the instrument's name.

The panel of an instrument comes from its configuration file ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)); the router has no
list of its own. `library/` holds files for Craft Synth, NTS-1, MicroFreak, Blofeld, PreenFM2 and SEQTRAK. A port uses
the configuration whose `match` is part of its name (case-insensitive); others are shown as controllers. The notes on
single instruments below describe what their files say.

Continuous parameters are knobs with numeric readouts and CC labels. Drag vertically,
hold Shift for fine adjustment, or focus a knob and use the native range keyboard
controls (arrows, Home and End). Touch gestures capture the pointer and cancel
cleanly; the rest of the page remains scrollable outside knobs. Selectors and
switches represent discrete parameters. A map or module with `controlStyle: "bars"` shows bars instead
of knobs. Opening a panel sends no MIDI. Where the values come from: see *Values* below.

`synth-layout.js` orders groups through sound/oscillators, filter/amplifier,
envelopes (including cycling envelope), effects, modulation, then performance.
Unknown categories are retained after known groups. Parameters keep their JSON
order within each group.

## Multitimbral instruments (Waldorf Blofeld)

The Blofeld plays up to 16 parts, each on its own MIDI channel. Its card is a group: the
instrument name collapses the list, **+ Add part** adds the next free part (part N starts on
channel N), and **×** removes one. Each part card has its own channel selector, preset ‹ ›
buttons and expandable controls. Channels are saved in `device-channels.json` as
`<device key>#<part>` and shared by all browsers. CC values and presets are remembered per
output *and channel*, so parts never overwrite each other and sessions restore them separately.

The synth must be in Multi mode with each part's receive channel set on the instrument; the
router only chooses which channel it sends on. The CC panel covers the CCs listed in
`library/waldorf_blofeld.json`. ‹ › steps through all 1024 sounds (8 banks of 128: Bank Select CC0, then
Program Change) and asks the Blofeld for the sound's name with a Sound Request SysEx
(`F0 3E 13 7F 00 <bank> <program> F7`); the reply's 16-character name is shown. This follows
Waldorf's SysEx spec but is **unverified on hardware**: if no name appears, check the router log
for `[PRESET] reply ... REJECTED` and adjust `presetName.reply.nameOffset` in the map. Parts
share one pending request, so quickly switching several parts can leave the earlier names blank.
The map's dropdowns send the option index as the CC value; check them against the Blofeld's CC
chart before relying on them. MCP addresses a part as `device: "Blofeld part 3"`.

## Fixed tracks (Yamaha SEQTRAK)

The SEQTRAK's 11 tracks always exist and track N always listens on MIDI channel N, so its card lists
them by name with no add, remove or channel choice (a list in `parts`). Each track
offers only its engine's presets: drums 1-855, synths 856-1932, DX 1933-2032; the sampler has none. Tracks 1-7 can be of
the type Drum or Synth, chosen in the track's header, and offer the presets of the type they have. Changing the type deletes the track's patterns
(a copy is kept). Sounds the user made on the SEQTRAK are at the end of the lists. In its map a control with `parts` exists on those tracks only, and one with `channel` belongs to the
whole project and is sent on that channel from any track. `displayScale` is what one step is worth in
the shown unit. MCP addresses a track as `device: "SEQTRAK part 8"`.

`Track FX Type` chooses a track's effect by SysEx (insertion effect A, address `31 2p 00`): `values` are
the effect codes, `optionGroups` the headings of the list, `sliders` what Track FX 1-3 control in each
effect, and `placeholder` is shown until the type was read or chosen. `Track FX B Type` is the same for insertion effect B
(`31 3p 00`), where the SEQTRAK puts its LP-HP filter. The choice is not saved with a router session; it belongs to the
project on the SEQTRAK. Not verified on hardware: whether the FILTER knob on the SEQTRAK is the one of CC 74 or that of insertion B.

### Clips in its sequencer

The export buttons of the page and MCP `device_sequencer` write DAW clips into its patterns: 6 patterns of 1-128 steps for each track,
one note per step on drum tracks. Only notes, pattern lengths and, when asked, tempo, scenes and the samples of the pads are written,
never sound parameters. The instrument's sequencer has to stand still, and *USB MIDI Transmit System Exclusive* must be on. What happens to a clip (`device-sequencer.js`):

- **Pitch of drums:** a track of the type Drum has one sound, and the note only transposes it; 60 is its own pitch, which the steps made on the
  SEQTRAK have too. Notes from a drum map (36, 38, 42) make the sound unnaturally low and are probably what the SEQTRAK shows as purple
  steps (not verified on hardware).
- **Length:** each pattern gets the length of its clip. It is read back, and checked again for all patterns at the end, also for those that did not change.
- **The same note again before it ended** (synth tracks): the SEQTRAK ends the first one there, so it is sent shortened.
- **Two drum hits in one step:** within 12 ticks (120 are one step) they count as one hit and the first stays. Otherwise one moves to the edge of a
  free step beside it, by at most 40 ticks, using the micro timing of the steps. Without room it is left out.
- **Notes past the end** of the clip are left out. The answer counts everything left out in `dropped`.
- **Probability** exists only on drum tracks, in eight levels (100, 88, 75, 63, 50, 38, 25, 13 %).
- **Safety:** what was there is kept first in `device_patterns/<instrument>/` (the last 30 copies). Each pattern is read back; when one differs, all are put
  back. One pattern that cannot be put back does not stop the others.

Seen on a SEQTRAK: pitch 60 written and read back, repeated notes shortened. Only tested with the simulated one (`testing/virtual-seqtrak.js`),
**not verified on hardware**: the two hits with micro timing, the change of a pattern's length, putting back after a failure.

## Volume and pan in the header of a part

A control with `"header": "Vol"` (the short label) is the part's own mixer control: every part shows it as
a small knob in its header, closed or open, and not again in its panel. Such values belong to the part, not
to its sound, so choosing or reloading a preset leaves them. The Blofeld and the SEQTRAK have volume and pan
there (CC 7 and 10).

A toggle with `"header": "Mute", "mute": true` gives every part two circles. Mute (M) is filled while the part is muted.
Solo (S) is filled while the part plays alone: it unmutes the part and mutes all others; on another part it moves there; a
second press unmutes all. Solo is nothing but these mutes, so every page and a loaded session show it the same. The
SEQTRAK has them (CC 23). It does not report its own mute buttons, so the router asks for the mutes every 3 seconds while a page is
open (more rarely when the answers are slow, as over Bluetooth).

## Control-map schema

```json
{
  "manufacturer": "Example",
  "model": "Example Synth",
  "controls": [
    {"cc": 74, "name": "Cutoff", "type": "slider", "min": 0, "max": 127, "category": "filter"},
    {"cc": 10, "name": "Pan", "type": "slider", "min": -64, "max": 63, "center": 0, "category": "amp"},
    {"cc": 64, "name": "Hold", "type": "toggle", "category": "keyboard"}
  ]
}
```

- `slider`: rendered as a rotary knob. `default` overrides `center`; a signed
  range spanning zero otherwise starts at zero, and a unipolar range starts at its minimum.
- `dropdown`: renders `options`; the selected index plus `min` is sent as the CC value.
  Use this only when the instrument's documented CC encoding matches those indices.
- `toggle`: sends 127 when enabled and 0 when disabled.
- `category`: selects a labeled group. Missing categories appear as Parameters.
- `unit` and `primary` do not imply unit conversion or MIDI readback; `displayScale` is what one step is worth in the unit.

Signed ranges are display values. For the -64..63 map, CC encoding adds 64:
left = 0, displayed neutral zero = 64, right = 127. The bipolar pointer is exactly
centered at zero despite the asymmetric endpoints. Numeric MIDI bytes are clamped
to 0..127. Select the instrument's receive channel (1–16) beside its device name.
All UI CC controls use this selection, including controls already open when you
change it. Channel 1 is the default. Selections are saved on the router in
`device-channels.json`, shared across browsers, and restored after restarts.
Device names identify saved selections; changing ALSA client numbers does not
reset them. Identically named ports share a setting; distinct port names or port
numbers have separate settings. This setting changes UI CC messages only, not
recorded notes or routed controller messages. It does not change the synth's own
receive channel. Parameters without a CC are described in [DEVICE-CONFIG.md](DEVICE-CONFIG.md): `controls_nrpn` (NRPN) and
`sndp` (SysEx).

The ‹ / › buttons beside the channel selector send Program Change −1 / +1 on
the selected channel, within programs 0–127 (usually displayed as presets 1–128).
The router tracks the last requested program per device/channel while the page
is open, initially assuming program 0. MIDI has no relative Program Change or
universal preset readback: a change made on the synth itself is noticed only when the synth sends it, or when the router can read the instrument (*Values*).
These buttons do not change banks, except for devices whose map declares
`presetName.programs` above 128 (MicroFreak: 512). For those, the preset index is
`bank × 128 + program`; the router sends Bank Select (`presetName.bankSelectCc`,
default CC0, value = bank) and then Program Change, and the name request carries the
bank. The Bank Select CC and value mapping are unverified on hardware.

### Values

- Of most instruments the page shows the values last sent; before that, the defaults of the map. A synth with
  `controls_nrpn.patchRequest` can be asked for its patch.
- An instrument whose driver reads its settings (`trackState` in `sequencer-drivers.js`, addresses in `device-state.js`; the SEQTRAK) shows its own: knob
  values, effects, mutes and presets are read when it is connected, when its project or a sound changes, and
  followed when they change on it. Not verified on hardware: following each knob, mute and sound moved on the SEQTRAK itself.
- **A session keeps** the presets (`devicePresets`) and only the CC and NRPN values that were set through the router (`deviceControls`, `deviceNrpns`: page,
  MCP, graphs). Such a value follows later changes on the instrument. What the instrument merely tells is shown but not kept;
  otherwise loading a session would send hundreds of values back and change its sounds.

Loading a session sends the presets first and then the kept values to connected matching outputs. Matching tolerates changed
ALSA client numbers; ambiguous or missing outputs are skipped. Older sessions without `devicePresets` send no Program Change.

Each entry of `devicePresets` (in session files and in the WebSocket DAW state) is
`{ target, channel, preset, presetName }`, with `preset` counted from 1 across all banks,
the number every list and MCP tool shows. The WebSocket `select-preset` message takes the
same `preset`. Sessions saved with a 0-based `program` still load.

### Preset name readback

The display between ‹ / › shows the last requested preset number, then its name
if a matching SysEx reply arrives. A silent or unsupported device keeps the number.
A name from the preset list of its configuration is shown at once. For a reply, a MIDI input connection from the device
is required. The initial display is “—” until a preset is selected.

`presetName` in a device map defines a read-only adapter: `match` contains port-name
substrings, `request` is a byte array with optional `program`, `channel` (zero based)
and `sequence` tokens, and `reply` defines a byte `prefix` (`null` = wildcard),
`nameOffset`, `nameLength`, and optional `sequenceOffset` / `programOffset` checks.
Replies must arrive within two seconds from the matching input port; newer
requests replace older ones. Only printable ASCII names are displayed.

The files of the MicroFreak and the Blofeld have a request and a reply, that of the Craft Synth 2 a reply only. The MicroFreak's is a
preset header request, operation 0x19, reply 0x52 with a 14-byte name
([Elektroid MicroFreak connector](https://github.com/dagargo/elektroid/blob/master/src/connectors/microfreak.c)).
Merely reporting some SysEx data does not identify a preset name. Name readback has not been verified on a connected synth.

Another instrument needs only a configuration file ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)), no code. Controller pad/LED
profiles are separate; see [CONTROLLERS.md](CONTROLLERS.md).

## MicroFreak mapping

The 21 controls follow Arturia's [MicroFreak manual, Appendix D](https://downloads.arturia.net/products/microfreak/manual/microfreak_Manual_5_0_1_EN.pdf#page=146).
They cover oscillator type/wave/timbre/shape, filter, envelope, cycling envelope,
LFO, glide, Spice, arp/sequence rates and keyboard hold. Spice is continuous;
LFO CC 93 and 94 are free and synced rates. Oscillator Type uses a raw 0..127 knob,
so the panel does not guess firmware-dependent named engine selections.

Regression tests cover model detection, group order, no MIDI during rendering,
output selection, bipolar encoding and MicroFreak cutoff/hold messages.

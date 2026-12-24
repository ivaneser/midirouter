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

Open **Devices & sync**, then tap the instrument's name.

The panel of an instrument comes from its configuration file ([DEVICE-CONFIG.md](DEVICE-CONFIG.md)); the router has no
list of its own. `library/` holds files for Craft Synth, NTS-1, MicroFreak, Blofeld, PreenFM2 and SEQTRAK. A port uses
the configuration whose `match` is part of its name (case-insensitive); others are shown as controllers. The notes on
single instruments below describe what their files say.

Continuous parameters are knobs with numeric readouts and CC labels. Drag vertically,
hold Shift for fine adjustment, or focus a knob and use the native range keyboard
controls (arrows, Home and End). Touch gestures capture the pointer and cancel
cleanly; the rest of the page remains scrollable outside knobs. Selectors and
switches represent discrete parameters. Opening a panel sends no MIDI. UI values
are initialized locally and are not read back from the instrument.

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
offers only its engine's presets: drums 1-855, synths 856-1932, DX 1933-2032; the sampler has none.
In its map a control with `parts` exists on those tracks only, and one with `channel` belongs to the
whole project and is sent on that channel from any track. `displayScale` is what one step is worth in
the shown unit. MCP addresses a track as `device: "SEQTRAK part 8"`.

`Track FX Type` chooses a track's effect by SysEx (insertion effect A, address `31 2p 00`): `values` are
the effect codes, `optionGroups` the headings of the list, `sliders` what Track FX 1-3 control in each
effect, and `placeholder` is shown until one is chosen, because the panel cannot read the SEQTRAK. The choice
is not saved with a router session; it belongs to the project on the SEQTRAK.

## Volume and pan in the header of a part

A control with `"header": "Vol"` (the short label) is the part's own mixer control: every part shows it as
a small knob in its header, closed or open, and not again in its panel. Such values belong to the part, not
to its sound, so choosing or reloading a preset leaves them. The Blofeld and the SEQTRAK have volume and pan
there (CC 7 and 10).

A toggle with `"header": "Mute", "mute": true` gives every part two circles. Mute (M) is filled while the part is muted.
Solo (S) is filled while the part plays alone: it unmutes the part and mutes all others; on another part it moves there; a
second press unmutes all. Solo is nothing but these mutes, so every page and a loaded session show it the same. The
SEQTRAK has them (CC 23). It does not report its own mute buttons, so the page does not see those.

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
- `unit`, `primary` and other map metadata do not imply unit conversion or MIDI readback.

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
receive channel. NRPN and SysEx parameters are not supported by this CC panel.

The ‹ / › buttons beside the channel selector send Program Change −1 / +1 on
the selected channel, within programs 0–127 (usually displayed as presets 1–128).
The router tracks the last requested program per device/channel while the page
is open, initially assuming program 0. MIDI has no relative Program Change or
universal preset readback: changes made on the synth itself are not detected.
These buttons do not change banks, except for devices whose map declares
`presetName.programs` above 128 (MicroFreak: 512). For those, the preset index is
`bank × 128 + program`; the router sends Bank Select (`presetName.bankSelectCc`,
default CC0, value = bank) and then Program Change, and the name request carries the
bank. The Bank Select CC and value mapping are unverified on hardware.

Sessions also save device/channel Program Change selections made through the
router. Loading a session sends those programs to connected matching outputs and
updates the preset displays. Matching tolerates changed ALSA client numbers;
ambiguous or missing outputs are skipped. Preset names are queried again where
readback is supported. Changes made only on a synth's front panel are not tracked,
except on an instrument whose driver reads its settings (`trackState` in `sequencer-drivers.js`, addresses in `device-state.js`): its
knob values, effects, mutes and presets are read when it is connected and followed when they change on it.
This recalls preset slots, not edits to the sound or bank selections. Older sessions
without `devicePresets` load normally without sending Program Change.

Each entry of `devicePresets` (in session files and in the WebSocket DAW state) is
`{ target, channel, preset, presetName }`, with `preset` counted from 1 across all banks,
the number every list and MCP tool shows. The WebSocket `select-preset` message takes the
same `preset`. Sessions saved with a 0-based `program` still load.

### Preset name readback

The display between ‹ / › shows the last requested preset number, then its name
if a matching SysEx reply arrives. A silent or unsupported device keeps the number.
Names are not guessed from factory lists. A MIDI input connection from the device
is required. The initial display is “—” until a preset is selected.

`presetName` in a device map defines a read-only adapter: `match` contains port-name
substrings, `request` is a byte array with optional `program`, `channel` (zero based)
and `sequence` tokens, and `reply` defines a byte `prefix` (`null` = wildcard),
`nameOffset`, `nameLength`, and optional `sequenceOffset` / `programOffset` checks.
Replies must arrive within two seconds from the matching input port; newer
requests replace older ones. Only printable ASCII names are displayed.

MicroFreak is the first enabled adapter: bank-zero preset header request, operation
0x19, reply 0x52 with a 14-byte name. Protocol reference:
[Elektroid MicroFreak connector](https://github.com/dagargo/elektroid/blob/master/src/connectors/microfreak.c).
Other models need verified readback definitions in their maps. Merely reporting
some SysEx data does not identify a preset name. No adapter is enabled for Craft
Synth 2 or NTS-1 yet. Hardware name readback has not been verified on a connected synth.

To enable another instrument, add/verify a map, register its file and detection
in `synth-catalog.js`, and test classification, map loading and output-target CCs.
There is no automatic remote schema download in this path. Controller pad/LED
profiles are separate; see [CONTROLLERS.md](CONTROLLERS.md).

## MicroFreak mapping

The 21 controls follow Arturia's [MicroFreak manual, Appendix D](https://downloads.arturia.net/products/microfreak/manual/microfreak_Manual_5_0_1_EN.pdf#page=146).
They cover oscillator type/wave/timbre/shape, filter, envelope, cycling envelope,
LFO, glide, Spice, arp/sequence rates and keyboard hold. Spice is continuous;
LFO CC 93 and 94 are free and synced rates. Oscillator Type uses a raw 0..127 knob,
so the panel does not guess firmware-dependent named engine selections.

Regression tests cover model detection, group order, no MIDI during rendering,
output selection, bipolar encoding and MicroFreak cutoff/hold messages.

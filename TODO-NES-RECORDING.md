# NTS-1 as clock master: its notes were not recorded

**Reported:** 2025-07-25. Arturia and Craft Synth were recorded, the NTS-1 (third device, chosen as the clock master) was not.

**Status:** fixed in the code and covered by tests; **not verified on hardware**.

## What was changed

- Recording no longer requires the device to be in `controllerInputs`: notes of any input are recorded.
- `_verifyInputConnections()` checks every open input for a lost ALSA subscription, not only the clock master and the controllers.
- Tests: `test/synth-master-recording.test.js` (notes and clock with an empty `controllerInputs`, count-in, both kinds of note
  off), `test/input-subscription.test.js`, `test/hotplug-retry.test.js`.

These were weaknesses found by reading the code, not a confirmed diagnosis: a missing subscription would not explain clock
arriving while notes of the same port are lost.

## To check on the instrument

1. Run the NTS-1 diagnostic in [DEBUGGING.md](DEBUGGING.md): does `aseqdump` show Note On/Off while the ribbon is touched and
   released? If the instrument sends only clock, there is nothing to record.
2. Record a clip from the ribbon with the NTS-1 as clock master, once after a start and once after unplugging and plugging it in.

## Known limit

`_reopenInput()` uses the port index it knows. If opening fails, it logs the error, and the next check tries again.

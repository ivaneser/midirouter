# Auto-connect

Every input plays every instrument as soon as it is plugged in; nothing has to be set up. (The earlier discovery with
test notes, where a key press confirmed each route, no longer exists.)

## Ports

- The worker lists the ALSA ports at the start and then every 5 seconds (up to 30 seconds apart after ALSA errors), so
  devices can come and go while the router runs. A new list is taken over only when all new ports could be opened.
- A port that is open but lost its ALSA subscription (after a replug) is opened again. Diagnosis: [DEBUGGING.md](DEBUGGING.md).
- Ports whose name contains an entry of `ignore` in `config.json` (`Midi Through`, `loopback`, `timer`, ...) are not opened.
- An instrument connected by cable and Bluetooth is used through the cable.

## Where a message goes

The decision is in `route-midi.js` (`computeRoutingStep`):

1. **No routes set** (the default): to all outputs except the port it came from and the outputs a controller profile excludes
   ([CONTROLLERS.md](CONTROLLERS.md)). The channel stays as it is.
2. **Routes set** (page, section *Routing* → *+ Add Route*): only along them, each with an optional channel filter. They are
   the `mappings` in `config.json`. As soon as there is one, inputs without a route reach no output.

On the way:
- pads and transport buttons of a profile are used by the router and not sent on;
- a controller's knobs for volume, pan, cutoff and resonance become the CC of the instrument they reach
  (`ccFunctions` in the controller's profile and in the device file, `cc-mapper.js`);
- with a scale set in the Keyboard section, incoming notes are moved to the nearest note of it;
- what an instrument merely echoes back is dropped (`echo-filter.js`), so that it does not reach the others or a recording;
- clock and transport messages do not follow routes: see [METRONOME.md](METRONOME.md).

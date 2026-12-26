---
name: restart-server
description: Restart the midirouter Node server (and with it its MIDI worker and Python metronome) on the Raspberry Pi. Use after server-side code changed there, or when the server is unresponsive.
license: MIT
metadata:
  service: midirouter.service
  working_dir: /home/pi/myprojects/midirouter
---

# restart-server

`midirouter.service` runs `/usr/bin/node server.js` as the user `pi` with `Restart=always`, `RestartSec=3`. The server
starts the MIDI worker (a thread), and the worker starts `metronome.py`. So it is enough to end the Node process:
systemd starts it again, without sudo.

## Is a restart needed?

| Changed | What to do |
|---|---|
| `server.js`, `worker-midi.js`, `daw.js`, any other module in the main folder, `metronome.py`, `screen.py` | Restart |
| Modules in `frontend/js/` that the server imports too (`synth-catalog.js`, `device-channels.js`, `sample-slice.js`, ...) | Restart, and reload the page |
| Only the page (`frontend/`) | No restart: reload the page |
| `library/*.json` | Restart. A device that was imported by hand does not follow its library file: import it again (`DEVICE-CONFIG.md`) |
| `midirouter.service` | Needs sudo: copy it to `/etc/systemd/system/`, `daemon-reload`, `systemctl restart` |

## Before

- Do not restart while the DAW or the instrument's sequencer plays, or while something is written to an instrument.
- The open DAW session is only in memory. Save it first (page, or MCP `daw_sessions` `save`) and load it afterwards.
  What plays or is queued does not come back. Ask the user when a session is unsaved.

## Restart

1. End the server. The pattern matches only the service's process, not this shell or another `node`:

   ```bash
   kill -TERM $(pgrep -f "^/usr/bin/node server.js")
   ```

   **Never use SIGINT** (`kill -INT`, Ctrl+C in a manual run): the server then does what the page's *Power off* does and
   **switches the Raspberry Pi off**. Do not use `pkill -f server.js` either: it also hits the shell that runs it.

2. Wait until the page answers (systemd waits 3 seconds, the unit 3 more):

   ```bash
   for i in $(seq 30); do curl -fs -o /dev/null http://localhost:3000/ && break; sleep 1; done
   curl -s -o /dev/null -w "%{http_code}\n" http://localhost:3000/     # 200
   pgrep -af "^/usr/bin/node server.js|metronome.py"                    # a new PID, and the metronome
   journalctl -u midirouter.service -n 40 --no-pager                    # no errors, the ports are open
   ```

3. Load the DAW session again.

## If it does not come back

- `systemctl status midirouter.service` and `journalctl -u midirouter.service -n 100 --no-pager` tell why.
- It hangs and ignores SIGTERM: `kill -KILL` with the same `pgrep`.
- A `metronome.py` without its parent keeps the sound card: `pkill -f metronome.py`; the router starts its own again.
- Do not start `node server.js` by hand next to the service: two routers fight over the MIDI ports, and a manual run lacks
  the unit's capabilities (`CAP_SYS_RAWIO`, `CAP_NET_BIND_SERVICE` for port 80).

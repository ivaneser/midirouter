# SETUP & DEPLOYMENT

## 🟢 A fresh Raspberry Pi (recommended)
Flash Raspberry Pi OS Lite 64-bit with Imager (a user name and password, SSH on) → log in over SSH → once:
```bash
curl -fsSL https://raw.githubusercontent.com/ivaneser/midirouter/main/bootstrap.sh -o /tmp/bootstrap.sh
sudo bash /tmp/bootstrap.sh     # AP=1 and MCPI=1 before bash add the hotspot and mcpi
```
It installs every package the router needs (Node.js, ALSA with the speex resampler, build tools, Python for
the metronome), the ALSA settings, the repository, the service, and optionally the Wi-Fi hotspot and mcpi;
then it reboots. Steps, settings and checks: **`BOOT.md`**. `install.sh` is the same script under its old name.

Setup also installs `/etc/sudoers.d/midirouter-shutdown`, granting the server's
service user password-free permission for exactly `/sbin/shutdown -h now`.
The rule is checked with `visudo` and installed as root with mode `0440`.
`bootstrap.sh` (and `install.sh`) uses `MIDIR_USER` (default: the user who runs `sudo`), `enable-autostart.sh` uses its
configured service user.

For an existing installation, install just this permission without restarting
the server or rebooting (replace `pi` if the service runs as another user):

```bash
sudo bash setup-shutdown-permissions.sh pi
```

Check permission as that service user without executing shutdown:

```bash
sudo -n -l /sbin/shutdown -h now
```

To set the home Wi-Fi and the name of the Pi's own Wi-Fi from the page's MCP section, run
`sudo ./setup-wifi-permissions.sh pi` once, and again after an update of `wifi-ap/home-wifi.sh`
([wifi-ap/README.md](wifi-ap/README.md)).

## Manual installation on Linux

`bootstrap.sh` does all of this; the steps are for other systems and for tests.

### System requirements
- Node.js 20 or newer
- ALSA Sequencer (`/dev/snd/seq`) — the Linux kernel MIDI driver
- Access rights to `/dev/snd/*` (group `audio` or `plugdev`)

### Installing dependencies
```bash
cd ~/myprojects/midirouter
npm install
```

### Configuring ALSA Sequencer

#### 1. Load virtual MIDI ports (for testing)
```bash
# Automatic script:
sudo bash setup-midi-emulator.sh

# Or manually:
sudo modprobe snd-seq-dummy midi_devs=2
sudo modprobe snd-seq-virmidi midi_devs=2
```

#### 2. Disable UMP Mode (Universal MIDI Ports)
ALSA 1.2+ runs in UMP mode, which hides the legacy ports from `aconnect`.

**Fix:** create a configuration file:
```bash
sudo bash -c 'echo "options snd-seq enable_ump=0" > /etc/modprobe.d/snd-seq-ump.conf'
```
⚠️ **Requires a system reboot!** Without it `aconnect` will not show the virtual ports.

#### 3. Access rights to `/dev/snd/seq`
If you get `Permission denied`:
```bash
# Add the user to the audio group:
sudo usermod -aG audio $USER
sudo usermod -aG plugdev $USER
# Log out and back in!
```

#### 4. Verify it works
```bash
aconnect -o        # Show output ports
aconnect -i        # Show input ports
lsmod | grep snd   # Loaded ALSA modules
cat /proc/asound/seq/devices  # Sequencer devices
```

### Emulator autostart (systemd)
First set the path of the repository in `ExecStart` of `midi-emulator.service`.
```bash
sudo cp midi-emulator.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable midi-emulator.service
sudo systemctl start midi-emulator.service
```

## Installation on macOS (Mac Mini)

macOS has no ALSA — the native CoreMIDI through RtMidi is used.

### Installation
```bash
cd ~/myprojects/midirouter
npm install
node server.js
```

CoreMIDI works without extra configuration. All USB-MIDI devices are detected automatically by the system.

## Starting the server
```bash
# Normal mode:
node server.js

# Development mode (auto-reload):
node --watch server.js
```

⚠️ Ctrl-C also tries to switch the computer off, as the page's *Power off* does. Start it with `MIDIROUTER_NO_POWEROFF=1` to only end the server.

The server starts at `http://localhost:3000`, and the WebSocket is on port 3000.

## Containerization (Docker)
```bash
docker build -t midirouter .
docker run --privileged -p 3000:3000 midirouter
```

The `Dockerfile` and `docker/etc/supervisord.conf` provide a basic configuration.

## Instruments
Every instrument is described by a configuration file: see [DEVICE-CONFIG.md](DEVICE-CONFIG.md). The files in `library/` are
imported into `device_maps/` (not in git) when the instrument is connected for the first time.
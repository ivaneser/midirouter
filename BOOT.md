# BOOT — a fresh Raspberry Pi in one command

From an empty SD card to a running router: flash the card, log in over SSH, run `bootstrap.sh` once.

## 1. The card
1. Flash **Raspberry Pi OS Lite (64-bit)** (Debian 13 Trixie, or 12 Bookworm) with *Raspberry Pi Imager*. The 32-bit system is refused by the installer.
2. In Imager's settings (⚙):
   - a user name (`pi` in the examples) and a password of your choice;
   - **SSH** on;
   - Wi-Fi: your network (or give it to `bootstrap.sh` later, see below);
   - host name, for example `midirouter`.
3. Insert the card into the Pi (used on a **Pi 4** and a **Pi 3A+**) and power it on.

## 2. Setup (once)
```bash
ssh pi@<ip>          # or ssh pi@midirouter.local
curl -fsSL https://raw.githubusercontent.com/ivaneser/midirouter/main/bootstrap.sh -o /tmp/bootstrap.sh
sudo bash /tmp/bootstrap.sh                 # or with parts: sudo AP=1 MCPI=1 bash /tmp/bootstrap.sh
```
With the repository already on the Pi: `sudo bash ~/myprojects/midirouter/bootstrap.sh`.
`sudo bash install.sh` does the same (the old name).

What it does (it can be re-run; nothing is done twice):

| Step | What |
|---|---|
| Wi-Fi | only with `WIFI_SSID`/`WIFI_PASS`: saves the network in NetworkManager (or wpa_supplicant) |
| Packages | `nodejs npm` (20 or newer: from Debian 13, on Debian 12 version 22 from NodeSource), `build-essential libasound2-dev` (to build the MIDI module), `alsa-utils` (aconnect, arecord, aplay), `libasound2-plugins` (the speex resampler), `python3` (the audio metronome), `git curl ca-certificates libcap2-bin` |
| Rights | the user joins the groups `audio` and `plugdev` |
| ALSA | `/etc/modprobe.d/snd-seq-ump.conf`: UMP off, else `aconnect` does not see the MIDI ports; `~/.asoundrc`: `defaults.pcm.rate_converter "speexrate_medium"`, so a sound card at its own rate (the SEQTRAK at 44.1 kHz) is converted cleanly to the router's 48 kHz. That is for listeners only: **Pi out** reads the card next to the router (ALSA `dsnoop`) and plays its audio at its own rate and bits, unchanged at gain 1 with the noise filter off |
| Router | clones `~/myprojects/midirouter`, `npm install --omit=dev` |
| Service | `/etc/sudoers.d/midirouter-shutdown` (power off from the page), `midirouter.service` (starts at boot, may open port 80 for the listen page); removes the old `metronome.service` (the router runs the metronome itself) |
| Bluetooth | installs `bluez rfkill` and switches Bluetooth on (`rfkill unblock bluetooth`; Raspberry Pi OS keeps it off at first), for Bluetooth MIDI instruments |
| Header boards | `setup-hats.sh`: turns on the drivers of a PCM5122 HiFi DAC (`dtoverlay=hifiberry-dacplus`) and SPI for the 1.3" TFT screen (`dtparam=spi=on`) in `config.txt`, installs `python3-pil python3-spidev python3-lgpio fonts-dejavu-core`. The boards need not be there: the router looks for them at each start. With the DAC, Output *Auto* plays on it; the screen shows the session's name and the CPU, temperature, memory and disk, and its two buttons turn the volume of the output card up and down (kept for each card; `MIDIROUTER_SCREEN_BUTTONS=swap` exchanges them). Holding one turns the picture a quarter: clockwise (GPIO23) or counter-clockwise (GPIO24), kept in `screen-settings.json`. Red dots mark the highest CPU load and temperature of the last 10 minutes. `MIDIROUTER_SCREEN=off` leaves the screen alone, `MIDIROUTER_SCREEN_ROTATE=180` turns the picture. On a Pi already set up: `sudo bash setup-hats.sh`, then reboot |
| `AP=1` | the Wi-Fi hotspot **midirouter** / password **midirouter** (`hostapd`, `dnsmasq`, `iptables`; see [wifi-ap/README.md](wifi-ap/README.md)), started at boot as `midirouter-ap.service`: phones reach the page at `http://10.0.0.1:3000` without any network. Not included: the permission to set Wi-Fi from the page, `sudo ./setup-wifi-permissions.sh pi` |
| `MCPI=1` | mcpi, the sound module for LLM programs, next to the router: `python3-venv ffmpeg`, clones `~/myprojects/mcpi`, its Python modules (`restore-venv.sh`), log rotation. The router starts it when its tools are used and stops it after 10 idle minutes ([MCP.md](MCP.md)); an always-on `mcpi.service` of an earlier installation is switched off |
| End | shows the address, then **reboots** (the UMP setting takes effect) |

Settings (environment variables before `bash`):

| Variable | Default | |
|---|---|---|
| `MIDIR_USER` | the user who runs `sudo`, else `pi` | the user the router runs as |
| `MIDIR_REPO` | `~/myprojects/midirouter` | where the repository goes |
| `MIDIR_REPO_URL` | GitHub `ivaneser/midirouter` | the repository to clone |
| `WIFI_SSID`, `WIFI_PASS`, `WIFI_COUNTRY` | none, none, `GB` | a Wi-Fi network to join |
| `AP` | `0` | `1`: install the hotspot |
| `MCPI`, `MCPI_REPO_URL` | `0`, GitHub `ivaneser/mcpi` | `1`: install mcpi |
| `MCPI_SERVICE` | `0` | `1` with `MCPI=1`: mcpi always runs as `mcpi.service` (about 70 MB of memory) |
| `NO_REBOOT` | `0` | `1`: do not reboot at the end |

Example: `sudo WIFI_SSID=home WIFI_PASS=secret AP=1 bash /tmp/bootstrap.sh`

### mcpi: access to the private repository
The installer first tries to clone mcpi as it is. If GitHub refuses, it makes a key for this Pi (`~/.ssh/mcpi_deploy`),
shows the public part and waits:
1. Open `https://github.com/ivaneser/mcpi/settings/keys` → *Add deploy key* (administrator rights needed).
2. Paste the line shown. Leave *Allow write access* off.
3. Press Enter in the terminal of the Pi.

The key opens only this repository, and later updates use it too. If mcpi could not be installed, the router is
installed all the same and the Pi is not restarted, so that the message stays readable. Continue later with
`sudo MCPI=1 bash ~/myprojects/midirouter/bootstrap.sh`.

## 3. After the reboot
```
http://<ip-pi>:3000     the router and the DAW
http://<ip-pi>/         the listen page (live sound for many devices)
http://10.0.0.1:3000    the same over the hotspot (AP=1)
```
Check the whole installation:
```bash
bash ~/myprojects/midirouter/verify.sh
```

Then connect the instruments (USB MIDI). The sound input and output are chosen in the page's Audio panel
(any sound card, the SEQTRAK included).

## Updating
```bash
cd ~/myprojects/midirouter && git pull && npm install --omit=dev && sudo systemctl restart midirouter
```
Save the open DAW session first: a restart loses what was not saved. Re-running `bootstrap.sh` also updates, and adds whatever a newer version installs.

mcpi: `cd ~/myprojects/mcpi && git pull && bash restore-venv.sh`. If its folder or `.venv` was not there when the router
started, restart the router once.

## If something does not start
```bash
sudo journalctl -u midirouter.service -n 100    # the router and its audio metronome
systemctl status midirouter.service
aconnect -l                                      # are the MIDI ports there?
cat /sys/module/snd_seq/parameters/enable_ump    # 0, else reboot
arecord -l; aplay -l                             # the sound cards
bash ~/myprojects/midirouter/verify.sh
```

## Removing autostart
```bash
sudo systemctl disable --now midirouter.service midirouter-ap.service mcpi.service
sudo rm /etc/systemd/system/midirouter.service
```

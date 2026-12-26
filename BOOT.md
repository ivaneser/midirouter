# BOOT — a fresh Raspberry Pi in one command

From an empty SD card to a running router: flash the card, log in over SSH, run `bootstrap.sh` once.

## 1. The card
1. Flash **Raspberry Pi OS Lite (64-bit)** (Debian 12 Bookworm or 13 Trixie) with *Raspberry Pi Imager*.
2. In Imager's settings (⚙):
   - user name **`pi`** and a password of your choice;
   - **SSH** on;
   - Wi-Fi: your network (or give it to `bootstrap.sh` later, see below);
   - host name, for example `midirouter`.
3. Insert the card into the Pi (used on a **Pi 4** and a **Pi 3A+**) and power it on.

## 2. Setup (once)
```bash
ssh pi@<ip>          # or ssh pi@midirouter.local
curl -fsSL https://raw.githubusercontent.com/ivaneser/midirouter/main/bootstrap.sh -o /tmp/bootstrap.sh
sudo AP=1 MCPI=1 bash /tmp/bootstrap.sh
```
With the repository already on the Pi: `sudo bash ~/myprojects/midirouter/bootstrap.sh`.
`sudo bash install.sh` does the same (the old name).

What it does (it can be re-run; nothing is done twice):

| Step | What |
|---|---|
| Wi-Fi | only with `WIFI_SSID`/`WIFI_PASS`: saves the network in NetworkManager (or wpa_supplicant) |
| Packages | `nodejs npm` (20 or newer), `build-essential libasound2-dev` (to build the MIDI module), `alsa-utils` (aconnect, arecord, aplay), `libasound2-plugins` (the speex resampler), `python3` (the audio metronome), `git curl ca-certificates libcap2-bin` |
| Rights | the user joins the groups `audio` and `plugdev` |
| ALSA | `/etc/modprobe.d/snd-seq-ump.conf`: UMP off, else `aconnect` does not see the MIDI ports; `~/.asoundrc`: `defaults.pcm.rate_converter "speexrate_medium"`, so a sound card at its own rate (the SEQTRAK at 44.1 kHz) is converted cleanly to the router's 48 kHz. That is for listeners only: **Pi out** reads the card next to the router (ALSA `dsnoop`) and plays its audio at its own rate and bits, unchanged at gain 1 with the noise filter off |
| Router | clones `~/myprojects/midirouter`, `npm install --omit=dev` |
| Service | `/etc/sudoers.d/midirouter-shutdown` (power off from the page), `midirouter.service` (starts at boot, may open port 80 for the listen page); removes the old `metronome.service` (the router runs the metronome itself) |
| Bluetooth | installs `bluez rfkill` and switches Bluetooth on (`rfkill unblock bluetooth`; Raspberry Pi OS keeps it off at first), for Bluetooth MIDI instruments |
| Header boards | `setup-hats.sh`: turns on the drivers of a PCM5122 HiFi DAC (`dtoverlay=hifiberry-dacplus`) and SPI for the 1.3" TFT screen (`dtparam=spi=on`) in `config.txt`, installs `python3-pil python3-spidev python3-lgpio fonts-dejavu-core`. The boards need not be there: the router looks for them at each start. With the DAC, Output *Auto* plays on it; the screen shows the session's name and the CPU, temperature, memory and disk, and its two buttons turn the volume of the output card up and down (kept for each card; `MIDIROUTER_SCREEN_BUTTONS=swap` exchanges them). Holding one turns the picture a quarter: clockwise (GPIO23) or counter-clockwise (GPIO24), kept in `screen-settings.json`. Red dots mark the highest CPU load and temperature of the last 10 minutes. `MIDIROUTER_SCREEN=off` leaves the screen alone, `MIDIROUTER_SCREEN_ROTATE=180` turns the picture. On a Pi already set up: `sudo bash setup-hats.sh`, then reboot |
| `AP=1` | the Wi-Fi hotspot **midirouter** / password **midirouter** (`hostapd`, `dnsmasq`, `iptables`; see [wifi-ap/README.md](wifi-ap/README.md)), started at boot as `midirouter-ap.service`: phones reach the page at `http://10.0.0.1:3000` without any network. Not included: the permission to set Wi-Fi from the page, `sudo ./setup-wifi-permissions.sh pi` |
| `MCPI=1` | the MCP server for LLM agents next to the router: `python3-venv ffmpeg`, clones `~/myprojects/mcpi`, its Python modules, `mcpi.service` on port 8000. That service always runs (about 70 MB); `sudo systemctl disable --now mcpi` lets the router start mcpi only when its tools are used ([MCP.md](MCP.md)) (a private repository needs an SSH key or a token on the Pi, or `MCPI_REPO_URL`) |
| End | shows the address, then **reboots** (the UMP setting takes effect) |

Settings (environment variables before `bash`):

| Variable | Default | |
|---|---|---|
| `MIDIR_USER` | `pi` | the user the router runs as |
| `MIDIR_REPO` | `~/myprojects/midirouter` | where the repository goes |
| `MIDIR_REPO_URL` | GitHub `ivaneser/midirouter` | the repository to clone |
| `WIFI_SSID`, `WIFI_PASS`, `WIFI_COUNTRY` | none, none, `GB` | a Wi-Fi network to join |
| `AP` | `0` | `1`: install the hotspot |
| `MCPI`, `MCPI_REPO_URL` | `0`, GitHub `ivaneser/mcpi` | `1`: install mcpi |
| `NO_REBOOT` | `0` | `1`: do not reboot at the end |

Example: `sudo WIFI_SSID=home WIFI_PASS=secret AP=1 bash /tmp/bootstrap.sh`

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

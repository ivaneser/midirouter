#!/usr/bin/env bash
# =============================================================================
# midirouter — full setup of a fresh Raspberry Pi (Raspberry Pi OS / Debian 12-13, 64-bit)
# -----------------------------------------------------------------------------
# Installs everything the router needs and starts it at boot:
#   system packages (Node.js, ALSA, the speex resampler, build tools, Python for the metronome),
#   ALSA settings (UMP off, quality sample-rate conversion), the repository and its npm modules,
#   the web power-off permission, the systemd service; optionally the Wi-Fi hotspot
#   and the mcpi MCP server. Run it once over SSH:
#       sudo bash bootstrap.sh
# It can be re-run safely. At the end it reboots the Pi (the ALSA UMP setting needs it).
#
# Settings (environment variables, all optional):
#   MIDIR_USER=pi                  user the server runs as
#   MIDIR_REPO=~/myprojects/midirouter   where the repository goes
#   MIDIR_REPO_URL=https://github.com/ivaneser/midirouter.git
#   WIFI_SSID=... WIFI_PASS=...    join this Wi-Fi network (skipped when not given)
#   WIFI_COUNTRY=GB                Wi-Fi country code
#   AP=1                           also install the "midirouter" Wi-Fi hotspot and start it at boot
#   MCPI=1                         also install the mcpi MCP server (MCPI_REPO_URL, default its GitHub repository)
#   NO_REBOOT=1                    do not reboot at the end
# Example:
#   WIFI_SSID=home WIFI_PASS=secret AP=1 MCPI=1 sudo -E bash bootstrap.sh
# =============================================================================

set -uo pipefail

USER_NAME="${MIDIR_USER:-pi}"
TARGET_HOME=$(getent passwd "$USER_NAME" | cut -d: -f6)
[ -z "$TARGET_HOME" ] && { echo "[error] there is no user '$USER_NAME'"; exit 1; }
REPO_DIR="${MIDIR_REPO:-$TARGET_HOME/myprojects/midirouter}"
REPO_URL="${MIDIR_REPO_URL:-https://github.com/ivaneser/midirouter.git}"
MCPI_DIR="$(dirname "$REPO_DIR")/mcpi"
MCPI_REPO_URL="${MCPI_REPO_URL:-https://github.com/ivaneser/mcpi.git}"
WIFI_SSID="${WIFI_SSID:-}"
WIFI_PASS="${WIFI_PASS:-}"
WIFI_COUNTRY="${WIFI_COUNTRY:-GB}"

RED=$'\033[0;31m'; GRN=$'\033[0;32m'; YEL=$'\033[1;33m'; NC=$'\033[0m'
log()  { echo -e "${GRN}[midirouter]${NC} $*"; }
warn() { echo -e "${YEL}[warning]${NC} $*"; }
err()  { echo -e "${RED}[error]${NC} $*"; }
as_user() { sudo -u "$USER_NAME" -H "$@"; }

if [ "$(id -u)" -ne 0 ]; then err "run it with sudo: sudo bash bootstrap.sh"; exit 1; fi
log "Setup for user '${USER_NAME}' on $(hostname), repository ${REPO_DIR}"

# -----------------------------------------------------------------------------
# 1. Wi-Fi (only when WIFI_SSID is given; NetworkManager on current Raspberry Pi OS)
# -----------------------------------------------------------------------------
if [ -n "$WIFI_SSID" ]; then
    command -v raspi-config >/dev/null && raspi-config nonint do_wifi_country "$WIFI_COUNTRY" >/dev/null 2>&1 || true
    if command -v nmcli >/dev/null 2>&1; then
        nmcli radio wifi on >/dev/null 2>&1 || true
        if nmcli -t -f NAME connection show | grep -qx "$WIFI_SSID"; then
            nmcli connection modify "$WIFI_SSID" wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$WIFI_PASS" connection.autoconnect yes
        else
            nmcli connection add type wifi ifname wlan0 con-name "$WIFI_SSID" ssid "$WIFI_SSID" \
                wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$WIFI_PASS" connection.autoconnect yes >/dev/null
        fi
        log "Wi-Fi '${WIFI_SSID}' saved in NetworkManager (connects automatically)"
    elif [ -d /etc/wpa_supplicant ]; then
        cat > /etc/wpa_supplicant/wpa_supplicant.conf <<EOF
ctrl_interface=/run/wpa_supplicant
update_config=1
country=${WIFI_COUNTRY}

network={
    ssid="${WIFI_SSID}"
    psk="${WIFI_PASS}"
    key_mgmt=WPA-PSK
}
EOF
        log "Wi-Fi '${WIFI_SSID}' written to /etc/wpa_supplicant/wpa_supplicant.conf"
    else
        warn "no NetworkManager and no wpa_supplicant: set up Wi-Fi by hand"
    fi
else
    log "Wi-Fi: left as it is (give WIFI_SSID and WIFI_PASS to set a network)"
fi

# -----------------------------------------------------------------------------
# 2. System packages
#    nodejs/npm             the router (Node 20 or newer)
#    build-essential, libasound2-dev   to build the native MIDI module (@julusian/midi)
#    alsa-utils             aconnect (MIDI ports), arecord/aplay (sound in and out, metronome)
#    libasound2-plugins     the speex resampler: plughw converts a sound card's own rate
#                           (the SEQTRAK records at 44.1 kHz) to the router's 48 kHz cleanly
#    python3                the audio metronome (metronome.py, standard library only)
#    libcap2-bin            getcap/setcap
#    bluez rfkill           Bluetooth MIDI instruments
# -----------------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends \
    nodejs npm build-essential python3 \
    alsa-utils libasound2-dev libasound2-plugins \
    git ca-certificates curl sudo libcap2-bin bluez rfkill \
    || { err "apt-get install failed"; exit 1; }

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 20 ]; then
    err "Node.js $(node --version 2>/dev/null) is too old: the router needs 20 or newer"; exit 1
fi
log "node $(node --version), npm $(npm --version)"

# -----------------------------------------------------------------------------
# 3. Access to the sound and MIDI devices
# -----------------------------------------------------------------------------
for grp in audio plugdev; do
    id -nG "$USER_NAME" | grep -qw "$grp" || usermod -aG "$grp" "$USER_NAME"
done
log "user '$USER_NAME' is in the groups audio and plugdev"

# -----------------------------------------------------------------------------
# 4. ALSA
#    UMP mode hides the ordinary MIDI ports from aconnect: off (takes effect after the reboot).
#    Sample-rate conversion through plughw uses speex instead of the default linear one.
# -----------------------------------------------------------------------------
echo "options snd-seq enable_ump=0" > /etc/modprobe.d/snd-seq-ump.conf
ASOUNDRC="$TARGET_HOME/.asoundrc"
if ! grep -q 'rate_converter' "$ASOUNDRC" 2>/dev/null; then
    {
        echo '# midirouter: quality sample-rate conversion (plughw), e.g. the SEQTRAK at 44.1 kHz to the router'"'"'s 48 kHz'
        echo 'defaults.pcm.rate_converter "speexrate_medium"'
    } >> "$ASOUNDRC"
    chown "$USER_NAME:" "$ASOUNDRC"
fi
log "ALSA: UMP off, speex resampling in $ASOUNDRC"

# -----------------------------------------------------------------------------
# 5. The repository and its npm modules
# -----------------------------------------------------------------------------
if [ ! -d "$REPO_DIR/.git" ]; then
    as_user mkdir -p "$(dirname "$REPO_DIR")"
    as_user git clone "$REPO_URL" "$REPO_DIR" || { err "git clone $REPO_URL failed"; exit 1; }
else
    as_user git -C "$REPO_DIR" pull --rebase --autostash || warn "git pull failed: carrying on with the copy there"
fi
cd "$REPO_DIR" || { err "cannot cd to $REPO_DIR"; exit 1; }
as_user npm install --omit=dev --no-audit --no-fund || { err "npm install failed"; exit 1; }
log "npm modules installed"

# -----------------------------------------------------------------------------
# 6. Power off from the web page, and the service that starts the router at boot
#    (the unit lets node open port 80 for the listen page itself: CAP_NET_BIND_SERVICE)
# -----------------------------------------------------------------------------
bash "${REPO_DIR}/setup-shutdown-permissions.sh" "$USER_NAME" || { err "cannot install the power-off permission"; exit 1; }
cp -f "${REPO_DIR}/midirouter.service" /etc/systemd/system/midirouter.service
# The router's worker runs the audio metronome itself: the old standalone unit must not compete for the sound card.
systemctl disable --now metronome.service 2>/dev/null || true
rm -f /etc/systemd/system/metronome.service
sed -i "s|^User=.*|User=${USER_NAME}|; s|^WorkingDirectory=.*|WorkingDirectory=${REPO_DIR}|" /etc/systemd/system/midirouter.service
systemctl daemon-reload
systemctl enable midirouter.service
systemctl restart midirouter.service
log "midirouter.service enabled and started"

# Bluetooth MIDI instruments (the page's Devices section): Raspberry Pi OS keeps Bluetooth switched off at first.
# The choice is kept over a restart.
if command -v rfkill >/dev/null; then rfkill unblock bluetooth || warn "Bluetooth could not be switched on"; fi

# The DAC board and the small screen on the GPIO header: their drivers, whether or not they are fitted now.
bash "${REPO_DIR}/setup-hats.sh" "$USER_NAME" || warn "the DAC and the screen could not be set up (setup-hats.sh)"

# -----------------------------------------------------------------------------
# 7. Optional: the "midirouter" Wi-Fi hotspot (phones and tablets reach the page without a network)
# -----------------------------------------------------------------------------
if [ "${AP:-0}" = "1" ]; then
    AP_AUTOSTART=1 bash "${REPO_DIR}/wifi-ap/install.sh" || warn "the hotspot could not be installed"
fi

# -----------------------------------------------------------------------------
# 8. Optional: mcpi, the MCP server for LLM agents (Python), next to the router
#    ffmpeg converts its recordings; python3-venv holds its modules.
# -----------------------------------------------------------------------------
if [ "${MCPI:-0}" = "1" ]; then
    apt-get install -y --no-install-recommends python3-venv python3-pip ffmpeg || warn "packages for mcpi failed"
    if [ ! -d "$MCPI_DIR/.git" ]; then
        as_user git clone "$MCPI_REPO_URL" "$MCPI_DIR" || warn "git clone $MCPI_REPO_URL failed (a private repository needs an SSH key or a token)"
    else
        as_user git -C "$MCPI_DIR" pull --rebase --autostash || warn "git pull of mcpi failed"
    fi
    # Its Python modules belong to the user (its own setup-all.sh under sudo would make them root's).
    if [ -x "$MCPI_DIR/restore-venv.sh" ] && as_user bash "$MCPI_DIR/restore-venv.sh"; then
        [ -f "$MCPI_DIR/logs/logrotate.conf" ] && cp "$MCPI_DIR/logs/logrotate.conf" /etc/logrotate.d/mcpi
        bash "$MCPI_DIR/install-system-service.sh" && log "mcpi.service enabled and started (port 8000)" \
            || warn "the mcpi service could not be installed: see $MCPI_DIR/README.md"
    elif [ -d "$MCPI_DIR" ]; then
        warn "mcpi setup failed: see $MCPI_DIR/README.md"
    fi
fi

# -----------------------------------------------------------------------------
# 9. Check, then reboot (so that ALSA starts with UMP off)
# -----------------------------------------------------------------------------
sleep 3
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
if systemctl is-active --quiet midirouter; then
    log "The router runs: http://${IP:-<pi-ip>}:3000"
    log "Listen page (live sound for many devices): http://${IP:-<pi-ip>}/"
else
    warn "the service is not running: sudo journalctl -u midirouter.service -n 50"
fi
log "Check everything after the reboot with: bash ${REPO_DIR}/verify.sh"

if [ "${NO_REBOOT:-0}" = "1" ]; then
    warn "Not rebooting (NO_REBOOT=1): reboot before use, so that the MIDI ports are right."
else
    warn "Rebooting now so that ALSA loads with enable_ump=0."
    reboot
fi

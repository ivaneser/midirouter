#!/usr/bin/env bash
# =============================================================================
# midirouter — full setup of a fresh Raspberry Pi (Raspberry Pi OS / Debian 12-13, 64-bit)
# -----------------------------------------------------------------------------
# Installs everything the router needs and starts it at boot:
#   system packages (Node.js 20 or newer, ALSA, the speex resampler, build tools, Python for the metronome),
#   ALSA settings (UMP off, quality sample-rate conversion), the repository and its npm modules,
#   the web power-off permission, the systemd service; optionally the Wi-Fi hotspot
#   and the mcpi MCP server. Run it once over SSH:
#       sudo bash bootstrap.sh
# It can be re-run safely. At the end it reboots the Pi (the ALSA UMP setting needs it), unless mcpi was asked
# for and could not be installed: then it says how to continue.
#
# Settings (environment variables, all optional):
#   MIDIR_USER=...                 user the server runs as (default: the user who called sudo, else pi; not root)
#   MIDIR_REPO=~/myprojects/midirouter   where the repository goes
#   MIDIR_REPO_URL=https://github.com/ivaneser/midirouter.git
#   WIFI_SSID=... WIFI_PASS=...    join this Wi-Fi network (skipped when not given)
#   WIFI_COUNTRY=GB                Wi-Fi country code
#   AP=1                           also install the "midirouter" Wi-Fi hotspot and start it at boot
#   MCPI=1                         also install the mcpi MCP server; the router starts it when its tools are used
#   MCPI_REPO_URL=https://github.com/ivaneser/mcpi.git   where mcpi comes from. That repository is private: without
#                                  access the script makes a read-only deploy key and shows where to add it
#   MCPI_SERVICE=1                 with MCPI=1: run mcpi all the time as its own service (port 8000)
#   NO_REBOOT=1                    do not reboot at the end
# Example:
#   WIFI_SSID=home WIFI_PASS=secret AP=1 MCPI=1 sudo -E bash bootstrap.sh
# =============================================================================

set -uo pipefail

RED=$'\033[0;31m'; GRN=$'\033[0;32m'; YEL=$'\033[1;33m'; NC=$'\033[0m'
log()  { echo -e "${GRN}[midirouter]${NC} $*"; }
warn() { echo -e "${YEL}[warning]${NC} $*"; }
err()  { echo -e "${RED}[error]${NC} $*"; }
as_user() { sudo -u "$USER_NAME" -H "$@"; }

if [ "$(id -u)" -ne 0 ]; then err "run it with sudo: sudo bash bootstrap.sh"; exit 1; fi

# The user: MIDIR_USER, else whoever called sudo, else pi.
USER_NAME="${MIDIR_USER:-}"
if [ -z "$USER_NAME" ] && [ "${SUDO_USER:-root}" != "root" ]; then USER_NAME="$SUDO_USER"; fi
USER_NAME="${USER_NAME:-pi}"
USER_ID=$(id -u "$USER_NAME" 2>/dev/null) || { err "there is no user '$USER_NAME': give an existing one with MIDIR_USER=name"; exit 1; }
[ "$USER_ID" -eq 0 ] && { err "the router must not run as root: give an ordinary user with MIDIR_USER=name"; exit 1; }
TARGET_HOME=$(getent passwd "$USER_NAME" | cut -d: -f6)
[ -d "$TARGET_HOME" ] || { err "the user '$USER_NAME' has no home folder"; exit 1; }

# The system: 64-bit, Debian 12 or newer. Checked before anything is changed.
ARCH=$(dpkg --print-architecture 2>/dev/null)
case "$ARCH" in
    arm64) ;;
    amd64) warn "this is a PC (amd64), not a Raspberry Pi: carrying on, but only the Pi is supported" ;;
    *) err "this system is '${ARCH:-unknown}', the router needs a 64-bit one (arm64): flash Raspberry Pi OS Lite (64-bit)"; exit 1 ;;
esac
OS_ID=$(. /etc/os-release 2>/dev/null; echo "${ID:-}")
OS_VERSION=$(. /etc/os-release 2>/dev/null; echo "${VERSION_ID:-}")
if [ "$OS_ID" != "debian" ]; then
    warn "this is '${OS_ID:-unknown}', not Raspberry Pi OS or Debian: carrying on, untested"
elif [[ "$OS_VERSION" =~ ^[0-9]+ ]] && [ "${BASH_REMATCH[0]}" -lt 12 ]; then
    err "Debian $OS_VERSION is too old, 12 or newer is needed: flash the current Raspberry Pi OS Lite (64-bit)"; exit 1
fi

REPO_DIR="${MIDIR_REPO:-$TARGET_HOME/myprojects/midirouter}"
case "$REPO_DIR" in /*) ;; *) REPO_DIR="$PWD/$REPO_DIR"; MIDIR_REPO="$REPO_DIR" ;; esac
REPO_URL="${MIDIR_REPO_URL:-https://github.com/ivaneser/midirouter.git}"
MCPI_DIR="$(dirname "$REPO_DIR")/mcpi"
MCPI_REPO_URL="${MCPI_REPO_URL:-https://github.com/ivaneser/mcpi.git}"
WIFI_SSID="${WIFI_SSID:-}"
WIFI_PASS="${WIFI_PASS:-}"
WIFI_COUNTRY="${WIFI_COUNTRY:-GB}"

cd /    # git run as the user fails in a folder that user cannot read, such as /root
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
#    nodejs/npm             the router (Node 20 or newer), see install_node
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
    build-essential python3 \
    alsa-utils libasound2-dev libasound2-plugins \
    git ca-certificates curl sudo libcap2-bin bluez rfkill \
    || { err "apt-get install failed"; exit 1; }

# The service runs /usr/bin/node: that one counts, not another node on the PATH.
node_major() { /usr/bin/node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

# Debian 13 has Node 20. Debian 12 has 18, too old: there Node 22 comes from the NodeSource repository.
install_node() {
    if [ "$(node_major)" -ge 20 ] && [ -x /usr/bin/npm ]; then return 0; fi
    local candidate major
    candidate=$(LC_ALL=C apt-cache policy nodejs | awk '/Candidate:/ {print $2}')
    major="${candidate%%.*}"
    [[ "$major" =~ ^[0-9]+$ ]] || major=0
    if [ "$major" -ge 20 ] && [[ "$candidate" != *nodesource* ]]; then
        apt-get install -y --no-install-recommends nodejs npm
        return
    fi
    if [ "$major" -lt 20 ]; then
        log "the system's Node.js is too old (${candidate:-none}): adding the NodeSource repository (Node 22)"
        install -d -m 0755 /etc/apt/keyrings
        curl -fsSL --retry 3 https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /etc/apt/keyrings/nodesource.asc \
            || { err "the key of the NodeSource repository could not be downloaded"; return 1; }
        cat > /etc/apt/sources.list.d/nodesource.sources <<EOF
Types: deb
URIs: https://deb.nodesource.com/node_22.x
Suites: nodistro
Components: main
Architectures: ${ARCH}
Signed-By: /etc/apt/keyrings/nodesource.asc
EOF
        chmod 0644 /etc/apt/keyrings/nodesource.asc /etc/apt/sources.list.d/nodesource.sources
        apt-get update -y
    fi
    # Debian's libnode-dev (it comes with Debian's npm) has files that are also in the NodeSource package.
    if dpkg -s libnode-dev >/dev/null 2>&1; then apt-get remove -y libnode-dev || return 1; fi
    apt-get install -y --no-install-recommends nodejs    # npm is in it
}
install_node || { err "Node.js could not be installed"; exit 1; }

if [ "$(node_major)" -lt 20 ]; then
    err "/usr/bin/node $(/usr/bin/node --version 2>/dev/null) is too old or missing: the router needs 20 or newer"; exit 1
fi
[ -x /usr/bin/npm ] || { err "/usr/bin/npm is missing"; exit 1; }
SYSTEM_PATH=/usr/bin:/usr/sbin:/bin:/sbin    # npm must use the same node as the service
log "node $(/usr/bin/node --version), npm $(PATH="$SYSTEM_PATH" /usr/bin/npm --version)"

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
as_user env PATH="$SYSTEM_PATH" /usr/bin/npm install --omit=dev --no-audit --no-fund || { err "npm install failed"; exit 1; }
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

# -----------------------------------------------------------------------------
# 7. Optional: mcpi, the MCP server for LLM agents (Python), next to the router
#    Before the router starts: it looks for mcpi only then, and starts it by itself when its tools are used.
#    ffmpeg converts its recordings; python3-venv holds its modules.
#    Whatever fails here, the router's setup goes on; MCPI_PROBLEM is told again at the end.
# -----------------------------------------------------------------------------
MCPI_PROBLEM=""
MCPI_KEY="$TARGET_HOME/.ssh/mcpi_deploy"
MCPI_KEY_NEEDED=0

# Without access GitHub would ask for a password: never wait for one.
git_mcpi() { as_user env GIT_TERMINAL_PROMPT=0 git "$@"; }

# The clone keeps the ssh command, so later pulls use the same key.
clone_mcpi_with_key() {
    git_mcpi clone -c core.sshCommand="ssh -i '$MCPI_KEY' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new" \
        git@github.com:ivaneser/mcpi.git "$MCPI_DIR"
}

make_mcpi_key() {
    if ! as_user test -f "$MCPI_KEY"; then
        as_user mkdir -p -m 700 "$TARGET_HOME/.ssh" || return 1
        as_user ssh-keygen -q -t ed25519 -N '' -C "mcpi-deploy@$(hostname)" -f "$MCPI_KEY" || return 1
    fi
    as_user test -f "$MCPI_KEY.pub"
}

show_mcpi_key() {
    echo
    echo "  mcpi is a private repository. Give this Pi read access to it:"
    echo "    1. open https://github.com/ivaneser/mcpi/settings/keys and choose 'Add deploy key'"
    echo "    2. paste this line as the key, and leave 'Allow write access' off:"
    echo
    as_user cat "$MCPI_KEY.pub"
    echo
}

clone_mcpi() {
    # Host keys and passphrases of an SSH address must not be asked for either.
    git_mcpi -c core.sshCommand="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new" clone "$MCPI_REPO_URL" "$MCPI_DIR" && return 0
    case "$MCPI_REPO_URL" in
        https://github.com/ivaneser/mcpi|https://github.com/ivaneser/mcpi.git) ;;
        *) return 1 ;;
    esac
    log "no access to mcpi that way: trying this Pi's deploy key"
    if as_user test -f "$MCPI_KEY"; then clone_mcpi_with_key && return 0; fi
    make_mcpi_key || { warn "the deploy key $MCPI_KEY could not be made"; return 1; }
    MCPI_KEY_NEEDED=1
    if ! (: < /dev/tty) 2>/dev/null; then return 1; fi    # nobody to ask: the key is shown at the end
    show_mcpi_key
    local try answer
    for try in 1 2 3; do
        echo "  Press Enter when the key is added, or type s and Enter to go on without mcpi (attempt $try of 3): "
        # After 15 minutes without an answer the router's setup goes on.
        read -r -t 900 answer < /dev/tty || return 1
        case "$answer" in [sS]*) return 1 ;; esac
        clone_mcpi_with_key && { MCPI_KEY_NEEDED=0; return 0; }
        warn "GitHub does not accept the key yet"
    done
    return 1
}

install_mcpi() {
    apt-get install -y --no-install-recommends python3-venv ffmpeg openssh-client || warn "packages for mcpi failed"
    if [ -d "$MCPI_DIR/.git" ]; then
        git_mcpi -C "$MCPI_DIR" pull --rebase --autostash || warn "git pull of mcpi failed: carrying on with the copy there"
    elif [ -f "$MCPI_DIR/main.py" ]; then
        log "mcpi: using the copy in $MCPI_DIR (not a git clone, so not updated)"
    elif ! clone_mcpi; then
        MCPI_PROBLEM="its repository could not be cloned"; return 1
    fi
    # Its Python modules belong to the user, so this must not run as root.
    if ! as_user bash "$MCPI_DIR/restore-venv.sh"; then
        MCPI_PROBLEM="its Python modules could not be installed ($MCPI_DIR/restore-venv.sh, see above)"; return 1
    fi
    mkdir -p /etc/logrotate.d
    cat > /etc/logrotate.d/mcpi <<EOF
"${MCPI_DIR}/logs/mcpi.log" {
    su ${USER_NAME} $(id -gn "$USER_NAME")
    weekly
    rotate 4
    compress
    missingok
    notifempty
    copytruncate
}
EOF
    chmod 0644 /etc/logrotate.d/mcpi
}

if [ "${MCPI:-0}" = "1" ]; then
    if [ "${MCPI_SERVICE:-0}" != "1" ] && systemctl is-enabled --quiet mcpi.service 2>/dev/null; then
        systemctl disable --now mcpi.service
        log "mcpi.service disabled and stopped: the router starts mcpi when it is needed (MCPI_SERVICE=1 keeps the service)"
    fi
    if install_mcpi; then log "mcpi installed in $MCPI_DIR"; else warn "mcpi: $MCPI_PROBLEM. The router's setup goes on."; fi
fi

# -----------------------------------------------------------------------------
# 8. Start the router
# -----------------------------------------------------------------------------
systemctl restart midirouter.service
log "midirouter.service enabled and started"

# The always-on mcpi service, only when asked for. It needs the router, so it comes after it.
if [ "${MCPI:-0}" = "1" ] && [ "${MCPI_SERVICE:-0}" = "1" ] && [ -z "$MCPI_PROBLEM" ]; then
    if MCPI_USER="$USER_NAME" bash "$MCPI_DIR/install-system-service.sh"; then
        log "mcpi.service enabled and started (port 8000)"
    else
        MCPI_PROBLEM="its service could not be installed (install-system-service.sh, see above)"
        warn "mcpi: $MCPI_PROBLEM"
    fi
fi

# Bluetooth MIDI instruments (the page's Devices section): Raspberry Pi OS keeps Bluetooth switched off at first.
# The choice is kept over a restart.
if command -v rfkill >/dev/null; then rfkill unblock bluetooth || warn "Bluetooth could not be switched on"; fi

# The DAC board and the small screen on the GPIO header: their drivers, whether or not they are fitted now.
bash "${REPO_DIR}/setup-hats.sh" "$USER_NAME" || warn "the DAC and the screen could not be set up (setup-hats.sh)"

# -----------------------------------------------------------------------------
# 9. Optional: the "midirouter" Wi-Fi hotspot (phones and tablets reach the page without a network)
# -----------------------------------------------------------------------------
if [ "${AP:-0}" = "1" ]; then
    AP_AUTOSTART=1 bash "${REPO_DIR}/wifi-ap/install.sh" || warn "the hotspot could not be installed"
fi

# -----------------------------------------------------------------------------
# 10. Check, then reboot (so that ALSA starts with UMP off)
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

if [ -n "$MCPI_PROBLEM" ]; then
    # The settings of this run that the next one needs too.
    AGAIN="sudo MCPI=1"
    for name in MCPI_SERVICE MIDIR_USER MIDIR_REPO; do
        [ -n "${!name:-}" ] && AGAIN+=" $name=$(printf '%q' "${!name}")"
    done
    warn "mcpi is NOT ready: $MCPI_PROBLEM"
    [ "$MCPI_KEY_NEEDED" = "1" ] && show_mcpi_key
    warn "The router works without it. To continue with mcpi: $AGAIN bash $(printf '%q' "$REPO_DIR/bootstrap.sh")"
    warn "Not rebooting, so that this message stays: reboot before use (sudo reboot), so that the MIDI ports are right."
elif [ "${NO_REBOOT:-0}" = "1" ]; then
    warn "Not rebooting (NO_REBOOT=1): reboot before use, so that the MIDI ports are right."
else
    warn "Rebooting now so that ALSA loads with enable_ump=0."
    reboot
fi

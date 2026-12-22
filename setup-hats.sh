#!/usr/bin/env bash
# =============================================================================
# The boards on the Pi's GPIO header: a PCM5122 HiFi DAC (RCA and line out) and the 1.3" TFT screen.
#   sudo bash setup-hats.sh        then reboot
# Turns on their drivers in config.txt and installs what screen.py needs. It may be run without the
# boards: the router looks for them at every start and uses them when they are there.
# Safe to run again. bootstrap.sh runs it too.
# =============================================================================
set -euo pipefail

USER_NAME="${1:-${MIDIR_USER:-${SUDO_USER:-pi}}}"
CONFIG="${MIDIR_BOOT_CONFIG:-}"
if [ -z "$CONFIG" ]; then
    CONFIG=/boot/firmware/config.txt
    [ -f "$CONFIG" ] || CONFIG=/boot/config.txt
fi
[ -f "$CONFIG" ] || { echo "[hats] no config.txt: not a Raspberry Pi?"; exit 1; }
[ -w "$CONFIG" ] || { echo "[hats] run it with sudo: sudo bash setup-hats.sh"; exit 1; }

# Only what is not there yet, in a block of its own that applies to every model.
LINES=()
grep -qE '^\s*dtparam=(.*,)?spi=on' "$CONFIG" || LINES+=("dtparam=spi=on")
grep -qE '^\s*dtoverlay=(hifiberry|iqaudio|allo)-' "$CONFIG" || LINES+=("dtoverlay=hifiberry-dacplus")
if [ "${#LINES[@]}" -eq 0 ]; then
    echo "[hats] $CONFIG already has the DAC and the screen"
else
    cp -p "$CONFIG" "$CONFIG.before-midirouter-hats"
    { printf '\n[all]\n# midirouter: HiFi DAC (PCM5122) and 1.3" TFT screen\n'; printf '%s\n' "${LINES[@]}"; } >> "$CONFIG"
    echo "[hats] added to $CONFIG: ${LINES[*]} (the old file: $CONFIG.before-midirouter-hats)"
fi

if [ "${MIDIR_CONFIG_ONLY:-0}" != "1" ]; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        python3-pil python3-spidev python3-lgpio fonts-dejavu-core \
        || echo "[hats] the screen's packages could not be installed (no internet?): run this again with a connection"
    for grp in spi gpio; do
        getent group "$grp" >/dev/null && usermod -aG "$grp" "$USER_NAME"
    done
fi
echo "[hats] done; after a change, reboot for it to take effect: sudo reboot"

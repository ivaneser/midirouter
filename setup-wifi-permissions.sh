#!/usr/bin/env bash
# Run as root (sudo ./setup-wifi-permissions.sh [user]); lets the web page set the Pi's home Wi-Fi.
# The user gets exactly these commands of a copy that only root can change. Run it again after an update of home-wifi.sh.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "[wifi-setup] Run this script as root." >&2
    exit 1
fi

SERVICE_USER="${1:-${SUDO_USER:-}}"
if [[ ! "$SERVICE_USER" =~ ^[a-zA-Z_][a-zA-Z0-9_-]*\$?$ ]] || ! getent passwd "$SERVICE_USER" >/dev/null; then
    echo "[wifi-setup] Expected an existing service username." >&2
    exit 1
fi

SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/wifi-ap"
LIB=/usr/local/lib/midirouter
install -d -o root -g root -m 0755 "$LIB"
install -o root -g root -m 0644 "$SOURCE/home-lib.sh" "$LIB/home-lib.sh"

RULE_FILE=$(mktemp)
trap 'rm -f -- "$RULE_FILE"' EXIT
COMMANDS=""
for action in set keep off ap-off ap-on retry name; do COMMANDS="${COMMANDS:+$COMMANDS, }$LIB/home-wifi.sh $action"; done
printf '%s ALL=(root) NOPASSWD: %s\n' "$SERVICE_USER" "$COMMANDS" > "$RULE_FILE"
visudo -cf "$RULE_FILE"
install -d -o root -g root -m 0755 /etc/sudoers.d
install -o root -g root -m 0440 "$RULE_FILE" /etc/sudoers.d/midirouter-wifi
install -o root -g root -m 0755 "$SOURCE/home-wifi.sh" "$LIB/home-wifi.sh"   # last: the page takes it as the sign that all is set
echo "[wifi-setup] The page's MCP section can set the home Wi-Fi and the Pi's own now (user ${SERVICE_USER})."

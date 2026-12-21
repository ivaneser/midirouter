#!/usr/bin/env bash
# The setup of a Raspberry Pi is bootstrap.sh (systemd service, user pi, every package the router needs).
# This name is kept for old instructions: it runs bootstrap.sh with the same settings.
#   sudo bash install.sh        (see bootstrap.sh for AP=1, MCPI=1, WIFI_SSID, NO_REBOOT ...)
exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/bootstrap.sh" "$@"

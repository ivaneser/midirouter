#!/usr/bin/env bash
#
# home-wifi.sh — Let the Pi join your home Wi-Fi while its own access point stays on
#
#   sudo ./home-wifi.sh set      asks for the network's name and password, then tries it for 5 minutes
#   sudo ./home-wifi.sh keep     it works: keep it (without this the Pi goes back by itself)
#   sudo ./home-wifi.sh off      forget the home network: only the access point, as before
#   sudo ./home-wifi.sh ap-off   only the home network, without the access point; tried for 5 minutes as well
#   sudo ./home-wifi.sh ap-on    both again
#   sudo ./home-wifi.sh retry    look for the home network again now
#   sudo ./home-wifi.sh name     asks for the name of the access point itself (empty: midirouter); its password stays
#   sudo ./home-wifi.sh status   what is on now
#
# The home network needs WPA2 (or WPA2/WPA3 mixed) and, next to the access point, 5 GHz on channel 36, 40, 44 or 48.
# Without the access point any channel does. It still starts by itself when the home network is not there.

set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "${SCRIPT_DIR}/home-lib.sh"
TRIAL_SECONDS=300
TRIAL=midirouter-home-trial
SERVICE=midirouter-ap.service

[ "$EUID" -eq 0 ] || { echo "Run it with sudo." >&2; exit 1; }

# In the background: the restart takes the connection of a terminal over the access point with it.
restart_later() { rm -f "${HOME_STATE}"; systemd-run --quiet --collect --on-active=2 systemctl restart "${SERVICE}"; }
start_trial() {
    end_trial
    rm -f "${HOME_STATE}"   # what was found before
    systemd-run --quiet --collect --unit="${TRIAL}" --on-active="${TRIAL_SECONDS}" "${SCRIPT_DIR}/home-wifi.sh" end-trial
    restart_later
}
end_trial() { systemctl stop "${TRIAL}.timer" 2>/dev/null || true; }

case "${1:-}" in
    set)
        read -r -p "Name of the home Wi-Fi: " ssid
        read -r -s -p "Password: " password; echo
        read -r -p "Keep the access point on as well? (Y/n): " ap || true
        [ -n "${ssid}" ] || { echo "No name given." >&2; exit 1; }
        if [ "${#password}" -lt 8 ] || [ "${#password}" -gt 63 ]; then echo "The password must have 8 to 63 characters." >&2; exit 1; fi
        # The key made from the password is kept, not the password; the name in hex, so that any character is fine.
        psk="$(printf '%s\n' "${password}" | wpa_passphrase "${ssid}" | sed -n 's/^[[:space:]]*psk=\([0-9a-f]\{64\}\)$/\1/p')"
        [ -n "${psk}" ] || { echo "This name or password cannot be used." >&2; exit 1; }
        hex="$(printf '%s' "${ssid}" | od -An -v -tx1 | tr -d ' \n')"
        ( umask 077
          printf 'network={\n    ssid=%s\n    scan_ssid=1\n    key_mgmt=WPA-PSK WPA-PSK-SHA256\n    ieee80211w=1\n    psk=%s\n}\n' "${hex}" "${psk}" > "${HOME_TRIAL_CONF}"
          [[ ! "${ap}" =~ ^[Nn] ]] || echo '#ap=off' >> "${HOME_TRIAL_CONF}" )
        start_trial
        echo "Trying it: the Wi-Fi restarts now and is back in about half a minute."
        echo "When both work, keep it within 5 minutes:   sudo ${SCRIPT_DIR}/home-wifi.sh keep"
        echo "Otherwise, or when the Pi is switched off, it goes back to how it was."
        ;;
    ap-off)
        conf="${HOME_CONF}"; [ -f "${HOME_TRIAL_CONF}" ] && conf="${HOME_TRIAL_CONF}"
        [ -f "${conf}" ] || { echo "Set a home Wi-Fi first." >&2; exit 1; }
        ( umask 077; { grep -vx '#ap=off' "${conf}"; echo '#ap=off'; } > "${HOME_TRIAL_CONF}.new" )
        mv "${HOME_TRIAL_CONF}.new" "${HOME_TRIAL_CONF}"
        start_trial
        echo "Trying it without the access point. When the Pi is reached over the home network, keep it within 5 minutes:"
        echo "    sudo ${SCRIPT_DIR}/home-wifi.sh keep"
        ;;
    ap-on)
        for conf in "${HOME_CONF}" "${HOME_TRIAL_CONF}"; do
            [ -f "${conf}" ] || continue
            ( umask 077; grep -vx '#ap=off' "${conf}" > "${conf}.new" )
            mv "${conf}.new" "${conf}"
        done
        restart_later
        echo "The access point comes back in about half a minute."
        ;;
    retry)
        restart_later
        echo "Looking for the home Wi-Fi again."
        ;;
    name)
        read -r -p "Name of the access point (empty: midirouter): " name || true
        hex="$(printf '%s' "${name}" | od -An -v -tx1 | tr -d ' \n')"
        [ "${#hex}" -le 64 ] || { echo "The name must have at most 32 characters (fewer when they are not Latin)." >&2; exit 1; }
        if [ -n "${hex}" ] && [ "${name}" != midirouter ]; then
            mkdir -p "$(dirname "${AP_NAME_CONF}")"
            printf '%s\n' "${hex}" > "${AP_NAME_CONF}.new"
            chmod 644 "${AP_NAME_CONF}.new"   # the page shows it
            mv "${AP_NAME_CONF}.new" "${AP_NAME_CONF}"
        else
            rm -f "${AP_NAME_CONF}"
        fi
        if grep -qx 'state=joined' "${HOME_STATE}" 2>/dev/null && grep -qx 'ap=off' "${HOME_STATE}"; then
            echo "The access point is off; it has this name when it starts again."
        else
            restart_later
            echo "The access point restarts with this name in about half a minute; the password is the same."
        fi
        ;;
    keep)
        [ -f "${HOME_TRIAL_CONF}" ] || { echo "Nothing is on trial (its time may be over). Start again with: set" >&2; exit 1; }
        end_trial
        mkdir -p "$(dirname "${HOME_CONF}")"
        ( umask 077; cat "${HOME_TRIAL_CONF}" > "${HOME_CONF}.new" )
        mv "${HOME_CONF}.new" "${HOME_CONF}"
        rm -f "${HOME_TRIAL_CONF}"
        echo "Kept: the Pi joins the home Wi-Fi at every start when it is around."
        ;;
    off)
        end_trial
        rm -f "${HOME_CONF}" "${HOME_TRIAL_CONF}"
        restart_later
        echo "Only the access point from now on; it restarts."
        ;;
    end-trial)   # run by the timer of "set"
        rm -f "${HOME_TRIAL_CONF}"
        # When it did not work out the access point is alone already: no need to interrupt it.
        if [ -f "${HOME_CONF}" ] || ! grep -qx 'state=failed' "${HOME_STATE}" 2>/dev/null; then restart_later; else rm -f "${HOME_STATE}"; fi
        ;;
    status)
        if [ -f "${HOME_TRIAL_CONF}" ]; then echo "Home Wi-Fi: on trial, goes back by itself unless kept"
        elif [ -f "${HOME_CONF}" ]; then echo "Home Wi-Fi: set"
        else echo "Home Wi-Fi: not set"; fi
        ip -4 -br addr show dev "${HOME_INTERFACE}" 2>/dev/null || true
        ip -4 -br addr show dev "${HOME_AP_INTERFACE}" 2>/dev/null || true
        journalctl -u "${SERVICE}" -b --no-pager -o cat 2>/dev/null | grep '^\[HOME\]' | tail -4 || true
        ;;
    *) sed -n '3,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac

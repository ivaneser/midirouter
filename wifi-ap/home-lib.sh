# home-lib.sh — the Pi as a client of the home Wi-Fi while it runs the access point. Sourced by start-ap.sh and stop-ap.sh.
#
# The Wi-Fi chip can do both only on one channel. So the home network is joined first (wlan0), then the access point
# starts next to it on the same channel (uap0). Only 5 GHz channels without a radar check are used: the chip cannot
# run an access point on the others, and 2.4 GHz is Bluetooth's.
#
# With "#ap=off" in the configuration the Pi is on the home network only, on any channel. The access point is then the
# way back: it starts when the home network is not found, or is gone for HOME_LOST_SECONDS.

HOME_CONF="${HOME_CONF:-/etc/midirouter/home-wifi.conf}"   # written by home-wifi.sh; without it nothing here is used
HOME_TRIAL_CONF="${HOME_TRIAL_CONF:-/run/midirouter-home-trial.conf}"   # on trial: gone after a restart of the Pi
HOME_INTERFACE="${HOME_INTERFACE:-wlan0}"
HOME_AP_INTERFACE="${HOME_AP_INTERFACE:-uap0}"
RUN_DIR="${RUN_DIR:-/run}"
HOME_CTRL="${RUN_DIR}/midirouter-wpa"
HOME_STATE="${RUN_DIR}/midirouter-home-state"             # for the web page: looking | joined | failed, and why
HOME_FREQS="5180 5200 5220 5240"                           # channels 36, 40, 44, 48
HOME_FIND_SECONDS="${HOME_FIND_SECONDS:-8}"                # not found by then: it is not around
HOME_JOIN_SECONDS="${HOME_JOIN_SECONDS:-20}"
HOME_FIND_ANY_SECONDS="${HOME_FIND_ANY_SECONDS:-15}"       # all channels take longer
HOME_LOST_SECONDS="${HOME_LOST_SECONDS:-120}"
AP_NAME_CONF="${AP_NAME_CONF:-/etc/midirouter/ap-name}"   # the access point's own name in hex, when it is not the usual one
HOME_AP=on

home_cli() { wpa_cli -p "${HOME_CTRL}" -i "${HOME_INTERFACE}" "$@" 2>/dev/null; }

# home_state <state> [message]: also keeps the name of the network, in hex as in the configuration (never the key).
home_state() {
    printf 'state=%s\nap=%s\nssid=%s\nchannel=%s\nmessage=%s\n' "$1" "${HOME_AP}" "${HOME_SSID:-}" "${HOME_CHANNEL:-}" "${2:-}" > "${HOME_STATE}.new"
    chmod 644 "${HOME_STATE}.new"
    mv "${HOME_STATE}.new" "${HOME_STATE}"
}

# Leaves the home network and removes the second interface. Harmless when there is nothing to leave.
leave_home() {
    dhcpcd -x "${HOME_INTERFACE}" >/dev/null 2>&1 || true
    if [ -f "${RUN_DIR}/midirouter-wpa.pid" ]; then
        kill "$(cat "${RUN_DIR}/midirouter-wpa.pid")" 2>/dev/null || true
        rm -f "${RUN_DIR}/midirouter-wpa.pid"
    fi
    rm -f "${RUN_DIR}/midirouter-wpa.conf"
    iw dev "${HOME_AP_INTERFACE}" del 2>/dev/null || true
    ip addr flush dev "${HOME_INTERFACE}" 2>/dev/null || true
}

# Joins the home network and makes the interface for the access point. Sets HOME_CHANNEL and HOME_AP (off: no access point).
# Returns 1, with everything put back, when there is no home network set, none around, or the two cannot go together.
join_home() {
    local country="$1" waited=0 state="" freq="" address="" conf="${HOME_CONF}" find="${HOME_FIND_SECONDS}" freqs="${HOME_FREQS}"
    HOME_AP=on
    [ -f "${HOME_TRIAL_CONF}" ] && conf="${HOME_TRIAL_CONF}"
    HOME_CHANNEL=""
    if [ ! -f "${conf}" ]; then rm -f "${HOME_STATE}"; return 1; fi
    HOME_SSID="$(sed -n 's/^ *ssid=//p' "${conf}")"
    if grep -qx '#ap=off' "${conf}"; then HOME_AP=off; find="${HOME_FIND_ANY_SECONDS}"; freqs=""; fi
    home_state looking
    echo "[HOME] Looking for the home Wi-Fi ($([ "${HOME_AP}" = off ] && echo "any channel" || echo "5 GHz, channels 36 to 48"))..."
    ip link set down "${HOME_INTERFACE}" 2>/dev/null || true
    iw dev "${HOME_INTERFACE}" set type managed 2>/dev/null || true
    ip link set up "${HOME_INTERFACE}" 2>/dev/null || true
    (
        umask 077
        printf 'ctrl_interface=%s\ncountry=%s\n' "${HOME_CTRL}" "${country}"
        [ -z "${freqs}" ] || printf 'freq_list=%s\n' "${freqs}"
        awk -v freqs="${freqs}" '/^ *freq_list=/ { next } { print } /^network=/ && freqs { print "    freq_list=" freqs }' "${conf}"
    ) > "${RUN_DIR}/midirouter-wpa.conf"
    chmod 600 "${RUN_DIR}/midirouter-wpa.conf"
    if ! wpa_supplicant -B -D nl80211 -i "${HOME_INTERFACE}" -c "${RUN_DIR}/midirouter-wpa.conf" \
            -P "${RUN_DIR}/midirouter-wpa.pid" >/dev/null; then
        echo "[HOME] WARNING: wpa_supplicant did not start" >&2
        home_state failed "wpa_supplicant did not start"
        leave_home; return 1
    fi

    while :; do
        state="$(home_cli status | sed -n 's/^wpa_state=//p')" || true
        [ "${state}" = "COMPLETED" ] && break
        case "${state}" in
            AUTHENTICATING|ASSOCIATING|ASSOCIATED|4WAY_HANDSHAKE|GROUP_HANDSHAKE) ;;
            *) if [ "${waited}" -ge "${find}" ]; then
                   echo "[HOME] Not joined: the home Wi-Fi is not around on these channels, or refused the password"
                   home_state failed "Not found$([ "${HOME_AP}" = off ] || echo " on 5 GHz channels 36 to 48"), or the password was refused"
                   leave_home; return 1
               fi ;;
        esac
        if [ "${waited}" -ge "${HOME_JOIN_SECONDS}" ]; then
            echo "[HOME] Not joined: the home Wi-Fi did not let the Pi in (wrong password?)"
            home_state failed "The network did not let the Pi in: wrong password?"
            leave_home; return 1
        fi
        sleep 1; waited=$((waited + 1))
    done

    freq="$(home_cli status | sed -n 's/^freq=//p')"
    if [ "${HOME_AP}" = off ]; then
        case "${freq}" in
            2484) HOME_CHANNEL=14 ;;
            24*) HOME_CHANNEL=$(((freq - 2407) / 5)) ;;
            5*) HOME_CHANNEL=$(((freq - 5000) / 5)) ;;
        esac
    else
    case " ${HOME_FREQS} " in
        *" ${freq} "*) HOME_CHANNEL=$(((freq - 5000) / 5)) ;;
        *) echo "[HOME] Not joined: unexpected frequency '${freq}'" >&2; home_state failed "The network is on a channel the access point cannot share"; leave_home; return 1 ;;
    esac
    # From now on only this channel: looking on others, or following the router to one, would interrupt the access point.
    home_cli set_network 0 freq_list "${freq}" >/dev/null || true
    home_cli set freq_list "${freq}" >/dev/null || true
    home_cli set_network 0 scan_freq "${freq}" >/dev/null || true
    fi
    iw dev "${HOME_INTERFACE}" set power_save off 2>/dev/null || true

    if ! dhcpcd -q -4 -t 15 "${HOME_INTERFACE}" >/dev/null 2>&1; then
        echo "[HOME] Not joined: the home router gave no address" >&2
        leave_home; HOME_CHANNEL=""; home_state failed "The home router gave the Pi no address"; return 1
    fi
    address="$(ip -4 -o addr show dev "${HOME_INTERFACE}" | awk '{print $4; exit}')"
    if [ "${HOME_AP}" = off ]; then
        echo "[HOME] Joined on channel ${HOME_CHANNEL}, address ${address%/*}; no access point"
        return 0
    fi
    case "${address}" in
        10.0.0.*) echo "[HOME] Not joined: the home network uses 10.0.0.x, as the access point does" >&2
            leave_home; HOME_CHANNEL=""; home_state failed "The home network uses 10.0.0.x addresses, as the Pi's own does"; return 1 ;;
    esac

    if ! iw dev "${HOME_INTERFACE}" interface add "${HOME_AP_INTERFACE}" type __ap; then
        echo "[HOME] Not joined: no second Wi-Fi interface for the access point" >&2
        leave_home; HOME_CHANNEL=""; home_state failed "The Wi-Fi chip gave no second interface for the access point"; return 1
    fi
    nmcli device set "${HOME_AP_INTERFACE}" managed no 2>/dev/null || true
    echo "[HOME] Joined on channel ${HOME_CHANNEL}, address ${address%/*}"
}

# Whether the access point runs and the home network is still there after it started.
home_and_ap_work() {
    local i
    for i in 1 2 3 4 5 6; do
        sleep "${HOME_CHECK_SECONDS:-1}"
        iw dev "${HOME_AP_INTERFACE}" info 2>/dev/null | grep -q "channel ${HOME_CHANNEL} " || continue
        [ "$(home_cli status | sed -n 's/^wpa_state=//p')" = "COMPLETED" ] && return 0
    done
    return 1
}

# Runs on while the Pi has only the home network: when that is gone for long, the service starts anew, and with it the
# access point if the home network is still not there.
watch_home() {
    local lost=0
    while :; do
        sleep "${HOME_WATCH_SECONDS:-10}"
        if [ "$(home_cli status | sed -n 's/^wpa_state=//p')" = "COMPLETED" ] \
            && ip -4 -o addr show dev "${HOME_INTERFACE}" | grep -q "inet "; then lost=0; continue; fi
        lost=$((lost + 10))
        [ "${lost}" -lt "${HOME_LOST_SECONDS}" ] && continue
        echo "[HOME] The home Wi-Fi is gone: starting anew"
        systemctl --no-block restart midirouter-ap.service
        return 0
    done
}

# The access point's name in hex as set on the page; nothing when it is the usual one.
ap_name_hex() { grep -xE '([0-9a-f]{2}){1,32}' "${AP_NAME_CONF}" 2>/dev/null | head -n 1 || true; }

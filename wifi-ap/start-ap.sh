#!/usr/bin/env bash
#
# start-ap.sh — Start midirouter WiFi Access Point
#
# Sets up the Raspberry Pi as a WiFi access point with SSID "midirouter"
# and password "midirouter". Connected clients can reach the web interface
# at http://10.0.0.1:3000 or via captive portal redirect.
#
# Usage: sudo ./start-ap.sh

set -e

# ---- Configuration ----
SSID="midirouter"
PASSPHRASE="midirouter"
SUBNET="10.0.0.1/24"
AP_INTERFACE="wlan0"
WEB_PORT=3000

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOSTAPD_CONF="${SCRIPT_DIR}/etc/hostapd.conf"
DNSMASQ_CONF="${SCRIPT_DIR}/etc/dnsmasq.conf"
AP_HOSTAPD_CONF="${HOSTAPD_CONF}"
. "${SCRIPT_DIR}/home-lib.sh"

# ---- A name of its own (home-wifi.sh name): the same settings with that name ----
PLAIN_CONF="${HOSTAPD_CONF}"
NAME_HEX="$(ap_name_hex)"
if [ -n "${NAME_HEX}" ]; then
    SSID="$(printf '%b' "$(printf '%s' "${NAME_HEX}" | sed 's/../\\x&/g')")"
    HOSTAPD_CONF=/run/midirouter-hostapd-named.conf
    ( umask 077; awk -v hex="${NAME_HEX}" '/^ssid=/ { print "ssid2=" hex; print "utf8_ssid=1"; next } { print }' "${PLAIN_CONF}" > "${HOSTAPD_CONF}" )
    AP_HOSTAPD_CONF="${HOSTAPD_CONF}"
fi

echo "[AP] Starting midirouter WiFi Access Point..."
echo "  SSID: ${SSID}"
echo "  Password: ${PASSPHRASE}"
echo "  Subnet: ${SUBNET}"
echo "  Interface: ${AP_INTERFACE}"

# ---- Check for root privileges ----
if [ "$EUID" -ne 0 ]; then
    echo "[AP] ERROR: This script must be run as root (use sudo)" >&2
    exit 1
fi

# ---- Check if hostapd is installed ----
if ! command -v hostapd &> /dev/null; then
    echo "[AP] hostapd not found. Installing..."
    apt-get update
    apt-get install -y hostapd dnsmasq iptables
fi

# ---- Stop existing services on the AP interface ----
echo "[AP] Stopping any existing hostapd/dnsmasq on ${AP_INTERFACE}..."
systemctl stop hostapd 2>/dev/null || true
systemctl stop dnsmasq 2>/dev/null || true

# Stop wpa_supplicant service — it conflicts with hostapd on the same interface
# (hostapd needs exclusive access to the WiFi interface to set channels and broadcast)
systemctl stop wpa_supplicant.service 2>/dev/null || true
systemctl disable --now wpa_supplicant.service 2>/dev/null || true

# Kill any leftover hostapd/dnsmasq/wpa_supplicant processes for this interface
pkill -f "hostapd ${PLAIN_CONF}" 2>/dev/null || true
pkill -f "hostapd /run/midirouter-hostapd" 2>/dev/null || true
pkill -f "dnsmasq --conf-file=${DNSMASQ_CONF}" 2>/dev/null || true
pkill -f "dnsmasq --conf-file=/run/midirouter-dnsmasq.conf" 2>/dev/null || true
pkill -f "wpa_supplicant" 2>/dev/null || true

# ---- Tell NetworkManager to ignore the AP interface ----
# (prevents NM from managing wlan0 and restarting wpa_supplicant)
echo "[AP] Telling NetworkManager to ignore ${AP_INTERFACE}..."
nmcli device set "${AP_INTERFACE}" managed no 2>/dev/null || true

# ---- The home Wi-Fi, when one is set (home-wifi.sh) and around: the access point goes next to it, on its channel ----
leave_home
HOME_JOINED=0
if join_home "$(sed -n 's/^country_code=//p' "${HOSTAPD_CONF}")"; then
    HOME_JOINED=1
    if [ "${HOME_AP}" = off ]; then
        # Only the home network. What an access point before this left behind would send visitors to the wrong place.
        echo 0 > /proc/sys/net/ipv4/ip_forward
        for dev in "${HOME_INTERFACE}" "${HOME_AP_INTERFACE}"; do
            while iptables -t nat -D PREROUTING -i "${dev}" -s 10.0.0.0/24 -j MIDIRouter 2>/dev/null; do :; done
            while iptables -t filter -D INPUT -i "${dev}" -s 10.0.0.0/24 -j MIDIRouter 2>/dev/null; do :; done
        done
        rm -f /run/midirouter-ap-interface /run/midirouter-hostapd.pid /run/midirouter-dnsmasq.pid
        home_state joined
        watch_home </dev/null &
        exit 0
    fi
    AP_INTERFACE="${HOME_AP_INTERFACE}"
    AP_HOSTAPD_CONF=/run/midirouter-hostapd-home.conf
    ( umask 077; sed -e "s/^interface=.*/interface=${AP_INTERFACE}/" -e "s/^channel=.*/channel=${HOME_CHANNEL}/" \
        "${HOSTAPD_CONF}" > "${AP_HOSTAPD_CONF}" )
fi

setup_ap() {
# ---- Bring down the AP interface and reconfigure it ----
echo "[AP] Configuring ${AP_INTERFACE} with static IP..."
ip link set down "${AP_INTERFACE}" 2>/dev/null || true
sleep 1
ip addr flush dev "${AP_INTERFACE}" 2>/dev/null || true

# Set the interface to AP mode (required for hostapd)
echo "[AP] Setting ${AP_INTERFACE} to AP mode..."
iw dev "${AP_INTERFACE}" set type __ap 2>/dev/null || \
    (echo "[AP] WARNING: Could not set AP mode via iw, trying with nl80211 driver" && \
     iw dev "${AP_INTERFACE}" set type __ap 2>/dev/null || \
     echo "[AP] WARNING: Interface mode change skipped - hostapd may handle this")

ip addr add "${SUBNET}" dev "${AP_INTERFACE}"
ip link set up "${AP_INTERFACE}"
sleep 1

# Verify the interface is up
if ! ip link show "${AP_INTERFACE}" | grep -q "UP"; then
    echo "[AP] ERROR: Failed to bring up ${AP_INTERFACE}" >&2
    exit 1
fi

# ---- Configure iptables for captive portal redirect (no internet sharing) ----
echo "[AP] Setting up iptables rules..."

# Standalone mode: no routing between the AP and the Pi's other networks.
# IP forwarding stays off, and any leftover NAT rule from older runs is removed.
echo 0 > /proc/sys/net/ipv4/ip_forward
iptables -t nat -D POSTROUTING -s 10.0.0.0/24 -o eth0 -j MASQUERADE 2>/dev/null || true
local dev
for dev in "${HOME_INTERFACE}" "${HOME_AP_INTERFACE}"; do   # also between the access point and the home network
    iptables -D FORWARD -i "${dev}" -j DROP 2>/dev/null || true
    iptables -D FORWARD -o "${dev}" -j DROP 2>/dev/null || true
    iptables -I FORWARD 1 -i "${dev}" -j DROP
    iptables -I FORWARD 1 -o "${dev}" -j DROP
    # The jumps of an earlier start: the access point may have been on the other interface.
    while iptables -t nat -D PREROUTING -i "${dev}" -s 10.0.0.0/24 -j MIDIRouter 2>/dev/null; do :; done
    while iptables -t filter -D INPUT -i "${dev}" -s 10.0.0.0/24 -j MIDIRouter 2>/dev/null; do :; done
done

# Flush existing rules for our chains
iptables -t nat -F MIDIRouter 2>/dev/null || true
iptables -t nat -N MIDIRouter 2>/dev/null || true
iptables -t filter -F MIDIRouter 2>/dev/null || true
iptables -t filter -N MIDIRouter 2>/dev/null || true


# Redirect ALL TCP traffic from AP clients to the midirouter web server on
# port 3000 (10.0.0.1). This makes the captive portal catch every request —
# no matter which URL or port a client tries — and always serve the UI.
# Except the listen-only page on port 80 (http://10.0.0.1/), which is served as it is.
iptables -t nat -A MIDIRouter -p tcp -d 10.0.0.1 --dport 80 -j RETURN 2>/dev/null || true
# SSH to the Pi itself stays SSH: without this line the redirect below hands it to the web server.
iptables -t nat -A MIDIRouter -p tcp -d 10.0.0.1 --dport 22 -j RETURN 2>/dev/null || true
iptables -t nat -A MIDIRouter -p tcp -j REDIRECT --to-port ${WEB_PORT} 2>/dev/null || true

# Apply the captive portal redirect to traffic from AP clients
iptables -t nat -A PREROUTING -i "${AP_INTERFACE}" -s 10.0.0.0/24 -j MIDIRouter 2>/dev/null || true

# Allow DHCP requests (UDP 67) so dnsmasq can still hand out IPs.
# DNS (port 53) and web traffic (port 3000) are handled by the redirect above,
# which sends everything to the midirouter UI on port 3000.
iptables -t filter -A MIDIRouter -i "${AP_INTERFACE}" -p udp --dport 67 -j ACCEPT 2>/dev/null || true

# The filter table has no PREROUTING chain. Attach our allow-list to INPUT,
# before any default-deny rules; check first to avoid duplicate jumps on restart.
iptables -t filter -C INPUT -i "${AP_INTERFACE}" -s 10.0.0.0/24 -j MIDIRouter 2>/dev/null || \
    iptables -t filter -I INPUT 1 -i "${AP_INTERFACE}" -s 10.0.0.0/24 -j MIDIRouter 2>/dev/null || true

echo "[AP] iptables rules configured."
}
setup_ap

# ---- Start dnsmasq (DHCP + DNS) ----
start_dnsmasq() {
echo "[AP] Starting dnsmasq..."
# Ensure the dnsmasq user exists
if ! id dnsmasq &>/dev/null; then
    echo "[AP] Creating dnsmasq system user..."
    useradd -r -s /usr/sbin/nologin -d /var/lib/misc dnsmasq 2>/dev/null || true
fi
# Ensure the lease file directory exists and is writable
mkdir -p /var/lib/misc
chown -R $(id -u dnsmasq):$(id -g dnsmasq) /var/lib/misc 2>/dev/null || true
touch /var/lib/misc/dnsmasq.leases 2>/dev/null || true
chmod 644 /var/lib/misc/dnsmasq.leases 2>/dev/null || true

# Use the actual username (not numeric UID) — this version of dnsmasq
# can't resolve numeric UIDs via nsswitch in some environments.
DNSMASQ_USER="dnsmasq"
DNSMASQ_GROUP="nogroup"

# On the interface of the access point only: never on the home network.
sed "s/^interface=.*/interface=${AP_INTERFACE}/" "${DNSMASQ_CONF}" > /run/midirouter-dnsmasq.conf
dnsmasq --conf-file=/run/midirouter-dnsmasq.conf \
        --user="${DNSMASQ_USER}" \
        --group="${DNSMASQ_GROUP}" \
        --pid-file=/run/midirouter-dnsmasq.pid \
        --log-facility=/var/log/midirouter-dnsmasq.log

if ! pidof dnsmasq &> /dev/null; then
    echo "[AP] ERROR: dnsmasq failed to start" >&2
    exit 1
fi
echo "[AP] dnsmasq started (PID: $(pidof dnsmasq))"
}
start_dnsmasq

# ---- Start hostapd ----
echo "[AP] Starting hostapd..."
start_hostapd() {
    hostapd "$1" -B \
        -f /var/log/midirouter-hostapd.log \
        -P /run/midirouter-hostapd.pid
}

if [ "${HOME_JOINED}" = 1 ]; then
    if start_hostapd "${AP_HOSTAPD_CONF}" && home_and_ap_work; then
        echo "[HOME] The access point and the home Wi-Fi work together"
        home_state joined
    else
        # The access point matters more: without it the page cannot be reached away from home.
        echo "[HOME] WARNING: the two do not work together here; only the access point" >&2
        pkill -f "hostapd ${AP_HOSTAPD_CONF}" 2>/dev/null || true
        pkill -f "dnsmasq --conf-file=/run/midirouter-dnsmasq.conf" 2>/dev/null || true
        sleep 1
        leave_home
        HOME_JOINED=0
        HOME_CHANNEL=""
        home_state failed "The home Wi-Fi and the access point did not work together"
        AP_INTERFACE="${HOME_INTERFACE}"
        setup_ap
        start_dnsmasq
    fi
fi

# A name hostapd does not take must not cost the access point.
if [ "${HOME_JOINED}" = 0 ] && [ "${HOSTAPD_CONF}" != "${PLAIN_CONF}" ]; then
    if start_hostapd "${HOSTAPD_CONF}"; then NAMED=1; else
        echo "[AP] WARNING: could not start with the name set; trying the usual one" >&2
        HOSTAPD_CONF="${PLAIN_CONF}"
        SSID="midirouter"
        sleep 1
    fi
fi

if [ "${HOME_JOINED}" = 0 ] && [ -z "${NAMED:-}" ] && ! start_hostapd "${HOSTAPD_CONF}"; then
    # Better a 2.4 GHz access point than none: the same settings without what only 5 GHz has.
    echo "[AP] WARNING: could not start on the configured band; trying 2.4 GHz channel 6" >&2
    FALLBACK_CONF=/run/midirouter-hostapd-24.conf
    sed -e 's/^hw_mode=.*/hw_mode=g/' -e 's/^channel=.*/channel=6/' -e '/^ieee80211ac=/d' \
        "${HOSTAPD_CONF}" > "${FALLBACK_CONF}"
    chmod 600 "${FALLBACK_CONF}"
    sleep 1
    start_hostapd "${FALLBACK_CONF}" || true
fi

if ! pidof hostapd &> /dev/null; then
    echo "[AP] ERROR: hostapd failed to start" >&2
    exit 1
fi
echo "[AP] hostapd started (PID: $(pidof hostapd))"

# ---- Verify the AP is running ----
sleep 2
if ! iwconfig "${AP_INTERFACE}" 2>/dev/null | grep -q "ESSID:\"${SSID}\""; then
    echo "[AP] WARNING: AP may not be broadcasting SSID ${SSID}" >&2
fi

echo ""
echo "============================================================"
echo "  midirouter WiFi Access Point is ACTIVE"
echo "  Network: ${SSID} (password: ${PASSPHRASE})"
echo "  Connect to: http://10.0.0.1:${WEB_PORT}"
echo "  Or use the captive portal redirect after connecting"
echo "============================================================"
echo ""

# Save PID files for cleanup
echo "${AP_INTERFACE}" > /run/midirouter-ap-interface
echo "$(pidof hostapd)" > /run/midirouter-hostapd.pid
echo "$(pidof dnsmasq)" > /run/midirouter-dnsmasq.pid

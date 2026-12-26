# WiFi Access Point (AP) Mode

This directory contains the configuration and scripts to turn your Raspberry Pi into a WiFi access point, making the midirouter web interface accessible wirelessly from phones, tablets, or laptops.

## Features

- **SSID:** `midirouter`
- **Password:** `midirouter`
- **Captive Portal:** Connected clients are automatically redirected to the midirouter web interface (no manual URL entry required)
- **DHCP & DNS:** Clients receive IP settings automatically via dnsmasq
- **Standalone:** No internet sharing or routing. All client requests are forwarded to the midirouter UI at `10.0.0.1:3000`; nothing reaches `eth0`

## Quick Start

### 1. Install Required Packages

```bash
sudo ./install.sh
```

This will:
- Install `hostapd`, `dnsmasq`, and `iptables`
- Configure the AP with SSID `midirouter` and password `midirouter`
- Optionally set up automatic startup on boot

### 2. Start the Access Point

```bash
sudo ./start-ap.sh
```

The AP will start broadcasting, and clients can connect using:
- **Network:** `midirouter`
- **Password:** `midirouter`

Once connected, open a browser — you'll be automatically redirected to the midirouter web interface at `http://10.0.0.1:3000`.

### 3. Stop the Access Point

```bash
sudo ./stop-ap.sh
```

This stops the AP and restores the WiFi interface to managed mode so it can reconnect to your existing network.

## Home Wi-Fi at the Same Time

The Pi can join your home Wi-Fi while its own access point stays on, so that the web page and the MCP server
(`http://<address of the Pi>:3000/mcp`) are reachable from the home network too, and the Pi has internet:

```bash
sudo ./home-wifi.sh set      # asks for the name and the password, and tries it for 5 minutes
sudo ./home-wifi.sh keep     # it works: keep it. Without this the Pi goes back by itself
sudo ./home-wifi.sh status
sudo ./home-wifi.sh off      # only the access point again
sudo ./home-wifi.sh ap-off   # only the home Wi-Fi, no access point (tried for 5 minutes too); ap-on: both again
sudo ./home-wifi.sh retry    # look for the home Wi-Fi again now
sudo ./home-wifi.sh name     # another name for the access point itself (empty: midirouter); the password stays
```

The page does the same in its MCP section after `sudo ./setup-wifi-permissions.sh` was run once (in the main folder).

- The Wi-Fi chip does both on one channel only: the access point moves to the channel of the home network. That must be
  5 GHz, channel 36, 40, 44 or 48 (set it in the home router if it picks another), with WPA2 or WPA2/WPA3 mixed.
- It is looked for once, when the access point starts (about 8 seconds). Not around, or anything goes wrong: only the
  access point, on channel 36. Later the Pi looks on that one channel only, so that the access point is not interrupted.
- Without the access point any channel does. The page is then at the Pi's address on the home network, or at
  `http://midirouter.local:3000`. The access point comes back by itself when the home Wi-Fi is not found at the start or
  is gone for 2 minutes.
- Clients of the access point still reach only the Pi, not the home network or the internet.
- Everyone on the home network can open the page and the MCP server. A token (the page's MCP section, or
  `MIDIROUTER_MCP_TOKEN`) protects `/mcp`, not the page.
- The key made from the password is kept in `/etc/midirouter/home-wifi.conf`, readable by root only.

## How It Works

### Architecture

```
┌─────────────┐      WiFi (AP Mode)       ┌──────────────┐
│  Clients     │◄────────────────────►│  Raspberry Pi   │
│  (phone,     │    SSID: midirouter    │  wlan0: 10.0.0.1│
│   laptop)    │    PSK: midirouter      │                │
└─────────────┘                          │  hostapd       │
                                         │  dnsmasq (DHCP) │
                                         │  iptables      │
                                         │                │
                                         │  server.js     │
                                         │  :3000, :80    │
                                         └──────────────┘
```

### Components

| Component | Purpose |
|-----------|---------|
| **hostapd** | Turns the WiFi adapter into an access point with WPA2 security |
| **dnsmasq** | Provides DHCP (IP assignment) and DNS resolution for connected clients |
| **iptables** | Forwards all client requests to `10.0.0.1:3000` (captive portal) and blocks forwarding between the AP and other networks |
| **server.js** | The midirouter Node.js web server that serves the UI over WebSocket |

### Captive Portal

The captive portal forwards the TCP traffic of Wi-Fi clients to the midirouter web interface at `10.0.0.1:3000`, whichever URL or port they try. Two ports of the Pi itself are left alone: `10.0.0.1:80`, the listen page, and `10.0.0.1:22`, SSH. A port of its own for the MCP server is not, so over the access point MCP is reached at `http://10.0.0.1:3000/mcp`.

For manual access, open `http://10.0.0.1:3000` directly.

This means:
- The OS captive-portal check (an HTTP request) reaches the UI automatically, so no URL has to be entered
- There is no internet access for clients; nothing is forwarded to `eth0`

## Configuration Files

| File | Description |
|------|-------------|
| `etc/hostapd.conf` | hostapd configuration (SSID, password, channel, security) |
| `etc/dnsmasq.conf` | dnsmasq configuration (DHCP range, DNS settings) |
| `start-ap.sh` | Starts the access point (brings up wlan0 as AP, starts services, configures iptables) |
| `stop-ap.sh` | Stops the access point and cleans up |
| `install.sh` | Installs packages and sets up systemd service for automatic boot |
| `home-wifi.sh`, `home-lib.sh` | The home Wi-Fi next to the access point, and the access point's name |
| `captive-portal.js` | Used by `server.js`: sends the captive-portal checks of clients to the page |

## Customization

### Change SSID or Password

The name alone: `sudo ./home-wifi.sh name`, or Own Wi-Fi in the page's MCP section. It is kept in
`/etc/midirouter/ap-name` and goes before the `ssid=` below.

Edit `etc/hostapd.conf`:
```conf
ssid=YourNewSSID
wpa_passphrase=YourNewPassword
```

Then restart the AP:
```bash
sudo ./stop-ap.sh && sudo ./start-ap.sh
```

### Change the WiFi Channel

In `etc/hostapd.conf`, modify:
```conf
hw_mode=a    # 5 GHz (default): apart from Bluetooth, which shares 2.4 GHz
channel=36   # 36, 40, 44 or 48 need no radar check

# or 2.4 GHz, for devices without 5 GHz (reaches further):
# hw_mode=g
# channel=6  # 1, 6 or 11; remove ieee80211ac=1
```
When 5 GHz cannot start, `start-ap.sh` goes to 2.4 GHz, channel 6, by itself. `country_code` in the same file must be the country the Pi is used in.

### Change the Web Server Port

If you're running server.js on a different port, update the `WEB_PORT` variable in `start-ap.sh`:
```bash
WEB_PORT=8080
```

## Troubleshooting

### AP doesn't start — "Interface not found"

Make sure your WiFi adapter supports AP mode:
```bash
iw list | grep -i "AP"
```

If you don't see `AP` in the supported interface modes, your WiFi adapter may not support access point mode.

### Clients can connect but no internet

This is expected — the AP is standalone. Clients only reach the midirouter UI on the Pi (`10.0.0.1:3000`).

### hostapd fails to start

Check the logs:
```bash
journalctl -u midirouter-ap.service -n 50
# or
tail -f /var/log/midirouter-hostapd.log /var/log/midirouter-dnsmasq.log
```

Common issues:
- Another process is using `wlan0` (stop NetworkManager or nm-applet first)
- The WiFi adapter doesn't support AP mode
- The channel is occupied or not allowed in your region

### dnsmasq won't start on port 53

Another DNS server (like systemd-resolved) might be using port 53. Disable it:
```bash
systemctl stop systemd-resolved
systemctl disable systemd-resolved
```

## Service Management

If you enabled automatic startup during installation, the AP will start on boot via `midirouter-ap.service`:

```bash
# View status
sudo systemctl status midirouter-ap.service

# Start manually
sudo systemctl start midirouter-ap.service

# Stop
sudo systemctl stop midirouter-ap.service

# Disable auto-start
sudo systemctl disable midirouter-ap.service
```

## Security Notes

- The AP uses WPA2-Personal (PSK) with TKIP/CCMP encryption
- The default password `midirouter` should be changed for production use
- Clients on the AP subnet are isolated from your main network (they only reach the Pi itself)
- Standalone: IP forwarding is off and the AP subnet is blocked from forwarding, so clients cannot reach other networks or the internet through the Pi

## License

Part of the midirouter project. See the main README for details.

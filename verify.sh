#!/usr/bin/env bash
# =============================================================================
#  verify.sh  —  Check that midirouter is healthy and ready
# =============================================================================
set -uo pipefail

RED='\033[0;31m'; GRN='\033[0;32m'; YEL='\033[1;33m'; BLU='\033[0;34m'; NC='\033[0m'
PASS=0; FAIL=0; WARN=0

pass() { echo -e "  ${GRN}✔${NC} $1"; ((PASS++)); }
fail() { echo -e "  ${RED}✘${NC} $1"; ((FAIL++)); }
warn() { echo -e "  ${YEL}⚠${NC} $1"; ((WARN++)); }
info() { echo -e "  ${BLU}ℹ${NC} $1"; }

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "========================================"
echo "  MIDI Router — System Verification"
echo "  Repo: ${REPO_DIR}"
echo "========================================"

# ---- 1. Node.js + npm --------------------------------------------
echo ""
echo "--- 1. Node.js & Dependencies ---"
if command -v node &>/dev/null; then
    NODEV=$(node --version)
    pass "Node.js installed: ${NODEV}"
else
    fail "Node.js not found (run bootstrap.sh)"; fi

if [ -d "${REPO_DIR}/node_modules" ]; then
    pass "node_modules exists"
else
    warn "node_modules missing — run: npm install"; fi

# ---- 2. systemd services ------------------------------------------
echo ""
echo "--- 2. Systemd Services ---"
# The router's worker runs the audio metronome itself; there is no metronome.service any more.
if systemctl is-enabled midirouter.service &>/dev/null; then
    pass "midirouter.service: enabled"
else
    fail "midirouter.service: NOT enabled (run: sudo bash bootstrap.sh)"; fi
if systemctl is-active --quiet midirouter.service; then
    pass "midirouter.service: running"
else
    fail "midirouter.service: NOT running"; fi
if systemctl list-unit-files metronome.service &>/dev/null && systemctl is-enabled metronome.service &>/dev/null; then
    warn "the old metronome.service is still enabled: it competes for the sound card (sudo systemctl disable --now metronome.service)"; fi
# optional_service NAME: reports an enabled service; false when it is not enabled
optional_service() {
    systemctl is-enabled "$1.service" &>/dev/null || return 1
    if systemctl is-active --quiet "$1.service"; then pass "$1.service: running (optional)"
    else warn "$1.service: enabled but NOT running"; fi
}
optional_service midirouter-ap || info "midirouter-ap.service: not installed (optional: AP=1 with bootstrap.sh)"
# mcpi needs no service: the router starts it when its tools are used, so not running is fine.
MCPI_DIR="$(dirname "$REPO_DIR")/mcpi"
if ! optional_service mcpi; then
    if [ ! -d "$MCPI_DIR" ]; then
        info "mcpi: not installed (optional: MCPI=1 with bootstrap.sh)"
    elif [ -f "$MCPI_DIR/main.py" ] && "$MCPI_DIR/.venv/bin/python" -c 'import mcp, numpy, uvicorn' &>/dev/null; then
        pass "mcpi: installed, the router starts it on demand"
    else
        warn "mcpi: its Python environment is missing or broken — run without sudo: bash ${MCPI_DIR}/restore-venv.sh, then: sudo systemctl restart midirouter"; fi
fi

# ---- 2b. Setup -------------------------------------------------------
echo ""
echo "--- 2b. Setup ---"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -ge 20 ]; then pass "Node.js ${NODE_MAJOR} (20 or newer)"; else fail "Node.js 20 or newer needed"; fi
if [ "$(cat /sys/module/snd_seq/parameters/enable_ump 2>/dev/null || echo 0)" = "0" ]; then
    pass "ALSA UMP mode off (MIDI ports visible to aconnect)"
else
    fail "ALSA UMP mode on: /etc/modprobe.d/snd-seq-ump.conf, then reboot"; fi
if ls /usr/lib/*/alsa-lib/libasound_module_rate_speexrate*.so &>/dev/null; then
    pass "speex resampler installed (libasound2-plugins)"
else
    warn "speex resampler missing: sudo apt-get install libasound2-plugins"; fi
SERVICE_USER=$(systemctl show -p User --value midirouter.service 2>/dev/null)
SERVICE_HOME=$(getent passwd "${SERVICE_USER:-pi}" | cut -d: -f6)
if grep -q 'speexrate' "${SERVICE_HOME}/.asoundrc" 2>/dev/null; then
    pass "sample-rate conversion uses speex (${SERVICE_HOME}/.asoundrc)"
else
    warn "no speex rate_converter in ${SERVICE_HOME}/.asoundrc: sound cards at 44.1 kHz are resampled roughly"; fi
if [ -f /etc/sudoers.d/midirouter-shutdown ]; then pass "power off from the page allowed"; else warn "power off from the page not allowed (setup-shutdown-permissions.sh)"; fi
if command -v python3 &>/dev/null; then pass "python3 for the audio metronome"; else fail "python3 missing: the audio metronome cannot run"; fi

# ---- 3. WebSocket server port --------------------------------------
echo ""
echo "--- 3. Web Server ---"
if ss -tlnp 2>/dev/null | grep -q ':3000'; then
    PID=$(lsof -t -i:3000 2>/dev/null || true)
    pass "Port 3000 is listening (PID: ${PID:-?})"
else
    fail "Port 3000 is NOT listening"; fi

# ---- 4. MIDI ports (ALSA) ------------------------------------------
echo ""
echo "--- 4. ALSA MIDI Ports ---"
if command -v aconnect &>/dev/null; then
    IN_COUNT=$(aconnect -i 2>/dev/null | grep -c 'client ' || echo 0)
    OUT_COUNT=$(aconnect -o 2>/dev/null | grep -c 'client ' || echo 0)
    if [ "$IN_COUNT" -gt 0 ] || [ "$OUT_COUNT" -gt 0 ]; then
        pass "ALSA MIDI ports found: ${IN_COUNT} inputs, ${OUT_COUNT} outputs"
        echo ""
        echo "    Inputs:"
        aconnect -i 2>/dev/null | grep '^client ' | sed 's/^/      /'
        echo "    Outputs:"
        aconnect -o 2>/dev/null | grep '^client ' | sed 's/^/      /'
    else
        warn "No ALSA MIDI ports detected — plug in a controller/synth"
    fi
else
    fail "aconnect not found — install alsa-utils"; fi

# ---- 5. Audio output (headphones) ----------------------------------
echo ""
echo "--- 5. Audio Output ---"
HP=$(aplay -L 2>/dev/null | grep -i 'headphone' | head -1)
bcm=$(grep -ic 'headphone\|bcm2835' /proc/asound/cards 2>/dev/null || true)
if [ -n "$HP" ] || [ "${bcm:-0}" -gt 0 ]; then
    pass "Headphone device found ($(if [ -n "$HP" ]; then echo "$HP"; else echo "bcm2835"; fi))"
    ALSA_MIXER=$(amixer scontrols 2>/dev/null | grep -i 'headphone\|master\|PCM' | head -1)
    if [ -n "$ALSA_MIXER" ]; then
        info "Mixer control: ${ALSA_MIXER}"
    fi
else
    warn "Headphone device not found in aplay -L"; fi

if pgrep -f "metronome.py" >/dev/null; then
    pass "metronome.py process is running"
else
    warn "metronome.py process NOT running"; fi

# ---- 6. Node processes ---------------------------------------------
echo ""
echo "--- 6. Node.js Processes ---"
NODE_PIDS=$(pgrep -f "node server.js" || true)
if [ -n "$NODE_PIDS" ]; then
    for PID in $NODE_PIDS; do
        CPU=$(ps -p "$PID" -o %cpu= 2>/dev/null || echo "?")
        MEM=$(ps -p "$PID" -o %mem= 2>/dev/null || echo "?")
        pass "server.js PID ${PID}: CPU ${CPU}% / MEM ${MEM}%"
    done
else
    fail "node server.js NOT running"; fi

WRK_PIDS=$(pgrep -f "worker-midi.js" || true)
if [ -n "$WRK_PIDS" ]; then
    for PID in $WRK_PIDS; do
        CPU=$(ps -p "$PID" -o %cpu= 2>/dev/null || echo "?")
        MEM=$(ps -p "$PID" -o %mem= 2>/dev/null || echo "?")
        pass "worker-midi.js PID ${PID}: CPU ${CPU}% / MEM ${MEM}%"
    done
else
    warn "worker-midi.js worker PID not visible (normal if inside threads)"; fi

# ---- 7. Python processes -------------------------------------------
echo ""
echo "--- 7. Python Processes ---"
PY_PIDS=$(pgrep -f "metronome.py" || true)
if [ -n "$PY_PIDS" ]; then
    for PID in $PY_PIDS; do
        CPU=$(ps -p "$PID" -o %cpu= 2>/dev/null || echo "?")
        MEM=$(ps -p "$PID" -o %mem= 2>/dev/null || echo "?")
        pass "metronome.py PID ${PID}: CPU ${CPU}% / MEM ${MEM}%"
    done
else
    warn "No metronome.py running (OK if not yet started)"; fi

# ---- 8. Logs last lines --------------------------------------------
echo ""
echo "--- 8. Recent Logs ---"
for svc in midirouter mcpi; do
    if systemctl is-active --quiet "${svc}.service"; then
        LAST_LINE=$(journalctl -u "${svc}.service" --no-pager -n 1 --quiet 2>/dev/null || true)
        if [ -n "$LAST_LINE" ]; then
            echo "  ${BLU}${svc}:${NC} ${LAST_LINE:0:90}"
        fi
    fi
done

# ---- 9. Web UI accessibility ---------------------------------------
echo ""
echo "--- 9. Web UI ---"
LOCAL_TEST=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000 2>/dev/null || echo "000")
if [ "$LOCAL_TEST" = "200" ]; then
    pass "Web UI reachable at http://127.0.0.1:3000"
else
    warn "Web UI returned HTTP ${LOCAL_TEST} on localhost"
fi
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
if [ -n "$IP" ]; then
    info "Try from another device: http://${IP}:3000"
fi

# ---- 10. Files check -----------------------------------------------
echo ""
echo "--- 10. Files ---"
for f in server.js worker-midi.js daw.js metronome.py metronome-controller.js frontend/index.html; do
    if [ -f "${REPO_DIR}/${f}" ]; then
        pass "${f} present"
    else
        fail "${f} MISSING"; fi
done

# ---- Summary -------------------------------------------------------
echo ""
echo "========================================"
echo "  Results: ${GRN}${PASS} passed${NC}, ${RED}${FAIL} failed${NC}, ${YEL}${WARN} warnings${NC}"
echo "========================================"

if [ "$FAIL" -gt 0 ]; then
    echo ""
    echo "Fix failures, then rerun:"
    echo "  bash verify.sh"
    exit 1
fi

if [ "$WARN" -gt 0 ]; then
    echo ""
    echo "Warnings are only informational — system should still work."
fi

echo ""
echo "Quick commands:"
echo "  bash enable-autostart.sh    — enable services"
echo "  bash disable-autostart.sh   — disable services"
echo "  sudo systemctl restart midirouter.service"
echo "  sudo systemctl restart mcpi.service       (if installed)"
echo ""

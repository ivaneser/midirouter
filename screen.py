#!/usr/bin/env python3
"""The router's small screen: a 1.3" 240x240 colour TFT (ST7789) on the Pi's GPIO header, showing the
session's name and the load of the Pi. Started by screen-controller.js, which writes one JSON object
a line to stdin: {"session": name or null, "cpu": %, "tempC": C, "mem": %, "disk": %}; with a "volume"
(% or null) that is shown in place of the session. It answers "ready", then "button up" and "button down"
for its two buttons. A long press turns the picture a quarter: clockwise with the button on GPIO23,
counter-clockwise with the one on GPIO24. That is kept in screen-settings.json.
A red dot on the bars of the CPU and the temperature marks their highest value of the last 10 minutes.
In the top right corner: a red "LOW POWER" while the Pi's supply is too low, an amber flash when it was since the Pi
was switched on, nothing when it is fine.

    screen.py --detect            exit code 0 when the screen is there, 3 when it is not
    screen.py --preview out.png   draw the first line of stdin into a picture (no screen needed)

The panel cannot be read back, but its two buttons have 10K pull-ups to 3.3 V: with the Pi's own weak
pull-downs on, both pins read high only when the board is fitted.
Pins: SPI0 CE0, DC GPIO25, backlight GPIO22, buttons GPIO23 and GPIO24.
"""
import collections
import functools
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time

SIZE = 240
DC, BACKLIGHT, BUTTONS = 25, 22, (23, 24)
SWAP = os.environ.get("MIDIROUTER_SCREEN_BUTTONS") == "swap"
LONG = 0.7   # seconds: a button held this long turns the picture
SETTINGS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "screen-settings.json")
RESET_SECONDS = 60   # the panel is set up again this often: a dip of the supply can leave it pale, and it cannot be read back
ABSENT = 3   # exit code: no screen fitted
ROW_OFFSET = 80   # the panel shows 240 of the controller's 320 rows
FONT_DIR = os.environ.get("MIDIROUTER_SCREEN_FONTS", "/usr/share/fonts/truetype/dejavu")

BACKGROUND, DIM, TEXT = (0, 0, 0), (128, 146, 160), (236, 242, 246)
TRACK = (38, 48, 56)
PEAK = (255, 48, 48)
PEAK_KEYS, PEAK_SECONDS = ("cpu", "tempC"), 600
LEVELS = {"ok": (163, 224, 122), "warn": (255, 190, 92), "high": (240, 110, 110)}
LIMITS = {"cpu": (70, 90), "tempC": (70, 80), "mem": (75, 90), "disk": (80, 92)}   # from here on: warn, high


def level(key, value):
    warn, high = LIMITS[key]
    return "high" if value >= high else "warn" if value >= warn else "ok"


def power_state(flags):
    """"low": the supply is too low now (below about 4.6 V); "was": it was since the start; None: fine, or not known."""
    return None if flags is None else "low" if flags & 0x1 else "was" if flags & 0x10000 else None


def read_power():
    """Asks the Pi's firmware. Done here, not in the router: starting a program must not hold up its MIDI."""
    try:
        out = subprocess.run(["vcgencmd", "get_throttled"], capture_output=True, text=True, timeout=1).stdout
        return power_state(int(out.partition("=")[2], 16))
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


# ---- Drawing ----
@functools.lru_cache(maxsize=None)
def font(size, bold=False):
    from PIL import ImageFont
    try:
        return ImageFont.truetype(os.path.join(FONT_DIR, "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"), size)
    except OSError:
        return ImageFont.load_default(size)


def fit_name(draw, name, width):
    """The largest type in which the name fits on one line, else on two (cut with an ellipsis if need be)."""
    for size in (34, 30, 26, 23):
        face = font(size, True)
        if draw.textlength(name, font=face) <= width:
            return face, [name]
    face = font(22, True)
    fits = lambda text: draw.textlength(text, font=face) <= width
    end = len(name)
    while end > 1 and not fits(name[:end]):
        end -= 1
    # Break after a space, dash, underscore or dot when there is one in the second half of the line.
    cut = max((i + 1 for i in range(end // 2, end) if name[i] in " -_."), default=end)
    first, rest = name[:cut].rstrip(), name[cut:].lstrip()
    if not fits(rest):
        while rest and not fits(rest + "…"):
            rest = rest[:-1]
        rest += "…"
    return face, [first, rest]


def bar(draw, left, right, top, height, percent, colour):
    draw.rounded_rectangle((left, top, right, top + height), height // 2, fill=TRACK)
    end = left + (right - left) * min(100, max(0, percent)) / 100
    if end - left >= height:
        draw.rounded_rectangle((left, top, end, top + height), height // 2, fill=colour)


def dot(draw, left, right, middle, percent):
    """A small red dot on a bar, with a black rim so that it stands out from a red bar too."""
    x = left + 3 + (right - left - 6) * min(100, max(0, percent)) / 100
    draw.ellipse((x - 5, middle - 5, x + 5, middle + 5), fill=BACKGROUND)
    draw.ellipse((x - 4, middle - 4, x + 4, middle + 4), fill=PEAK)


def draw_session(draw, name, left, right):
    draw.text((left, 9), "SESSION", font=font(13, True), fill=DIM)
    face, lines = fit_name(draw, str(name or "Not saved yet"), right - left)
    top = 55 - (14 if len(lines) > 1 else 0)
    for i, line in enumerate(lines):
        draw.text((left, top + i * 28), line, font=face, fill=TEXT if name else DIM, anchor="lm")


def draw_volume(draw, percent, left, right):
    draw.text((left, 9), "VOLUME", font=font(13, True), fill=DIM)
    if percent is None:
        draw.text((left, 55), "No control", font=font(26, True), fill=DIM, anchor="lm")
        return
    draw.text((left, 47), f"{percent}%", font=font(34, True), fill=TEXT, anchor="lm")
    bar(draw, left, right, 72, 10, percent, TEXT)


def draw_power(draw, power, right):
    if power is None:
        return
    colour = PEAK if power == "low" else LEVELS["warn"]
    x = right - 9   # the flash: 9 wide, 15 high, as tall as the line of the label
    draw.polygon([(x + 6, 8), (x, 17), (x + 4, 17), (x + 2, 23), (x + 9, 13), (x + 5, 13)], fill=colour)
    if power == "low":
        draw.text((x - 6, 9), "LOW POWER", font=font(13, True), fill=colour, anchor="ra")


def render(state):
    from PIL import Image, ImageDraw
    image = Image.new("RGB", (SIZE, SIZE), BACKGROUND)
    draw = ImageDraw.Draw(image)
    left, right = 12, SIZE - 12
    if "volume" in state:
        draw_volume(draw, state["volume"], left, right)
    else:
        draw_session(draw, state.get("session"), left, right)
    draw_power(draw, state.get("power"), right)
    draw.line((left, 91, right, 91), fill=TRACK)
    rows = (("CPU", "cpu", "%"), ("Temp", "tempC", "°C"), ("Memory", "mem", "%"), ("Disk", "disk", "%"))
    for i, (label, key, unit) in enumerate(rows):
        y = 100 + i * 34
        value = state.get(key)
        known = isinstance(value, (int, float))
        colour = LEVELS[level(key, value)] if known else DIM
        draw.text((left, y + 9), label, font=font(16), fill=DIM, anchor="lm")
        draw.text((right, y + 9), f"{round(value)}{unit}" if known else "–", font=font(18, True), fill=colour, anchor="rm")
        bar(draw, left, right, y + 22, 6, value if known else 0, colour)
        peak = (state.get("peaks") or {}).get(key)
        if peak is not None:
            dot(draw, left, right, y + 25, peak)
    return image


def to_rgb565(image):
    """The picture as the panel takes it: 16 bits a pixel, high byte first."""
    from PIL import Image, ImageChops
    r, g, b = image.convert("RGB").split()
    high = ImageChops.add(r.point([v & 0xF8 for v in range(256)]), g.point([v >> 5 for v in range(256)]))
    low = ImageChops.add(g.point([(v << 3) & 0xE0 for v in range(256)]), b.point([v >> 3 for v in range(256)]))
    return Image.merge("LA", (high, low)).tobytes()


# ---- The panel ----
def detect(lgpio, chip):
    """Whether the board is fitted: both buttons' pull-ups win over the Pi's pull-downs."""
    for pin in BUTTONS:
        lgpio.gpio_claim_input(chip, pin, lgpio.SET_PULL_DOWN)
    try:
        for _ in range(5):   # a button held just now reads low: look again
            time.sleep(0.02)
            if all(lgpio.gpio_read(chip, pin) for pin in BUTTONS):
                return True
            time.sleep(0.4)
        return False
    finally:
        for pin in BUTTONS:
            lgpio.gpio_free(chip, pin)


def read_presses(events, pressed, short, long):
    """Turns the buttons' edges (pin, level) into short presses (told at the release) and long ones (told while it is
    still held). None ends it."""
    held, until = None, 0
    while True:
        try:
            event = events.get(timeout=None if held is None else max(0, until - time.monotonic()))
        except queue.Empty:
            (long if pressed(held) else short)(held)   # not pressed any more: its release was missed
            held = None
            continue
        if event is None:
            return
        pin, level = event
        if level == 0:   # pressed: it pulls the pin low
            held, until = pin, time.monotonic() + LONG
        elif level == 1 and pin == held:
            held = None
            short(pin)


def watch_buttons(lgpio, chip, short, long):
    events = queue.Queue()
    callbacks = []
    for pin in BUTTONS:
        lgpio.gpio_claim_alert(chip, pin, lgpio.BOTH_EDGES, lgpio.SET_PULL_UP)
        lgpio.gpio_set_debounce_micros(chip, pin, 15000)
        callbacks.append(lgpio.callback(chip, pin, lgpio.BOTH_EDGES, lambda _chip, gpio, level, _tick: events.put((gpio, level))))
    threading.Thread(target=read_presses, args=(events, lambda pin: lgpio.gpio_read(chip, pin) == 0, short, long), daemon=True).start()
    return callbacks


def load_turn(path=SETTINGS):
    """How far the picture is turned clockwise, in degrees."""
    try:
        with open(path) as file:
            turn = json.load(file)["clockwise"]
        return turn if turn in (0, 90, 180, 270) else 0
    except (OSError, ValueError, KeyError, TypeError):
        return 0


def save_turn(turn, path=SETTINGS):
    try:
        with open(path + ".tmp", "w") as file:
            json.dump({"clockwise": turn}, file)
        os.replace(path + ".tmp", path)
    except OSError as error:
        print(f"the turn of the picture is not kept: {error}", file=sys.stderr, flush=True)


def is_up(pin, turn, swap=SWAP):
    """Whether a button is volume up: the upper one, or the right one, as the picture is read.

    Unturned the buttons are on the left, GPIO23 above GPIO24.
    """
    return (pin == (BUTTONS[0] if turn % 360 in (0, 270) else BUTTONS[1])) != swap


class Peak:
    """The highest value of the last PEAK_SECONDS."""
    def __init__(self):
        self.values = collections.deque()   # (time, value), each lower than the one before: the first is the highest

    def add(self, value, now):
        if isinstance(value, (int, float)):
            while self.values and self.values[-1][1] <= value:
                self.values.pop()
            self.values.append((now, value))
        while self.values and now - self.values[0][0] > PEAK_SECONDS:
            self.values.popleft()
        return self.values[0][1] if self.values else None


class Screen:
    """What is shown, and how it is turned. The states and the buttons come from two threads."""
    def __init__(self, panel, base=0, path=SETTINGS, power=lambda: None):
        self.panel, self.base, self.path, self.power = panel, base, path, power
        self.turn = load_turn(path)
        self.state = None
        self.reset_at = time.monotonic() + RESET_SECONDS
        self.peaks = {key: Peak() for key in PEAK_KEYS}
        self.lock = threading.Lock()

    def show(self, state):
        with self.lock:
            now = time.monotonic()
            state = {**state, "power": self.power(), "peaks": {key: peak.add(state.get(key), now) for key, peak in self.peaks.items()}}
            reset = now >= self.reset_at and state.get("volume") is None   # no blink while the volume is being set
            if reset:
                self.panel.setup()
                self.reset_at = now + RESET_SECONDS
            if reset or state != self.state:
                self.state = state
                self._draw()

    def _draw(self):
        # rotate() turns counter-clockwise; 180: upright for the panel's row order.
        self.panel.show(render(self.state).rotate((180 + self.base - self.turn) % 360))

    def short(self, pin):
        print("button up" if is_up(pin, self.turn - self.base) else "button down", flush=True)

    def long(self, pin):
        with self.lock:
            self.turn = (self.turn + (90 if pin == BUTTONS[0] else -90)) % 360
            if self.state is not None:
                self._draw()
        save_turn(self.turn, self.path)


class Panel:
    def __init__(self, lgpio, chip):
        import spidev
        self.gpio, self.chip = lgpio, chip
        lgpio.gpio_claim_output(chip, DC, 0)
        lgpio.gpio_claim_output(chip, BACKLIGHT, 0)   # dark until the first picture is there
        self.spi = spidev.SpiDev()
        self.spi.open(0, 0)
        self.spi.mode = 0
        self.spi.max_speed_hz = 24000000
        self.setup()

    def setup(self):
        """Resets the panel and sets it up; dark until the next picture (about 0.3 s)."""
        self.gpio.gpio_write(self.chip, BACKLIGHT, 0)
        self.command(0x01)                  # software reset
        time.sleep(0.15)
        self.command(0x11)                  # leave sleep
        time.sleep(0.12)
        self.command(0x3A, b"\x55")         # 16 bits a pixel
        self.command(0x36, b"\xC0")         # row and column order, RGB
        self.command(0x21)                  # inverted: an IPS panel
        # Its voltages and gamma stay at their defaults: values made for other panels of this size leave only stripes.
        self.command(0x13)
        self.command(0x29)                  # display on

    def command(self, code, data=None):
        self.gpio.gpio_write(self.chip, DC, 0)
        self.spi.writebytes2(bytes([code]))
        if data:
            self.gpio.gpio_write(self.chip, DC, 1)
            self.spi.writebytes2(data)

    def show(self, image):
        first, last = ROW_OFFSET, ROW_OFFSET + SIZE - 1
        self.command(0x2A, bytes([0, 0, 0, SIZE - 1]))
        self.command(0x2B, bytes([first >> 8, first & 255, last >> 8, last & 255]))
        self.command(0x2C, to_rgb565(image))
        self.gpio.gpio_write(self.chip, BACKLIGHT, 1)

    def off(self):
        self.gpio.gpio_write(self.chip, BACKLIGHT, 0)
        self.command(0x28)
        self.command(0x10)
        self.spi.close()


def main():
    if "--preview" in sys.argv:
        render(json.loads(sys.stdin.readline())).save(sys.argv[sys.argv.index("--preview") + 1])
        return 0
    os.environ.setdefault("LG_WD", "/tmp")   # where lgpio puts its notification pipe
    import lgpio
    chip = lgpio.gpiochip_open(0)
    if not detect(lgpio, chip) and os.environ.get("MIDIROUTER_SCREEN") != "on":
        return ABSENT
    if "--detect" in sys.argv:
        return 0
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, signal.SIG_IGN)   # the router ends it by closing stdin
    panel = Panel(lgpio, chip)
    screen = Screen(panel, int(os.environ.get("MIDIROUTER_SCREEN_ROTATE", "0")), power=read_power)
    print("ready", flush=True)
    try:
        buttons = watch_buttons(lgpio, chip, screen.short, screen.long)   # kept: they work as long as they are referred to
    except Exception as error:   # the picture does not depend on them
        print(f"no buttons: {error}", file=sys.stderr, flush=True)
    try:
        for line in sys.stdin:
            try:
                state = json.loads(line)
            except ValueError:
                continue
            screen.show(state)
    finally:
        panel.off()
    return 0


if __name__ == "__main__":
    sys.exit(main())

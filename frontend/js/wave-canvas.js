/* === A sample as a picture, with a handle at each end of what is used of it. The own samples (own-samples.js) and the pads
   (sampler.js) show it the same way: drag an end to cut, press the picture to hear it. === */

const RATE = 44100;

/** The lowest and highest value (-1 to 1) of a stretch of an Int16Array. */
export const pcmRange = pcm => (from, to) => {
    let low = 0, high = 0;
    for (let i = Math.max(0, Math.floor(from)), end = Math.min(pcm.length, to); i < end; i++) { if (pcm[i] < low) low = pcm[i]; if (pcm[i] > high) high = pcm[i]; }
    return [low / 32768, high / 32768];
};
/** The same of an outline as the router sends it ({ length, peaks }: base64, two signed bytes a part). */
export function peaksRange({ length, peaks }) {
    const bytes = Int8Array.from(atob(peaks), c => c.charCodeAt(0)), parts = bytes.length / 2;
    return (from, to) => {
        const first = Math.floor(from / length * parts), last = Math.max(first + 1, Math.ceil(to / length * parts));
        let low = 0, high = 0;
        for (let i = first; i < last && i < parts; i++) { low = Math.min(low, bytes[i * 2] / 127); high = Math.max(high, bytes[i * 2 + 1] / 127); }
        return [low, high];
    };
}

/** Where a sample is after `seconds` of playing it from `from` to `to`, `speed` times as fast as it was recorded; null: it has
 *  ended. With `loopFrom` it goes back there at the end, again and again. */
export function playPlace(seconds, { from, to, speed = 1, loopFrom = null }) {
    const at = from + seconds * RATE * speed;
    if (at < to) return at;
    return loopFrom === null || loopFrom >= to ? null : loopFrom + (at - to) % (to - loopFrom);
}

/** Returns { canvas, show(view), redraw(), play(what), stop() }. `play` moves a line over the picture (`what`: see playPlace),
 *  until the end or `stop`. `view`: { length, from, to (what is used), range(from, to) -> [low, high] or null
 *  (nothing is known: the ends still work), slices: [{ from, to }], chosen }; null shows nothing. `onMove(end, at)` while an end
 *  ("from" or "to") is dragged, `onMoved()` after it, `onPress(at)` for a press that drags nothing. All places are in samples. */
export function createWave({ doc = document, onMove, onMoved = () => {}, onPress = () => {} }) {
    const canvas = Object.assign(doc.createElement('canvas'), { className: 'sample-wave' });
    canvas.setAttribute('role', 'img');
    let view = null, held = null, line = null, picture = null;   // the line of what is heard now; the picture without it
    const x = at => at / view.length * canvas.clientWidth, nearest = (event, reach) => {
        const away = { from: Math.abs(event.offsetX - x(view.from)), to: Math.abs(event.offsetX - x(view.to)) }, end = away.from <= away.to ? 'from' : 'to';
        return away[end] <= reach ? end : null;
    };
    canvas.addEventListener('pointerdown', event => {
        if (!view || event.button || held) return;
        const end = nearest(event, event.pointerType === 'touch' ? 24 : 12);
        held = { end, x: event.offsetX, by: end ? event.offsetX - x(view[end]) : 0, moved: false, id: event.pointerId };
        canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', event => {
        if (!held) { canvas.style.cursor = view && nearest(event, 12) ? 'ew-resize' : ''; return; }
        if (event.pointerId !== held.id || !held.end || !view) return;
        if (!held.moved && Math.abs(event.offsetX - held.x) < 3) return;
        held.moved = true;
        onMove(held.end, (event.offsetX - held.by) / canvas.clientWidth * view.length);
    });
    canvas.addEventListener('pointerup', event => {
        if (event.pointerId !== held?.id) return;
        const { moved } = held;
        held = null;
        if (moved) onMoved(); else if (view) onPress(event.offsetX / canvas.clientWidth * view.length);
    });
    canvas.addEventListener('pointercancel', event => { if (event.pointerId !== held?.id) return; const { moved } = held; held = null; if (moved) onMoved(); });

    function redraw() {
        const scale = doc.defaultView.devicePixelRatio || 1;
        picture = null;
        if (!canvas.clientWidth || !view) return;
        canvas.width = Math.round(canvas.clientWidth * scale); canvas.height = Math.round(canvas.clientHeight * scale);
        const { length, from, to, range, slices = [], chosen } = view, { width, height } = canvas, middle = height / 2;
        const g = canvas.getContext('2d'), style = doc.defaultView.getComputedStyle(canvas), color = name => style.getPropertyValue(name), at = place => place / length * width;
        slices.forEach((s, i) => {
            g.fillStyle = color(i === chosen ? '--piece-chosen' : i % 2 ? '--piece-odd' : '--piece-even');
            g.fillRect(at(s.from), 0, Math.max(1, at(s.to) - at(s.from)), height);
        });
        g.fillStyle = style.color;
        const step = length / width;
        for (let column = 0; column < width; column++) {
            const [low, high] = range?.(column * step, (column + 1) * step) ?? [0, 0], top = middle - high * middle;
            g.fillRect(column, top, 1, Math.max(scale, middle - low * middle - top));
        }
        g.fillStyle = color('--piece-edge');
        for (const s of slices.slice(1)) g.fillRect(at(s.from), 0, scale, height);
        // What is cut off is dimmed; each end has a handle with a grip.
        g.fillStyle = color('--piece-off');
        g.fillRect(0, 0, at(from), height);
        g.fillRect(at(to), 0, width - at(to), height);
        g.fillStyle = color('--piece-end');
        const bar = 2 * scale, grip = 8 * scale, tall = 28 * scale;
        g.fillRect(at(from), 0, bar, height);
        g.fillRect(at(from), middle - tall / 2, grip, tall);
        g.fillRect(at(to) - bar, 0, bar, height);
        g.fillRect(at(to) - grip, middle - tall / 2, grip, tall);
        if (line) drawLine();
    }
    // The picture is kept while the line moves: drawing a long sample anew for every frame would be slow.
    function drawLine() {
        const place = playPlace((performance.now() - line.since) / 1000, line);
        if (!picture) { picture = Object.assign(doc.createElement('canvas'), { width: canvas.width, height: canvas.height }); picture.getContext('2d').drawImage(canvas, 0, 0); }
        const g = canvas.getContext('2d'), scale = doc.defaultView.devicePixelRatio || 1;
        g.clearRect(0, 0, canvas.width, canvas.height);
        g.drawImage(picture, 0, 0);
        if (place === null) { line = null; return; }
        g.fillStyle = doc.defaultView.getComputedStyle(canvas).getPropertyValue('--piece-line');
        g.fillRect(Math.min(canvas.width - 2 * scale, place / view.length * canvas.width), 0, 2 * scale, canvas.height);
    }
    function frame(mine) {
        if (line !== mine) return;
        if (view && canvas.clientWidth) { if (picture) drawLine(); else redraw(); }
        else if (playPlace((performance.now() - line.since) / 1000, line) === null) line = null;
        if (line) doc.defaultView.requestAnimationFrame(() => frame(mine));
    }
    function stop() { if (line) { line = null; redraw(); } }
    function play(what) { line = { ...what, since: performance.now() }; frame(line); }
    new ResizeObserver(redraw).observe(canvas);
    return { canvas, redraw, play, stop, show(next) { view = next; redraw(); } };
}

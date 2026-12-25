/* === A sample as a picture, with a handle at each end of what is used of it. The own samples (own-samples.js) and the pads
   (sampler.js) show it the same way: drag an end to cut, press the picture to hear it. === */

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

/** Returns { canvas, show(view), redraw() }. `view`: { length, from, to (what is used), range(from, to) -> [low, high] or null
 *  (nothing is known: the ends still work), slices: [{ from, to }], chosen }; null shows nothing. `onMove(end, at)` while an end
 *  ("from" or "to") is dragged, `onMoved()` after it, `onPress(at)` for a press that drags nothing. All places are in samples. */
export function createWave({ doc = document, onMove, onMoved = () => {}, onPress = () => {} }) {
    const canvas = Object.assign(doc.createElement('canvas'), { className: 'sample-wave' });
    canvas.setAttribute('role', 'img');
    let view = null, held = null;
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
    }
    new ResizeObserver(redraw).observe(canvas);
    return { canvas, redraw, show(next) { view = next; redraw(); } };
}

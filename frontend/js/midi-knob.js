// A native range input supplies keyboard and screen-reader behavior; pointer
// dragging turns the dial without jumping to a value on the initial touch.
// `center` marks a bipolar control (detune, semitone): the arc grows from the middle and the
// readout counts away from it (or shows what `text(value)` gives). Double-click returns to `reset` (the centre or the default).
export function attachMidiKnob(input, dial, readout, onChange, options = {}) {
    const min = Number(input.min);
    const max = Number(input.max);
    // Fractional ranges (an NRPN parameter such as 0-16 in hundredths) turn in `step` increments.
    const step = Number(input.step) > 0 && input.step !== 'any' ? Number(input.step) : 1;
    const decimals = step < 1 ? (String(step).split('.')[1] || '').length : 0;
    const snap = raw => Number((Math.round((raw - min) / step) * step + min).toFixed(decimals));
    const format = value => value.toFixed(decimals);
    // Signed ranges (-64..63) are centred on 0.
    const center = Number.isFinite(options.center) ? options.center : (min < 0 && max > 0 ? 0 : undefined);
    const reset = options.reset;
    const bipolar = Number.isFinite(center) && center > min && center < max;
    // Unipolar knobs turn with vertical drags, centred ones with horizontal drags.
    const horizontal = bipolar;
    const axis = dial.querySelector?.('.midi-knob-axis');
    if (axis) axis.textContent = horizontal ? '↔' : '↕';
    dial.title = horizontal ? 'Drag left or right · double-click to centre' : 'Drag up or down · double-click to reset';
    const signed = min < 0 && max > 0 && !Number.isFinite(options.center);
    // For signed ranges zero sits at the visual middle despite asymmetric endpoints.
    const fractionOf = value => signed
        ? (value < 0 ? 0.5 + value / (-2 * min) : 0.5 + value / (2 * max))
        : max > min ? (value - min) / (max - min) : 0;
    const refresh = () => {
        const value = Number(input.value);
        const fraction = fractionOf(value);
        const from = bipolar ? Math.min(fraction, fractionOf(center)) : 0;
        const to = bipolar ? Math.max(fraction, fractionOf(center)) : fraction;
        dial.style.setProperty('--knob-start', `${from * 270}deg`);
        dial.style.setProperty('--knob-fill', `${to * 270}deg`);
        dial.style.setProperty('--knob-angle', `${-135 + fraction * 270}deg`);
        const text = options.text ? options.text(value) : bipolar ? (value === center ? '0' : `${value > center ? '+' : '−'}${format(Math.abs(value - center))}`) : format(value);
        readout.textContent = text;
        input.setAttribute('aria-valuetext', text);
    };
    const back = Number.isFinite(reset) ? reset : (bipolar ? center : undefined);
    if (back !== undefined) {
        input.addEventListener('dblclick', () => {
            if (Number(input.value) === back) return;
            input.value = String(back);
            refresh();
            onChange(back);
        });
    }
    input.addEventListener('input', () => { refresh(); onChange(Number(input.value)); });
    input.addEventListener('knob-sync', refresh);   // value set from outside: redraw, send nothing
    let drag = null;
    input.addEventListener('pointerdown', event => {
        if (event.button !== 0 || drag) return;
        event.preventDefault();
        input.focus({ preventScroll: true });
        input.setPointerCapture(event.pointerId);
        drag = { id: event.pointerId, y: horizontal ? event.clientX : event.clientY, value: Number(input.value) };
    });
    input.addEventListener('pointermove', event => {
        if (!drag || event.pointerId !== drag.id) return;
        const sensitivity = (max - min) / (event.shiftKey ? 1200 : 160);
        const raw = Math.max(min, Math.min(max, drag.value + ((horizontal ? event.clientX - drag.y : drag.y - event.clientY)) * sensitivity));
        const value = snap(raw);
        // Incremental movement lets Shift change precision without value jumps.
        drag.y = horizontal ? event.clientX : event.clientY;
        drag.value = raw;
        if (value === Number(input.value)) return;
        input.value = String(value);
        refresh();
        onChange(value);
    });
    const endDrag = event => {
        if (!drag || event.pointerId !== drag.id) return;
        drag = null;
        if (input.hasPointerCapture(event.pointerId)) input.releasePointerCapture(event.pointerId);
    };
    input.addEventListener('pointerup', endDrag);
    input.addEventListener('pointercancel', endDrag);
    input.addEventListener('lostpointercapture', () => { drag = null; });
    refresh();
}

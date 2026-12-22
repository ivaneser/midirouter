/**
 * The volume of the sound card the router plays on (the DAC, the jack ...), set in its ALSA mixer: it goes
 * for everything the card plays. Each card's volume is kept (audio-settings.json) and set again at the start.
 */
import { execFile } from 'node:child_process';

export const VOLUME_STEP = 5;
const CONTROLS = ['Master', 'Digital', 'PCM', 'Headphone', 'Speaker'];   // the first one the card has

const amixer = args => new Promise((resolve, reject) => {
    execFile('amixer', args, { timeout: 4000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

export class OutputVolume {
    // card(): the id of the card that plays now, or null. saved: { get(card), set(card, percent) }.
    constructor({ card, saved, run = amixer }) {
        Object.assign(this, { card, saved, run, controls: new Map(), levels: new Map(), restored: null, queue: Promise.resolve() });
    }

    async _control(card) {
        if (!this.controls.has(card)) {
            const names = [...(await this.run(['-c', card, 'scontrols'])).matchAll(/'([^']+)'/g)].map(m => m[1]);
            this.controls.set(card, CONTROLS.find(name => names.includes(name)) ?? null);
        }
        return this.controls.get(card);
    }

    // -M: percent as the ear hears it, not raw steps of the chip.
    async _set(card, control, percent) {
        await this.run(['-M', '-c', card, 'sset', control, `${percent}%`]);
        this.levels.set(card, percent);
    }

    // One after another, so that quick presses add up.
    _inTurn(work) {
        const result = this.queue.then(work).catch(error => { console.warn(`[VOLUME] ${error.message.split('\n')[0]}`); return null; });
        this.queue = result;
        return result;
    }

    /** One step up (1) or down (-1): resolves to the new percent, or null when the card has no volume control. */
    step(direction) {
        return this._inTurn(async () => {
            const card = this.card();
            const control = card && await this._control(card);
            if (!control) return null;
            if (!this.levels.has(card)) {
                const now = (await this.run(['-M', '-c', card, 'sget', control])).match(/\[(\d+)%\]/);
                if (!now) return null;
                this.levels.set(card, Number(now[1]));
            }
            const steps = this.levels.get(card) / VOLUME_STEP;
            const next = (direction > 0 ? Math.floor(steps) + 1 : Math.ceil(steps) - 1) * VOLUME_STEP;
            const percent = Math.max(0, Math.min(100, next));
            await this._set(card, control, percent);
            this.saved.set(card, percent);
            return percent;
        });
    }

    /** Called now and then: a card that begins to play gets the volume it had. */
    sync() {
        const card = this.card();
        if (!card || card === this.restored) return this.queue;
        this.restored = card;
        const percent = this.saved.get(card);
        if (percent == null) return this.queue;
        return this._inTurn(async () => {
            const control = await this._control(card);
            if (control) await this._set(card, control, percent);
            return percent;
        });
    }
}

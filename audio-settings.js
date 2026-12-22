import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { isCardChoice } from './audio-devices.js';

export const FILTER_CHOICES = ['off', 'light', 'strong'];
// How the audio travels to listeners: raw PCM (about 1.5 Mbit/s each) or Opus at a bitrate.
export const QUALITY_CHOICES = ['pcm', 'opus-128', 'opus-96', 'opus-64', 'opus-32'];
// How many 20 ms Opus frames go out in one network write: low = 1 (least delay), balanced = 2, efficient = 3
// (fewer Wi-Fi packets, so more listeners fit; 20-40 ms more delay, which the listening buffer absorbs).
export const PACKING_FRAMES = { low: 1, balanced: 2, efficient: 3 };
export const PACKING_CHOICES = Object.keys(PACKING_FRAMES);

// The noise filter and the stream quality of the incoming audio, kept across restarts (audio-settings.json).
// `fallback` is the filter used until it has been chosen in the UI (MIDIROUTER_AUDIO_FILTER, else light).
export class AudioSettings {
    constructor(path, fallback = 'light') {
        this.path = path;
        this.filter = FILTER_CHOICES.includes(fallback) ? fallback : 'light';
        this.quality = 'opus-96';
        this.packing = 'balanced';
        this.volumes = {};     // card id -> percent, once set with the screen's buttons
        this.input = 'auto';   // the card the audio is recorded from: auto or card:<id>
        try {
            if (existsSync(path)) {
                const saved = JSON.parse(readFileSync(path, 'utf8'));
                if (FILTER_CHOICES.includes(saved.filter)) this.filter = saved.filter;
                if (QUALITY_CHOICES.includes(saved.quality)) this.quality = saved.quality;
                if (PACKING_CHOICES.includes(saved.packing)) this.packing = saved.packing;
                if (isCardChoice(saved.input)) this.input = saved.input;
                for (const [card, percent] of Object.entries(saved.volumes ?? {}))
                    if (Number.isInteger(percent) && percent >= 0 && percent <= 100) this.volumes[card] = percent;
            }
        } catch (error) {
            console.error('[SERVER] Could not load audio settings:', error.message);
        }
    }

    _save() {
        writeFileSync(`${this.path}.tmp`, JSON.stringify({ filter: this.filter, quality: this.quality, packing: this.packing, input: this.input,
            ...(Object.keys(this.volumes).length ? { volumes: this.volumes } : {}) }, null, 2));
        renameSync(`${this.path}.tmp`, this.path);
    }

    // Returns the new level, or null for one that does not exist.
    setFilter(level) {
        if (!FILTER_CHOICES.includes(level)) return null;
        this.filter = level;
        this._save();
        return level;
    }

    // Returns the new quality, or null for one that does not exist.
    setQuality(quality) {
        if (!QUALITY_CHOICES.includes(quality)) return null;
        this.quality = quality;
        this._save();
        return quality;
    }

    // Returns the new input (auto or card:<id>), or null for one that is not a choice.
    setInput(input) {
        if (input !== 'auto' && !isCardChoice(input)) return null;
        this.input = input;
        this._save();
        return input;
    }

    setVolume(card, percent) {
        this.volumes[card] = percent;
        this._save();
    }

    // Returns the new packing, or null for one that does not exist.
    setPacking(packing) {
        if (!PACKING_CHOICES.includes(packing)) return null;
        this.packing = packing;
        this._save();
        return packing;
    }
}

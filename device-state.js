// The settings of an instrument's tracks as the values of the controls of its device file ({ cc: value }), read from the
// instrument, and what it tells when one is changed on it. For the protocol of device-sequencer.js; the addresses are from
// github.com/jaeggerr/seqtrak-docs, all of them answered by a SEQTRAK.
import { DRUM_TYPE, EFFECT_SNDP, MODEL, SequencerError, trackEffects, trackSound } from './device-sequencer.js';

const byte = d => d[0];
const SYNTH_TYPE = 2, DX_TRACK = 9;
const project = t => t === 0;
// The amounts of the effects are read from 01 1t 59-61, where the instrument keeps the positions of its sliders (0-127, as the
// CCs have them): measured, they follow the effect's own parameters. t is the effect block there, not a track.
const slider = (cc, block, low) => ({ cc, at: () => [1, 0x10 | block, low], has: project });
const CONTROLS = [
    { cc: 7, at: t => [0x30, 0x50 | t, 0] },
    { cc: 10, at: t => [0x30, 0x50 | t, 1] },
    { cc: 23, at: t => [0x30, 0x50 | t, 0x29], value: d => (d[0] ? 127 : 0) },
    { cc: 91, at: t => [0x31, 0x10 | t, 0x19] },
    { cc: 94, at: t => [0x31, 0x10 | t, 0x1a] },
    { cc: 25, at: t => [0x31, 0x10 | t, 0x1c], has: t => t < 7 },
    { cc: 65, at: t => [0x31, 0x10 | t, 0x1e] },
    { cc: 5, at: t => [0x31, 0x10 | t, 0x1f] },
    { cc: 26, at: t => [0x31, 0x10 | t, 0x23] },
    { cc: 73, at: t => [0x31, 0x10 | t, 0x2c] },
    // One controller, two parameters: the decay of a drum or sample, the decay and release of a synth sound.
    { cc: 75, at: t => [0x31, 0x10 | t, 0x2d], has: (t, type) => !longSound(t, type) },
    { cc: 75, at: t => [0x31, 0x10 | t, 0], has: (t, type) => longSound(t, type) },
    { cc: 74, at: t => [0x31, 0x10 | t, 0x36] },
    { cc: 71, at: t => [0x31, 0x10 | t, 0x37] },
    { cc: 21, at: t => [0x31, 0x10 | t, 0x48] },
    { cc: 20, at: t => [0x31, 0x10 | t, 0x4d] },
    { cc: 117, at: t => [0x31, 0x10 | t, 3] },
    { cc: 118, at: t => [0x31, 0x10 | t, 4] },
    { cc: 119, at: t => [0x31, 0x10 | t, 5] },
    { cc: 116, at: t => [0x48, t, 0], has: t => t === DX_TRACK },
    { cc: 27, at: t => [0x31, 0x50 | t, 0] },
    { cc: 29, at: t => [0x31, 0x50 | t, 8] },
    { cc: 28, at: t => [0x31, 0x50 | t, 0x14], value: d => Math.min(127, Math.round((d[0] * 128 + d[1]) * 127 / 200)) },   // 0-200 %
    { cc: 107, at: t => [1, 0x10 | t, 0x5c] },
    { cc: 108, at: t => [1, 0x10 | t, 0x5d] },
    { cc: 109, at: t => [1, 0x10 | t, 0x5e] },
    slider(102, 0, 0x59), slider(103, 0, 0x5a), slider(104, 0, 0x5b), slider(105, 1, 0x59), slider(106, 2, 0x59),
    slider(110, 0, 0x5f), slider(111, 0, 0x60), slider(112, 0, 0x61), slider(113, 1, 0x5f), slider(114, 1, 0x60), slider(115, 1, 0x61),
];
// Most effects of a track have the position of their second slider upside down there: controller 20 is read as 107 (each of the 85
// types measured on a SEQTRAK with controllers 20 and 100). The effects of the project have none like that.
const UPRIGHT = new Set([0, 256, 272, 320, 336, 544, 672, 1040, 1072, 1080, 1456, 1593, 1595, 1711, 1712]);
const INVERTED = { 107: type => type === 1456, 108: type => !UPRIGHT.has(type), 109: type => type === 1660 };
const longSound = (t, type) => (t < 7 ? type === SYNTH_TYPE : t <= DX_TRACK);
const typeAt = t => [1, 0x10 | t, 0x3c];

// The state of a track (from 0): { effects: { sndp: type }, controls: { cc: value }, sound: preset (from 1) or null }.
// What the instrument has no answer for is left out.
export async function trackState(link, track) {
    const effects = await trackEffects(link, track);   // no answer at all ends it here
    const [type] = await link.readAll([typeAt(track)], { missing: true });
    const wanted = CONTROLS.filter(c => !c.has || c.has(track, type?.[0] ?? DRUM_TYPE));
    const answers = await link.readAll(wanted.map(c => c.at(track)), { missing: true });
    const controls = {};
    wanted.forEach((control, i) => { if (answers[i]?.length) controls[control.cc] = (control.value ?? byte)(answers[i]); });
    for (const [cc, inverted] of Object.entries(INVERTED)) if (cc in controls && inverted(effects[EFFECT_SNDP.a])) controls[cc] = 127 - controls[cc];
    return { effects, controls, sound: await trackSound(link, track) };
}

// The tracks (from 0) that cut each other off when they are in one group (30 5t 08, 0: in none), as hats do: heard on a SEQTRAK.
const CHOKES = [[3, 4], [5, 6]], groupAt = t => [0x30, 0x50 | t, 8];   // Hat 1 and 2, Perc 1 and 2
const choked = groups => groups[0] !== 0 && groups[0] === groups[1];

export const CHOKE_PAIRS = CHOKES.map(pair => pair.map(t => t + 1));   // as people count them

/** Switches the choke of a track and its partner, on only when both are of one type; { track: on } of both, as the instrument has it then. */
export async function setChoke(link, track, on) {
    const at = CHOKES.findIndex(pair => pair.includes(track)), pair = CHOKES[at];
    if (!pair) throw new SequencerError(`track ${track + 1} has no choke: it is for the pairs ${CHOKES.map(p => p.map(t => t + 1).join(' and ')).join(', ')}`);
    if (on) {
        const [one, other] = (await link.readAll(pair.map(typeAt))).map(byte);
        if (one !== other) throw new SequencerError(`tracks ${pair.map(t => t + 1).join(' and ')} are of different types: they cut each other off only when both have the same type`);
    }
    const groups = async () => (await link.readAll(pair.map(groupAt))).map(byte);
    if (choked(await groups()) !== on) for (const t of pair) await link.write(groupAt(t), [on ? at + 1 : 0]);
    if (choked(await groups()) !== on) throw new SequencerError('The instrument did not take the choke');
    return Object.fromEntries(pair.map(t => [t, on]));
}

// What the instrument never tells: which tracks are muted ({ track: { cc: value } }), which cut each other off ({ track: on }), and the project it is in.
export async function quietState(link, tracks) {
    const mute = CONTROLS.find(c => c.cc === 23);
    const pairs = CHOKES.filter(pair => pair.every(t => tracks.includes(t)));
    const [current, ...rest] = await link.readAll([[1, 0x10, 0x15], ...tracks.map(mute.at), ...pairs.flat().map(groupAt)]);
    const muted = rest.slice(0, tracks.length), groups = rest.slice(tracks.length).map(byte);
    if (!current.length) throw new SequencerError('The instrument does not tell its project');
    const chokes = Object.fromEntries(pairs.flatMap((pair, i) => pair.map(t => [t, choked(groups.slice(i * 2, i * 2 + 2))])));
    return { project: current[0], chokes, controls: Object.fromEntries(tracks.map((t, i) => [t, { [mute.cc]: mute.value(muted[i]) }])) };
}

const byAddress = new Map();
for (const control of CONTROLS) {
    if (control.at(0)[0] === 1) continue;   // the slider positions are not told, their CCs are
    for (let t = 0; t < 11; t++) if (!control.has || control.cc === 75 || control.has(t)) byAddress.set(control.at(t).join(), { control, part: t + 1 });
}
// A Parameter Change that arrived unasked: { control: { part (from 1), cc, value } }, { changed: { part } } when an effect got
// another type and its amounts with it (those of the project belong to part 1), or null.
export function toldControl(bytes) {
    if (bytes.length < 11 || bytes[1] !== 0x43 || (bytes[2] & 0xf0) !== 0x10 || !MODEL.every((b, i) => bytes[3 + i] === b)) return null;
    const [h, m, l] = bytes.slice(6, 9), found = byAddress.get([h, m, l].join());
    if (found) return { control: { part: found.part, cc: found.control.cc, value: (found.control.value ?? byte)(bytes.slice(9, -1)) } };
    if (l === 0 && h === 0x31 && (m >> 4 === 2 || m >> 4 === 3)) return { changed: { part: (m & 15) + 1 } };
    if (l === 0 && h === 0x30 && m >= 0x41 && m <= 0x46) return { changed: { part: 1 } };
    return null;
}

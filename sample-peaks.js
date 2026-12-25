// The outline of audio: the lowest and highest value of each of up to COLUMNS parts of the same length, as a page draws it.
// As text: base64 of two signed bytes a part, against the loudest moment.
export const COLUMNS = 512;

export function peaksOf(pcm, columns = Math.min(COLUMNS, pcm.length)) {
    const low = new Float64Array(columns), high = new Float64Array(columns);
    let loudest = 1;
    for (let c = 0; c < columns; c++) {
        for (let i = Math.floor(c * pcm.length / columns), end = Math.max(i + 1, Math.floor((c + 1) * pcm.length / columns)); i < end; i++) { low[c] = Math.min(low[c], pcm[i]); high[c] = Math.max(high[c], pcm[i]); }
        loudest = Math.max(loudest, -low[c], high[c]);
    }
    const bytes = Buffer.alloc(columns * 2);
    for (let c = 0; c < columns; c++) { bytes.writeInt8(Math.round(low[c] / loudest * 127), c * 2); bytes.writeInt8(Math.round(high[c] / loudest * 127), c * 2 + 1); }
    return bytes.toString('base64');
}

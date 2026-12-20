import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// For tests: a devices folder of their own with every configuration of library/ imported, as on a new router. The
// worker's code reads the same folder, and the registry of synth-catalog.js knows the devices.
export const LIBRARY = new URL('../library/', import.meta.url).pathname;
export const DEVICES = mkdtempSync(join(tmpdir(), 'midirouter-devices-'));
process.env.MIDIROUTER_DEVICES = DEVICES;
process.on('exit', () => rmSync(DEVICES, { recursive: true, force: true }));

const { DeviceCatalog } = await import('../device-catalog.js');
export const catalog = new DeviceCatalog(DEVICES);
catalog.importLibrary(LIBRARY);

/** A file of the folder: mapOf('korg_nts1'), mapOf('korg_nts1', 'presets'). */
export const mapOf = (id, folder = '') => JSON.parse(readFileSync(join(DEVICES, folder, `${id}.json`), 'utf8'));

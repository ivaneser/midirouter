import { join } from 'node:path';

// This machine's instruments (git-ignored) and the configuration files a new router starts with.
export const devicesFolder = () => process.env.MIDIROUTER_DEVICES || join(import.meta.dirname, 'device_maps');
export const libraryFolder = () => process.env.MIDIROUTER_LIBRARY || join(import.meta.dirname, 'library');

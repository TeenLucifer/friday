import path from 'node:path';

import { resolveFridayDataDir } from './data-dir.js';

/** Global storage folder for uploaded chat image attachments (`~/.friday/assets`, falling back to `~/.cloudcli/assets`). */
export function getGlobalImageAssetsDir(): string {
  return path.join(resolveFridayDataDir(), 'assets');
}

/** Normalizes Windows separators so stored references stay portable. */
export function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

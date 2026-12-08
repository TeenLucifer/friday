import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FRIDAY_DATA_DIR_NAME = '.friday';
export const LEGACY_CLOUDCLI_DATA_DIR_NAME = '.cloudcli';

export type ResolveFridayDataDirOptions = {
  /** Override home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Override environment variables map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Override filesystem existence probe (defaults to `fs.existsSync`). */
  existsSync?: (targetPath: string) => boolean;
};

/**
 * Resolves the active FRIDAY user-level data directory (`~/.friday` by default).
 *
 * Resolution priority:
 * 1. Explicit `FRIDAY_DATA_DIR` environment variable;
 * 2. Legacy `FRIDAY_CONFIG_DIR` / `CLOUDCLI_DATA_DIR` / `CLOUDCLI_CONFIG_DIR` overrides;
 * 3. `~/.friday` if it already exists OR if `~/.cloudcli` does not exist;
 * 4. Seamless legacy fallback to `~/.cloudcli` when `~/.friday` has not been created yet
 *    and `~/.cloudcli` already exists on disk (zero-downtime upgrade for existing hosts).
 */
export function resolveFridayDataDir(options: ResolveFridayDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const checkExists = options.existsSync ?? fs.existsSync;

  const envOverride =
    env.FRIDAY_DATA_DIR?.trim()
    || env.FRIDAY_CONFIG_DIR?.trim()
    || env.CLOUDCLI_DATA_DIR?.trim()
    || env.CLOUDCLI_CONFIG_DIR?.trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }

  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const fridayDir = path.join(resolvedHome, FRIDAY_DATA_DIR_NAME);
  if (checkExists(fridayDir)) {
    return fridayDir;
  }

  const legacyDir = path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_NAME);
  if (checkExists(legacyDir)) {
    return legacyDir;
  }

  return fridayDir;
}

/** Joins path segments inside the resolved FRIDAY data directory. */
export function resolveFridayDataPath(...segments: string[]): string {
  return path.join(resolveFridayDataDir(), ...segments);
}

/**
 * Resolves the active SQLite database path:
 * honors explicit `DATABASE_PATH`, otherwise `<resolveFridayDataDir()>/auth.db`.
 */
export function resolveFridayDatabasePath(options: ResolveFridayDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = env.DATABASE_PATH?.trim();
  if (explicit) {
    return explicit;
  }
  return path.join(resolveFridayDataDir(options), 'auth.db');
}

/**
 * Returns deduplicated asset directories that should be considered readable:
 * active data dir's `assets/` first, plus both `~/.friday/assets` and `~/.cloudcli/assets`
 * so legacy uploaded images remain readable across migration.
 */
export function listFridayAssetDirectories(options: ResolveFridayDataDirOptions = {}): string[] {
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const candidates = [
    path.join(resolveFridayDataDir(options), 'assets'),
    path.join(resolvedHome, FRIDAY_DATA_DIR_NAME, 'assets'),
    path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_NAME, 'assets'),
  ];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(resolved);
  }
  return unique;
}

export {
  buildAugmentedCliEnv,
  getPathEnvKey,
  resolveAgyDataDir,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
  resolveWorkbenchRoot,
  type BuildAugmentedCliEnvOptions,
  type ResolveCliPathOptions,
} from './cli-paths.js';

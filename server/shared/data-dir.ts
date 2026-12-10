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
  /** Override argv array when detecting test runner context (defaults to `process.argv` when `env` is not overridden). */
  argv?: readonly string[];
  /** Override execArgv array when detecting test runner context (defaults to `process.execArgv` when `env` is not overridden). */
  execArgv?: readonly string[];
  /** Override filesystem existence probe (defaults to `fs.existsSync`). */
  existsSync?: (targetPath: string) => boolean;
};

/**
 * Returns true when running inside a test runner (`NODE_ENV === 'test'`, `NODE_TEST_CONTEXT`,
 * `VITEST`, or Node/tsx `--test` CLI flag).
 *
 * When a caller explicitly supplies a synthetic `options.env` (e.g. unit tests verifying
 * non-test host resolution with `env: {}`), only the explicitly supplied `env`/`argv`/`execArgv`
 * are inspected so host path tests are not polluted by the outer test runner's flags.
 */
export function isTestEnvironment(options: {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  execArgv?: readonly string[];
} = {}): boolean {
  const hasExplicitEnv = options.env !== undefined;
  const env = options.env ?? process.env;
  if (
    env.NODE_ENV === 'test'
    || Boolean(env.NODE_TEST_CONTEXT)
    || Boolean(env.VITEST)
  ) {
    return true;
  }

  const argv = options.argv ?? (hasExplicitEnv ? [] : process.argv);
  const execArgv = options.execArgv ?? (hasExplicitEnv ? [] : process.execArgv);
  return argv.includes('--test') || execArgv.includes('--test');
}

/**
 * Returns true if `candidatePath` points to the real user-level production database
 * (`~/.cloudcli/auth.db` or `~/.friday/auth.db`).
 */
export function isRealUserDatabasePath(
  candidatePath: string,
  homeDir: string = os.homedir(),
): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed === ':memory:') return false;
  const resolvedCandidate = path.resolve(trimmed);
  const resolvedHome = path.resolve(homeDir);
  const prodPaths = [
    path.resolve(path.join(resolvedHome, FRIDAY_DATA_DIR_NAME, 'auth.db')),
    path.resolve(path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_NAME, 'auth.db')),
  ];
  const normalize = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const normalizedCandidate = normalize(resolvedCandidate);
  return prodPaths.some((prodPath) => normalize(prodPath) === normalizedCandidate);
}

/**
 * Returns a process-isolated SQLite database path inside `os.tmpdir()` for test runs,
 * guaranteeing backend tests never read or write the user's real `~/.cloudcli/auth.db` or `~/.friday/auth.db`.
 */
export function resolveIsolatedTestDatabasePath(pid: number = process.pid): string {
  return path.join(os.tmpdir(), 'friday-test-db', `auth-${pid}.db`);
}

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
 * - In test environments (`NODE_ENV === 'test'`, `NODE_TEST_CONTEXT`, or `--test`),
 *   honors an explicit isolated `DATABASE_PATH` (never real `~/.cloudcli/auth.db` or `~/.friday/auth.db`),
 *   otherwise automatically isolates into `os.tmpdir()/friday-test-db/auth-<pid>.db`.
 * - In normal runtime, honors explicit `DATABASE_PATH`, otherwise `<resolveFridayDataDir()>/auth.db`.
 */
export function resolveFridayDatabasePath(options: ResolveFridayDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = env.DATABASE_PATH?.trim();
  const inTest = isTestEnvironment(options);
  if (inTest) {
    if (explicit && !isRealUserDatabasePath(explicit, options.homeDir)) {
      return explicit;
    }
    return resolveIsolatedTestDatabasePath();
  }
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

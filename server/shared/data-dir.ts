import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isNonEmptyFile } from '@/shared/fs-utils.js';

export const FRIDAY_DATA_DIR_NAME = '.friday';
/**
 * Legacy pre-unification directory name. Kept ONLY for:
 * - security denylists (preventing editor/git/file-tree reads of legacy secrets),
 * - test-isolation guardrails,
 * - fail-fast startup guardrails against silently creating an empty `~/.friday/auth.db`,
 * - the one-shot offline migration tool.
 * Runtime code MUST NEVER fall back to `.cloudcli`.
 */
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

function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInsideDir(candidatePath: string, rootDir: string): boolean {
  const normCandidate = normalizePathForCompare(candidatePath);
  const normRoot = normalizePathForCompare(rootDir);
  const rel = path.relative(normRoot, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Returns true if `candidatePath` points to (or inside) the real user-level production data
 * directory (`~/.friday` or legacy `~/.cloudcli`).
 */
export function isRealUserDataDir(
  candidatePath: string,
  homeDir: string = os.homedir(),
): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;
  const resolvedHome = path.resolve(homeDir);
  const prodDirs = [
    path.join(resolvedHome, FRIDAY_DATA_DIR_NAME),
    path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_NAME),
  ];
  return prodDirs.some((prodDir) => isSameOrInsideDir(trimmed, prodDir));
}

/**
 * Returns true if `candidatePath` points to the real user-level production database
 * (`~/.friday/auth.db` or legacy `~/.cloudcli/auth.db`).
 */
export function isRealUserDatabasePath(
  candidatePath: string,
  homeDir: string = os.homedir(),
): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed === ':memory:') return false;
  const resolvedHome = path.resolve(homeDir);
  const prodPaths = [
    path.join(resolvedHome, FRIDAY_DATA_DIR_NAME, 'auth.db'),
    path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_NAME, 'auth.db'),
  ];
  const normalizedCandidate = normalizePathForCompare(trimmed);
  return prodPaths.some((prodPath) => normalizePathForCompare(prodPath) === normalizedCandidate);
}

/**
 * Returns a process-isolated data directory inside `os.tmpdir()` for test runs,
 * guaranteeing tests never read or mutate the user's real `~/.friday` or `~/.cloudcli`.
 */
export function resolveIsolatedTestDataDir(pid: number = process.pid): string {
  return path.join(os.tmpdir(), 'friday-test-data', `data-${pid}`);
}

/**
 * Returns a process-isolated SQLite database path inside `os.tmpdir()` for test runs,
 * guaranteeing backend tests never read or write the user's real `~/.friday/auth.db` or `~/.cloudcli/auth.db`.
 */
export function resolveIsolatedTestDatabasePath(pid: number = process.pid): string {
  return path.join(os.tmpdir(), 'friday-test-db', `auth-${pid}.db`);
}

function isTempDirectory(dirPath: string): boolean {
  const candidates = [os.tmpdir(), '/tmp', '/private/tmp'];
  return candidates.some((tmpRoot) => isSameOrInsideDir(dirPath, tmpRoot));
}

/**
 * Resolves the active FRIDAY user-level data directory (`~/.friday` by default).
 *
 * Strict runtime policy (zero legacy `.cloudcli` fallback):
 * 1. In test environments, honors an explicit isolated `FRIDAY_DATA_DIR` (never real `~/.friday` or `~/.cloudcli`),
 *    or `<homeDir>/.friday` when `homeDir` / `HOME` is already isolated under `os.tmpdir()`,
 *    otherwise automatically isolates into `os.tmpdir()/friday-test-data/data-<pid>`.
 * 2. In normal runtime, honors explicit `FRIDAY_DATA_DIR`, otherwise ALWAYS returns `<home>/.friday`.
 */
export function resolveFridayDataDir(options: ResolveFridayDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = env.FRIDAY_DATA_DIR?.trim();
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const inTest = isTestEnvironment(options);
  if (inTest) {
    if (explicit && !isRealUserDataDir(explicit, options.homeDir)) {
      return path.resolve(explicit);
    }
    if (isTempDirectory(resolvedHome)) {
      return path.join(resolvedHome, FRIDAY_DATA_DIR_NAME);
    }
    return resolveIsolatedTestDataDir();
  }
  if (explicit) {
    return path.resolve(explicit);
  }
  return path.join(resolvedHome, FRIDAY_DATA_DIR_NAME);
}

/** Joins path segments inside the resolved FRIDAY data directory. */
export function resolveFridayDataPath(...segments: string[]): string {
  return path.join(resolveFridayDataDir(), ...segments);
}

/**
 * Resolves the active SQLite database path:
 * - In test environments (`NODE_ENV === 'test'`, `NODE_TEST_CONTEXT`, or `--test`),
 *   honors an explicit isolated `DATABASE_PATH` (never real `~/.friday/auth.db` or `~/.cloudcli/auth.db`),
 *   otherwise ALWAYS isolates into `os.tmpdir()/friday-test-db/auth-<pid>.db` (even if `FRIDAY_DATA_DIR`
 *   points outside `os.tmpdir()`).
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

const LEGACY_DATA_EVIDENCE_FILES = [
  'auth.db',
  'auth.db-wal',
  'nodes.json',
  'node-token',
  'local-dispatch-token',
  'desktop.json',
  'config.json',
] as const;

const LEGACY_DATA_EVIDENCE_DIRS = [
  'assets',
  'sync-blobs',
  'mcp-actor-configs',
  'extensions',
] as const;

function findNonEmptyFileInDir(dirPath: string, maxDepth = 4): string | null {
  if (maxDepth < 0) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isFile()) {
      if (isNonEmptyFile(full)) return full;
    } else if (entry.isDirectory()) {
      const nested = findNonEmptyFileInDir(full, maxDepth - 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Detects whether a legacy `<home>/.cloudcli` directory holds concrete FRIDAY data
 * (either a non-empty `auth.db` / `auth.db-wal`, OR explicit legacy FRIDAY config/token/asset
 * artifacts such as Windows split-DB hosts where `.cloudcli/auth.db` is a 0-byte placeholder).
 * Returns the first concrete evidence path found, or `null` for fresh/empty hosts.
 */
function findUnmigratedLegacyEvidence(
  legacyDir: string,
  customExistsSync?: (targetPath: string) => boolean,
): string | null {
  for (const fileName of LEGACY_DATA_EVIDENCE_FILES) {
    const candidate = path.join(legacyDir, fileName);
    if (isNonEmptyFile(candidate, customExistsSync)) {
      return candidate;
    }
  }
  if (customExistsSync) {
    return null;
  }
  for (const dirName of LEGACY_DATA_EVIDENCE_DIRS) {
    const found = findNonEmptyFileInDir(path.join(legacyDir, dirName));
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * Fail-fast startup guardrail: refuses to silently boot an empty or missing `~/.friday/auth.db`
 * (including 0-byte placeholders OR explicit `FRIDAY_DATA_DIR`/`DATABASE_PATH` overrides that
 * still point to `<home>/.friday`) while an unmigrated legacy `~/.cloudcli` directory contains
 * concrete FRIDAY data (non-empty `auth.db` OR split-DB host config/token/assets artifacts).
 * Already-migrated hosts, brand-new users, explicit non-empty DB paths, and genuinely separate
 * isolated directories (outside `<home>/.friday`) are allowed freely.
 */
export function assertNoUnmigratedLegacyDataDir(options: ResolveFridayDataDirOptions = {}): void {
  if (isTestEnvironment(options)) return;
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const defaultFridayDir = path.join(resolvedHome, FRIDAY_DATA_DIR_NAME);
  const defaultFridayDbPath = path.join(defaultFridayDir, 'auth.db');
  const legacyDir = path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_NAME);

  const resolvedDataDir = resolveFridayDataDir(options);
  const resolvedDbPath = resolveFridayDatabasePath(options);
  const targetsDefaultHome =
    isSameOrInsideDir(resolvedDataDir, defaultFridayDir)
    || (resolvedDbPath !== ':memory:'
      && (isSameOrInsideDir(resolvedDbPath, defaultFridayDir)
        || normalizePathForCompare(resolvedDbPath) === normalizePathForCompare(defaultFridayDbPath)));

  if (!targetsDefaultHome) {
    return;
  }

  const targetDbToCheck = resolvedDbPath === ':memory:' ? defaultFridayDbPath : resolvedDbPath;
  const hasMigratedDb = isNonEmptyFile(targetDbToCheck, options.existsSync);
  const legacyEvidence = findUnmigratedLegacyEvidence(legacyDir, options.existsSync);
  if (!hasMigratedDb && legacyEvidence) {
    const error = new Error(
      `[FRIDAY] Refusing to start with a missing or empty database at ${targetDbToCheck} because unmigrated legacy data exists at ${legacyEvidence}. Run the one-shot offline migration first: node scripts/migrate-friday-data.mjs`,
    ) as Error & { code?: string };
    error.code = 'UNMIGRATED_LEGACY_DATA_DIR';
    throw error;
  }
}

/**
 * Returns the active readable asset directory (`<resolveFridayDataDir()>/assets`).
 * Strictly bound to the active `.friday` (or isolated `FRIDAY_DATA_DIR`) directory with
 * zero fallback to `~/.cloudcli/assets`.
 */
export function listFridayAssetDirectories(options: ResolveFridayDataDirOptions = {}): string[] {
  return [path.resolve(path.join(resolveFridayDataDir(options), 'assets'))];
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

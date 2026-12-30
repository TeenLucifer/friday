import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expandHomePath } from '@/shared/fs-utils.js';

const FRIDAY_DATA_DIR_SEGMENT = '.friday';
const LEGACY_CLOUDCLI_DATA_DIR_SEGMENT = '.cloudcli';

export type ResolveCliPathOptions = {
  /** Override home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Override environment variables map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
};

export type ResolveWorkbenchLayoutOptions = ResolveCliPathOptions & {
  /** Override OS platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override filesystem directory probe (defaults to checking `fs.statSync(p).isDirectory()`). */
  isDirectorySync?: (targetPath: string) => boolean;
  /** Override UTF-8 file read probe for `desktop.json` / `desktop-config.json`. */
  readFileSync?: (targetPath: string, encoding: 'utf8') => string;
};

export type WorkbenchLayoutSource =
  | 'env'
  | 'desktop_config'
  | 'legacy_dir'
  | 'friday_data_dir';

export type WorkbenchLayout = {
  workbenchRoot: string;
  tasksRoot: string;
  agentsRoot: string;
  fridayDataDir: string;
  isLegacyWorkbench: boolean;
  source: WorkbenchLayoutSource;
};

export type BuildAugmentedCliEnvOptions = {
  /** Override base environment map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Override home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Override platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Prioritize existing user npm global bin directories ahead of other PATH entries. */
  prioritizeNpmGlobal?: boolean;
};

function readTrimmedEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readCaseInsensitiveEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const target = key.toLowerCase();
  const matchedKey = Object.keys(env).find((entry) => entry.toLowerCase() === target);
  return matchedKey ? env[matchedKey] : undefined;
}

function defaultIsDirectorySync(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function normalizeComparablePath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathImpl.resolve(targetPath);
  const root = pathImpl.parse(resolved).root;
  const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, '');
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function areComparablePathsEqual(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return normalizeComparablePath(left, platform) === normalizeComparablePath(right, platform);
}

function isInsideComparableRoot(
  rootPath: string,
  targetPath: string,
  options?: { allowEqual?: boolean; platform?: NodeJS.Platform },
): boolean {
  const platform = options?.platform ?? process.platform;
  const allowEqual = options?.allowEqual ?? false;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolvedRoot = normalizeComparablePath(rootPath, platform);
  const resolvedTarget = normalizeComparablePath(targetPath, platform);
  const relative = pathImpl.relative(resolvedRoot, resolvedTarget);
  if (relative === '') {
    return allowEqual;
  }
  return relative !== '..' && !relative.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(relative);
}

function readDesktopConfiguredWorkspaceDir(
  fridayDataDir: string,
  homeDir: string,
  readFileSyncFn: (targetPath: string, encoding: 'utf8') => string,
): string | null {
  const configCandidates = [
    path.join(fridayDataDir, 'desktop.json'),
    path.join(fridayDataDir, 'desktop-config.json'),
  ];
  for (const configPath of configCandidates) {
    try {
      const raw = readFileSyncFn(configPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rawDir = (parsed as { workspaceDir?: unknown }).workspaceDir;
        if (typeof rawDir === 'string' && rawDir.trim()) {
          return path.resolve(expandHomePath(rawDir.trim(), homeDir));
        }
      }
    } catch {
      // Missing or invalid config falls through to next candidate.
    }
  }
  return null;
}

function hasLegacyWorkbenchMarkers(
  candidateDir: string,
  isDirSync: (targetPath: string) => boolean,
): boolean {
  return (
    isDirSync(path.join(candidateDir, 'tasks'))
    || isDirSync(path.join(candidateDir, 'agents'))
  );
}

function isTestRunnerContext(env: NodeJS.ProcessEnv, hasExplicitEnv: boolean): boolean {
  if (env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT) || Boolean(env.VITEST)) {
    return true;
  }
  if (hasExplicitEnv) return false;
  return process.argv.includes('--test') || process.execArgv.includes('--test');
}

function isTempDirPath(dirPath: string): boolean {
  const candidates = expandWithRealpath([os.tmpdir(), '/tmp', '/private/tmp']);
  return candidates.some((tmpRoot) => isInsideComparableRoot(tmpRoot, dirPath, { allowEqual: true }));
}

function resolveEffectiveFridayDataDir(options: ResolveCliPathOptions = {}): string {
  const hasExplicitEnv = options.env !== undefined;
  const env = options.env ?? process.env;
  const explicit = readTrimmedEnv(env, 'FRIDAY_DATA_DIR');
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  if (isTestRunnerContext(env, hasExplicitEnv)) {
    const prodDirs = [
      path.join(resolvedHome, FRIDAY_DATA_DIR_SEGMENT),
      path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_SEGMENT),
    ];
    if (explicit && !prodDirs.some((dir) => isInsideComparableRoot(dir, explicit, { allowEqual: true }))) {
      return path.resolve(explicit);
    }
    if (isTempDirPath(resolvedHome)) {
      return path.join(resolvedHome, FRIDAY_DATA_DIR_SEGMENT);
    }
    return path.join(os.tmpdir(), 'friday-test-data', `data-${process.pid}`);
  }
  if (explicit) {
    return path.resolve(explicit);
  }
  return path.join(resolvedHome, FRIDAY_DATA_DIR_SEGMENT);
}

/**
 * Resolves the active FRIDAY workbench layout while remaining 100% backward-compatible with
 * legacy fixed-workbench machines.
 *
 * Resolution precedence:
 * 1. Explicit `WORKBENCH_ROOT` -> `WORKSPACES_ROOT` environment override.
 * 2. Explicit `workspaceDir` in `<fridayDataDir>/desktop.json` or `desktop-config.json`.
 * 3. Existing legacy `~/workbench` (or `D:\workbench` on Windows) containing `tasks/` or `agents/`.
 * 4. Fresh-install default: `<fridayDataDir>` (`~/.friday`, honoring `FRIDAY_DATA_DIR`) with
 *    `tasksRoot = <fridayDataDir>/tasks`, `agentsRoot = <fridayDataDir>/agents`, and
 *    `isLegacyWorkbench = false`.
 */
export function resolveWorkbenchLayout(options: ResolveWorkbenchLayoutOptions = {}): WorkbenchLayout {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const isDirSync = options.isDirectorySync ?? defaultIsDirectorySync;
  const readFileSyncFn = options.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc));
  const fridayDataDir = path.resolve(
    resolveEffectiveFridayDataDir({
      homeDir: resolvedHome,
      env: options.env,
    }),
  );

  const buildLayout = (root: string, source: WorkbenchLayoutSource): WorkbenchLayout => {
    const resolvedRoot = path.resolve(root);
    const isLegacyWorkbench = !areComparablePathsEqual(resolvedRoot, fridayDataDir, platform);
    return {
      workbenchRoot: resolvedRoot,
      tasksRoot: path.join(resolvedRoot, 'tasks'),
      agentsRoot: path.join(resolvedRoot, 'agents'),
      fridayDataDir,
      isLegacyWorkbench,
      source,
    };
  };

  const envOverride = readTrimmedEnv(env, 'WORKBENCH_ROOT') || readTrimmedEnv(env, 'WORKSPACES_ROOT');
  if (envOverride) {
    return buildLayout(expandHomePath(envOverride, resolvedHome), 'env');
  }

  const desktopWorkspaceDir = readDesktopConfiguredWorkspaceDir(fridayDataDir, resolvedHome, readFileSyncFn);
  if (desktopWorkspaceDir) {
    return buildLayout(desktopWorkspaceDir, 'desktop_config');
  }

  const legacyCandidates = [path.join(resolvedHome, 'workbench')];
  if (platform === 'win32') {
    const winLegacy = 'D:\\workbench';
    if (!areComparablePathsEqual(winLegacy, legacyCandidates[0], platform)) {
      legacyCandidates.push(winLegacy);
    }
  }
  for (const candidate of legacyCandidates) {
    if (hasLegacyWorkbenchMarkers(candidate, isDirSync)) {
      return {
        workbenchRoot: path.resolve(candidate),
        tasksRoot: path.join(path.resolve(candidate), 'tasks'),
        agentsRoot: path.join(path.resolve(candidate), 'agents'),
        fridayDataDir,
        isLegacyWorkbench: true,
        source: 'legacy_dir',
      };
    }
  }

  return {
    workbenchRoot: fridayDataDir,
    tasksRoot: path.join(fridayDataDir, 'tasks'),
    agentsRoot: path.join(fridayDataDir, 'agents'),
    fridayDataDir,
    isLegacyWorkbench: false,
    source: 'friday_data_dir',
  };
}

/**
 * Resolves the canonical FRIDAY workbench root directory.
 *
 * Priority: `WORKBENCH_ROOT` -> `WORKSPACES_ROOT` -> `desktop.json` `workspaceDir` ->
 * existing legacy `~/workbench/{tasks,agents}` -> `~/.friday` (`FRIDAY_DATA_DIR`).
 */
export function resolveWorkbenchRoot(options: ResolveWorkbenchLayoutOptions = {}): string {
  return resolveWorkbenchLayout(options).workbenchRoot;
}

/**
 * Returns the workspace roots allowed for read/editor-sync/git/reveal under a given layout.
 *
 * CRITICAL SECURITY INVARIANT: when `isLegacyWorkbench === false`, `workbenchRoot` equals
 * `~/.friday` and MUST NEVER be added to file allowlists — only its `tasks/` and `agents/`
 * document subdirectories are returned.
 */
export function listAllowedWorkspaceDocRoots(layout: Pick<WorkbenchLayout, 'workbenchRoot' | 'tasksRoot' | 'agentsRoot' | 'isLegacyWorkbench'>): string[] {
  if (layout.isLegacyWorkbench) {
    return Array.from(new Set([layout.workbenchRoot, layout.tasksRoot, layout.agentsRoot]));
  }
  return Array.from(new Set([layout.tasksRoot, layout.agentsRoot]));
}

export const SENSITIVE_SYSTEM_ROOTS: readonly string[] = [
  '/etc',
  '/private/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/dev',
  '/proc',
  '/sys',
  '/boot',
  '/root',
  '/lib',
  '/lib64',
  '/run',
  '/System',
  '/var/db',
  '/private/var/db',
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\System Volume Information',
  'C:\\$Recycle.Bin',
];

export const SENSITIVE_HOME_DIRECTORIES: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
];

export const SENSITIVE_HOME_FILES: readonly string[] = [
  '.netrc',
  '.npmrc',
  '.git-credentials',
  '.pypirc',
  '.bash_history',
  '.zsh_history',
];

export const SENSITIVE_BROWSE_HIDDEN_NAMES: ReadonlySet<string> = new Set([
  FRIDAY_DATA_DIR_SEGMENT,
  LEGACY_CLOUDCLI_DATA_DIR_SEGMENT,
  ...SENSITIVE_HOME_DIRECTORIES,
  ...SENSITIVE_HOME_FILES,
]);

const SENSITIVE_KEY_BASENAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const FRIDAY_INTERNAL_SECRET_FILENAMES = new Set([
  'auth.db',
  'auth.db-wal',
  'auth.db-shm',
  'node-token',
  'local-dispatch-token',
  'nodes.json',
  'desktop.json',
  'desktop-config.json',
  'local-server.json',
]);

/** Returns true if a filename inside `.friday` / `.cloudcli` represents an internal secret, token, DB, or private key. */
export function isSensitiveFridaySecretFilename(
  fileName: string,
  options?: { strictTokenMatch?: boolean },
): boolean {
  const lower = fileName.trim().toLowerCase();
  if (!lower) return false;
  if (FRIDAY_INTERNAL_SECRET_FILENAMES.has(lower)) return true;
  if (options?.strictTokenMatch && lower.includes('token')) return true;
  return (
    lower.endsWith('.db')
    || lower.endsWith('.db-wal')
    || lower.endsWith('.db-shm')
    || lower.endsWith('.sqlite')
    || lower.endsWith('.sqlite3')
    || lower.endsWith('.key')
    || lower.endsWith('.pem')
    || lower.endsWith('.p12')
    || lower.endsWith('.pfx')
  );
}

function expandWithRealpath(paths: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    expanded.add(resolved);
    try {
      expanded.add(fs.realpathSync(resolved));
    } catch {
      // Directory may not exist yet; lexical path still participates in checks.
    }
  }
  return Array.from(expanded);
}

/**
 * Returns true if `candidatePath` is strictly inside an allowed subdirectory of the FRIDAY data dir:
 * - `<fridayDataDir>/tasks` or `<fridayDataDir>/tasks/**`
 * - `<fridayDataDir>/agents` or `<fridayDataDir>/agents/**`
 * - (when `allowAssets !== false`) strictly inside `safeAssetRoots` (e.g. `<fridayDataDir>/assets/**`)
 *
 * NEVER returns true for `<fridayDataDir>` root itself, `~/.cloudcli` non-asset paths,
 * `quota-accounts/*`, `mcp-actor-configs/*`, `backups/*`, `logs/*`, `sync-blobs/*`,
 * `auth.db*`, `node-token`, `local-dispatch-token`, `nodes.json`, `desktop*.json`, or keys.
 */
export function isAllowedFridayDataSubpath(
  candidatePath: string,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    fridayDataDir?: string;
    safeAssetRoots?: readonly string[];
    allowAssets?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const resolvedCandidate = path.resolve(candidatePath);
  const baseName = path.basename(resolvedCandidate);
  const safeAssetRoots = expandWithRealpath(options.safeAssetRoots ?? []);
  const allowAssets = options.allowAssets !== false;

  if (isSensitiveFridaySecretFilename(baseName)) {
    return false;
  }

  const inSafeAssetRoot = allowAssets && safeAssetRoots.some((assetRoot) =>
    isInsideComparableRoot(assetRoot, resolvedCandidate, { allowEqual: false, platform }),
  );
  if (inSafeAssetRoot) {
    return !isSensitiveFridaySecretFilename(baseName, { strictTokenMatch: true });
  }

  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const activeDataDir = path.resolve(
    options.fridayDataDir ?? resolveEffectiveFridayDataDir({ homeDir: resolvedHome, env: options.env }),
  );
  const canonicalDataDirs = expandWithRealpath([
    activeDataDir,
    path.join(resolvedHome, FRIDAY_DATA_DIR_SEGMENT),
  ]);
  const allowedDocRoots = canonicalDataDirs.flatMap((dir) => [
    path.join(dir, 'tasks'),
    path.join(dir, 'agents'),
  ]);

  const segments = resolvedCandidate.split(/[\\/]+/).map((s) => s.toLowerCase());
  if (segments.includes(LEGACY_CLOUDCLI_DATA_DIR_SEGMENT)) {
    return false;
  }

  // Every `.friday` path segment in the candidate must be immediately followed by an allowed subdir.
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] !== FRIDAY_DATA_DIR_SEGMENT) continue;
    const nextSegment = segments[i + 1];
    if (nextSegment === 'tasks' || nextSegment === 'agents') continue;
    if (allowAssets && nextSegment === 'assets' && segments.length > i + 2) {
      if (!isSensitiveFridaySecretFilename(baseName, { strictTokenMatch: true })) continue;
    }
    return false;
  }

  const inAllowedDocRoot = allowedDocRoots.some((docRoot) =>
    isInsideComparableRoot(docRoot, resolvedCandidate, { allowEqual: true, platform }),
  );
  if (inAllowedDocRoot) {
    return true;
  }

  const fridayIdx = segments.lastIndexOf(FRIDAY_DATA_DIR_SEGMENT);
  if (fridayIdx !== -1) {
    const nextSegment = segments[fridayIdx + 1];
    if (nextSegment === 'tasks' || nextSegment === 'agents') {
      return true;
    }
    if (allowAssets && nextSegment === 'assets' && segments.length > fridayIdx + 2) {
      return !isSensitiveFridaySecretFilename(baseName, { strictTokenMatch: true });
    }
  }

  return false;
}

/**
 * Unified read/access security guard shared across file-tree, editor-sync, git-file-gutter, and tasks.
 *
 * Blocks:
 * - System-critical OS directories (`/etc`, `/proc`, `/sys`, `/dev`, `/System`, `C:\Windows`, etc.)
 * - Sensitive home credential directories & files (`~/.ssh`, `~/.aws`, `~/.gnupg`, `id_rsa`, etc.)
 * - `~/.cloudcli` (except explicit `safeAssetRoots` when `allowAssets !== false`)
 * - `~/.friday` root and ALL non-doc internal subpaths (`auth.db*`, `quota-accounts/*`,
 *   `local-dispatch-token`, `node-token`, `nodes.json`, `desktop*.json`, `mcp-actor-configs/*`,
 *   `backups/*`, `logs/*`, etc.), while precisely allowing `tasks/`, `agents/`, and `safeAssetRoots`.
 */
export function isSensitiveFridayOrSystemPath(
  candidatePath: string,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    fridayDataDir?: string;
    safeAssetRoots?: readonly string[];
    allowFridayDocs?: boolean;
    allowAssets?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const trimmed = candidatePath.trim();
  if (!trimmed) return true;

  const resolvedCandidate = path.resolve(trimmed);
  for (const sensitiveRoot of SENSITIVE_SYSTEM_ROOTS) {
    const isWinRoot = /^[A-Za-z]:\\/.test(sensitiveRoot);
    if (isWinRoot && platform !== 'win32') continue;
    if (!isWinRoot && platform === 'win32') continue;
    if (isInsideComparableRoot(sensitiveRoot, resolvedCandidate, { allowEqual: true, platform })) {
      return true;
    }
  }

  const baseName = path.basename(resolvedCandidate).toLowerCase();
  if (SENSITIVE_KEY_BASENAMES.has(baseName)) {
    return true;
  }

  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const homeRoots = expandWithRealpath([resolvedHome]);
  for (const homeRoot of homeRoots) {
    for (const dirName of SENSITIVE_HOME_DIRECTORIES) {
      if (isInsideComparableRoot(path.join(homeRoot, dirName), resolvedCandidate, { allowEqual: true, platform })) {
        return true;
      }
    }
    for (const fileName of SENSITIVE_HOME_FILES) {
      if (isInsideComparableRoot(path.join(homeRoot, fileName), resolvedCandidate, { allowEqual: true, platform })) {
        return true;
      }
    }
  }

  const activeDataDir = path.resolve(
    options.fridayDataDir ?? resolveEffectiveFridayDataDir({ homeDir: resolvedHome, env: options.env }),
  );
  const dataDirs = expandWithRealpath([
    activeDataDir,
    path.join(resolvedHome, FRIDAY_DATA_DIR_SEGMENT),
    path.join(resolvedHome, LEGACY_CLOUDCLI_DATA_DIR_SEGMENT),
  ]);

  const insideKnownDataDir = dataDirs.some((dataDir) =>
    isInsideComparableRoot(dataDir, resolvedCandidate, { allowEqual: true, platform }),
  );
  const segments = resolvedCandidate.split(/[\\/]+/).map((segment) => segment.toLowerCase());
  const hasHiddenDataSegment = segments.some(
    (segment) => segment === FRIDAY_DATA_DIR_SEGMENT || segment === LEGACY_CLOUDCLI_DATA_DIR_SEGMENT,
  );

  if (insideKnownDataDir || hasHiddenDataSegment) {
    if (options.allowFridayDocs === false) {
      return true;
    }
    return !isAllowedFridayDataSubpath(resolvedCandidate, options);
  }

  return false;
}

/**
 * Returns true if `candidatePath` is a filesystem root (`/`, `C:\`, UNC root), `$HOME` itself,
 * or a broad top-level container directory (`/tmp`, `/Users`, `/home`, `C:\Users`, `os.tmpdir()`)
 * that must never be mounted directly as a project folder.
 */
export function isFilesystemOrBroadRoot(
  candidatePath: string,
  options: {
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const trimmed = candidatePath.trim();
  if (!trimmed) return true;

  // Reject POSIX root & Windows drive/UNC roots regardless of host platform.
  if (trimmed === '/' || trimmed === '\\') return true;
  if (/^[A-Za-z]:[\\/]*$/.test(trimmed)) return true;
  if (/^\\\\[^\\/]+[\\/]+[^\\/]+[\\/]*$/.test(trimmed)) return true;

  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathImpl.resolve(trimmed);
  const root = pathImpl.parse(resolved).root;
  if (normalizeComparablePath(resolved, platform) === normalizeComparablePath(root, platform)) {
    return true;
  }

  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  const broadRoots = new Set<string>([
    normalizeComparablePath(resolvedHome, platform),
    normalizeComparablePath(os.tmpdir(), platform),
  ]);
  if (platform !== 'win32') {
    for (const posixBroad of ['/tmp', '/private/tmp', '/var', '/private/var', '/var/tmp', '/private/var/tmp', '/Users', '/home']) {
      broadRoots.add(normalizeComparablePath(posixBroad, platform));
    }
  } else {
    broadRoots.add(normalizeComparablePath('C:\\Users', platform));
  }

  // Also include realpath of homeDir/tmpdir when available (e.g. macOS `/var` -> `/private/var`).
  try {
    broadRoots.add(normalizeComparablePath(fs.realpathSync(resolvedHome), platform));
  } catch {
    // Ignore when synthetic test homeDir does not exist on disk.
  }
  try {
    broadRoots.add(normalizeComparablePath(fs.realpathSync(os.tmpdir()), platform));
  } catch {
    // Ignore when tmpdir realpath cannot be resolved.
  }

  return broadRoots.has(normalizeComparablePath(resolved, platform));
}

/**
 * Validates whether a directory path is forbidden to mount as a project folder via
 * `POST /api/tasks/open-folder` or `PATCH /api/tasks/:id` (`repos`).
 */
export function isForbiddenMountFolderPath(
  candidatePath: string,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    fridayDataDir?: string;
    platform?: NodeJS.Platform;
  } = {},
): boolean {
  if (isFilesystemOrBroadRoot(candidatePath, options)) {
    return true;
  }
  return isSensitiveFridayOrSystemPath(candidatePath, {
    ...options,
    allowFridayDocs: true,
    allowAssets: false,
  });
}

/**
 * Resolves the Claude Code configuration directory (`CLAUDE_CONFIG_DIR` or `~/.claude`).
 */
export function resolveClaudeConfigDir(options: ResolveCliPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = readTrimmedEnv(env, 'CLAUDE_CONFIG_DIR');
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolvedHome, '.claude');
}

/**
 * Resolves the Codex CLI home directory (`CODEX_HOME` or `~/.codex`).
 */
export function resolveCodexHomeDir(options: ResolveCliPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = readTrimmedEnv(env, 'CODEX_HOME');
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolvedHome, '.codex');
}

/**
 * Resolves the Antigravity (AGY) CLI data directory (`ANTIGRAVITY_CLI_DIR` or `~/.gemini/antigravity-cli`).
 */
export function resolveAgyDataDir(options: ResolveCliPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = readTrimmedEnv(env, 'ANTIGRAVITY_CLI_DIR');
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolvedHome, '.gemini', 'antigravity-cli');
}

export type ManagedAccountProviderId = 'claude' | 'codex';

export type ManagedAccountPathOptions = ResolveCliPathOptions & {
  /** Override FRIDAY data directory directly (defaults to `resolveEffectiveFridayDataDir`). */
  dataDir?: string;
};

const SAFE_MANAGED_ACCOUNT_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Validates that an isolated account directory segment cannot escape `<dataDir>/accounts/<provider>/`. */
export function isSafeManagedAccountId(accountId: string): boolean {
  return (
    typeof accountId === 'string'
    && SAFE_MANAGED_ACCOUNT_ID_REGEX.test(accountId)
    && !accountId.includes('..')
  );
}

/**
 * Resolves the root directory holding FRIDAY-managed isolated account directories:
 * `<dataDir>/accounts/<provider>` (`claude` or `codex`).
 */
export function resolveManagedAccountsRootDir(
  provider: ManagedAccountProviderId,
  options: ManagedAccountPathOptions = {},
): string {
  const baseDataDir = options.dataDir?.trim()
    ? path.resolve(options.dataDir.trim())
    : resolveEffectiveFridayDataDir(options);
  return path.join(baseDataDir, 'accounts', provider);
}

/**
 * Resolves a single FRIDAY-managed isolated account directory:
 * `<dataDir>/accounts/<provider>/<accountId>`.
 */
export function resolveManagedAccountDir(
  provider: ManagedAccountProviderId,
  accountId: string,
  options: ManagedAccountPathOptions = {},
): string {
  const trimmed = accountId.trim();
  if (!isSafeManagedAccountId(trimmed)) {
    throw new Error('UNSAFE_PATH');
  }
  return path.join(resolveManagedAccountsRootDir(provider, options), trimmed);
}

/**
 * Lists existing non-symlink isolated account subdirectories under `<dataDir>/accounts/<provider>/`.
 * Strictly read-only (never creates directories on disk).
 */
export function listManagedAccountDirs(
  provider: ManagedAccountProviderId,
  options: ManagedAccountPathOptions = {},
): string[] {
  const rootDir = resolveManagedAccountsRootDir(provider, options);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    if (!isSafeManagedAccountId(entry.name)) {
      continue;
    }
    dirs.push(path.join(rootDir, entry.name));
  }
  dirs.sort((a, b) => a.localeCompare(b));
  return dirs;
}

/**
 * Lists all Claude config directories to scan for sessions/transcripts/busy probes:
 * default `CLAUDE_CONFIG_DIR` / `~/.claude` plus all managed `<dataDir>/accounts/claude/<id>`.
 * When `options.claudeConfigDir` is explicitly passed, restricts to that single explicit directory.
 */
export function listAllClaudeConfigDirs(
  options: ManagedAccountPathOptions & { claudeConfigDir?: string } = {},
): string[] {
  if (options.claudeConfigDir?.trim()) {
    return [path.resolve(options.claudeConfigDir.trim())];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  const pushUnique = (dir: string) => {
    const resolved = path.resolve(dir);
    const key = normalizeComparablePath(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  };
  pushUnique(resolveClaudeConfigDir(options));
  for (const managed of listManagedAccountDirs('claude', options)) {
    pushUnique(managed);
  }
  return result;
}

/**
 * Lists all Codex home directories to scan for sessions/transcripts:
 * default `CODEX_HOME` / `~/.codex` plus all managed `<dataDir>/accounts/codex/<id>`.
 * When `options.codexHome` is explicitly passed, restricts to that single explicit directory.
 */
export function listAllCodexHomeDirs(
  options: ManagedAccountPathOptions & { codexHome?: string } = {},
): string[] {
  if (options.codexHome?.trim()) {
    return [path.resolve(options.codexHome.trim())];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  const pushUnique = (dir: string) => {
    const resolved = path.resolve(dir);
    const key = normalizeComparablePath(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  };
  pushUnique(resolveCodexHomeDir(options));
  for (const managed of listManagedAccountDirs('codex', options)) {
    pushUnique(managed);
  }
  return result;
}

type ManagedAccountDirListener = (provider: ManagedAccountProviderId, dir: string) => void;
const managedAccountDirListeners = new Set<ManagedAccountDirListener>();

/** Registers a listener notified when a FRIDAY-managed isolated account directory is materialized. */
export function onManagedAccountDirCreated(listener: ManagedAccountDirListener): () => void {
  managedAccountDirListeners.add(listener);
  return () => {
    managedAccountDirListeners.delete(listener);
  };
}

/** Notifies registered listeners (such as session watchers) that a managed account directory was created. */
export function notifyManagedAccountDirCreated(provider: ManagedAccountProviderId, dir: string): void {
  for (const listener of managedAccountDirListeners) {
    try {
      listener(provider, dir);
    } catch {
      // Best-effort listener notification must never disrupt account mutations.
    }
  }
}

/** Returns the active PATH environment variable key (preserving Windows `Path` casing when present). */
export function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

/** Returns true when `filePath` is an existing regular file executable on `platform`. */
export function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true when any command in `commands` resolves to an executable file
 * in `env.PATH` (or `env.Path` + `PATHEXT` on Windows).
 */
export function isCommandInPath(
  commands: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rawPath = platform === 'win32'
    ? (env.Path ?? env.PATH ?? '')
    : (env.PATH ?? '');
  if (!rawPath) return false;

  const delimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (pathDirs.length === 0) return false;

  const winExts = platform === 'win32'
    ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [''];

  for (const dir of pathDirs) {
    for (const command of commands) {
      if (platform === 'win32') {
        const hasExt = path.extname(command).length > 0;
        const candidates = hasExt ? [command] : [command, ...winExts.map((ext) => `${command}${ext}`)];
        for (const candidate of candidates) {
          if (isExecutableFile(path.join(dir, candidate), platform)) {
            return true;
          }
        }
      } else if (isExecutableFile(path.join(dir, command), platform)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Builds a process environment with common CLI binary directories guaranteed on PATH
 * (for launchd / desktop app shells where `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`
 * may be omitted), and optionally prioritizes existing user npm global bin entries.
 */
export function buildAugmentedCliEnv(options: BuildAugmentedCliEnvOptions = {}): NodeJS.ProcessEnv {
  const baseEnv = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const platform = options.platform ?? process.platform;
  const isWin32 = platform === 'win32';
  const delimiter = isWin32 ? ';' : ':';
  const pathImpl = isWin32 ? path.win32 : path.posix;
  const homeDir = options.homeDir ?? os.homedir();
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey] || '';
  let entries = currentPath.split(delimiter).filter(Boolean);

  const normalize = (entry: string) => (isWin32 ? entry.toLowerCase() : entry);

  if (options.prioritizeNpmGlobal && entries.length > 0) {
    const npmPrefix = readCaseInsensitiveEnv(env, 'npm_config_prefix');
    const appData = readCaseInsensitiveEnv(env, 'APPDATA');
    const candidates = [
      npmPrefix || '',
      npmPrefix ? pathImpl.join(npmPrefix, 'bin') : '',
      appData ? pathImpl.join(appData, 'npm') : '',
      pathImpl.join(homeDir, 'AppData', 'Roaming', 'npm'),
      pathImpl.join(homeDir, '.npm-global', 'bin'),
    ].filter(Boolean);

    const normalizedEntries = entries.map(normalize);
    const preferred = candidates.filter((candidate, idx) => (
      candidates.indexOf(candidate) === idx
      && normalizedEntries.includes(normalize(candidate))
    ));

    if (preferred.length > 0) {
      const normalizedPreferred = new Set(preferred.map(normalize));
      entries = [
        ...preferred,
        ...entries.filter((entry) => !normalizedPreferred.has(normalize(entry))),
      ];
    }
  }

  if (!isWin32) {
    const extraDirs = [
      pathImpl.join(homeDir, '.local', 'bin'),
      pathImpl.join(homeDir, '.opencode', 'bin'),
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      pathImpl.join(homeDir, '.cargo', 'bin'),
    ];
    for (const dir of extraDirs) {
      if (!entries.includes(dir)) {
        entries.push(dir);
      }
    }
  }

  if (entries.length > 0) {
    env[pathKey] = entries.join(delimiter);
  }
  return env;
}

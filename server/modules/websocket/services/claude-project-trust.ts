import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeConfigDir } from '@/shared/cli-paths.js';

const MAX_CLAUDE_GLOBAL_CONFIG_BYTES = 64 * 1024 * 1024;
const CLAUDE_CONFIG_FILE_MODE = 0o600;
const CLAUDE_UUID_JSONL_REGEX =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const DEFAULT_CLAUDE_DRIFT_POLL_INTERVAL_MS = 400;
const DEFAULT_CLAUDE_DRIFT_MAX_DURATION_MS = 120_000;
const CLAUDE_DRIFT_WINDOW_SKEW_MS = 1_500;

export type ClaudeConfigPathOptions = {
  /** Override `~/.claude.json` file path directly (useful in tests). */
  configPath?: string;
  /** Override Claude config dir (`CLAUDE_CONFIG_DIR` / `~/.claude`). */
  claudeConfigDir?: string;
  /** Override home directory (defaults to `env.HOME` / `env.USERPROFILE` / `os.homedir()`). */
  homeDir?: string;
  /** Override environment variables map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
};

export type EnsureClaudeProjectTrustedOptions = ClaudeConfigPathOptions & {
  /** Override platform detection (useful in tests). */
  platform?: NodeJS.Platform;
};

export type FindDriftedClaudeSessionOptions = ClaudeConfigPathOptions & {
  cwd: string;
  expectedSessionId: string;
  windowStartMs: number;
  baselineMtimes?: ReadonlyMap<string, number>;
  excludeSessionIds?: ReadonlySet<string>;
};

export type StartClaudeSessionDriftTrackerOptions = ClaudeConfigPathOptions & {
  cwd: string;
  getCurrentSessionId: () => string | null;
  getWindowStartMs: () => number;
  getExcludedSessionIds?: () => ReadonlySet<string>;
  isSessionOwnedElsewhere: (sessionId: string) => boolean;
  onSessionDrifted: (realSessionId: string) => void;
  pollIntervalMs?: number;
  maxDurationMs?: number;
};

export type ClaudeSessionDriftTracker = {
  checkNow: () => void;
  stop: () => void;
};

function resolveEffectiveHomeDir(options: ClaudeConfigPathOptions = {}): string {
  if (options.homeDir?.trim()) {
    return path.resolve(options.homeDir.trim());
  }
  const env = options.env ?? process.env;
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.resolve(os.homedir());
}

function resolveEffectiveClaudeConfigDir(options: ClaudeConfigPathOptions = {}): string {
  if (options.claudeConfigDir?.trim()) {
    return path.resolve(options.claudeConfigDir.trim());
  }
  const env = options.env ?? process.env;
  const homeDir = resolveEffectiveHomeDir(options);
  return resolveClaudeConfigDir({ env, homeDir });
}

/**
 * Resolves Claude Code's global config file (`~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`
 * / `.config.json` when `CLAUDE_CONFIG_DIR` is explicitly configured).
 */
export function resolveClaudeGlobalConfigPath(options: ClaudeConfigPathOptions = {}): string {
  if (options.configPath?.trim()) {
    return path.resolve(options.configPath.trim());
  }
  const env = options.env ?? process.env;
  const configDirOverride = options.claudeConfigDir?.trim() || env.CLAUDE_CONFIG_DIR?.trim();
  if (configDirOverride) {
    const resolvedConfigDir = path.resolve(configDirOverride);
    const legacyConfigPath = path.join(resolvedConfigDir, '.config.json');
    try {
      if (fs.statSync(legacyConfigPath).isFile()) {
        return legacyConfigPath;
      }
    } catch {
      // Fall through to `.claude.json` inside CLAUDE_CONFIG_DIR.
    }
    return path.join(resolvedConfigDir, '.claude.json');
  }
  return path.join(resolveEffectiveHomeDir(options), '.claude.json');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes a workspace directory path into the exact key format Claude Code 2.1.x
 * expects inside `~/.claude.json.projects`: forward slashes on Windows (`D:/path/to/dir`),
 * resolved POSIX path elsewhere.
 */
export function normalizeClaudeProjectKey(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = cwd.trim();
  const isWindowsPath = platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (isWindowsPath) {
    return path.win32.resolve(trimmed).replace(/\\/g, '/');
  }
  return path.resolve(trimmed);
}

/**
 * Atomically marks `projects[projectKey].hasTrustDialogAccepted = true` in `~/.claude.json`
 * while preserving all existing keys and enforcing `0600` file permissions on POSIX hosts.
 *
 * Returns `true` when the workspace is already trusted or successfully persisted, and `false`
 * on non-fatal I/O or JSON parse errors (never throws or clobbers corrupt user config).
 */
export function ensureClaudeProjectTrusted(
  cwd: string,
  options: EnsureClaudeProjectTrustedOptions = {},
): boolean {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return false;
  }

  const resolvedCwd = normalizeClaudeProjectKey(cwd, options.platform);
  const legacyBackslashKey = /^[a-zA-Z]:\//.test(resolvedCwd) ? resolvedCwd.replace(/\//g, '\\') : null;
  const configPath = resolveClaudeGlobalConfigPath(options);
  let parsedConfig: Record<string, unknown> = {};

  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile()) {
      console.warn(`[WARN] Claude global config is not a regular file, skipping trust pre-write: ${configPath}`);
      return false;
    }
    if (stat.size > MAX_CLAUDE_GLOBAL_CONFIG_BYTES) {
      console.warn(`[WARN] Claude global config exceeds size limit, skipping trust pre-write: ${configPath}`);
      return false;
    }
    if (stat.size > 0) {
      const rawText = fs.readFileSync(configPath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      if (!isPlainRecord(parsed)) {
        console.warn(`[WARN] Claude global config root is not a JSON object, skipping trust pre-write: ${configPath}`);
        return false;
      }
      parsedConfig = parsed;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[WARN] Failed to read Claude global config (${configPath}), skipping trust pre-write: ${message}`);
      return false;
    }
  }

  const existingProjects = isPlainRecord(parsedConfig.projects)
    ? { ...parsedConfig.projects }
    : {};
  const existingPrimary = isPlainRecord(existingProjects[resolvedCwd])
    ? (existingProjects[resolvedCwd] as Record<string, unknown>)
    : null;
  const existingLegacy =
    !existingPrimary && legacyBackslashKey && isPlainRecord(existingProjects[legacyBackslashKey])
      ? (existingProjects[legacyBackslashKey] as Record<string, unknown>)
      : null;
  const existingEntry = existingPrimary ? { ...existingPrimary } : existingLegacy ? { ...existingLegacy } : {};

  if (existingPrimary?.hasTrustDialogAccepted === true) {
    return true;
  }

  existingProjects[resolvedCwd] = {
    ...existingEntry,
    hasTrustDialogAccepted: true,
  };
  const nextConfig: Record<string, unknown> = {
    ...parsedConfig,
    projects: existingProjects,
  };

  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  const tempPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempPath, `${JSON.stringify(nextConfig, null, 2)}\n`, {
      encoding: 'utf8',
      mode: CLAUDE_CONFIG_FILE_MODE,
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(tempPath, CLAUDE_CONFIG_FILE_MODE);
    }
    fs.renameSync(tempPath, configPath);
    return true;
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore temp cleanup errors.
    }
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[WARN] Failed to atomically write Claude global config (${configPath}): ${message}`);
    return false;
  }
}

/**
 * Encodes a working directory path into Claude Code's `~/.claude/projects/<encoded-cwd>`
 * directory name (matching Claude CLI's non-alphanumeric -> `-` replacement).
 */
export function encodeClaudeProjectDirName(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Returns candidate `~/.claude/projects/<encoded-cwd>` directories for `cwd`
 * (covering symlinked paths such as macOS `/var` -> `/private/var`).
 */
export function resolveClaudeProjectDirs(
  cwd: string,
  options: ClaudeConfigPathOptions = {},
): string[] {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return [];
  }
  const projectsRoot = path.join(resolveEffectiveClaudeConfigDir(options), 'projects');
  const resolved = path.resolve(cwd);
  const candidates = new Set<string>([path.join(projectsRoot, encodeClaudeProjectDirName(resolved))]);
  try {
    const real = fs.realpathSync(resolved);
    if (real !== resolved) {
      candidates.add(path.join(projectsRoot, encodeClaudeProjectDirName(real)));
    }
  } catch {
    // Ignore realpath failures for non-existent directories.
  }
  return [...candidates];
}

function isSafeTranscriptSessionId(sessionId: string): boolean {
  const clean = sessionId.trim();
  if (!clean) return false;
  return !clean.includes('/') && !clean.includes('\\') && !clean.includes('..') && !clean.includes('\0');
}

/**
 * Checks whether Claude Code's transcript file `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`
 * exists on disk before attempting `claude --resume <sessionId>`.
 */
export function hasClaudeSessionTranscript(
  cwd: string,
  sessionId: string,
  options: ClaudeConfigPathOptions = {},
): boolean {
  if (!isSafeTranscriptSessionId(sessionId)) {
    return false;
  }
  const cleanId = sessionId.trim();
  for (const projectDir of resolveClaudeProjectDirs(cwd, options)) {
    const transcriptPath = path.join(projectDir, `${cleanId}.jsonl`);
    try {
      if (fs.statSync(transcriptPath).isFile()) {
        return true;
      }
    } catch {
      // Try next candidate project directory.
    }
  }
  return false;
}

/**
 * Captures current top-level UUID `.jsonl` mtimes in a Claude project directory
 * before spawning a new session so newly active drifted transcripts can be identified cleanly.
 */
export function snapshotClaudeProjectTranscripts(
  cwd: string,
  options: ClaudeConfigPathOptions = {},
): Map<string, number> {
  const snapshot = new Map<string, number>();
  for (const projectDir of resolveClaudeProjectDirs(cwd, options)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = entry.name.match(CLAUDE_UUID_JSONL_REGEX);
      if (!match?.[1]) continue;
      const uuid = match[1].toLowerCase();
      try {
        const stat = fs.statSync(path.join(projectDir, entry.name));
        const prev = snapshot.get(uuid) ?? 0;
        if (stat.mtimeMs > prev) {
          snapshot.set(uuid, stat.mtimeMs);
        }
      } catch {
        // Ignore transient stat failures.
      }
    }
  }
  return snapshot;
}

/**
 * Detects Claude Code v2.1.337 session ID drift: when `--session-id <A>` has no `<A>.jsonl`
 * on disk while a newly active top-level `<B>.jsonl` appears in the agent's project directory
 * within the dispatch window (and `<B>` is not owned by another live PTY), returns `<B>`.
 */
export function findDriftedClaudeSessionId(
  options: FindDriftedClaudeSessionOptions,
): string | null {
  const expected = options.expectedSessionId.trim();
  if (!isSafeTranscriptSessionId(expected)) {
    return null;
  }
  if (hasClaudeSessionTranscript(options.cwd, expected, options)) {
    return null;
  }

  const expectedLower = expected.toLowerCase();
  const minMtimeMs = options.windowStartMs - CLAUDE_DRIFT_WINDOW_SKEW_MS;
  let bestCandidate: { sessionId: string; mtimeMs: number } | null = null;

  for (const projectDir of resolveClaudeProjectDirs(options.cwd, options)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = entry.name.match(CLAUDE_UUID_JSONL_REGEX);
      if (!match?.[1]) continue;
      const candidateId = match[1];
      const candidateLower = candidateId.toLowerCase();
      if (candidateLower === expectedLower) continue;
      if (options.excludeSessionIds?.has(candidateLower)) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(path.join(projectDir, entry.name));
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.mtimeMs < minMtimeMs) {
        continue;
      }
      const baselineMtime = options.baselineMtimes?.get(candidateLower);
      if (baselineMtime !== undefined && stat.mtimeMs <= baselineMtime) {
        continue;
      }

      if (!bestCandidate || stat.mtimeMs > bestCandidate.mtimeMs) {
        bestCandidate = { sessionId: candidateId, mtimeMs: stat.mtimeMs };
      }
    }
  }

  return bestCandidate?.sessionId ?? null;
}

/**
 * Polls the Claude project directory after a fresh `--session-id` launch so that if
 * Claude Code v2.1.337 drifts to a different transcript UUID `<B>.jsonl`, the PTY and
 * owning agent record are automatically rebound to `<B>`.
 */
export function startClaudeSessionDriftTracker(
  options: StartClaudeSessionDriftTrackerOptions,
): ClaudeSessionDriftTracker {
  const baselineMtimes = snapshotClaudeProjectTranscripts(options.cwd, options);
  const pollIntervalMs =
    typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
      ? Math.floor(options.pollIntervalMs)
      : DEFAULT_CLAUDE_DRIFT_POLL_INTERVAL_MS;
  const maxDurationMs =
    typeof options.maxDurationMs === 'number' && Number.isFinite(options.maxDurationMs) && options.maxDurationMs > 0
      ? Math.floor(options.maxDurationMs)
      : DEFAULT_CLAUDE_DRIFT_MAX_DURATION_MS;
  const startedAt = Date.now();

  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const checkNow = () => {
    if (stopped) return;
    if (Date.now() - startedAt > maxDurationMs) {
      stop();
      return;
    }

    const currentId = options.getCurrentSessionId()?.trim() || '';
    if (!currentId) {
      return;
    }

    if (hasClaudeSessionTranscript(options.cwd, currentId, options)) {
      stop();
      return;
    }

    const driftedId = findDriftedClaudeSessionId({
      cwd: options.cwd,
      expectedSessionId: currentId,
      windowStartMs: Math.min(startedAt, options.getWindowStartMs()),
      baselineMtimes,
      excludeSessionIds: options.getExcludedSessionIds?.(),
      configPath: options.configPath,
      claudeConfigDir: options.claudeConfigDir,
      homeDir: options.homeDir,
      env: options.env,
    });
    if (!driftedId) {
      return;
    }
    if (options.isSessionOwnedElsewhere(driftedId)) {
      return;
    }

    stop();
    options.onSessionDrifted(driftedId);
  };

  timer = setInterval(checkNow, pollIntervalMs);
  timer.unref?.();

  return { checkNow, stop };
}

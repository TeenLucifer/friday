import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  HandoffDigestExtractorFn,
  HandoffDigestResult,
  ProviderInstallProbe,
  SupportedAgentProvider,
} from '@/modules/providers/adapter.types.js';
import {
  collectSessionNonCachedTokens,
  createAgentTokenCollector,
  resolveProviderTranscriptPath,
} from '@/modules/providers/services/agent-token-collector.service.js';
import { buildAugmentedCliEnv } from '@/shared/cli-paths.js';

export const SAFE_ADAPTER_SESSION_ID_PATTERN = /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9_.\-:]{0,127}$/;
export const MANAGED_RULES_MIRROR_HEADER = '<!-- friday:managed-rules-mirror:AGENTS.md -->';

const VERSION_PROBE_TIMEOUT_MS = 2_500;
const VERSION_TOKEN_REGEX = /\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?\b/;

let registeredHandoffExtractor: HandoffDigestExtractorFn | null = null;

/**
 * Registers the deterministic server-side handoff extractor (plugged in by Track B's
 * `handoff-extractor.service.ts`) so `adapter.extractHandoffDigest(...)` delegates seamlessly.
 */
export function registerHandoffDigestExtractor(extractor: HandoffDigestExtractorFn | null): void {
  registeredHandoffExtractor = extractor;
}

export async function runRegisteredHandoffExtractor(
  provider: SupportedAgentProvider,
  sessionId: string,
  options: { cwd?: string | null; maxBytes?: number; recentTurns?: number } = {},
): Promise<HandoffDigestResult | null> {
  if (!registeredHandoffExtractor) {
    return null;
  }
  return registeredHandoffExtractor(provider, sessionId, options);
}

/** Validates a session ID against path traversal and shell metacharacters (`CR-2`). */
export function validateSafeSessionId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return null;
  }
  if (!SAFE_ADAPTER_SESSION_ID_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** Validates a filesystem path passed into CLI flags (rejects NUL/newlines per `CR-2`). */
export function sanitizeSafeCliPath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeAddDirs(addDirs: readonly string[] | undefined): string[] {
  if (!Array.isArray(addDirs) || addDirs.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of addDirs) {
    const clean = sanitizeSafeCliPath(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

export function sanitizeAgentIdForFilename(agentId: string): string {
  return agentId.trim().replace(/[^a-zA-Z0-9._-]/g, '_') || 'agent';
}

export function encodeWorkspaceCwdSlug(cwd: string): string {
  const normalized = path.resolve(cwd).replace(/[\\/]+$/, '');
  return normalized.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-') || 'workspace';
}

export function writePrivateFileAtomically(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows does not enforce POSIX chmod bits.
  }
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // Ignore on Windows.
    }
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on Windows.
  }
}

export function writeFileAtomically(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

/**
 * Cross-platform, zero-symlink rules mirror (`CR-6`):
 * Mirrors `AGENTS.md` into `CLAUDE.md` or `GEMINI.md` with the managed header
 * `<!-- friday:managed-rules-mirror:AGENTS.md -->`.
 * If an unmanaged hand-written target file already exists, backs it up to `<target>.bak.<ts>` first.
 */
export function syncManagedRulesMirror(
  workspaceDir: string,
  targetFileName: 'CLAUDE.md' | 'GEMINI.md',
): void {
  const safeDir = sanitizeSafeCliPath(workspaceDir);
  if (!safeDir) return;
  const agentsPath = path.join(safeDir, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) return;

  let agentsContent: string;
  try {
    const stat = fs.statSync(agentsPath);
    if (!stat.isFile()) return;
    agentsContent = fs.readFileSync(agentsPath, 'utf8');
  } catch {
    return;
  }

  const targetPath = path.join(safeDir, targetFileName);
  const desiredContent = `${MANAGED_RULES_MIRROR_HEADER}\n\n${agentsContent}`;

  try {
    if (fs.existsSync(targetPath)) {
      const existing = fs.readFileSync(targetPath, 'utf8');
      if (existing === desiredContent) {
        return;
      }
      if (!existing.startsWith(MANAGED_RULES_MIRROR_HEADER)) {
        const backupPath = `${targetPath}.bak.${Date.now()}`;
        fs.renameSync(targetPath, backupPath);
      }
    }
    writeFileAtomically(targetPath, desiredContent);
  } catch {
    // Best-effort sync must not crash callers.
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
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
 * Resolves the first matching executable path in `PATH` (augmented with common macOS/Linux/OpenCode bins).
 */
export function findExecutableInPath(
  commands: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  extraSearchDirs: readonly string[] = [],
): string | null {
  const augmented = buildAugmentedCliEnv({ env, platform });
  const rawPath = platform === 'win32'
    ? (augmented.Path ?? augmented.PATH ?? '')
    : (augmented.PATH ?? '');
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const extraDir of extraSearchDirs) {
    if (extraDir && !pathDirs.includes(extraDir)) {
      pathDirs.push(extraDir);
    }
  }
  if (pathDirs.length === 0) return null;

  const winExts = platform === 'win32'
    ? (augmented.PATHEXT || '.COM;.EXE;.BAT;.CMD')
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
          const full = path.join(dir, candidate);
          if (isExecutableFile(full, platform)) return full;
        }
      } else {
        const full = path.join(dir, command);
        if (isExecutableFile(full, platform)) return full;
      }
    }
  }
  return null;
}

function probeBinaryVersion(
  binaryPath: string,
  versionArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | null> {
  return new Promise((resolve) => {
    const useShell = platform === 'win32' && /\.(?:cmd|bat)$/i.test(binaryPath);
    try {
      const child = execFile(
        binaryPath,
        [...versionArgs],
        {
          timeout: VERSION_PROBE_TIMEOUT_MS,
          maxBuffer: 256 * 1024,
          windowsHide: true,
          shell: useShell,
          env,
        },
        (error, stdout, stderr) => {
          const combined = `${typeof stdout === 'string' ? stdout : ''} ${typeof stderr === 'string' ? stderr : ''}`.trim();
          const match = VERSION_TOKEN_REGEX.exec(combined);
          if (match) {
            resolve(match[0]);
            return;
          }
          if (!error && combined) {
            const firstLine = combined.split(/\r?\n/)[0]?.trim() || '';
            resolve(firstLine.slice(0, 64) || null);
            return;
          }
          resolve(null);
        },
      );
      child.stdin?.end();
    } catch {
      resolve(null);
    }
  });
}

export async function probeCliProviderBinary(options: {
  provider: SupportedAgentProvider;
  displayName: string;
  commands: readonly string[];
  versionArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  extraSearchDirs?: readonly string[];
}): Promise<ProviderInstallProbe> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const binaryPath = findExecutableInPath(options.commands, env, platform, options.extraSearchDirs);
  if (!binaryPath) {
    const cliLabel = /\bCLI$/i.test(options.displayName)
      ? options.displayName
      : `${options.displayName} CLI`;
    return {
      provider: options.provider,
      installed: false,
      binaryPath: null,
      version: null,
      supportsManagedAgent: false,
      diagnostics: `未在本机检测到 ${cliLabel}（${options.commands[0]}）`,
    };
  }

  const augmented = buildAugmentedCliEnv({ env, platform });
  const version = await probeBinaryVersion(
    binaryPath,
    options.versionArgs ?? ['--version'],
    augmented,
    platform,
  );
  return {
    provider: options.provider,
    installed: true,
    binaryPath,
    version,
    supportsManagedAgent: true,
  };
}

export async function resolveTranscriptViaCollector(
  provider: SupportedAgentProvider,
  sessionId: string,
  options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): Promise<string | null> {
  const safeId = validateSafeSessionId(sessionId);
  if (!safeId) return null;
  if (options?.homeDir || options?.env) {
    const collector = createAgentTokenCollector({
      getHomeDirectory: options.homeDir ? () => options.homeDir! : () => os.homedir(),
      env: options.env,
    });
    return collector.resolveTranscriptPath({ provider, sessionId: safeId });
  }
  return resolveProviderTranscriptPath({ provider, sessionId: safeId });
}

export async function collectTokensViaCollector(
  provider: SupportedAgentProvider,
  sessionId: string,
  options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): Promise<number | null> {
  const safeId = validateSafeSessionId(sessionId);
  if (!safeId) return null;
  if (options?.homeDir || options?.env) {
    const collector = createAgentTokenCollector({
      getHomeDirectory: options.homeDir ? () => options.homeDir! : () => os.homedir(),
      env: options.env,
    });
    return collector.collectSessionNonCachedTokens({ provider, sessionId: safeId });
  }
  return collectSessionNonCachedTokens({ provider, sessionId: safeId });
}

function isPidAliveSync(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Reads a PID/session status JSON file (`{ pid, sessionId, status: 'busy'|'idle', statusUpdatedAt }`)
 * from a runtime status directory (`~/.claude/sessions/` or `~/.cloudcli/runtime-status/`).
 */
export function readRuntimeStatusBusySync(options: {
  dirPath: string;
  filePrefix?: string;
  pid?: number | null;
  sessionId?: string | null;
}): { busy: boolean; updatedAt: number | null } | null {
  const prefix = options.filePrefix ?? '';
  const parseFile = (filePath: string): { busy: boolean; sessionId: string; updatedAt: number | null } | null => {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > 64 * 1024) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      const pid = typeof parsed.pid === 'number' ? parsed.pid : Number.NaN;
      const rawStatus = typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : '';
      if (!Number.isInteger(pid) || pid <= 0) return null;
      if (rawStatus !== 'busy' && rawStatus !== 'idle') return null;
      if (!isPidAliveSync(pid)) return null;
      const updatedAt =
        typeof parsed.statusUpdatedAt === 'number' && Number.isFinite(parsed.statusUpdatedAt)
          ? parsed.statusUpdatedAt
          : typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
            ? parsed.updatedAt
            : null;
      const sid = typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '';
      return { busy: rawStatus === 'busy', sessionId: sid, updatedAt };
    } catch {
      return null;
    }
  };

  if (typeof options.pid === 'number' && Number.isInteger(options.pid) && options.pid > 0) {
    const byPid = parseFile(path.join(options.dirPath, `${prefix}${options.pid}.json`));
    if (byPid) return { busy: byPid.busy, updatedAt: byPid.updatedAt };
  }

  const targetSessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
  if (!targetSessionId) return null;

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(options.dirPath);
  } catch {
    return null;
  }

  let best: { busy: boolean; updatedAt: number | null } | null = null;
  for (const name of entries) {
    if (!name.endsWith('.json') || (prefix && !name.startsWith(prefix))) continue;
    const item = parseFile(path.join(options.dirPath, name));
    if (!item || item.sessionId !== targetSessionId) continue;
    if (!best || (item.busy && !best.busy) || ((item.updatedAt ?? 0) >= (best.updatedAt ?? 0))) {
      best = { busy: item.busy, updatedAt: item.updatedAt };
    }
  }
  return best;
}

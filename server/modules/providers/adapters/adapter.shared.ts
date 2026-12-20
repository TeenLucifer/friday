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
import { buildAugmentedCliEnv, isExecutableFile } from '@/shared/cli-paths.js';
import { writeFileAtomicallySync } from '@/shared/fs-utils.js';

export const SAFE_ADAPTER_SESSION_ID_PATTERN = /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9_.\-:]{0,127}$/;
export const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-[\]]{0,159}$/;
export const SAFE_REASONING_EFFORT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const SAFE_SERVICE_TIER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const MANAGED_RULES_MIRROR_HEADER = '<!-- friday:managed-rules-mirror:AGENTS.md -->';

const VERSION_PROBE_TIMEOUT_MS = 2_500;
export const MODEL_PROBE_TIMEOUT_MS = 4_000;
const VERSION_TOKEN_REGEX = /\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?\b/;
const ANSI_ESCAPE_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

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

/** Validates a model identifier passed to provider CLI flags (rejects leading `-`, whitespace, and control chars). */
export function sanitizeSafeModelId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n\s]/.test(trimmed)) return null;
  if (!SAFE_MODEL_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/** Validates a reasoning effort level passed to provider CLI flags (lowercased canonical slug). */
export function sanitizeSafeReasoningEffort(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.startsWith('-')) return null;
  if (!SAFE_REASONING_EFFORT_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/** Validates a service tier identifier passed to Codex CLI flags (lowercased canonical slug, e.g. `default`, `priority`). */
export function sanitizeSafeServiceTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.startsWith('-')) return null;
  if (!SAFE_SERVICE_TIER_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export const AGY_EFFORT_ORDER: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export const AGY_EFFORT_SUFFIX_REGEX = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/i;

export type AgyVariantFamilyCacheEntry = {
  baseId: string;
  defaultEffort: string;
  variantsByEffort: ReadonlyMap<string, string>;
};

export type AgyVariantCatalogCache = {
  hasProbed: boolean;
  families: ReadonlyMap<string, AgyVariantFamilyCacheEntry>;
  nonSuffixedModelIds: ReadonlySet<string>;
  defaultModelId: string | null;
};

const COLD_START_AGY_SUFFIXED_FAMILY_DEFAULTS: Readonly<Record<string, string>> = {
  'gemini-4-neon': 'high',
  'gemini-4-carbon': 'medium',
  'gemini-4-hydrogen': 'high',
  'claude-opus-5-5': 'low',
  'claude-sonnet-5-5': 'low',
};

const COLD_START_AGY_NON_SUFFIXED_PATTERN = /orchestrator|-(?:thinking|preview|latest|exp|flash)$/i;
const COLD_START_AGY_SUFFIXED_PATTERNS: readonly RegExp[] = [
  /^gemini-[3-9]\d*(?:\.\d+)?-(?:neon|carbon|hydrogen|argon|helium|lithium|pro)$/i,
  /^claude-(?:opus|sonnet|haiku)-\d+(?:[.-]\d+)+$/i,
];

let sharedAgyVariantCatalogCache: AgyVariantCatalogCache = {
  hasProbed: false,
  families: new Map(),
  nonSuffixedModelIds: new Set(),
  defaultModelId: null,
};

/** Splits an AGY baked-effort model ID (e.g. `gemini-4-neon-high`) into `{ baseId, effort }`. */
export function splitAgyEffortSuffix(modelId: string): { baseId: string; effort: string } | null {
  const match = AGY_EFFORT_SUFFIX_REGEX.exec(modelId);
  if (!match) return null;
  const baseId = match[1]?.trim();
  const effort = match[2]?.trim().toLowerCase();
  if (!baseId || !effort) return null;
  return { baseId, effort };
}

export function setAgyVariantCatalogCache(cache: AgyVariantCatalogCache): void {
  sharedAgyVariantCatalogCache = cache;
}

export function clearAgyVariantCatalogCache(): void {
  sharedAgyVariantCatalogCache = {
    hasProbed: false,
    families: new Map(),
    nonSuffixedModelIds: new Set(),
    defaultModelId: null,
  };
}

function resolveColdStartAgySuffixedDefaultEffort(modelId: string): string | null {
  const lower = modelId.toLowerCase();
  if (lower in COLD_START_AGY_SUFFIXED_FAMILY_DEFAULTS) {
    return COLD_START_AGY_SUFFIXED_FAMILY_DEFAULTS[lower]!;
  }
  if (COLD_START_AGY_NON_SUFFIXED_PATTERN.test(lower)) {
    return null;
  }
  if (COLD_START_AGY_SUFFIXED_PATTERNS.some((pattern) => pattern.test(lower))) {
    return lower.startsWith('claude-') ? 'medium' : 'high';
  }
  return null;
}

function resolveAgyFamilyVariantId(
  family: AgyVariantFamilyCacheEntry,
  requestedEffort: string | null,
): string {
  if (requestedEffort) {
    const exact = family.variantsByEffort.get(requestedEffort);
    if (exact) return exact;

    const targetRank = AGY_EFFORT_ORDER[requestedEffort];
    if (typeof targetRank === 'number') {
      let bestId: string | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      let bestRank = -1;
      for (const [effortKey, rawId] of family.variantsByEffort.entries()) {
        const rank = AGY_EFFORT_ORDER[effortKey];
        if (typeof rank !== 'number') continue;
        const distance = Math.abs(rank - targetRank);
        if (distance < bestDistance || (distance === bestDistance && rank > bestRank)) {
          bestDistance = distance;
          bestRank = rank;
          bestId = rawId;
        }
      }
      if (bestId) return bestId;
    }
  }

  const defaultVariant = family.variantsByEffort.get(family.defaultEffort);
  if (defaultVariant) return defaultVariant;
  const firstVariant = family.variantsByEffort.values().next().value;
  return firstVariant ?? `${family.baseId}-${family.defaultEffort}`;
}

/**
 * Reconstructs AGY CLI model/effort flags across both warm-probed and cold-start states:
 * - Suffixed variant families (e.g. `gemini-4-neon` + `xhigh`) emit ONLY `--model gemini-4-neon-xhigh`.
 * - Legacy suffixed models (e.g. `gemini-4-neon-high`) replace their suffix when a new effort is supplied,
 *   or pass through `--model gemini-4-neon-high` unchanged when no effort is supplied.
 * - Non-suffixed models (e.g. `gemini-pro-orchestrator-neon`) keep `--model <id> --effort <effort>`.
 */
export function resolveAgyModelLaunchArgs(
  options: { model?: string | null; reasoningEffort?: string | null },
  catalogCache?: AgyVariantCatalogCache,
): string[] {
  const safeModel = sanitizeSafeModelId(options.model);
  const safeEffort = sanitizeSafeReasoningEffort(options.reasoningEffort);
  const cache = catalogCache ?? sharedAgyVariantCatalogCache;

  if (!safeModel) {
    return safeEffort ? ['--effort', safeEffort] : [];
  }

  // 1. Legacy or explicit suffixed model ID (e.g. `gemini-4-neon-high`)
  const suffixed = splitAgyEffortSuffix(safeModel);
  if (suffixed) {
    if (!safeEffort) {
      return ['--model', safeModel];
    }
    const family = cache.families.get(suffixed.baseId.toLowerCase());
    const resolvedId = family
      ? resolveAgyFamilyVariantId(family, safeEffort)
      : `${suffixed.baseId}-${safeEffort}`;
    return ['--model', resolvedId];
  }

  const lowerModel = safeModel.toLowerCase();

  // 2. Warm cache hit on an aggregated suffixed variant family (e.g. `gemini-4-neon`)
  const warmFamily = cache.families.get(lowerModel);
  if (warmFamily) {
    return ['--model', resolveAgyFamilyVariantId(warmFamily, safeEffort)];
  }

  // 3. Warm cache hit on a confirmed non-suffixed model (e.g. `gemini-pro-orchestrator-neon`)
  if (cache.hasProbed && cache.nonSuffixedModelIds.has(lowerModel)) {
    const args = ['--model', safeModel];
    if (safeEffort) args.push('--effort', safeEffort);
    return args;
  }

  // 4. Cold-start deterministic fallback for known/patterned AGY suffixed families
  const coldDefaultEffort = resolveColdStartAgySuffixedDefaultEffort(safeModel);
  if (coldDefaultEffort) {
    const effectiveEffort = safeEffort ?? coldDefaultEffort;
    return ['--model', `${safeModel}-${effectiveEffort}`];
  }

  // 5. Non-suffixed model (e.g. `gemini-pro-orchestrator`, `claude-opus-4-6-thinking`)
  const args = ['--model', safeModel];
  if (safeEffort) args.push('--effort', safeEffort);
  return args;
}

/**
 * Single source of truth for verified per-provider CLI model, reasoning-effort, and service-tier launch flags.
 * Only emits flags verified against each CLI's real `--help` contract — never guesses unsupported flags.
 * - `codex`: `-m <model>`, `-c model_reasoning_effort=<effort>`, and `-c service_tier=<tier>`
 * - `claude`: `--model <model>` & `--effort <effort>`
 * - `agy`: `--model <base>-<effort>` for suffixed variant families, or `--model <model> --effort <effort>` for non-suffixed models
 * - `opencode`: `--model <model>` (interactive TUI has no verified effort flag)
 * - `pi`: `--model <model>` & `--thinking <effort>`
 * - `gemini`: `--model <model>` (Gemini CLI has no effort flag)
 */
export function buildProviderModelLaunchArgs(
  provider: SupportedAgentProvider,
  options: { model?: string | null; reasoningEffort?: string | null; serviceTier?: string | null },
): string[] {
  const safeModel = sanitizeSafeModelId(options.model);
  const safeEffort = sanitizeSafeReasoningEffort(options.reasoningEffort);
  const safeServiceTier = sanitizeSafeServiceTier(options.serviceTier);
  const args: string[] = [];

  switch (provider) {
    case 'codex':
      if (safeModel) args.push('-m', safeModel);
      if (safeEffort) args.push('-c', `model_reasoning_effort=${safeEffort}`);
      if (safeServiceTier) args.push('-c', `service_tier=${safeServiceTier}`);
      break;
    case 'claude':
      if (safeModel) args.push('--model', safeModel);
      if (safeEffort) args.push('--effort', safeEffort);
      break;
    case 'agy':
      return resolveAgyModelLaunchArgs(options);
    case 'pi':
      if (safeModel) args.push('--model', safeModel);
      if (safeEffort) args.push('--thinking', safeEffort);
      break;
    case 'opencode':
    case 'gemini':
      if (safeModel) args.push('--model', safeModel);
      break;
    default:
      break;
  }

  return args;
}

/** Strips ANSI escape sequences and normalizes carriage-return spinner frames without eating Windows CRLF lines. */
export function stripAnsiAndSpinnerFrames(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const lastCr = line.lastIndexOf('\r');
      return lastCr >= 0 ? line.slice(lastCr + 1) : line;
    })
    .join('\n');
}

/** Executes a bounded, non-interactive CLI probe (e.g. `--help`, `models`, `--list-models`) and never throws. */
export function runCliTextProbe(
  binaryPath: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const platform = options.platform ?? process.platform;
  const env = buildAugmentedCliEnv({ env: options.env ?? process.env, platform });
  const timeout = options.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? 512 * 1024;
  return new Promise((resolve) => {
    const useShell = platform === 'win32' && /\.(?:cmd|bat)$/i.test(binaryPath);
    try {
      const child = execFile(
        binaryPath,
        [...args],
        {
          timeout,
          maxBuffer,
          windowsHide: true,
          shell: useShell,
          env,
        },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
          });
        },
      );
      child.stdin?.end();
    } catch {
      resolve({ ok: false, stdout: '', stderr: '' });
    }
  });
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
    writeFileAtomicallySync(targetPath, desiredContent);
  } catch {
    // Best-effort sync must not crash callers.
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
  // Codex CLI >=0.179 creates `$HOME/.codex` (under the process umask, e.g. 0775 on Ubuntu umask 0002)
  // even during read-only `--version` probes unless `CODEX_HOME` points to a temporary directory.
  let tempCodexHome: string | null = null;
  if (options.provider === 'codex') {
    try {
      tempCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-probe-'));
    } catch {
      tempCodexHome = null;
    }
  }
  let version: string | null;
  try {
    version = await probeBinaryVersion(
      binaryPath,
      options.versionArgs ?? ['--version'],
      tempCodexHome ? { ...augmented, CODEX_HOME: tempCodexHome } : augmented,
      platform,
    );
  } finally {
    if (tempCodexHome) {
      try {
        fs.rmSync(tempCodexHome, { recursive: true, force: true });
      } catch {
        // Ignore best-effort temp probe directory cleanup errors.
      }
    }
  }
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
 * from a runtime status directory (`~/.claude/sessions/` or `~/.friday/runtime-status/`).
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

/**
 * Extracts the `--help` option block belonging strictly to `flagName` (e.g. `'--effort'`),
 * including indented continuation lines, and stops immediately at a blank line, the next
 * option flag (`-x` / `--foo`), or a less/equally indented non-continuation line.
 */
export function extractCliHelpFlagDescription(helpText: string, flagName: string): string | null {
  const lines = helpText.split(/\r?\n/);
  const escapedFlag = flagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flagStartRegex = new RegExp(`^(\\s*)(?:-[a-zA-Z0-9],\\s*)?${escapedFlag}(?=[\\s,=:<\\[]|$)`);
  const nextFlagLineRegex = /^\s*-[a-zA-Z0-9-]/;

  for (let i = 0; i < lines.length; i += 1) {
    const match = flagStartRegex.exec(lines[i]);
    if (!match) continue;

    const flagIndent = match[1].length;
    const collected = [lines[i]];

    for (let j = i + 1; j < lines.length; j += 1) {
      const nextLine = lines[j];
      if (!nextLine.trim()) break;
      if (nextFlagLineRegex.test(nextLine)) break;
      const nextIndent = /^\s*/.exec(nextLine)?.[0].length ?? 0;
      if (nextIndent <= flagIndent) break;
      collected.push(nextLine.trim());
    }

    return collected.join(' ');
  }

  return null;
}

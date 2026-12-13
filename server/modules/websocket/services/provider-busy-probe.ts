import fs from 'node:fs';
import path from 'node:path';

import {
  findRecentCodexSessionForCwd,
  findRecentGeminiSessionForCwd,
  findRecentOpenCodeSessionForCwd,
  type SessionDiscoveryOptions,
} from '@/modules/providers/index.js';
import { resolveClaudeConfigDir } from '@/shared/cli-paths.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { stripAnsiSequences } from '@/shared/utils.js';

const AGY_LOG_POLL_INTERVAL_MS = 400;
const SESSION_DISCOVERY_POLL_INTERVAL_MS = 1000;
const AGY_CONVERSATION_LOG_REGEX =
  /(?:Created conversation|Streaming conversation|Starting conversation update stream for)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

export const RECENT_OUTPUT_MAX_CHARS = 2000;

// Pure terminal protocol replies / focus / mouse reports sent by xterm.js over WS `input`
// must not be mistaken for a human typing in the prompt box.
const TERMINAL_PROTOCOL_INPUT_REGEX =
  /^(?:\x1b\[[IO]|\x1b\[[0-9;?]*[cRn]|\x1b\[<[0-9;]*[Mm]|\x1b\[M[\s\S]{3}|\x1b\]1[01];[^\x07\x1b]*(?:\x07|\x1b\\))+$/;

const CLAUDE_SESSION_STATUS_CACHE_TTL_MS = 500;
const CLAUDE_SESSION_MAX_REGISTRY_FILES = 256;
const CLAUDE_SESSION_PID_CACHE_MAX_ENTRIES = 512;

export type ClaudeSessionBusyLookup = {
  pid?: number | null;
  sessionId?: string | null;
};

export type ClaudeSessionBusyState = {
  busy: boolean;
  status: 'busy' | 'idle';
  pid: number;
  sessionId: string;
  statusUpdatedAt: number | null;
  startedAt: number | null;
};

export type ReadClaudeSessionBusyFn = (
  lookup: ClaudeSessionBusyLookup,
) => boolean | ClaudeSessionBusyState | null;

export type CreateClaudeSessionBusyReaderOptions = {
  sessionsDir?: string;
  cacheTtlMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number, procStart: unknown) => boolean;
};

export function extractLatestAgyConversationId(text: string): string | null {
  let latest: string | null = null;
  for (const match of text.matchAll(AGY_CONVERSATION_LOG_REGEX)) {
    if (match[1]) {
      latest = match[1].toLowerCase();
    }
  }
  return latest;
}

/** Tails a per-PTY AGY log file asynchronously to discover the conversation UUID created or opened inside that terminal. */
export function startAgyLogSessionTracker(
  logFilePath: string,
  onSessionId: (conversationId: string) => void,
): () => void {
  let offset = 0;
  let carry = '';
  let stopped = false;
  let inFlight = false;

  const poll = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    let handle: fs.promises.FileHandle | null = null;
    try {
      const stats = await fs.promises.stat(logFilePath);
      if (stopped || stats.size <= offset) return;
      const bytesToRead = Math.min(stats.size - offset, 64 * 1024);
      const buffer = Buffer.allocUnsafe(bytesToRead);
      handle = await fs.promises.open(logFilePath, 'r');
      const { bytesRead } = await handle.read(buffer, 0, bytesToRead, offset);
      if (stopped || bytesRead <= 0) return;
      offset += bytesRead;
      const text = `${carry}${buffer.subarray(0, bytesRead).toString('utf8')}`;
      const lastNewline = text.lastIndexOf('\n');
      const complete = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : text;
      carry = lastNewline >= 0 ? text.slice(lastNewline + 1).slice(-256) : text.slice(-256);
      const conversationId = extractLatestAgyConversationId(complete);
      if (conversationId && !stopped) {
        onSessionId(conversationId);
      }
    } catch {
      // Log file may not exist yet right after PTY spawn.
    } finally {
      if (handle !== null) {
        await handle.close().catch(() => undefined);
      }
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void poll();
  }, AGY_LOG_POLL_INTERVAL_MS);
  timer.unref?.();

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try {
      fs.unlinkSync(logFilePath);
    } catch {
      // Ignore ENOENT / EBUSY if the CLI has not released the handle yet.
    }
  };
}

function isRecordedProcessAliveSync(pid: number, procStart: unknown): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') {
      return false;
    }
  }

  if (process.platform !== 'linux' || typeof procStart !== 'string' || !procStart) {
    return true;
  }

  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19] === procStart;
  } catch {
    return false;
  }
}

function readClaudeSessionRegistryFileSync(
  filePath: string,
  isPidAlive: (pid: number, procStart: unknown) => boolean,
): ClaudeSessionBusyState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }

  const record = parsed as Record<string, unknown> | null;
  if (!record || typeof record !== 'object') {
    return null;
  }

  const pid = typeof record.pid === 'number' ? record.pid : Number.NaN;
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  const rawStatus = typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (rawStatus !== 'busy' && rawStatus !== 'idle') {
    return null;
  }
  if (!isPidAlive(pid, record.procStart)) {
    return null;
  }

  const statusUpdatedAt =
    typeof record.statusUpdatedAt === 'number' && Number.isFinite(record.statusUpdatedAt)
      ? record.statusUpdatedAt
      : typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : null;
  const startedAt =
    typeof record.startedAt === 'number' && Number.isFinite(record.startedAt)
      ? record.startedAt
      : null;

  return {
    busy: rawStatus === 'busy',
    status: rawStatus as 'busy' | 'idle',
    pid,
    sessionId,
    statusUpdatedAt,
    startedAt,
  };
}

function isPreferredClaudeSessionState(
  candidate: ClaudeSessionBusyState,
  current: ClaudeSessionBusyState | undefined,
): boolean {
  if (!current) return true;
  if (candidate.busy !== current.busy) return candidate.busy;
  const candidateTs = candidate.statusUpdatedAt ?? candidate.startedAt ?? 0;
  const currentTs = current.statusUpdatedAt ?? current.startedAt ?? 0;
  return candidateTs >= currentTs;
}

/**
 * Builds a cached reader for Claude Code's `~/.claude/sessions/<pid>.json` liveness files.
 * Prefers direct O(1) `<pid>.json` reads and falls back to scanning live session files by `sessionId`
 * (covering wrapper shells like `bash -c` or Windows `powershell.exe` whose PID differs from child `claude`).
 */
export function createClaudeSessionBusyReader(
  options?: CreateClaudeSessionBusyReaderOptions,
): (lookup: ClaudeSessionBusyLookup) => ClaudeSessionBusyState | null {
  const resolveSessionsDir = () => options?.sessionsDir ?? path.join(resolveClaudeConfigDir(), 'sessions');
  const cacheTtlMs = options?.cacheTtlMs ?? CLAUDE_SESSION_STATUS_CACHE_TTL_MS;
  const getNow = options?.now ?? Date.now;
  const isPidAlive = options?.isPidAlive ?? isRecordedProcessAliveSync;

  const pidCache = new Map<number, { loadedAt: number; state: ClaudeSessionBusyState | null }>();
  let dirCache: { loadedAt: number; bySessionId: Map<string, ClaudeSessionBusyState> } | null = null;

  const readByPid = (pid: number, now: number): ClaudeSessionBusyState | null => {
    const cached = pidCache.get(pid);
    if (cached && now - cached.loadedAt < cacheTtlMs) {
      return cached.state;
    }

    const filePath = path.join(resolveSessionsDir(), `${pid}.json`);
    const state = readClaudeSessionRegistryFileSync(filePath, isPidAlive);
    if (pidCache.size >= CLAUDE_SESSION_PID_CACHE_MAX_ENTRIES) {
      pidCache.clear();
    }
    pidCache.set(pid, { loadedAt: now, state });
    return state;
  };

  const readBySessionId = (sessionId: string, now: number): ClaudeSessionBusyState | null => {
    if (!dirCache || now - dirCache.loadedAt >= cacheTtlMs) {
      const bySessionId = new Map<string, ClaudeSessionBusyState>();
      const sessionsDir = resolveSessionsDir();
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(sessionsDir);
      } catch {
        entries = [];
      }

      const jsonFiles = entries.filter((entry) => entry.endsWith('.json')).slice(0, CLAUDE_SESSION_MAX_REGISTRY_FILES);
      for (const entry of jsonFiles) {
        const state = readClaudeSessionRegistryFileSync(path.join(sessionsDir, entry), isPidAlive);
        if (!state || !state.sessionId) continue;
        if (isPreferredClaudeSessionState(state, bySessionId.get(state.sessionId))) {
          bySessionId.set(state.sessionId, state);
        }
      }
      dirCache = { loadedAt: now, bySessionId };
    }
    return dirCache.bySessionId.get(sessionId) ?? null;
  };

  return (lookup: ClaudeSessionBusyLookup): ClaudeSessionBusyState | null => {
    const now = getNow();
    const pid =
      typeof lookup.pid === 'number' && Number.isInteger(lookup.pid) && lookup.pid > 0
        ? lookup.pid
        : null;
    if (pid !== null) {
      const byPid = readByPid(pid, now);
      if (byPid) {
        return byPid;
      }
    }

    const sessionId = typeof lookup.sessionId === 'string' ? lookup.sessionId.trim() : '';
    if (!sessionId) {
      return null;
    }
    return readBySessionId(sessionId, now);
  };
}

export const readClaudeSessionBusy = createClaudeSessionBusyReader();

export type PiSessionBusyLookup = {
  pid?: number | null;
  sessionId?: string | null;
};

export type PiSessionBusyState = {
  busy: boolean;
  status: 'busy' | 'idle';
  pid: number;
  sessionId: string;
  statusUpdatedAt: number | null;
  startedAt: number | null;
};

export type ReadPiSessionBusyFn = (
  lookup: PiSessionBusyLookup,
) => boolean | PiSessionBusyState | null;

export type CreatePiSessionBusyReaderOptions = {
  runtimeStatusDir?: string;
  cacheTtlMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number, procStart: unknown) => boolean;
};

/**
 * Builds a cached 0ms reader for Pi's `friday-pi-bridge.ts` runtime status files
 * (`~/.cloudcli/runtime-status/pi-<pid>.json`), mirroring Claude Code's session liveness probe.
 */
export function createPiSessionBusyReader(
  options?: CreatePiSessionBusyReaderOptions,
): (lookup: PiSessionBusyLookup) => PiSessionBusyState | null {
  const resolveDir = () => {
    if (options?.runtimeStatusDir) return options.runtimeStatusDir;
    return path.join(resolveFridayDataDir(), 'runtime-status');
  };
  const cacheTtlMs = options?.cacheTtlMs ?? CLAUDE_SESSION_STATUS_CACHE_TTL_MS;
  const getNow = options?.now ?? Date.now;
  const isPidAlive = options?.isPidAlive ?? isRecordedProcessAliveSync;

  const pidCache = new Map<number, { loadedAt: number; state: PiSessionBusyState | null }>();
  let dirCache: { loadedAt: number; bySessionId: Map<string, PiSessionBusyState> } | null = null;

  const readByPid = (pid: number, now: number): PiSessionBusyState | null => {
    const cached = pidCache.get(pid);
    if (cached && now - cached.loadedAt < cacheTtlMs) {
      return cached.state;
    }
    const filePath = path.join(resolveDir(), `pi-${pid}.json`);
    const state = readClaudeSessionRegistryFileSync(filePath, isPidAlive);
    if (pidCache.size >= CLAUDE_SESSION_PID_CACHE_MAX_ENTRIES) {
      pidCache.clear();
    }
    pidCache.set(pid, { loadedAt: now, state });
    return state;
  };

  const readBySessionId = (sessionId: string, now: number): PiSessionBusyState | null => {
    if (!dirCache || now - dirCache.loadedAt >= cacheTtlMs) {
      const bySessionId = new Map<string, PiSessionBusyState>();
      const dir = resolveDir();
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        entries = [];
      }
      const piFiles = entries
        .filter((entry) => entry.startsWith('pi-') && entry.endsWith('.json'))
        .slice(0, CLAUDE_SESSION_MAX_REGISTRY_FILES);
      for (const entry of piFiles) {
        const state = readClaudeSessionRegistryFileSync(path.join(dir, entry), isPidAlive);
        if (!state || !state.sessionId) continue;
        if (isPreferredClaudeSessionState(state, bySessionId.get(state.sessionId))) {
          bySessionId.set(state.sessionId, state);
        }
      }
      dirCache = { loadedAt: now, bySessionId };
    }
    return dirCache.bySessionId.get(sessionId) ?? null;
  };

  return (lookup: PiSessionBusyLookup): PiSessionBusyState | null => {
    const now = getNow();
    const pid =
      typeof lookup.pid === 'number' && Number.isInteger(lookup.pid) && lookup.pid > 0
        ? lookup.pid
        : null;
    if (pid !== null) {
      const byPid = readByPid(pid, now);
      if (byPid) return byPid;
    }
    const sessionId = typeof lookup.sessionId === 'string' ? lookup.sessionId.trim() : '';
    if (!sessionId) return null;
    return readBySessionId(sessionId, now);
  };
}

export const readPiSessionBusy = createPiSessionBusyReader();

export function normalizePiSessionBusyResult(
  result: boolean | PiSessionBusyState | null | undefined,
): PiSessionBusyState | null {
  return normalizeClaudeSessionBusyResult(result);
}

const OPENCODE_BUSY_OUTPUT_REGEX = /(?:esc to (?:cancel|interrupt)|ctrl\+c to interrupt|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|thinking|generating|running tool)/i;
const GEMINI_BUSY_OUTPUT_REGEX = /(?:esc to cancel|ctrl\+c to cancel|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|thinking|working|responding)/i;

/** Heuristic PTY output check for OpenCode / Gemini CLI when no native status file exists. */
export function detectHeuristicBusyFromOutput(provider: string, rawChunk: string): boolean {
  const plain = stripAnsiSequences(rawChunk);
  if (!plain.trim()) return false;
  if (provider === 'opencode') return OPENCODE_BUSY_OUTPUT_REGEX.test(plain);
  if (provider === 'gemini') return GEMINI_BUSY_OUTPUT_REGEX.test(plain);
  return false;
}

export function normalizeClaudeSessionBusyResult(
  result: boolean | ClaudeSessionBusyState | null | undefined,
): ClaudeSessionBusyState | null {
  if (result === null || result === undefined) {
    return null;
  }
  if (typeof result === 'boolean') {
    return {
      busy: result,
      status: result ? 'busy' : 'idle',
      pid: 0,
      sessionId: '',
      statusUpdatedAt: null,
      startedAt: null,
    };
  }
  return result;
}

export function extractRecentOutput(buffer: string[]): string {
  if (buffer.length === 0) return '';
  const stripped = stripAnsiSequences(buffer.join('')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = stripped.trim();
  if (trimmed.length <= RECENT_OUTPUT_MAX_CHARS) return trimmed;
  return trimmed.slice(-RECENT_OUTPUT_MAX_CHARS);
}

export type PollingSessionTrackerOptions = SessionDiscoveryOptions & {
  pollIntervalMs?: number;
  getExcludedSessionIds?: () => ReadonlySet<string>;
  isAlreadyBound?: () => boolean;
};

function startPeriodicSessionDiscoveryTracker(
  finder: (cwd: string, sinceMs: number, options?: SessionDiscoveryOptions) => string | null,
  cwd: string,
  sinceMs: number,
  onSessionId: (sessionId: string) => void,
  options?: PollingSessionTrackerOptions,
): () => void {
  let stopped = false;
  let bound = false;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  const poll = (): void => {
    if (stopped || bound) return;
    if (options?.isAlreadyBound?.()) {
      bound = true;
      stop();
      return;
    }
    try {
      const dynamicExcluded = options?.getExcludedSessionIds?.();
      let excludeSessionIds = options?.excludeSessionIds;
      if (dynamicExcluded && dynamicExcluded.size > 0) {
        excludeSessionIds = excludeSessionIds
          ? new Set([...excludeSessionIds, ...dynamicExcluded])
          : dynamicExcluded;
      }
      const discovered = finder(cwd, sinceMs, {
        homeDir: options?.homeDir,
        env: options?.env,
        excludeSessionIds,
        acceptFreshCodexSession: options?.acceptFreshCodexSession,
      });
      if (discovered && !stopped) {
        onSessionId(discovered);
        if (options?.isAlreadyBound && !options.isAlreadyBound()) return;
        bound = true;
        stop();
      }
    } catch {
      // Best-effort polling; retry on next tick.
    }
  };

  const intervalMs = Math.max(50, options?.pollIntervalMs ?? SESSION_DISCOVERY_POLL_INTERVAL_MS);
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();

  return stop;
}

/** Polls OpenCode's local SQLite/JSON storage to discover and bind the newly created session ID. */
export function startOpenCodeSessionTracker(
  cwd: string,
  sinceMs: number,
  onSessionId: (sessionId: string) => void,
  options?: PollingSessionTrackerOptions,
): () => void {
  return startPeriodicSessionDiscoveryTracker(
    findRecentOpenCodeSessionForCwd,
    cwd,
    sinceMs,
    onSessionId,
    options,
  );
}

/** Polls Gemini CLI's `~/.gemini/tmp/<project>/chats/session-*.json` to discover and bind the newly created session ID. */
export function startGeminiSessionTracker(
  cwd: string,
  sinceMs: number,
  onSessionId: (sessionId: string) => void,
  options?: PollingSessionTrackerOptions,
): () => void {
  return startPeriodicSessionDiscoveryTracker(
    findRecentGeminiSessionForCwd,
    cwd,
    sinceMs,
    onSessionId,
    options,
  );
}

/** Polls Codex's `~/.codex/sessions/<date>/rollout-*.jsonl` to discover and bind headless Codex sessions without OSC titles. */
export function startCodexSessionTracker(
  cwd: string,
  sinceMs: number,
  onSessionId: (sessionId: string) => void,
  options?: PollingSessionTrackerOptions,
): () => void {
  return startPeriodicSessionDiscoveryTracker(
    findRecentCodexSessionForCwd,
    cwd,
    sinceMs,
    onSessionId,
    options,
  );
}

export function isTerminalProtocolNoise(input: string): boolean {
  if (!input) return true;
  return TERMINAL_PROTOCOL_INPUT_REGEX.test(input);
}

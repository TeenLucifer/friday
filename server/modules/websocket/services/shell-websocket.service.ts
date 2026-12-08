import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket, type RawData } from 'ws';

import {
  readAgyConversationSummary,
  resolveCodexCommandLine,
  type AgyConversationStatusSummary,
} from '@/modules/providers/index.js';
import {
  createDec2026SyncCoalescer,
  DEC_SYNC_QUERY,
  type Dec2026SyncCoalescer,
  type Dec2026SyncEmitMeta,
} from '@/modules/websocket/services/dec2026-sync.service.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { parseIncomingJsonObject, stripAnsiSequences } from '@/shared/utils.js';

type ShellIncomingMessage = {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string;
  terminalId?: string;
  hasSession?: boolean;
  provider?: string;
  initialCommand?: string;
  isPlainShell?: boolean;
  trackNewSession?: boolean;
  forceRestart?: boolean;
  bypassPermissions?: boolean;
  colorScheme?: string;
  addDirs?: string[];
};

type ShellColorScheme = 'light' | 'dark';

type PtySessionEntry = {
  ptyKey: string;
  pty: IPty;
  ws: WebSocket | null;
  buffer: string[];
  bufferBytes: number;
  projectPath: string;
  sessionId: string | null;
  providerSessionId: string | null;
  pendingClaudeSessionId: string | null;
  sessionIdPrefix: string | null;
  resolveCodexSessionIdPrefix?: (prefix: string) => string | null;
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  provider: string;
  taskId: string | null;
  createdAt: number;
  lastOutputAt: number | null;
  lastDispatchedAt: number | null;
  lastInjectionCompletedAt: number | null;
  lastClaudeStatusUpdatedAt: number | null;
  lastUserInputAt: number | null;
  hasUnsubmittedUserInput: boolean;
  pendingInjection: boolean;
  cancelPendingInjection?: () => void;
  externalLockDetected: boolean;
  externalLockNotified: boolean;
  hibernating: boolean;
  tuiStarted: boolean;
  onSessionBound?: (sessionId: string) => void;
  onDataHooks: Set<(chunk: string) => void>;
  busyStartedAt: number | null;
  activityBuffer: string;
  // The app theme a Claude CLI in this pty was launched for; null for any other
  // program. A running CLI keeps its launch-time colours, so a reattaching
  // client needs this, not its own current theme, to know if they differ.
  claudeColorScheme: ShellColorScheme | null;
  pendingOutput: string;
  pendingOutputTimer: ReturnType<typeof setTimeout> | null;
  pendingOutputStartedAt: number;
  cursorHiddenDuringCoalesce: boolean;
  lastOutputSentAt: number;
  syncCoalescer: Dec2026SyncCoalescer;
  cleanupTracker?: () => void;
};

const ptySessionsMap = new Map<string, PtySessionEntry>();

export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';

const AGY_LOG_POLL_INTERVAL_MS = 400;
const USER_TYPING_RECENT_WINDOW_MS = 15_000;
const USER_TYPING_UNSUBMITTED_MAX_MS = 60_000;
// Pure terminal protocol replies / focus / mouse reports sent by xterm.js over WS `input`
// must not be mistaken for a human typing in the prompt box.
const TERMINAL_PROTOCOL_INPUT_REGEX =
  /^(?:\x1b\[[IO]|\x1b\[[0-9;?]*[cRn]|\x1b\[<[0-9;]*[Mm]|\x1b\[M[\s\S]{3}|\x1b\]1[01];[^\x07\x1b]*(?:\x07|\x1b\\))+$/;
const OUTPUT_COALESCE_WINDOW_MS = 8;
const OUTPUT_COALESCE_MAX_WAIT_MS = 28;
const OUTPUT_COALESCE_MAX_BYTES = 64 * 1024;
const LEADING_EDGE_MAX_BYTES = 64;
const CURSOR_HIDE_MARKER = '\x1b[?25l';
const CURSOR_SHOW_MARKER = '\x1b[?25h';
const TUI_REDRAW_CONTROL_REGEX =
  /\x1b(?:\[(?:[0-3]?[JK]|[0-9;]*[Hf]|[0-9]*[AEFGd]|\?25[lh]|\?1049[hl]|[su])|[78])/;
const DEFAULT_DISPATCH_SUBMIT_DELAY_MS = 80;
const DEFAULT_WINDOWS_DISPATCH_SUBMIT_DELAY_MS = 200;
const DEFAULT_WINDOWS_PASTE_CHUNK_CHARS = 256;
const DEFAULT_WINDOWS_PASTE_CHUNK_DELAY_MS = 12;
const DEFAULT_DISPATCH_READY_SETTLE_MS = 250;
const PINNED_COORDINATOR_TASK_ID = '_friday';

/** Default maximum number of non-protected idle hot PTYs kept warm in memory. */
export const DEFAULT_MAX_HOT_PTYS = 10;

/** Default idle TTL (30 minutes) after which a non-protected hot PTY is gracefully hibernated. */
export const DEFAULT_IDLE_PTY_TTL_MS = 30 * 60 * 1_000;

/** Default periodic sweep interval (60 seconds) for idle hot PTY reclamation. */
export const DEFAULT_HOT_PTY_SWEEP_INTERVAL_MS = 60_000;

/** Reads `FRIDAY_MAX_HOT_PTYS` (positive integer), falling back to `DEFAULT_MAX_HOT_PTYS` (10). */
export function resolveMaxHotPtys(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FRIDAY_MAX_HOT_PTYS?.trim();
  if (!raw) return DEFAULT_MAX_HOT_PTYS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_MAX_HOT_PTYS;
}

/** Reads `FRIDAY_IDLE_PTY_TTL_MS` (integer >= 1000ms), falling back to `DEFAULT_IDLE_PTY_TTL_MS` (30m). */
export function resolveIdlePtyTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FRIDAY_IDLE_PTY_TTL_MS?.trim();
  if (!raw) return DEFAULT_IDLE_PTY_TTL_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 1_000 ? parsed : DEFAULT_IDLE_PTY_TTL_MS;
}

export type HotPtyEvictionReason = 'idle_ttl' | 'lru_cap';

export type HotPtyEvictionRecord = {
  ptyKey: string;
  taskId: string | null;
  provider: string;
  sessionId: string | null;
  reason: HotPtyEvictionReason;
  lastActivityAt: number;
};

export type HotPtyProtectionCheck = (session: {
  ptyKey: string;
  taskId: string | null;
  provider: string;
  sessionId: string | null;
}) => boolean;

export type EvictHotPtysOptions = {
  now?: number;
  maxHotPtys?: number;
  idleTtlMs?: number;
  excludePtyKeys?: Iterable<string>;
  readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  busyGraceMs?: number;
  isProtected?: HotPtyProtectionCheck;
};

export type EvictHotPtysResult = {
  evicted: HotPtyEvictionRecord[];
  remainingEvictableCount: number;
  totalLiveCount: number;
};

const hotPtyProtectionChecks = new Set<HotPtyProtectionCheck>();
let hotPtySweeperTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Registers an external protection predicate (e.g., pending unread wakeup messages for a task)
 * preventing a matching hot PTY from being hibernated by LRU or idle-TTL sweeps.
 */
export function registerHotPtyProtectionCheck(predicate: HotPtyProtectionCheck): () => void {
  hotPtyProtectionChecks.add(predicate);
  return () => {
    hotPtyProtectionChecks.delete(predicate);
  };
}

/** Computes the most recent activity timestamp for a managed PTY used in LRU & idle-TTL eviction. */
export function getHotPtyLastActivityAt(session: {
  createdAt: number;
  lastOutputAt: number | null;
  lastDispatchedAt: number | null;
  lastUserInputAt: number | null;
}): number {
  return Math.max(
    session.createdAt,
    session.lastOutputAt ?? 0,
    session.lastDispatchedAt ?? 0,
    session.lastUserInputAt ?? 0,
  );
}
const DEFAULT_AGY_READY_SETTLE_MS = 350;
const DEFAULT_DISPATCH_IDLE_SETTLE_MS = 1200;
const DEFAULT_DISPATCH_MAX_WAIT_MS = 6000;
const DEFAULT_AGY_MAX_WAIT_MS = 20_000;
const DEFAULT_DISPATCH_BUSY_GRACE_MS = 4000;
const STALE_UNBOUND_DISPATCH_IDLE_MS = 10 * 60 * 1000;
const RECENT_OUTPUT_MAX_CHARS = 2000;
const DISPATCH_READY_BRACKETED_PASTE = '\x1b[?2004h';
const AGY_EXTERNAL_LOCK_REGEX = /conversation\s+is\s+already\s+open/i;
const AGY_INPUT_READY_REGEX = /\?\s*for shortcuts/i;
const AGY_LOADING_STATUS_REGEX = /(?:Signing in\.\.\.|Accessing workspace:|Loading conversation|Authenticating\.\.\.)/i;
const AGY_TRUST_PROMPT_REGEX = /Do you trust the contents of this (?:project|folder|workspace)/i;
const AGY_CONVERSATION_LOG_REGEX =
  /(?:Created conversation|Streaming conversation|Starting conversation update stream for)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/**
 * Wraps a prompt in xterm bracketed paste delimiters and normalizes LF/CRLF to CR
 * (matching xterm.js paste behavior so Windows ConPTY + Kitty keyboard mode never turns LF into CSI 13;5u).
 */
export function formatBracketedPaste(prompt: string): string {
  const safe = prompt.replace(/\x1b\[201~/g, '').replace(/\r?\n/g, '\r');
  return `${BRACKETED_PASTE_START}${safe}${BRACKETED_PASTE_END}`;
}

function splitBracketedPasteChunks(prompt: string, chunkChars: number): string[] {
  const formatted = formatBracketedPaste(prompt);
  if (chunkChars <= 0) {
    return [formatted];
  }
  const safe = formatted.slice(BRACKETED_PASTE_START.length, formatted.length - BRACKETED_PASTE_END.length);
  if (safe.length <= chunkChars) {
    return [formatted];
  }
  const chunks: string[] = [];
  let offset = 0;
  while (offset < safe.length) {
    let end = Math.min(safe.length, offset + chunkChars);
    if (end < safe.length) {
      const lastCode = safe.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end += 1;
      }
    }
    chunks.push(safe.slice(offset, end));
    offset = end;
  }
  if (chunks.length === 1) {
    return [formatted];
  }
  chunks[0] = `${BRACKETED_PASTE_START}${chunks[0]}`;
  chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}${BRACKETED_PASTE_END}`;
  return chunks;
}

function resolvePasteInjectionTiming(timing?: DispatchManagedPtyTiming): {
  platform: NodeJS.Platform;
  submitDelayMs: number;
  pasteChunkChars: number;
  pasteChunkDelayMs: number;
} {
  const platform = timing?.platform ?? process.platform;
  const isWin32 = platform === 'win32';
  const submitDelayMs = timing?.submitDelayMs
    ?? (isWin32 ? DEFAULT_WINDOWS_DISPATCH_SUBMIT_DELAY_MS : DEFAULT_DISPATCH_SUBMIT_DELAY_MS);
  const pasteChunkChars = timing?.pasteChunkChars !== undefined
    ? Math.max(0, Math.floor(timing.pasteChunkChars))
    : (isWin32 ? DEFAULT_WINDOWS_PASTE_CHUNK_CHARS : 0);
  const pasteChunkDelayMs = timing?.pasteChunkDelayMs !== undefined
    ? Math.max(0, Math.floor(timing.pasteChunkDelayMs))
    : (isWin32 ? DEFAULT_WINDOWS_PASTE_CHUNK_DELAY_MS : 0);
  return { platform, submitDelayMs, pasteChunkChars, pasteChunkDelayMs };
}

function clearPendingOutput(session: PtySessionEntry | undefined): void {
  if (!session) return;
  session.syncCoalescer.reset();
  if (session.pendingOutputTimer) {
    clearTimeout(session.pendingOutputTimer);
    session.pendingOutputTimer = null;
  }
  session.pendingOutput = '';
  session.pendingOutputStartedAt = 0;
  session.cursorHiddenDuringCoalesce = false;
  session.lastOutputSentAt = 0;
}

function flushRawPendingOutput(session: PtySessionEntry): void {
  if (session.pendingOutputTimer) {
    clearTimeout(session.pendingOutputTimer);
    session.pendingOutputTimer = null;
  }
  session.pendingOutputStartedAt = 0;
  session.cursorHiddenDuringCoalesce = false;
  if (!session.pendingOutput) return;
  const payload = session.pendingOutput;
  session.pendingOutput = '';
  if (session.ws && session.ws.readyState === WebSocket.OPEN) {
    session.lastOutputSentAt = Date.now();
    session.ws.send(JSON.stringify({ type: 'output', data: payload }));
  }
}

function flushPendingOutput(session: PtySessionEntry): void {
  session.syncCoalescer.flush();
  flushRawPendingOutput(session);
}

function sendCoalescedShellOutput(
  session: PtySessionEntry,
  outputData: string,
  meta?: Dec2026SyncEmitMeta,
): void {
  if (!outputData || !session.ws || session.ws.readyState !== WebSocket.OPEN) {
    return;
  }

  const now = Date.now();

  // Completed DEC Mode 2026 synchronized frames are already atomically delimited;
  // deliver them immediately (merged with any preceding buffered bytes) as a single WS frame.
  if (meta?.isSyncFrame) {
    if (session.pendingOutput) {
      session.pendingOutput += outputData;
      flushRawPendingOutput(session);
      return;
    }
    session.lastOutputSentAt = now;
    session.ws.send(JSON.stringify({ type: 'output', data: outputData }));
    return;
  }

  // Leading-edge 0ms send is reserved strictly for short interactive echoes without TUI redraw
  // controls (clear line/screen, cursor repositioning, hide/show cursor, alt-screen) so macOS
  // 1024B PTY slices of a TUI redraw are never split into a separate clear frame + repaint frame.
  const canSendLeadingEdge =
    !session.pendingOutput
    && now - session.lastOutputSentAt >= OUTPUT_COALESCE_WINDOW_MS
    && outputData.length <= LEADING_EDGE_MAX_BYTES
    && !TUI_REDRAW_CONTROL_REGEX.test(outputData);
  if (canSendLeadingEdge) {
    session.lastOutputSentAt = now;
    session.ws.send(JSON.stringify({ type: 'output', data: outputData }));
    return;
  }

  if (!session.pendingOutput) {
    session.pendingOutputStartedAt = now;
  }
  session.pendingOutput += outputData;

  const lastHideIndex = outputData.lastIndexOf(CURSOR_HIDE_MARKER);
  const lastShowIndex = outputData.lastIndexOf(CURSOR_SHOW_MARKER);
  let cursorJustShown = false;
  if (lastHideIndex !== -1 || lastShowIndex !== -1) {
    if (lastHideIndex > lastShowIndex) {
      session.cursorHiddenDuringCoalesce = true;
    } else {
      cursorJustShown = session.cursorHiddenDuringCoalesce;
      session.cursorHiddenDuringCoalesce = false;
    }
  }

  if (session.pendingOutput.length >= OUTPUT_COALESCE_MAX_BYTES || cursorJustShown) {
    flushRawPendingOutput(session);
    return;
  }

  const elapsed = now - session.pendingOutputStartedAt;
  const remainingCap = OUTPUT_COALESCE_MAX_WAIT_MS - elapsed;
  if (remainingCap <= 0) {
    flushRawPendingOutput(session);
    return;
  }

  // Trailing-edge debounce (8ms) coalesces consecutive macOS 1024B PTY reads into one frame;
  // while the cursor is hidden (`\x1b[?25l` ... `\x1b[?25h`), hold up to the cap (~28ms) for the show marker.
  const delayMs = session.cursorHiddenDuringCoalesce
    ? remainingCap
    : Math.min(OUTPUT_COALESCE_WINDOW_MS, remainingCap);

  if (session.pendingOutputTimer) {
    clearTimeout(session.pendingOutputTimer);
  }
  session.pendingOutputTimer = setTimeout(() => {
    flushRawPendingOutput(session);
  }, delayMs);
  session.pendingOutputTimer.unref?.();
}

function enqueueShellOutput(session: PtySessionEntry, outputData: string): void {
  if (!outputData) {
    return;
  }
  session.syncCoalescer.push(outputData);
}

function bindProviderSession(session: PtySessionEntry, nativeId: string): void {
  if (session.providerSessionId === nativeId) return;
  if (session.providerSessionId) session.busyStartedAt = null;
  session.providerSessionId = nativeId;
  session.sessionId = nativeId;
  if (session.ws?.readyState === WebSocket.OPEN) {
    session.ws.send(JSON.stringify({ type: 'session', sessionId: nativeId, provider: session.provider }));
  }
  if (session.onSessionBound) {
    try {
      session.onSessionBound(nativeId);
    } catch {
      // Best-effort task binding callback must never interrupt PTY output.
    }
  }
}

function cleanupSessionResources(session: PtySessionEntry | undefined): void {
  clearPendingOutput(session);
  if (!session) return;
  if (session.cancelPendingInjection) {
    const cancel = session.cancelPendingInjection;
    session.cancelPendingInjection = undefined;
    session.pendingInjection = false;
    try {
      cancel();
    } catch {
      // Ignore cancellation errors.
    }
  }
  session.onDataHooks.clear();
  if (!session.cleanupTracker) return;
  const cleanup = session.cleanupTracker;
  session.cleanupTracker = undefined;
  try {
    cleanup();
  } catch {
    // Best-effort cleanup of temp tracker resources.
  }
}

function extractLatestAgyConversationId(text: string): string | null {
  let latest: string | null = null;
  for (const match of text.matchAll(AGY_CONVERSATION_LOG_REGEX)) {
    if (match[1]) {
      latest = match[1].toLowerCase();
    }
  }
  return latest;
}

/** Tails a per-PTY AGY log file to discover the conversation UUID created or opened inside that terminal. */
function startAgyLogSessionTracker(logFilePath: string, onSessionId: (conversationId: string) => void): () => void {
  let offset = 0;
  let carry = '';
  let stopped = false;

  const poll = () => {
    if (stopped) return;
    let fd: number | null = null;
    try {
      const stats = fs.statSync(logFilePath);
      if (stats.size <= offset) return;
      const bytesToRead = Math.min(stats.size - offset, 64 * 1024);
      const buffer = Buffer.allocUnsafe(bytesToRead);
      fd = fs.openSync(logFilePath, 'r');
      const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, offset);
      if (bytesRead <= 0) return;
      offset += bytesRead;
      const text = `${carry}${buffer.subarray(0, bytesRead).toString('utf8')}`;
      const lastNewline = text.lastIndexOf('\n');
      const complete = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : text;
      carry = lastNewline >= 0 ? text.slice(lastNewline + 1).slice(-256) : text.slice(-256);
      const conversationId = extractLatestAgyConversationId(complete);
      if (conversationId) {
        onSessionId(conversationId);
      }
    } catch {
      // Log file may not exist yet right after PTY spawn.
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  };

  const timer = setInterval(poll, AGY_LOG_POLL_INTERVAL_MS);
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

/** Terminates the PTY and, on Windows, its entire child process tree (e.g. agy.exe/codex.exe) so session locks release immediately. */
function killPtyProcessTree(proc: IPty): void {
  if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => undefined);
      killer.unref();
    } catch {
      // Fall through to direct PTY kill below.
    }
  }
  try {
    proc.kill();
  } catch {
    // Process may have already exited.
  }
}

/** Used by this module's session index broadcasts when a shortened Codex title arrives before its disk index. */
export function bindIndexedCodexShellSession(nativeId: string): void {
  for (const session of ptySessionsMap.values()) {
    if (session.provider === 'codex' && session.sessionIdPrefix && nativeId.startsWith(session.sessionIdPrefix)
      && (session.sessionIdPrefix === nativeId || session.resolveCodexSessionIdPrefix?.(session.sessionIdPrefix) === nativeId)) {
      bindProviderSession(session, nativeId);
    }
  }
}

/** Used by providers' running-sessions poll to report actual Codex work, including detached terminal sessions. */
export function listBusyCodexShellSessions() {
  return [...ptySessionsMap.values()].flatMap((session) => session.provider === 'codex' && session.sessionId && session.busyStartedAt !== null
    ? [{ sessionId: session.sessionId, provider: 'codex' as const, startedAt: session.busyStartedAt }] : []);
}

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
      : (typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : null);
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
  const resolveSessionsDir = () => options?.sessionsDir ?? path.join(os.homedir(), '.claude', 'sessions');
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
    const pid = typeof lookup.pid === 'number' && Number.isInteger(lookup.pid) && lookup.pid > 0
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

function normalizeClaudeSessionBusyResult(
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

/** Lists currently busy managed Claude PTY sessions (mirroring `listBusyCodexShellSessions`). */
export function listBusyClaudeShellSessions(options?: {
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  now?: number;
}) {
  return [...ptySessionsMap.values()].flatMap((session) => {
    if (session.provider !== 'claude') return [];
    const sessionId = session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId;
    if (!sessionId) return [];
    if (!isManagedPtyBusy(session, { readClaudeSessionBusy: options?.readClaudeSessionBusy, now: options?.now })) {
      return [];
    }
    return [{
      sessionId,
      provider: 'claude' as const,
      startedAt: session.busyStartedAt ?? session.lastDispatchedAt ?? session.createdAt,
    }];
  });
}
const SHELL_URL_PARSE_BUFFER_LIMIT = 4096;
const MAX_REPLAY_CHUNKS = 5000;
const MAX_REPLAY_BYTES = 512 * 1024;
const MAX_ANNOUNCED_AUTH_URLS = 200;
const TRAILING_URL_PUNCTUATION_REGEX = /[)\]}>.,;:!?]+$/;

function clampTerminalDimension(value: unknown, fallback: number, min: number, max: number): number {
  const num = readNumber(value, fallback);
  const rounded = Math.floor(num);
  if (!Number.isFinite(rounded) || rounded < min) return min;
  return Math.min(rounded, max);
}

function normalizeDetectedUrl(url: string): string | null {
  const cleanedUrl = url.trim().replace(TRAILING_URL_PUNCTUATION_REGEX, '');
  if (!cleanedUrl) {
    return null;
  }

  try {
    const parsedUrl = new URL(cleanedUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return null;
    }
    return parsedUrl.toString();
  } catch {
    return null;
  }
}

function extractUrlsFromText(value: string): string[] {
  const directMatches = value.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/gi) ?? [];

  // Terminal width can split a URL across lines, so valid URL characters on
  // immediately following lines are joined before the URL is validated.
  const wrappedMatches: string[] = [];
  const urlContinuationPattern = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;
  const lines = value.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex].trim();
    const startMatch = line.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/i);
    if (!startMatch) {
      continue;
    }

    let combinedUrl = startMatch[0];
    let continuationIndex = lineIndex + 1;
    while (continuationIndex < lines.length) {
      const continuation = lines[continuationIndex].trim();
      if (!continuation || !urlContinuationPattern.test(continuation)) {
        break;
      }
      combinedUrl += continuation;
      continuationIndex += 1;
    }

    wrappedMatches.push(combinedUrl);
  }

  return Array.from(new Set([...directMatches, ...wrappedMatches]));
}

/**
 * Tells the client which app theme the Claude CLI in its pty was launched for,
 * so the Shell can suggest a restart once the app theme no longer matches it.
 * Clients that predate this frame ignore unknown frame types.
 */
function sendClaudeColorScheme(ws: WebSocket, colorScheme: ShellColorScheme | null): void {
  if (colorScheme && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'claude_theme', colorScheme }));
  }
}

function shouldAutoOpenUrlFromOutput(value: string): boolean {
  const normalizedOutput = value.toLowerCase();
  return (
    normalizedOutput.includes("browser didn't open") ||
    normalizedOutput.includes('open this url') ||
    normalizedOutput.includes('continue in your browser') ||
    normalizedOutput.includes('press enter to open') ||
    normalizedOutput.includes('open_url:')
  );
}

type ShellWebSocketDependencies = {
  resolveProviderSessionId: (
    sessionId: string,
    provider: string,
  ) => string | null | undefined;
  spawnPty?: typeof pty.spawn;
  /** Program and arguments that start Codex; tests replace the real resolver. */
  resolveCodexCommandLine?: () => string[] | null;
  /** Resolves a uniquely indexed native thread when Codex truncates its OSC title. */
  resolveCodexSessionIdPrefix?: (prefix: string) => string | null;
  /** Reads AGY's local conversation status & latest transcript summary (overrideable in tests). */
  readAgyConversationSummary?: (conversationId: string) => AgyConversationStatusSummary | null;
  /** Reads Claude Code's real-time session busy state from `~/.claude/sessions/` (overrideable in tests). */
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  /** Resolves shell executable and login arguments for plain interactive terminals (overrideable in tests). */
  resolvePlainShellLaunch?: () => PlainShellLaunch;
};

const NON_LOGIN_SHELL_NAMES = new Set(['nologin', 'false']);
const POSIX_DASH_L_LOGIN_SHELLS = new Set([
  'zsh',
  'bash',
  'fish',
  'sh',
  'dash',
  'ash',
  'ksh',
  'ksh93',
  'mksh',
  'tcsh',
  'csh',
  'nu',
]);

export type ResolvePlainShellOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  getUserShell?: () => string | null | undefined;
  isExecutable?: (filePath: string) => boolean;
};

export type PlainShellLaunch = {
  shell: string;
  args: string[];
  envShell?: string;
};

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePosixLoginArgs(shellPath: string): string[] {
  const shellName = path.posix.basename(shellPath).toLowerCase();
  if (POSIX_DASH_L_LOGIN_SHELLS.has(shellName)) {
    return ['-l'];
  }
  if (shellName === 'pwsh') {
    return ['-Login'];
  }
  return [];
}

/**
 * Resolves the shell executable and login arguments for a plain interactive terminal
 * (isPlainShell with no initialCommand). On POSIX systems this prefers the current user
 * account's configured login shell (`os.userInfo().shell`), falling back to `env.SHELL`
 * and available system shells; Windows retains `powershell.exe`.
 */
export function resolvePlainShellLaunch(options: ResolvePlainShellOptions = {}): PlainShellLaunch {
  const platform = options.platform ?? os.platform();
  if (platform === 'win32') {
    return {
      shell: 'powershell.exe',
      args: ['-NoExit', '-Command', ''],
    };
  }

  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? isExecutableFile;
  const getUserShell =
    options.getUserShell ??
    (() => {
      try {
        return os.userInfo().shell;
      } catch {
        return null;
      }
    });

  const systemFallbacks = platform === 'darwin'
    ? ['/bin/zsh', '/bin/bash', '/bin/sh']
    : ['/bin/bash', '/bin/sh'];
  const candidates = [getUserShell(), env.SHELL, ...systemFallbacks];

  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) continue;
    const shellName = path.posix.basename(trimmed).toLowerCase();
    if (NON_LOGIN_SHELL_NAMES.has(shellName)) continue;
    if (!isExecutable(trimmed)) continue;
    return {
      shell: trimmed,
      args: resolvePosixLoginArgs(trimmed),
      envShell: trimmed,
    };
  }

  const lastResort = platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
  return {
    shell: lastResort,
    args: resolvePosixLoginArgs(lastResort),
    envShell: lastResort,
  };
}

/**
 * Reads a string field from untyped payloads and falls back when absent.
 */
function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Reads a boolean field from untyped payloads and falls back when absent.
 */
function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Reads a finite number field from untyped payloads and falls back when absent.
 */
function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Reads the app theme the Shell tab is painted in. Older clients send none and
 * anything unexpected is ignored, which keeps the launch exactly as before.
 */
function readColorScheme(value: unknown): ShellColorScheme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

/**
 * Parses incoming websocket shell messages and keeps processing safe when
 * malformed payloads are received.
 */
function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  const payload = parseIncomingJsonObject(rawMessage);
  if (!payload) {
    return null;
  }

  return payload as ShellIncomingMessage;
}

const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_.\-:]+$/;

function resolveResumeSessionId(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  const hasSession = readBoolean(message.hasSession);
  const sessionId = readString(message.sessionId);
  const provider = readString(message.provider, 'claude');

  if (!hasSession || !sessionId) {
    return '';
  }

  let resumeSessionId: string | null | undefined;
  try {
    resumeSessionId = dependencies.resolveProviderSessionId(sessionId, provider);
  } catch (error) {
    console.error('Failed to resolve provider session ID:', error);
    resumeSessionId = undefined;
  }

  const resolvedSessionId = resumeSessionId === undefined ? sessionId : resumeSessionId;
  if (!resolvedSessionId || !SAFE_SESSION_ID_PATTERN.test(resolvedSessionId)) {
    return '';
  }

  return resolvedSessionId;
}

type ShellLaunch = {
  command: string;
  /**
   * Whether the command starts a Claude CLI that paints in the app's colour
   * scheme, so a later theme toggle can be applied by restarting it.
   */
  claudeFollowsAppTheme: boolean;
  /** Pre-allocated Claude `--session-id` UUID to bind once the user submits a prompt. */
  pendingClaudeSessionId?: string;
  /** Per-PTY AGY `--log-file` path tailed to discover the conversation UUID. */
  agyLogFile?: string;
};

function buildAddDirFlags(addDirs: unknown): string {
  if (!Array.isArray(addDirs) || addDirs.length === 0) return '';
  const unique = new Set<string>();
  const flags: string[] = [];
  for (const item of addDirs) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || unique.has(trimmed)) continue;
    unique.add(trimmed);
    flags.push(` --add-dir ${quoteShellArgument(trimmed)}`);
  }
  return flags.join('');
}

/**
 * Resolves provider command line for plain shell and agent-backed shell modes.
 */
function buildShellCommand(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies,
  projectPath: string
): ShellLaunch {
  const hasSession = readBoolean(message.hasSession);
  const initialCommand = readString(message.initialCommand);
  const provider = readString(message.provider, 'claude');
  const resumeSessionId = resolveResumeSessionId(message, dependencies);
  const addDirFlags = buildAddDirFlags(message.addDirs);
  const isPlainShell =
    readBoolean(message.isPlainShell) ||
    (!!initialCommand && !hasSession) ||
    provider === 'plain-shell';

  const otherProgram = (command: string): ShellLaunch => ({ command, claudeFollowsAppTheme: false });

  if (isPlainShell) {
    return otherProgram(initialCommand);
  }

  if (provider === 'cursor') {
    if (resumeSessionId) {
      return otherProgram(`cursor-agent --resume="${resumeSessionId}"`);
    }
    return otherProgram('cursor-agent');
  }

  if (provider === 'codex') {
    // The install chats run, by path: `npm run` puts CloudCLI's own
    // node_modules/.bin first on the PATH this shell inherits, where a bare
    // `codex` is the bundled CLI even when the user's own is newer.
    const commandLine = (dependencies.resolveCodexCommandLine ?? resolveCodexCommandLine)();
    let codex = commandLine ? commandLine.map(quoteShellArgument).join(' ') : 'codex';
    if (os.platform() === 'win32' && commandLine) {
      // PowerShell runs a quoted program only through the call operator.
      codex = `& ${codex}`;
    }
    // Native OSC title updates identify the thread even when it was created
    // inside this TUI. This only overrides this launch, never the user's config.
    // ConPTY/Windows PowerShell strip embedded double quotes before the native
    // process sees them. TOML literal strings keep the title value an array.
    const titleConfig = os.platform() === 'win32'
      ? "tui.terminal_title=['session-id']"
      : 'tui.terminal_title=["session-id"]';
    const identityFlag = ` -c ${quoteShellArgument(titleConfig)}`;
    if (resumeSessionId) {
      return otherProgram(`${codex} resume "${resumeSessionId}"${identityFlag}${addDirFlags}`);
    }
    return otherProgram(`${codex}${identityFlag}${addDirFlags}`);
  }

  if (provider === 'opencode') {
    if (resumeSessionId) {
      return otherProgram(`opencode --session "${resumeSessionId}"`);
    }
    return otherProgram(initialCommand || 'opencode');
  }

  if (provider === 'agy') {
    const bypassFlag = readBoolean(message.bypassPermissions) ? ' --dangerously-skip-permissions' : '';
    if (resumeSessionId) {
      return otherProgram(`agy --resume "${resumeSessionId}"${addDirFlags}${bypassFlag}`);
    }
    if (readBoolean(message.trackNewSession)) {
      const agyLogFile = path.join(os.tmpdir(), `cloudcli-agy-${crypto.randomUUID()}.log`);
      return {
        command: `agy --log-file ${quoteShellArgument(agyLogFile)}${addDirFlags}${bypassFlag}`,
        claudeFollowsAppTheme: false,
        agyLogFile,
      };
    }
    return otherProgram(`agy${addDirFlags}${bypassFlag}`);
  }

  // Launching with the flag is what unlocks "bypass permissions" in the CLI's
  // shift+tab permission-mode cycle; it cannot be enabled from inside a
  // session started without it.
  const bypassFlag = readBoolean(message.bypassPermissions)
    ? ' --dangerously-skip-permissions'
    : '';
  const theme = buildClaudeThemeLaunch(readColorScheme(message.colorScheme), projectPath);
  const launchFlags = `${addDirFlags}${bypassFlag}${theme.flag}`;
  if (resumeSessionId) {
    // An interrupted resume must return to the shell, not silently launch a new agent.
    const command = `claude --resume "${resumeSessionId}"${launchFlags}`;
    return { command, claudeFollowsAppTheme: theme.followsAppTheme };
  }
  if (initialCommand) {
    // A caller's own command (e.g. `claude /login`) is launched as given.
    return otherProgram(initialCommand);
  }
  if (readBoolean(message.trackNewSession)) {
    const pendingClaudeSessionId = crypto.randomUUID();
    return {
      command: `claude --session-id "${pendingClaudeSessionId}"${launchFlags}`,
      claudeFollowsAppTheme: theme.followsAppTheme,
      pendingClaudeSessionId,
    };
  }
  return { command: `claude${launchFlags}`, claudeFollowsAppTheme: theme.followsAppTheme };
}

// Claude Code's built-in theme ids (the `/theme` picker of CLI 2.1.280). A
// `custom:<slug>` theme is valid too; any other value is ignored by the CLI.
const CLAUDE_THEME_IDS = new Set([
  'auto',
  'dark',
  'light',
  'dark-daltonized',
  'light-daltonized',
  'dark-ansi',
  'light-ansi',
]);

// Dark themes and their light counterparts. A light theme, `auto` (it asks the
// terminal for its background, which xterm answers from the live theme) or a
// custom theme is the user's own choice and is left alone.
const LIGHT_CLAUDE_THEME_BY_DARK_THEME = new Map([
  ['dark', 'light'],
  ['dark-daltonized', 'light-daltonized'],
  ['dark-ansi', 'light-ansi'],
]);

// The CLI refuses settings files over 2 MiB, so a bigger one holds no theme it
// would use. The legacy global config (`~/.claude.json`) is not a settings file
// and can grow to several MB; its cap is only there so a huge file is never
// pulled into the server's memory.
const MAX_CLAUDE_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Reads a config file only when it is a regular, non-empty file of sane size,
 * else returns null. The project can be a cloned repository whose
 * `.claude/settings.local.json` is a symlink to a FIFO or to a device such as
 * /dev/zero: reading one would stall the server's event loop or exhaust its
 * memory. `statSync` follows the symlink without opening the target. Empty
 * files are skipped too: they hold no theme, and kernel pseudo-files (procfs,
 * tracefs) report a size of 0 even when a read would block.
 */
function readRegularConfigFile(filePath: string, maxBytes = MAX_CLAUDE_SETTINGS_FILE_BYTES): string | null {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size === 0 || stats.size > maxBytes) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Reads the `theme` key of one Claude config file. A missing, unreadable,
 * special (FIFO, device) or unparsable file, or a value the CLI would reject,
 * counts as unset.
 */
function readClaudeThemeFile(filePath: string, maxBytes: number): string | null {
  const text = readRegularConfigFile(filePath, maxBytes);
  if (text === null) {
    return null;
  }
  try {
    const config: unknown = JSON.parse(text);
    const theme = config && typeof config === 'object' ? (config as Record<string, unknown>).theme : undefined;
    if (typeof theme !== 'string') {
      return null;
    }
    return CLAUDE_THEME_IDS.has(theme) || theme.startsWith('custom:') ? theme : null;
  } catch {
    return null;
  }
}

/**
 * Finds the theme Claude Code would start with in `projectPath`, read-only and
 * in the CLI's own order: local, project and user settings, then the legacy
 * global config key, then its "dark" default. Managed settings are not read:
 * they outrank `--settings`, so no flag could change their theme anyway.
 */
function resolveClaudeTheme(projectPath: string): string {
  const configDirOverride = process.env.CLAUDE_CONFIG_DIR;
  const configHome = configDirOverride || path.join(os.homedir(), '.claude');
  const legacyGlobalConfigPath = path.join(configHome, '.config.json');
  const configFiles: Array<[string, number]> = [
    [path.join(projectPath, '.claude', 'settings.local.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(projectPath, '.claude', 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(configHome, 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [
      fs.existsSync(legacyGlobalConfigPath)
        ? legacyGlobalConfigPath
        : path.join(configDirOverride || os.homedir(), '.claude.json'),
      MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES,
    ],
  ];

  for (const [filePath, maxBytes] of configFiles) {
    const theme = readClaudeThemeFile(filePath, maxBytes);
    if (theme) {
      return theme;
    }
  }
  return 'dark';
}

let hasLoggedThemeSettingsFileError = false;

/**
 * Returns a settings file that holds only `{"theme": theme}`, writing it when
 * it is missing or differs. It lives in the app's own data folder
 * (`~/.cloudcli`, like the chat assets); the user's Claude config is never
 * written. The write goes through a temp file and a rename, so a CLI starting
 * at the same time never reads half a file. Returns null, and logs once, when
 * the file cannot be written (a read-only home, say): the launch then simply
 * goes ahead without a theme.
 */
function ensureClaudeThemeSettingsFile(theme: string): string | null {
  const contents = `${JSON.stringify({ theme })}\n`;
  let tempPath: string | null = null;
  try {
    const filePath = path.join(resolveFridayDataDir(), `claude-shell-theme-${theme}.json`);
    // Anything but the expected regular file is replaced; the rename never
    // opens what it replaces.
    if (readRegularConfigFile(filePath) !== contents) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      tempPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, contents);
      fs.renameSync(tempPath, filePath);
    }
    return filePath;
  } catch (error) {
    if (tempPath) {
      // Asynchronous and unchecked: cleaning up must not throw into the launch.
      fs.rm(tempPath, { force: true }, () => undefined);
    }
    if (!hasLoggedThemeSettingsFileError) {
      hasLoggedThemeSettingsFileError = true;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[WARN] Shell: cannot write the Claude theme settings file, launching without it: ${message}`);
    }
    return null;
  }
}

/**
 * Quotes one argument for the shell that runs the launch command. bash takes
 * everything between single quotes literally, so a `'` closes the quote, adds
 * an escaped one and reopens it. PowerShell (win32) single quotes are literal
 * too, backslashes included; a quote is doubled, and PowerShell also treats
 * the typographic single quotes as quote characters.
 */
function quoteShellArgument(value: string): string {
  if (os.platform() === 'win32') {
    return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type ClaudeThemeLaunch = {
  flag: string;
  /** Whether the CLI will paint in the app's colour scheme. */
  followsAppTheme: boolean;
};

/**
 * Claude Code paints its own colours in its own theme, dark by default, so in
 * a light Shell tab its prompt rows became dark bands. Only a light tab gets a
 * flag, and only when the user's theme is a dark one: it is swapped for the
 * matching light variant. `--settings` applies it to this launch only. It is
 * given a file path rather than inline JSON because PowerShell strips the
 * JSON's double quotes when it passes an argument to a native program.
 *
 * The CLI follows the app theme when it gets that flag, when a dark tab runs a
 * dark theme, and with `auto` (it asks the terminal, which xterm answers from
 * the live theme). A light or custom theme the user chose, or a flag that
 * could not be written, paints the same in either app theme, so restarting
 * after a toggle would change nothing.
 */
function buildClaudeThemeLaunch(colorScheme: ShellColorScheme | null, projectPath: string): ClaudeThemeLaunch {
  if (!colorScheme) {
    return { flag: '', followsAppTheme: false };
  }
  const userTheme = resolveClaudeTheme(projectPath);
  if (userTheme === 'auto') {
    return { flag: '', followsAppTheme: true };
  }
  const lightTheme = LIGHT_CLAUDE_THEME_BY_DARK_THEME.get(userTheme);
  if (!lightTheme) {
    return { flag: '', followsAppTheme: false };
  }
  if (colorScheme === 'dark') {
    return { flag: '', followsAppTheme: true };
  }
  const settingsPath = ensureClaudeThemeSettingsFile(lightTheme);
  return settingsPath
    ? { flag: ` --settings ${quoteShellArgument(settingsPath)}`, followsAppTheme: true }
    : { flag: '', followsAppTheme: false };
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const resolvedKey = Object.keys(env).find((envKey) => envKey.toLowerCase() === key.toLowerCase());
  return resolvedKey ? env[resolvedKey] : undefined;
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

function prioritizeUserNpmGlobalBin(env: NodeJS.ProcessEnv): { key: string; value: string | undefined } {
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey];
  if (!currentPath) {
    return { key: pathKey, value: currentPath };
  }

  const delimiter = path.delimiter;
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const npmPrefix = readEnvValue(env, 'npm_config_prefix');
  const appData = readEnvValue(env, 'APPDATA');
  const candidates = [
    npmPrefix || '',
    npmPrefix ? path.join(npmPrefix, 'bin') : '',
    appData ? path.join(appData, 'npm') : '',
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm'),
    path.join(os.homedir(), '.npm-global', 'bin'),
  ].filter(Boolean);

  const normalizedPathEntries = pathEntries.map((entry) => os.platform() === 'win32' ? entry.toLowerCase() : entry);
  const preferredEntries = candidates.filter((candidate, index) => {
    const normalizedCandidate = os.platform() === 'win32' ? candidate.toLowerCase() : candidate;
    return (
      candidates.indexOf(candidate) === index &&
      normalizedPathEntries.includes(normalizedCandidate)
    );
  });

  if (preferredEntries.length === 0) {
    return { key: pathKey, value: currentPath };
  }

  const normalizedPreferredEntries = preferredEntries.map((entry) =>
    os.platform() === 'win32' ? entry.toLowerCase() : entry
  );

  const value = [
    ...preferredEntries,
    ...pathEntries.filter((entry) => {
      const normalizedEntry = os.platform() === 'win32' ? entry.toLowerCase() : entry;
      return !normalizedPreferredEntries.includes(normalizedEntry);
    }),
  ].join(delimiter);

  return { key: pathKey, value };
}

export type DispatchProvider = 'agy' | 'codex' | 'claude';

export type DispatchManagedPtyTiming = {
  submitDelayMs?: number;
  readySettleMs?: number;
  idleSettleMs?: number;
  maxWaitMs?: number;
  busyGraceMs?: number;
  platform?: NodeJS.Platform;
  pasteChunkChars?: number;
  pasteChunkDelayMs?: number;
};

export type DispatchManagedPtyInput = {
  taskId: string;
  provider: DispatchProvider;
  prompt: string;
  sessionId?: string;
  cwd: string;
  addDirs?: string[];
  bypassPermissions?: boolean;
  cols?: number;
  rows?: number;
  onSessionBound?: (sessionId: string) => void;
  timing?: DispatchManagedPtyTiming;
};

export type DispatchManagedPtyResult = {
  status: 'reused' | 'created' | 'busy';
  ptyKey: string | null;
  sessionId: string | null;
  provider: DispatchProvider;
  cwd: string;
  externalLocked?: boolean;
  dispatchedAt?: number;
  pendingInjection?: boolean;
};

export type NudgeManagedPtyEnterResult = {
  nudged: boolean;
  reason?: 'not_found' | 'pending_injection' | 'external_locked' | 'user_typing' | 'write_failed';
};

export type ManagedPtyStatusSnapshot = {
  taskId: string | null;
  provider: string;
  sessionId: string | null;
  ptyKey: string | null;
  cwd: string | null;
  alive: boolean;
  attachedClients: number;
  busy: boolean;
  state: 'running' | 'idle' | 'exited' | 'external_locked' | 'unknown';
  turnCompleted: boolean | null;
  recentOutput: string;
  lastOutputAt: string | null;
  lastDispatchedAt: string | null;
  userTypingActive: boolean;
  externalLockDetected: boolean;
  agySummary: AgyConversationStatusSummary | null;
  pendingInjection?: boolean;
  lastInjectionCompletedAt?: string | null;
  claudeStatusUpdatedAt?: number | null;
};

/**
 * Lifecycle notification emitted by `shell-websocket.service.ts` when a managed PTY
 * transitions from running to idle or exits. Consumed by `group-chat` for auto-fallback
 * announcements and immediate owner wakeup queue draining.
 */
export type ManagedPtyLifecycleEvent = {
  type: 'turn_idle' | 'exit';
  ptyKey: string;
  taskId: string | null;
  provider: string;
  sessionId: string | null;
  cwd: string;
  exitCode?: number | null;
  signal?: number | null;
  reason?: HotPtyEvictionReason;
  recentOutput: string;
  lastDispatchedAt: number | null;
};

const managedPtyLifecycleListeners = new Set<(event: ManagedPtyLifecycleEvent) => void>();

/** Subscribes to managed PTY turn-idle and exit events; returns an unsubscribe callback. */
export function subscribeManagedPtyLifecycle(
  listener: (event: ManagedPtyLifecycleEvent) => void,
): () => void {
  managedPtyLifecycleListeners.add(listener);
  return () => {
    managedPtyLifecycleListeners.delete(listener);
  };
}

function emitManagedPtyLifecycle(event: ManagedPtyLifecycleEvent): void {
  for (const listener of [...managedPtyLifecycleListeners]) {
    try {
      listener(event);
    } catch (error) {
      console.warn(
        '[WARN] Managed PTY lifecycle listener failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

function normalizeSessionLookupId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

/**
 * Finds an active managed PTY in `ptySessionsMap` by provider and any matching session ID
 * (app ID, native provider ID, or pending pre-allocated Claude UUID), independent of `cwd` or key format.
 */
export function findManagedPtyBySessionId(
  provider: string,
  candidateIds: Array<string | null | undefined>,
): [string, PtySessionEntry] | null {
  const normalizedCandidates = new Set(
    candidateIds
      .map((candidate) => normalizeSessionLookupId(candidate))
      .filter((value): value is string => Boolean(value)),
  );
  if (normalizedCandidates.size === 0) return null;

  for (const entry of ptySessionsMap.entries()) {
    const [, session] = entry;
    if (session.provider !== provider) continue;
    const sessionIds = [
      normalizeSessionLookupId(session.providerSessionId),
      normalizeSessionLookupId(session.sessionId),
      normalizeSessionLookupId(session.pendingClaudeSessionId),
    ];
    if (sessionIds.some((id) => id !== null && normalizedCandidates.has(id))) {
      return entry;
    }
  }
  return null;
}

function sendExternalLockFrame(
  ws: WebSocket,
  provider: string,
  sessionId: string,
  summary: AgyConversationStatusSummary | null,
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    type: 'external_lock',
    provider,
    sessionId,
    message: '该 AGY 会话当前正在外部进程中运行，暂无法同时接管。',
    title: summary?.title ?? null,
    summary: summary?.lastTranscriptEntry?.textPreview ?? summary?.preview ?? null,
    lastModifiedAt: summary?.lastModifiedAt ?? null,
  }));
}

function extractRecentOutput(buffer: string[]): string {
  if (buffer.length === 0) return '';
  const stripped = stripAnsiSequences(buffer.join('')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = stripped.trim();
  if (trimmed.length <= RECENT_OUTPUT_MAX_CHARS) return trimmed;
  return trimmed.slice(-RECENT_OUTPUT_MAX_CHARS);
}

function isTerminalProtocolNoise(input: string): boolean {
  if (!input) return true;
  return TERMINAL_PROTOCOL_INPUT_REGEX.test(input);
}

/**
 * Updates user-typing state on a live PTY when browser-originated keyboard input arrives.
 * Exported for unit tests and consumed by `handleShellConnection`.
 */
export function applyBrowserUserInputState(
  state: { lastUserInputAt: number | null; hasUnsubmittedUserInput: boolean },
  rawInput: string,
  now = Date.now(),
): void {
  if (!rawInput || isTerminalProtocolNoise(rawInput)) {
    return;
  }

  state.lastUserInputAt = now;

  // Strip bracketed paste wrappers and ANSI CSI/OSC sequences so we inspect actual keystrokes.
  const stripped = rawInput
    .replaceAll(BRACKETED_PASTE_START, '')
    .replaceAll(BRACKETED_PASTE_END, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

  if (!stripped) {
    return;
  }

  let hasUnsubmitted = state.hasUnsubmittedUserInput;
  for (const ch of stripped) {
    const code = ch.charCodeAt(0);
    // Enter (\r / \n), Ctrl+C (\x03), or Ctrl+U (\x15) submits or clears the current prompt line.
    if (ch === '\r' || ch === '\n' || code === 0x03 || code === 0x15) {
      hasUnsubmitted = false;
      continue;
    }
    // Printable text or Backspace/Delete indicates active prompt editing.
    if (code >= 0x20 || code === 0x08 || code === 0x7f) {
      hasUnsubmitted = true;
    }
  }

  state.hasUnsubmittedUserInput = hasUnsubmitted;
}

/**
 * Reports whether the user is actively typing or holds unsubmitted text in a live PTY.
 * Auto-expires unsubmitted locks after 60s so a half-typed abandoned prompt never blocks wakeups forever.
 */
export function isUserTypingActive(
  state: { lastUserInputAt: number | null; hasUnsubmittedUserInput: boolean },
  now = Date.now(),
): boolean {
  if (state.lastUserInputAt === null) return false;
  const elapsed = now - state.lastUserInputAt;
  if (elapsed < 0) return true;
  if (elapsed >= USER_TYPING_UNSUBMITTED_MAX_MS) {
    state.hasUnsubmittedUserInput = false;
    return false;
  }
  if (state.hasUnsubmittedUserInput) {
    return true;
  }
  return elapsed < USER_TYPING_RECENT_WINDOW_MS;
}

function isManagedPtyBusy(
  session: PtySessionEntry,
  options?: {
    readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
    readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
    busyGraceMs?: number;
    now?: number;
  },
): boolean {
  if (session.externalLockDetected) return false;
  if (session.pendingInjection) return true;

  const busyGraceMs = options?.busyGraceMs ?? DEFAULT_DISPATCH_BUSY_GRACE_MS;
  const now = options?.now ?? Date.now();

  if (session.provider === 'claude') {
    const nativeId = session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId;
    const pid = typeof session.pty.pid === 'number' && Number.isInteger(session.pty.pid) && session.pty.pid > 0
      ? session.pty.pid
      : null;
    const reader = options?.readClaudeSessionBusy ?? session.readClaudeSessionBusy ?? readClaudeSessionBusy;
    const claudeStatus = (pid !== null || nativeId)
      ? normalizeClaudeSessionBusyResult(reader({ pid, sessionId: nativeId }))
      : null;
    if (typeof claudeStatus?.statusUpdatedAt === 'number' && Number.isFinite(claudeStatus.statusUpdatedAt)) {
      session.lastClaudeStatusUpdatedAt = claudeStatus.statusUpdatedAt;
    }
    const wasBusy = session.busyStartedAt !== null;

    if (claudeStatus?.busy) {
      session.busyStartedAt = session.busyStartedAt ?? claudeStatus.startedAt ?? now;
      return true;
    }

    if (wasBusy) {
      session.busyStartedAt = null;
      emitManagedPtyLifecycle({
        type: 'turn_idle',
        ptyKey: session.ptyKey,
        taskId: session.taskId,
        provider: session.provider,
        sessionId: nativeId,
        cwd: session.projectPath,
        recentOutput: extractRecentOutput(session.buffer),
        lastDispatchedAt: session.lastDispatchedAt,
      });
      return false;
    }

    if (
      session.lastDispatchedAt !== null
      && now - session.lastDispatchedAt < busyGraceMs
    ) {
      // Avoid racing a second dispatch before Claude Code flips ~/.claude/sessions/<pid>.json to "busy".
      const completedAfterDispatch =
        claudeStatus?.status === 'idle'
        && claudeStatus.statusUpdatedAt !== null
        && claudeStatus.statusUpdatedAt >= session.lastDispatchedAt;
      if (!completedAfterDispatch) {
        return true;
      }
    }
    return false;
  }

  if (session.busyStartedAt !== null) return true;

  if (session.provider === 'agy') {
    const nativeId = session.providerSessionId ?? session.sessionId;
    const agySummary = nativeId
      ? (options?.readAgySummary ?? readAgyConversationSummary)(nativeId)
      : null;
    if (agySummary?.status === 'running') {
      return true;
    }
    if (
      session.lastDispatchedAt !== null
      && now - session.lastDispatchedAt < busyGraceMs
    ) {
      // Avoid racing a second dispatch before AGY flips conversation_summaries.db to RUNNING.
      const lastModifiedMs = agySummary?.lastModifiedAt ? Date.parse(agySummary.lastModifiedAt) : Number.NaN;
      const completedAfterDispatch =
        agySummary?.status === 'idle'
        && Number.isFinite(lastModifiedMs)
        && lastModifiedMs >= session.lastDispatchedAt;
      if (!completedAfterDispatch) {
        return true;
      }
    }
    return false;
  }

  if (
    session.lastDispatchedAt !== null
    && now - session.lastDispatchedAt < busyGraceMs
  ) {
    return true;
  }

  return false;
}

function injectBracketedPastePrompt(
  session: PtySessionEntry,
  prompt: string,
  timing?: DispatchManagedPtyTiming | number,
): () => void {
  const resolvedTiming = typeof timing === 'number'
    ? resolvePasteInjectionTiming({ submitDelayMs: timing })
    : resolvePasteInjectionTiming(timing);
  const { submitDelayMs, pasteChunkChars, pasteChunkDelayMs } = resolvedTiming;
  const chunks = splitBracketedPasteChunks(prompt, pasteChunkChars);

  let cancelled = false;
  let chunkTimer: ReturnType<typeof setTimeout> | null = null;
  let submitTimer: ReturnType<typeof setTimeout> | null = null;

  const finishInjection = () => {
    if (session.cancelPendingInjection === cancel) {
      session.cancelPendingInjection = undefined;
    }
    session.pendingInjection = false;
  };

  const cancel = () => {
    cancelled = true;
    if (chunkTimer) {
      clearTimeout(chunkTimer);
      chunkTimer = null;
    }
    if (submitTimer) {
      clearTimeout(submitTimer);
      submitTimer = null;
    }
    finishInjection();
  };

  session.pendingInjection = true;
  session.cancelPendingInjection = cancel;

  const sendEnter = () => {
    submitTimer = null;
    if (cancelled || session.externalLockDetected) {
      finishInjection();
      return;
    }
    session.pty.write('\r');
    const completedAt = Date.now();
    session.lastDispatchedAt = completedAt;
    session.lastInjectionCompletedAt = completedAt;
    if (session.pendingClaudeSessionId) {
      const committedId = session.pendingClaudeSessionId;
      session.pendingClaudeSessionId = null;
      bindProviderSession(session, committedId);
    }
    finishInjection();
  };

  const scheduleEnter = () => {
    if (cancelled || session.externalLockDetected) {
      finishInjection();
      return;
    }
    if (submitDelayMs <= 0) {
      sendEnter();
    } else {
      submitTimer = setTimeout(sendEnter, submitDelayMs);
      submitTimer.unref?.();
    }
  };

  const writeChunkAt = (index: number) => {
    chunkTimer = null;
    if (cancelled || session.externalLockDetected) {
      finishInjection();
      return;
    }
    session.pty.write(chunks[index]);
    if (index + 1 < chunks.length) {
      if (pasteChunkDelayMs <= 0) {
        writeChunkAt(index + 1);
      } else {
        chunkTimer = setTimeout(() => writeChunkAt(index + 1), pasteChunkDelayMs);
        chunkTimer.unref?.();
      }
      return;
    }
    scheduleEnter();
  };

  writeChunkAt(0);
  return cancel;
}

function schedulePromptInjectionWhenReady(
  session: PtySessionEntry,
  prompt: string,
  timing?: DispatchManagedPtyTiming,
): void {
  const isAgy = session.provider === 'agy';
  const readySettleMs = timing?.readySettleMs ?? (isAgy ? DEFAULT_AGY_READY_SETTLE_MS : DEFAULT_DISPATCH_READY_SETTLE_MS);
  const idleSettleMs = timing?.idleSettleMs ?? DEFAULT_DISPATCH_IDLE_SETTLE_MS;
  const maxWaitMs = timing?.maxWaitMs ?? (isAgy ? DEFAULT_AGY_MAX_WAIT_MS : DEFAULT_DISPATCH_MAX_WAIT_MS);

  let done = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let trustConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelSubmit: (() => void) | null = null;
  let agyRecentPlain = '';
  let agyReadyDetected = false;
  let trustPromptConfirmed = false;

  const cleanupTimersAndHook = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (trustConfirmTimer) {
      clearTimeout(trustConfirmTimer);
      trustConfirmTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    session.onDataHooks.delete(onChunk);
  };

  const triggerInjection = () => {
    if (done) return;
    done = true;
    cleanupTimersAndHook();
    if (session.cancelPendingInjection === cancel) {
      session.cancelPendingInjection = undefined;
    }
    if (session.externalLockDetected) {
      session.pendingInjection = false;
      return;
    }
    cancelSubmit = injectBracketedPastePrompt(session, prompt, timing);
  };

  const scheduleReadyInjection = () => {
    if (settleTimer) clearTimeout(settleTimer);
    if (readySettleMs <= 0) {
      triggerInjection();
    } else {
      settleTimer = setTimeout(triggerInjection, readySettleMs);
      settleTimer.unref?.();
    }
  };

  const onChunk = (chunk: string) => {
    if (done) return;
    if (session.externalLockDetected) {
      cancel();
      return;
    }

    if (isAgy) {
      // AGY emits \x1b[?2004h at ~1s while still signing in and loading history; wait until the real
      // interactive input footer ("? for shortcuts") renders and output briefly settles.
      const plainChunk = stripAnsiSequences(chunk);
      if (chunk.includes('\x1b[2J') || chunk.includes('\x1b[H\x1b[J')) {
        agyRecentPlain = plainChunk.slice(-2048);
      } else {
        agyRecentPlain = `${agyRecentPlain}${plainChunk}`.slice(-2048);
      }

      if (!trustPromptConfirmed && AGY_TRUST_PROMPT_REGEX.test(agyRecentPlain)) {
        trustPromptConfirmed = true;
        agyRecentPlain = '';
        agyReadyDetected = false;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        const confirmDelay = Math.min(200, Math.max(0, readySettleMs));
        const sendTrustEnter = () => {
          trustConfirmTimer = null;
          if (!done && !session.externalLockDetected) {
            session.pty.write('\r');
          }
        };
        if (confirmDelay <= 0) {
          sendTrustEnter();
        } else {
          trustConfirmTimer = setTimeout(sendTrustEnter, confirmDelay);
          trustConfirmTimer.unref?.();
        }
        return;
      }

      if (AGY_LOADING_STATUS_REGEX.test(plainChunk)) {
        agyReadyDetected = false;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        return;
      }

      if (AGY_INPUT_READY_REGEX.test(agyRecentPlain) && !AGY_TRUST_PROMPT_REGEX.test(agyRecentPlain)) {
        agyReadyDetected = true;
        scheduleReadyInjection();
        return;
      }

      // If ready was already observed and AGY emits another small footer/status paint chunk, debounce slightly.
      if (agyReadyDetected && chunk.length > 0) {
        scheduleReadyInjection();
      }
      return;
    }

    if (chunk.includes(DISPATCH_READY_BRACKETED_PASTE)) {
      scheduleReadyInjection();
      return;
    }
    if (chunk.length > 0) {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(triggerInjection, idleSettleMs);
      settleTimer.unref?.();
    }
  };

  const cancel = () => {
    if (done) {
      cancelSubmit?.();
      cancelSubmit = null;
      return;
    }
    done = true;
    cleanupTimersAndHook();
    session.pendingInjection = false;
    session.cancelPendingInjection = undefined;
  };

  session.pendingInjection = true;
  session.cancelPendingInjection = cancel;
  session.onDataHooks.add(onChunk);

  if (maxWaitMs <= 0) {
    triggerInjection();
  } else {
    maxTimer = setTimeout(triggerInjection, maxWaitMs);
    maxTimer.unref?.();
  }
}

type SpawnManagedPtyOptions = {
  ptyKey: string;
  message: ShellIncomingMessage;
  resolvedProjectPath: string;
  displayProjectPath: string;
  provider: string;
  sessionId: string | null;
  resumeSessionId: string;
  colorScheme: ShellColorScheme | null;
  isLoginCommand: boolean;
  ws: WebSocket | null;
  taskId?: string | null;
  onSessionBound?: (sessionId: string) => void;
  onSocketAuthOutput?: (session: PtySessionEntry, chunk: string) => void;
  onProcessExited?: () => void;
  dependencies: ShellWebSocketDependencies;
};

function spawnManagedPtyEntry(options: SpawnManagedPtyOptions): {
  sessionEntry: PtySessionEntry;
  claudeColorScheme: ShellColorScheme | null;
} {
  const {
    ptyKey,
    message,
    resolvedProjectPath,
    displayProjectPath,
    provider,
    sessionId,
    resumeSessionId,
    colorScheme,
    ws,
    taskId = null,
    onSessionBound,
    onSocketAuthOutput,
    onProcessExited,
    dependencies,
  } = options;

  const {
    command: shellCommand,
    claudeFollowsAppTheme,
    pendingClaudeSessionId,
    agyLogFile,
  } = buildShellCommand(
    message,
    dependencies,
    resolvedProjectPath,
  );
  const claudeColorScheme = claudeFollowsAppTheme ? colorScheme : null;
  const isPlainInteractiveShell =
    (readBoolean(message.isPlainShell) || provider === 'plain-shell')
    && !shellCommand;
  const plainShellLaunch = isPlainInteractiveShell
    ? (dependencies.resolvePlainShellLaunch ?? resolvePlainShellLaunch)()
    : null;
  const shell = plainShellLaunch
    ? plainShellLaunch.shell
    : os.platform() === 'win32'
      ? 'powershell.exe'
      : 'bash';
  // Keep an interactive PowerShell prompt after the agent exits or Ctrl+C
  // interrupts it. The PTY belongs to the shell, not to the agent command.
  const shellArgs = plainShellLaunch
    ? plainShellLaunch.args
    : os.platform() === 'win32'
      ? ['-NoExit', '-Command', shellCommand]
      : shellCommand
        ? ['-c', shellCommand]
        : ['-l'];
  const termCols = clampTerminalDimension(message.cols, 80, 10, 500);
  const termRows = clampTerminalDimension(message.rows, 24, 4, 200);
  const prioritizedPath = prioritizeUserNpmGlobalBin(process.env);

  const shellProcess = (dependencies.spawnPty ?? pty.spawn)(shell, shellArgs, {
    // Windows 10's system ConPTY swallows inline-image OSC sequences.
    useConptyDll: os.platform() === 'win32',
    name: 'xterm-256color',
    cols: termCols,
    rows: termRows,
    cwd: resolvedProjectPath,
    env: {
      ...process.env,
      ...(plainShellLaunch?.envShell ? { SHELL: plainShellLaunch.envShell } : {}),
      [prioritizedPath.key]: prioritizedPath.value,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      FORCE_COLOR: '3',
      // rxvt's "foreground;background" palette indices (15 = white, 0 = black).
      // Programs that cannot query the terminal (vim, Claude Code's "auto"
      // theme before its OSC 11 reply arrives) read it to pick light or dark.
      ...(colorScheme ? { COLORFGBG: colorScheme === 'light' ? '0;15' : '15;0' } : {}),
    },
  });

  const sessionEntry: PtySessionEntry = {
    ptyKey,
    pty: shellProcess,
    ws,
    buffer: [],
    bufferBytes: 0,
    projectPath: displayProjectPath,
    sessionId,
    providerSessionId: resumeSessionId || null,
    pendingClaudeSessionId: pendingClaudeSessionId ?? null,
    sessionIdPrefix: null,
    resolveCodexSessionIdPrefix: dependencies.resolveCodexSessionIdPrefix,
    readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
    provider,
    taskId,
    createdAt: Date.now(),
    lastOutputAt: null,
    lastDispatchedAt: null,
    lastInjectionCompletedAt: null,
    lastClaudeStatusUpdatedAt: null,
    lastUserInputAt: null,
    hasUnsubmittedUserInput: false,
    pendingInjection: false,
    externalLockDetected: false,
    externalLockNotified: false,
    hibernating: false,
    tuiStarted: false,
    onSessionBound,
    onDataHooks: new Set(),
    busyStartedAt: null,
    activityBuffer: '',
    claudeColorScheme,
    pendingOutput: '',
    pendingOutputTimer: null,
    pendingOutputStartedAt: 0,
    cursorHiddenDuringCoalesce: false,
    lastOutputSentAt: 0,
    syncCoalescer: createDec2026SyncCoalescer({
      stripSyncMarkers: true,
      onModeQuery: (reply) => {
        try {
          sessionEntry.pty.write(reply);
        } catch {
          // Ignore writes if the PTY has already exited.
        }
      },
      onEmit: (frameData, meta) => {
        sendCoalescedShellOutput(sessionEntry, frameData, meta);
      },
    }),
  };
  if (agyLogFile) {
    sessionEntry.cleanupTracker = startAgyLogSessionTracker(agyLogFile, (conversationId) => {
      bindProviderSession(sessionEntry, conversationId);
    });
  }
  ptySessionsMap.set(ptyKey, sessionEntry);
  ensureHotPtySweeperStarted();

  const readAgySummary = dependencies.readAgyConversationSummary ?? readAgyConversationSummary;
  const readClaudeBusy = dependencies.readClaudeSessionBusy;

  shellProcess.onData((chunk) => {
    const session = ptySessionsMap.get(ptyKey);
    if (!session || session.pty !== shellProcess) {
      return;
    }

    session.lastOutputAt = Date.now();

    // Codex reports its turn state in OSC 7501. Read it even while
    // detached; an idle CLI or PowerShell must not spin forever.
    if (session.provider === 'codex') {
      session.activityBuffer = `${session.activityBuffer}${chunk}`;
      // Parse only complete title frames (chunks can split an OSC). The
      // configured title is a UUID, not text scraped from the transcript.
      const frames = /\x1b\](?:[02];([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-(?:[0-9a-f]{12}|[0-9a-f]{1,11}(?:\.{3}|…)))|7501;state=(working|idle|blocked|done|clear)(?::[^\x07\x1b]*)?)(?:\x07|\x1b\\)/gi;
      let parsedThrough = 0;
      for (const match of session.activityBuffer.matchAll(frames)) {
        if (match[1]) {
          const prefix = match[1].replace(/[.…]+$/u, '');
          session.sessionIdPrefix = prefix;
          const nativeId = prefix.length === 36 ? prefix : dependencies.resolveCodexSessionIdPrefix?.(prefix);
          if (nativeId) bindProviderSession(session, nativeId);
          else if (session.providerSessionId && !session.providerSessionId.startsWith(prefix)) {
            session.providerSessionId = null;
            session.sessionId = null;
            session.busyStartedAt = null;
          }
        } else if (match[2]) {
          const wasBusy = session.busyStartedAt !== null;
          const nextBusy = match[2] === 'working';
          session.busyStartedAt = nextBusy ? (session.busyStartedAt ?? Date.now()) : null;
          if (wasBusy && !nextBusy) {
            emitManagedPtyLifecycle({
              type: 'turn_idle',
              ptyKey,
              taskId: session.taskId,
              provider: session.provider,
              sessionId: session.providerSessionId ?? session.sessionId,
              cwd: session.projectPath,
              recentOutput: extractRecentOutput(session.buffer),
              lastDispatchedAt: session.lastDispatchedAt,
            });
            evictHotPtys({ readAgySummary, readClaudeSessionBusy: readClaudeBusy });
          }
        }
        parsedThrough = match.index! + match[0].length;
      }
      session.activityBuffer = session.activityBuffer.slice(parsedThrough).slice(-512);
    }

    session.buffer.push(chunk);
    session.bufferBytes += chunk.length;
    while (session.buffer.length > MAX_REPLAY_CHUNKS || (session.buffer.length > 1 && session.bufferBytes > MAX_REPLAY_BYTES)) {
      const removed = session.buffer.shift();
      if (removed) session.bufferBytes -= removed.length;
    }

    if (session.provider === 'claude') {
      const wasBusy = session.busyStartedAt !== null;
      const isNowBusy = isManagedPtyBusy(session, { readClaudeSessionBusy: readClaudeBusy });
      if (wasBusy && !isNowBusy) {
        evictHotPtys({ readAgySummary, readClaudeSessionBusy: readClaudeBusy });
      }
    }

    // Once AGY mounts its interactive TUI (bracketed paste or alt-screen), it has already acquired
    // the conversation lock; subsequent chat history text mentioning "conversation is already open"
    // must never be misclassified as a startup lock error.
    if (!session.tuiStarted && (chunk.includes(DISPATCH_READY_BRACKETED_PASTE) || chunk.includes('\x1b[?1049h'))) {
      session.tuiStarted = true;
    }

    // Detect AGY single-writer lock collision during startup (before TUI mounts) so the browser shows
    // a friendly recovery overlay without false positives on conversation history text.
    if (
      session.provider === 'agy'
      && !session.tuiStarted
      && !session.externalLockDetected
      && (chunk.includes('already open') || chunk.includes('conversation'))
    ) {
      const recentPlain = stripAnsiSequences(session.buffer.slice(-8).join(''));
      if (AGY_EXTERNAL_LOCK_REGEX.test(recentPlain)) {
        session.externalLockDetected = true;
        session.cancelPendingInjection?.();
        if (session.ws && session.ws.readyState === WebSocket.OPEN && !session.externalLockNotified) {
          session.externalLockNotified = true;
          const lockId = session.providerSessionId ?? session.sessionId ?? '';
          const summary = lockId ? readAgySummary(lockId) : null;
          sendExternalLockFrame(session.ws, 'agy', lockId, summary);
        }
      }
    }

    for (const hook of [...session.onDataHooks]) {
      hook(chunk);
    }

    const outputData = chunk.includes('OPEN_URL:')
      ? chunk.replace(/OPEN_URL:\s*(https?:\/\/[^\s\x1b\x07]+)/g, '[INFO] Opening in browser: $1')
      : chunk;

    if (session.ws && session.ws.readyState === WebSocket.OPEN) {
      onSocketAuthOutput?.(session, chunk);
    }
    // Always feed syncCoalescer (even when detached/headless) so DECRQM `\x1b[?2026$p` probes
    // receive an immediate `\x1b[?2026;2$y` handshake reply; sendCoalescedShellOutput drops output when no ws is open.
    enqueueShellOutput(session, outputData);
  });

  shellProcess.onExit((exitCode) => {
    const session = ptySessionsMap.get(ptyKey);
    if (session && session.pty !== shellProcess) {
      return;
    }
    if (session?.hibernating) {
      return;
    }

    if (session && session.ws && session.ws.readyState === WebSocket.OPEN) {
      flushPendingOutput(session);
      session.ws.send(
        JSON.stringify({
          type: 'output',
          data: `\r\n\x1b[33mProcess exited with code ${exitCode.exitCode}${
            exitCode.signal != null ? ` (${exitCode.signal})` : ''
          }\x1b[0m\r\n`,
        })
      );
    }

    const exitSnapshot = session
      ? {
          ptyKey,
          taskId: session.taskId,
          provider: session.provider,
          sessionId: session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId,
          cwd: session.projectPath,
          recentOutput: extractRecentOutput(session.buffer),
          lastDispatchedAt: session.lastDispatchedAt,
        }
      : null;

    if (session) {
      session.busyStartedAt = null;
    }
    cleanupSessionResources(session);
    ptySessionsMap.delete(ptyKey);
    onProcessExited?.();

    if (exitSnapshot) {
      emitManagedPtyLifecycle({
        type: 'exit',
        ...exitSnapshot,
        exitCode: exitCode.exitCode ?? null,
        signal: exitCode.signal ?? null,
      });
    }
  });

  return { sessionEntry, claudeColorScheme };
}

function normalizeDirectoryCompareKey(dirPath: string): string {
  const normalized = path.resolve(dirPath).replace(/[\\/]+$/, '');
  return os.platform() === 'win32' ? normalized.toLowerCase() : normalized;
}

function isUnboundHeadlessSession(session: PtySessionEntry): boolean {
  return !session.providerSessionId
    && !session.sessionId
    && !session.pendingClaudeSessionId
    && session.ws === null;
}

function findReusableUnboundDispatchPty(
  taskId: string,
  provider: string,
  resolvedCwd: string,
): [string, PtySessionEntry] | null {
  const targetCwdKey = normalizeDirectoryCompareKey(resolvedCwd);
  for (const entry of ptySessionsMap.entries()) {
    const [, session] = entry;
    if (
      session.taskId === taskId
      && session.provider === provider
      && isUnboundHeadlessSession(session)
      && !session.externalLockDetected
      && normalizeDirectoryCompareKey(session.projectPath) === targetCwdKey
    ) {
      return entry;
    }
  }
  return null;
}

/**
 * Cleans up idle headless PTYs that never acquired a native sessionId (e.g. from interrupted
 * or empty dispatches) so they cannot accumulate indefinitely in `ptySessionsMap`.
 */
export function cleanupIdleUnboundDispatchPtys(options?: {
  taskId?: string;
  provider?: string;
  ptyKey?: string;
  minIdleMs?: number;
}): { cleaned: number; ptyKeys: string[] } {
  const minIdleMs = options?.minIdleMs ?? STALE_UNBOUND_DISPATCH_IDLE_MS;
  const now = Date.now();
  const cleanedKeys: string[] = [];

  for (const [key, session] of [...ptySessionsMap.entries()]) {
    if (options?.ptyKey && key !== options.ptyKey) continue;
    if (options?.taskId && session.taskId !== options.taskId) continue;
    if (options?.provider && session.provider !== options.provider) continue;
    if (!isUnboundHeadlessSession(session)) continue;
    if (session.pendingInjection || isManagedPtyBusy(session, { busyGraceMs: 0 })) continue;

    const lastActivityAt = Math.max(
      session.createdAt,
      session.lastOutputAt ?? 0,
      session.lastDispatchedAt ?? 0,
    );
    if (now - lastActivityAt < minIdleMs) continue;

    if (session) {
      session.busyStartedAt = null;
    }
    cleanupSessionResources(session);
    ptySessionsMap.delete(key);
    killPtyProcessTree(session.pty);
    cleanedKeys.push(key);
  }

  return { cleaned: cleanedKeys.length, ptyKeys: cleanedKeys };
}

function isHotPtyProtected(
  ptyKey: string,
  session: PtySessionEntry,
  options: {
    now: number;
    excludedKeys: Set<string>;
    readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
    readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
    busyGraceMs?: number;
    isProtected?: HotPtyProtectionCheck;
  },
): boolean {
  if (session.hibernating) return true;
  if (options.excludedKeys.has(ptyKey)) return true;
  // Rule 1: Pinned coordinator `_friday` is always resident and never evicted.
  if (session.taskId === PINNED_COORDINATOR_TASK_ID) return true;
  // Rule 2: Browser actively attached over an open WebSocket is never evicted.
  if (session.ws !== null && session.ws.readyState === WebSocket.OPEN) return true;
  // Rule 3: Busy / actively executing / injecting / user-typing PTYs are never evicted.
  if (session.pendingInjection) return true;
  if (isUserTypingActive(session, options.now)) return true;
  if (
    isManagedPtyBusy(session, {
      readAgySummary: options.readAgySummary,
      readClaudeSessionBusy: options.readClaudeSessionBusy,
      busyGraceMs: options.busyGraceMs,
      now: options.now,
    })
  ) {
    return true;
  }

  // Rule 4: External protection hooks (e.g., pending queued wakeup messages for this task).
  const descriptor = {
    ptyKey,
    taskId: session.taskId,
    provider: session.provider,
    sessionId: session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId,
  };
  if (options.isProtected?.(descriptor)) return true;
  for (const predicate of hotPtyProtectionChecks) {
    try {
      if (predicate(descriptor)) return true;
    } catch {
      // Fail safe: ignore misbehaving predicate rather than crashing eviction.
    }
  }
  return false;
}

function hibernateHotPtyEntry(
  ptyKey: string,
  session: PtySessionEntry,
  reason: HotPtyEvictionReason,
  lastActivityAt: number,
): HotPtyEvictionRecord {
  const sessionId = session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId;
  const exitSnapshot = {
    ptyKey,
    taskId: session.taskId,
    provider: session.provider,
    sessionId,
    cwd: session.projectPath,
    recentOutput: extractRecentOutput(session.buffer),
    lastDispatchedAt: session.lastDispatchedAt,
  };

  // Mark hibernating and remove from map BEFORE killing so asynchronous/synchronous OS
  // termination signals (SIGTERM / taskkill) never emit a non-zero crash exit event.
  session.hibernating = true;
  cleanupSessionResources(session);
  ptySessionsMap.delete(ptyKey);
  killPtyProcessTree(session.pty);

  // Emit a clean exit (exitCode: 0) so downstream coordinators purge tracked PTY state
  // without triggering crash fallback alerts; task.yaml session bindings stay untouched.
  emitManagedPtyLifecycle({
    type: 'exit',
    ...exitSnapshot,
    exitCode: 0,
    signal: null,
    reason,
  });

  return {
    ptyKey,
    taskId: session.taskId,
    provider: session.provider,
    sessionId,
    reason,
    lastActivityAt,
  };
}

/**
 * Enforces the smart hot PTY pool cap (`FRIDAY_MAX_HOT_PTYS`, default 10) and idle TTL
 * (`FRIDAY_IDLE_PTY_TTL_MS`, default 30m) across non-protected PTYs using LRU ordering.
 *
 * Protected PTYs (`_friday`, busy/active turns, open browser WebSocket, pending wakeup hooks)
 * are never evicted and do not consume the non-protected hot cap.
 */
export function evictHotPtys(options?: EvictHotPtysOptions): EvictHotPtysResult {
  const now = options?.now ?? Date.now();
  const maxHotPtys = typeof options?.maxHotPtys === 'number' && Number.isFinite(options.maxHotPtys)
    ? Math.max(0, Math.floor(options.maxHotPtys))
    : resolveMaxHotPtys();
  const idleTtlMs = typeof options?.idleTtlMs === 'number' && Number.isFinite(options.idleTtlMs)
    ? Math.max(1_000, Math.floor(options.idleTtlMs))
    : resolveIdlePtyTtlMs();
  const excludedKeys = new Set(options?.excludePtyKeys ?? []);

  const candidates: Array<{ ptyKey: string; session: PtySessionEntry; lastActivityAt: number }> = [];
  for (const [ptyKey, session] of [...ptySessionsMap.entries()]) {
    if (
      isHotPtyProtected(ptyKey, session, {
        now,
        excludedKeys,
        readAgySummary: options?.readAgySummary,
        readClaudeSessionBusy: options?.readClaudeSessionBusy,
        busyGraceMs: options?.busyGraceMs,
        isProtected: options?.isProtected,
      })
    ) {
      continue;
    }
    candidates.push({
      ptyKey,
      session,
      lastActivityAt: getHotPtyLastActivityAt(session),
    });
  }

  const evicted: HotPtyEvictionRecord[] = [];
  const stillHot: typeof candidates = [];

  // Phase 1: Reclaim any non-protected PTY that has been continuously idle past idleTtlMs.
  for (const candidate of candidates) {
    if (now - candidate.lastActivityAt >= idleTtlMs) {
      evicted.push(
        hibernateHotPtyEntry(candidate.ptyKey, candidate.session, 'idle_ttl', candidate.lastActivityAt),
      );
    } else {
      stillHot.push(candidate);
    }
  }

  // Phase 2: Evict least-recently-used idle PTYs until within maxHotPtys.
  if (stillHot.length > maxHotPtys) {
    stillHot.sort((a, b) => {
      if (a.lastActivityAt !== b.lastActivityAt) return a.lastActivityAt - b.lastActivityAt;
      if (a.session.createdAt !== b.session.createdAt) return a.session.createdAt - b.session.createdAt;
      return a.ptyKey.localeCompare(b.ptyKey);
    });
    const excessCount = stillHot.length - maxHotPtys;
    for (let i = 0; i < excessCount; i += 1) {
      const victim = stillHot[i];
      evicted.push(
        hibernateHotPtyEntry(victim.ptyKey, victim.session, 'lru_cap', victim.lastActivityAt),
      );
    }
  }

  if (ptySessionsMap.size === 0) {
    stopHotPtyPoolSweeper();
  }

  return {
    evicted,
    remainingEvictableCount: Math.max(0, stillHot.length - Math.max(0, stillHot.length - maxHotPtys)),
    totalLiveCount: ptySessionsMap.size,
  };
}

/** Starts (or restarts) the background periodic hot-PTY idle sweeper (`unref()`'d so it never blocks shutdown). */
export function startHotPtyPoolSweeper(options?: {
  intervalMs?: number;
  idleTtlMs?: number;
  maxHotPtys?: number;
  readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
}): void {
  stopHotPtyPoolSweeper();
  const intervalMs = typeof options?.intervalMs === 'number' && Number.isFinite(options.intervalMs) && options.intervalMs > 0
    ? Math.floor(options.intervalMs)
    : DEFAULT_HOT_PTY_SWEEP_INTERVAL_MS;
  hotPtySweeperTimer = setInterval(() => {
    if (ptySessionsMap.size === 0) {
      stopHotPtyPoolSweeper();
      return;
    }
    evictHotPtys({
      idleTtlMs: options?.idleTtlMs,
      maxHotPtys: options?.maxHotPtys,
      readAgySummary: options?.readAgySummary,
      readClaudeSessionBusy: options?.readClaudeSessionBusy,
    });
  }, intervalMs);
  hotPtySweeperTimer.unref?.();
}

/** Stops the background periodic hot-PTY sweeper timer if active. */
export function stopHotPtyPoolSweeper(): void {
  if (hotPtySweeperTimer) {
    clearInterval(hotPtySweeperTimer);
    hotPtySweeperTimer = null;
  }
}

/**
 * Gracefully terminates all active managed PTY sessions and stops the hot-PTY pool sweeper
 * during server shutdown so child CLI processes are not orphaned.
 */
export function shutdownManagedPtys(): number {
  stopHotPtyPoolSweeper();
  let closedCount = 0;
  for (const [key, session] of [...ptySessionsMap.entries()]) {
    cleanupSessionResources(session);
    ptySessionsMap.delete(key);
    const attachedWs = session.ws;
    session.ws = null;
    if (attachedWs && attachedWs.readyState === WebSocket.OPEN) {
      try {
        attachedWs.close(1001, 'Server shutting down');
      } catch {
        // Ignore close errors during process shutdown.
      }
    }
    try {
      killPtyProcessTree(session.pty);
    } catch {
      // Best-effort process tree cleanup during shutdown.
    }
    closedCount += 1;
  }
  return closedCount;
}

function ensureHotPtySweeperStarted(): void {
  if (!hotPtySweeperTimer && ptySessionsMap.size > 0) {
    startHotPtyPoolSweeper();
  }
}

/**
 * Dispatches a prompt into a CloudCLI-managed interactive PTY:
 * - Reuses an existing live PTY for `(provider, sessionId)` when idle, injecting via bracketed paste.
 * - Reuses an existing unbound (`sessionId: null`) headless dispatch PTY for the same `(taskId, provider, cwd)`
 *   instead of stacking duplicate empty PTYs.
 * - Returns `{ status: 'busy' }` when the PTY (or an external AGY session) is mid-turn.
 * - Spawns a new headless (`ws === null`) managed PTY in `ptySessionsMap` when none exists so the
 *   browser sidebar can seamlessly reattach to the exact same process later.
 */
export function dispatchManagedPtySession(
  input: DispatchManagedPtyInput,
  dependencies: ShellWebSocketDependencies = { resolveProviderSessionId: (id) => id },
): DispatchManagedPtyResult {
  // Opportunistically reap stale headless unbound PTYs (idle > 10m) before dispatching.
  cleanupIdleUnboundDispatchPtys();

  const prompt = input.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Dispatch prompt is required');
  }

  const resolvedCwd = path.resolve(input.cwd);
  try {
    const stats = fs.statSync(resolvedCwd);
    if (!stats.isDirectory()) {
      throw new Error('Not a directory');
    }
  } catch {
    throw new Error(`Invalid dispatch working directory: ${input.cwd}`);
  }

  const requestedSessionId = input.sessionId?.trim() || null;
  if (requestedSessionId && !SAFE_SESSION_ID_PATTERN.test(requestedSessionId)) {
    throw new Error('Invalid session ID');
  }

  const readAgySummary = dependencies.readAgyConversationSummary ?? readAgyConversationSummary;
  const readClaudeBusy = dependencies.readClaudeSessionBusy;
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  const dispatchPlatform = input.timing?.platform ?? process.platform;
  const logDispatchOutcome = (result: DispatchManagedPtyResult): DispatchManagedPtyResult => {
    const summary = `taskId=${input.taskId} provider=${result.provider} sessionId=${result.sessionId ?? '-'} ptyKey=${result.ptyKey ?? '-'} status=${result.status}${result.externalLocked ? ' externalLocked=true' : ''} promptBytes=${promptBytes} platform=${dispatchPlatform}`;
    if (result.status === 'busy' || result.externalLocked) {
      console.warn(`[WARN] PTY dispatch ${summary}`);
    } else {
      console.log(`[INFO] PTY dispatch ${summary}`);
    }
    return result;
  };
  let resolvedResumeId: string | null = null;
  if (requestedSessionId) {
    let resolved: string | null | undefined;
    try {
      resolved = dependencies.resolveProviderSessionId(requestedSessionId, input.provider);
    } catch {
      resolved = undefined;
    }
    const candidate = resolved ?? requestedSessionId;
    resolvedResumeId = SAFE_SESSION_ID_PATTERN.test(candidate) ? candidate : requestedSessionId;
  }

  const lookupIds = [resolvedResumeId, requestedSessionId].filter((value): value is string => Boolean(value));
  if (lookupIds.length > 0) {
    if (input.provider === 'codex' && resolvedResumeId) {
      bindIndexedCodexShellSession(resolvedResumeId);
    }
    const existing = findManagedPtyBySessionId(input.provider, lookupIds);
    if (existing && !existing[1].externalLockDetected) {
      const [existingKey, existingSession] = existing;
      if (isManagedPtyBusy(existingSession, { readAgySummary, readClaudeSessionBusy: readClaudeBusy, busyGraceMs: input.timing?.busyGraceMs })) {
        return logDispatchOutcome({
          status: 'busy',
          ptyKey: existingKey,
          sessionId: existingSession.providerSessionId ?? existingSession.sessionId ?? resolvedResumeId,
          provider: input.provider,
          cwd: existingSession.projectPath,
        });
      }

      if (input.onSessionBound && !existingSession.onSessionBound) {
        existingSession.onSessionBound = input.onSessionBound;
      }
      if (!existingSession.taskId) {
        existingSession.taskId = input.taskId;
      }
      const dispatchedAt = Date.now();
      existingSession.lastDispatchedAt = dispatchedAt;
      injectBracketedPastePrompt(existingSession, prompt, input.timing);
      return logDispatchOutcome({
        status: 'reused',
        ptyKey: existingKey,
        sessionId: existingSession.providerSessionId ?? existingSession.sessionId ?? resolvedResumeId,
        provider: input.provider,
        cwd: existingSession.projectPath,
        dispatchedAt: existingSession.lastDispatchedAt ?? dispatchedAt,
        pendingInjection: existingSession.pendingInjection,
      });
    }

    if (input.provider === 'agy' && resolvedResumeId) {
      const agySummary = readAgySummary(resolvedResumeId);
      if (agySummary?.status === 'running') {
        return logDispatchOutcome({
          status: 'busy',
          ptyKey: null,
          sessionId: resolvedResumeId,
          provider: 'agy',
          cwd: resolvedCwd,
          externalLocked: true,
        });
      }
    }
  } else {
    // When starting without a sessionId, reuse an existing idle unbound headless PTY for this
    // (taskId, provider, cwd) instead of leaking stacked empty PTYs.
    const unbound = findReusableUnboundDispatchPty(input.taskId, input.provider, resolvedCwd);
    if (unbound) {
      const [unboundKey, unboundSession] = unbound;
      if (isManagedPtyBusy(unboundSession, { readAgySummary, readClaudeSessionBusy: readClaudeBusy, busyGraceMs: input.timing?.busyGraceMs })) {
        return logDispatchOutcome({
          status: 'busy',
          ptyKey: unboundKey,
          sessionId: null,
          provider: input.provider,
          cwd: unboundSession.projectPath,
        });
      }

      if (input.onSessionBound) {
        unboundSession.onSessionBound = input.onSessionBound;
      }
      const dispatchedAt = Date.now();
      unboundSession.lastDispatchedAt = dispatchedAt;
      injectBracketedPastePrompt(unboundSession, prompt, input.timing);
      return logDispatchOutcome({
        status: 'reused',
        ptyKey: unboundKey,
        sessionId: null,
        provider: input.provider,
        cwd: unboundSession.projectPath,
        dispatchedAt: unboundSession.lastDispatchedAt ?? dispatchedAt,
        pendingInjection: unboundSession.pendingInjection,
      });
    }
  }

  const normalizedKeyPath = os.platform() === 'win32' ? resolvedCwd.toLowerCase() : resolvedCwd;
  const ptyKey = `${normalizedKeyPath}_${input.provider}_${resolvedResumeId ?? `dispatch-${crypto.randomUUID()}`}`;

  // Free expired idle PTYs and reserve one slot before spawning a new non-protected PTY.
  const configuredMax = resolveMaxHotPtys();
  const isNewSessionProtected = input.taskId === PINNED_COORDINATOR_TASK_ID;
  evictHotPtys({
    maxHotPtys: isNewSessionProtected ? configuredMax : Math.max(0, configuredMax - 1),
    readAgySummary,
    readClaudeSessionBusy: readClaudeBusy,
    busyGraceMs: input.timing?.busyGraceMs,
  });

  const { sessionEntry } = spawnManagedPtyEntry({
    ptyKey,
    message: {
      type: 'init',
      projectPath: resolvedCwd,
      sessionId: resolvedResumeId ?? undefined,
      hasSession: Boolean(resolvedResumeId),
      provider: input.provider,
      trackNewSession: !resolvedResumeId,
      addDirs: input.addDirs,
      bypassPermissions: input.bypassPermissions ?? true,
      cols: input.cols ?? 120,
      rows: input.rows ?? 36,
    },
    resolvedProjectPath: resolvedCwd,
    displayProjectPath: resolvedCwd,
    provider: input.provider,
    sessionId: resolvedResumeId,
    resumeSessionId: resolvedResumeId ?? '',
    colorScheme: null,
    isLoginCommand: false,
    ws: null,
    taskId: input.taskId,
    onSessionBound: input.onSessionBound,
    dependencies: {
      ...dependencies,
      // When dispatching by explicit native sessionId, preserve it even if not yet indexed in SQLite.
      resolveProviderSessionId: (sid, prov) => {
        const resolved = dependencies.resolveProviderSessionId(sid, prov);
        return resolved ?? sid;
      },
    },
  });

  const dispatchedAt = Date.now();
  sessionEntry.lastDispatchedAt = dispatchedAt;
  schedulePromptInjectionWhenReady(sessionEntry, prompt, input.timing);

  return logDispatchOutcome({
    status: 'created',
    ptyKey,
    sessionId: sessionEntry.providerSessionId ?? sessionEntry.pendingClaudeSessionId ?? resolvedResumeId,
    provider: input.provider,
    cwd: resolvedCwd,
    dispatchedAt: sessionEntry.lastDispatchedAt ?? dispatchedAt,
    pendingInjection: sessionEntry.pendingInjection,
  });
}

/**
 * Safely writes a single carriage return (`\r`) to an active managed PTY when it is neither
 * mid-injection, externally locked, nor receiving human keyboard input.
 */
export function nudgeManagedPtyEnter(ptyKey: string): NudgeManagedPtyEnterResult {
  const session = ptySessionsMap.get(ptyKey);
  if (!session) {
    return { nudged: false, reason: 'not_found' };
  }
  if (session.externalLockDetected) {
    return { nudged: false, reason: 'external_locked' };
  }
  if (session.pendingInjection) {
    return { nudged: false, reason: 'pending_injection' };
  }
  if (isUserTypingActive(session)) {
    return { nudged: false, reason: 'user_typing' };
  }
  try {
    session.pty.write('\r');
    return { nudged: true };
  } catch {
    return { nudged: false, reason: 'write_failed' };
  }
}

/** Builds a read-only status snapshot for one managed or disk-backed session. */
export function getManagedPtySnapshot(options: {
  taskId?: string | null;
  provider?: string;
  sessionId?: string | null;
  ptyKey?: string | null;
  readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  busyGraceMs?: number;
}): ManagedPtyStatusSnapshot {
  const readAgySummary = options.readAgySummary ?? readAgyConversationSummary;
  let matchedKey: string | null = null;
  let matchedSession: PtySessionEntry | null = null;

  if (options.ptyKey && ptySessionsMap.has(options.ptyKey)) {
    matchedKey = options.ptyKey;
    matchedSession = ptySessionsMap.get(options.ptyKey) ?? null;
  } else if (options.sessionId) {
    if (options.provider) {
      const found = findManagedPtyBySessionId(options.provider, [options.sessionId]);
      if (found) {
        matchedKey = found[0];
        matchedSession = found[1];
      }
    } else {
      for (const candidateProvider of ['agy', 'codex', 'claude', 'cursor', 'opencode']) {
        const found = findManagedPtyBySessionId(candidateProvider, [options.sessionId]);
        if (found) {
          matchedKey = found[0];
          matchedSession = found[1];
          break;
        }
      }
    }
  }

  const provider = matchedSession?.provider ?? options.provider ?? 'agy';
  const sessionId = matchedSession?.providerSessionId
    ?? matchedSession?.sessionId
    ?? matchedSession?.pendingClaudeSessionId
    ?? options.sessionId
    ?? null;
  const agySummary = provider === 'agy' && sessionId ? readAgySummary(sessionId) : null;

  if (!matchedSession) {
    const externalRunning = agySummary?.status === 'running';
    const turnCompleted = agySummary
      ? agySummary.status === 'idle'
        && (!agySummary.lastTranscriptEntry || agySummary.lastTranscriptEntry.status === 'DONE')
      : null;
    return {
      taskId: options.taskId ?? null,
      provider,
      sessionId,
      ptyKey: null,
      cwd: null,
      alive: false,
      attachedClients: 0,
      busy: externalRunning,
      state: externalRunning ? 'external_locked' : (agySummary ? 'exited' : 'unknown'),
      turnCompleted,
      recentOutput: agySummary?.lastTranscriptEntry?.textPreview ?? agySummary?.preview ?? '',
      lastOutputAt: agySummary?.lastModifiedAt ?? null,
      lastDispatchedAt: null,
      userTypingActive: false,
      externalLockDetected: externalRunning,
      agySummary,
      pendingInjection: false,
      lastInjectionCompletedAt: null,
      claudeStatusUpdatedAt: null,
    };
  }

  const busy = isManagedPtyBusy(matchedSession, {
    readAgySummary,
    readClaudeSessionBusy: options.readClaudeSessionBusy,
    busyGraceMs: options.busyGraceMs,
  });
  const lastModifiedMs = agySummary?.lastModifiedAt ? Date.parse(agySummary.lastModifiedAt) : Number.NaN;
  const agyTurnCompleted = agySummary
    ? !busy
      && agySummary.status === 'idle'
      && (!agySummary.lastTranscriptEntry || agySummary.lastTranscriptEntry.status === 'DONE')
      && (
        matchedSession.lastDispatchedAt === null
        || !Number.isFinite(lastModifiedMs)
        || lastModifiedMs >= matchedSession.lastDispatchedAt - 1000
      )
    : null;

  const state: ManagedPtyStatusSnapshot['state'] = matchedSession.externalLockDetected
    ? 'external_locked'
    : busy
      ? 'running'
      : 'idle';

  return {
    taskId: matchedSession.taskId ?? options.taskId ?? null,
    provider,
    sessionId,
    ptyKey: matchedKey,
    cwd: matchedSession.projectPath,
    alive: true,
    attachedClients: matchedSession.ws && matchedSession.ws.readyState === WebSocket.OPEN ? 1 : 0,
    busy,
    state,
    turnCompleted: agyTurnCompleted,
    recentOutput: extractRecentOutput(matchedSession.buffer),
    lastOutputAt: matchedSession.lastOutputAt ? new Date(matchedSession.lastOutputAt).toISOString() : null,
    lastDispatchedAt: matchedSession.lastDispatchedAt ? new Date(matchedSession.lastDispatchedAt).toISOString() : null,
    userTypingActive: isUserTypingActive(matchedSession),
    externalLockDetected: matchedSession.externalLockDetected,
    agySummary,
    pendingInjection: matchedSession.pendingInjection,
    lastInjectionCompletedAt: matchedSession.lastInjectionCompletedAt
      ? new Date(matchedSession.lastInjectionCompletedAt).toISOString()
      : null,
    claudeStatusUpdatedAt: matchedSession.lastClaudeStatusUpdatedAt,
  };
}

/** Lists status snapshots for all sessions bound to a task plus any live managed PTYs dispatched for it. */
export function listManagedPtySnapshotsForTask(
  taskId: string,
  boundSessions: Array<{ provider: string; id: string }>,
  options?: {
    readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
    readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  },
): ManagedPtyStatusSnapshot[] {
  const snapshots: ManagedPtyStatusSnapshot[] = [];
  const seenKeys = new Set<string>();

  for (const bound of boundSessions) {
    const snapshot = getManagedPtySnapshot({
      taskId,
      provider: bound.provider,
      sessionId: bound.id,
      readAgySummary: options?.readAgySummary,
      readClaudeSessionBusy: options?.readClaudeSessionBusy,
    });
    const dedupeKey = snapshot.ptyKey ?? `${snapshot.provider}:${snapshot.sessionId ?? ''}`;
    if (!seenKeys.has(dedupeKey)) {
      seenKeys.add(dedupeKey);
      snapshots.push(snapshot);
    }
  }

  for (const [ptyKey, session] of ptySessionsMap.entries()) {
    if (session.taskId !== taskId) continue;
    if (seenKeys.has(ptyKey)) continue;
    seenKeys.add(ptyKey);
    snapshots.push(getManagedPtySnapshot({
      taskId,
      provider: session.provider,
      sessionId: session.providerSessionId ?? session.sessionId,
      ptyKey,
      readAgySummary: options?.readAgySummary,
      readClaudeSessionBusy: options?.readClaudeSessionBusy,
    }));
  }

  return snapshots;
}

/** Lists status snapshots for every live managed PTY currently tracked in `ptySessionsMap`. */
export function listAllManagedPtySnapshots(options?: {
  readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
}): ManagedPtyStatusSnapshot[] {
  const snapshots: ManagedPtyStatusSnapshot[] = [];
  for (const [ptyKey, session] of ptySessionsMap.entries()) {
    snapshots.push(getManagedPtySnapshot({
      taskId: session.taskId,
      provider: session.provider,
      sessionId: session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId,
      ptyKey,
      readAgySummary: options?.readAgySummary,
      readClaudeSessionBusy: options?.readClaudeSessionBusy,
    }));
  }
  return snapshots;
}

/**
 * Used by this module's websocket gateway to connect the standalone Shell UI
 * to a retained PTY while keeping process lifecycle ownership on the server.
 */
export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies
): void {
  console.log('[INFO] Shell websocket connected');

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        // One connection owns one attachment; repeated init must not orphan a PTY.
        if (ptySessionKey) return;
        const projectPath = readString(data.projectPath, process.cwd());
        const sessionId = readString(data.sessionId) || null;
        const terminalId = readString(data.terminalId) || null;
        if (terminalId && !SAFE_SESSION_ID_PATTERN.test(terminalId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid terminal ID' }));
          return;
        }
        const hasSession = readBoolean(data.hasSession);
        const provider = readString(data.provider, 'claude');
        const initialCommand = readString(data.initialCommand);
        const forceRestart = readBoolean(data.forceRestart);
        const colorScheme = readColorScheme(data.colorScheme);
        const isPlainShell =
          readBoolean(data.isPlainShell) ||
          (!!initialCommand && !hasSession) ||
          provider === 'plain-shell';
        const resumeSessionId = isPlainShell ? '' : resolveResumeSessionId(data, dependencies);

        urlDetectionBuffer = '';
        announcedAuthUrls.clear();

        const resolvedProjectPath = path.resolve(projectPath);
        try {
          const stats = fs.statSync(resolvedProjectPath);
          if (!stats.isDirectory()) {
            throw new Error('Not a directory');
          }
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
          return;
        }

        const safeSessionIdPattern = /^[a-zA-Z0-9_.\-:]+$/;
        if (sessionId && !safeSessionIdPattern.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }

        const isLoginCommand =
          !!initialCommand &&
          (initialCommand.includes('setup-token') ||
            initialCommand.includes('cursor-agent login') ||
            initialCommand.includes('auth login'));

        const commandSuffix =
          isPlainShell && initialCommand
            ? `_cmd_${Buffer.from(initialCommand).toString('base64')}`
            : '';
        const normalizedKeyPath = os.platform() === 'win32' ? resolvedProjectPath.toLowerCase() : resolvedProjectPath;
        ptySessionKey = `${normalizedKeyPath}_${provider}_${sessionId ?? terminalId ?? 'default'}${commandSuffix}`;
        // Always match an existing live PTY by sessionId/provider across different projectPath/ptyKey formats
        // (including managed PTYs created by /api/tasks/:taskId/dispatch before SQLite indexing finishes).
        const lookupIds = [resumeSessionId, sessionId].filter((value): value is string => Boolean(value));
        if (!isPlainShell && hasSession && lookupIds.length > 0) {
          if (provider === 'codex' && resumeSessionId) bindIndexedCodexShellSession(resumeSessionId);
          const retained = findManagedPtyBySessionId(provider, lookupIds);
          if (retained) ptySessionKey = retained[0];
        }

        if (isLoginCommand || forceRestart) {
          const oldSession = ptySessionsMap.get(ptySessionKey);
          if (oldSession) {
            if (oldSession.ws && oldSession.ws !== ws && oldSession.ws.readyState === WebSocket.OPEN) {
              oldSession.ws.send(JSON.stringify({ type: 'superseded' }));
            }
            cleanupSessionResources(oldSession);
            killPtyProcessTree(oldSession.pty);
            ptySessionsMap.delete(ptySessionKey);
          }
        }

        let existingSession =
          isLoginCommand || forceRestart ? null : ptySessionsMap.get(ptySessionKey);
        if (existingSession?.externalLockDetected) {
          cleanupSessionResources(existingSession);
          killPtyProcessTree(existingSession.pty);
          ptySessionsMap.delete(ptySessionKey);
          existingSession = null;
        }
        // If a resumed PTY switched threads via Codex /new, do not attach an old thread ID to the new thread.
        if (existingSession && resumeSessionId && existingSession.providerSessionId && existingSession.providerSessionId !== resumeSessionId) {
          ptySessionKey = `${ptySessionKey}_${Date.now()}`;
          existingSession = null;
        }
        if (existingSession) {
          shellProcess = existingSession.pty;
          clearPendingOutput(existingSession);
          if (existingSession.ws && existingSession.ws !== ws && existingSession.ws.readyState === WebSocket.OPEN) {
            existingSession.ws.send(JSON.stringify({ type: 'superseded' }));
          }
          existingSession.ws = ws;
          // Replay is display-only: historical device/colour queries must not
          // generate replies into a CLI that is already waiting for user input.
          ws.send(JSON.stringify({
            type: 'replay',
            data: existingSession.buffer.join('').replaceAll(DEC_SYNC_QUERY, ''),
            cols: existingSession.pty.cols,
            rows: existingSession.pty.rows,
          }));
          sendClaudeColorScheme(ws, existingSession.claudeColorScheme);
          if (existingSession.providerSessionId) {
            ws.send(JSON.stringify({ type: 'session', sessionId: existingSession.providerSessionId, provider }));
          }
          return;
        }

        // Pre-spawn external lock guard for AGY: if no CloudCLI-managed PTY owns this conversation
        // yet conversation_summaries.db reports RUNNING, inform the UI cleanly instead of crashing into
        // AGY's single-writer "conversation is already open" error.
        if (!isPlainShell && provider === 'agy' && hasSession && resumeSessionId && !forceRestart) {
          const readAgySummary = dependencies.readAgyConversationSummary ?? readAgyConversationSummary;
  const readClaudeBusy = dependencies.readClaudeSessionBusy;
          const externalSummary = readAgySummary(resumeSessionId);
          if (externalSummary?.status === 'running') {
            ptySessionKey = null;
            sendExternalLockFrame(ws, 'agy', resumeSessionId, externalSummary);
            return;
          }
        }

        // Reclaim any expired or over-cap detached idle PTYs before spawning a new process.
        evictHotPtys({
          readAgySummary: dependencies.readAgyConversationSummary,
          readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
        });

        const currentKey = ptySessionKey;
        const { sessionEntry, claudeColorScheme } = spawnManagedPtyEntry({
          ptyKey: currentKey,
          message: data,
          resolvedProjectPath,
          displayProjectPath: projectPath,
          provider,
          sessionId,
          resumeSessionId,
          colorScheme,
          isLoginCommand,
          ws,
          dependencies,
          onProcessExited: () => {
            if (ptySessionKey === currentKey) {
              shellProcess = null;
            }
          },
          onSocketAuthOutput: (session, chunk) => {
            const hasUrlHint =
              isLoginCommand ||
              chunk.includes('http://') ||
              chunk.includes('https://') ||
              chunk.includes('OPEN_URL:') ||
              urlDetectionBuffer.length > 0;

            if (!hasUrlHint) return;
            const cleanChunk = stripAnsiSequences(chunk);
            urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);
            if (!/https?:\/\//i.test(urlDetectionBuffer)) {
              urlDetectionBuffer = '';
              return;
            }

            const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
              const normalizedUrl = normalizeDetectedUrl(detectedUrl);
              if (!normalizedUrl) {
                return;
              }

              const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
              if (isNewUrl) {
                if (announcedAuthUrls.size >= MAX_ANNOUNCED_AUTH_URLS) {
                  announcedAuthUrls.clear();
                }
                announcedAuthUrls.add(normalizedUrl);
                if (session.ws && session.ws.readyState === WebSocket.OPEN) {
                  session.ws.send(
                    JSON.stringify({
                      type: 'auth_url',
                      url: normalizedUrl,
                      autoOpen,
                    })
                  );
                }
              }
            };

            const normalizedDetectedUrls = extractUrlsFromText(urlDetectionBuffer)
              .map((url) => normalizeDetectedUrl(url))
              .filter((url): url is string => Boolean(url));

            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
              (url, _, urls) =>
                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url))
            );

            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

            if (
              shouldAutoOpenUrlFromOutput(cleanChunk) &&
              dedupedDetectedUrls.length > 0
            ) {
              const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                current.length > longest.length ? current : longest
              );
              emitAuthUrl(bestUrl, true);
            }
          },
        });
        shellProcess = sessionEntry.pty;

        let welcomeMsg = `\x1b[36mStarting terminal in: ${projectPath}\x1b[0m\r\n`;
        if (!isPlainShell) {
          const providerName =
            provider === 'cursor'
              ? 'Cursor'
              : provider === 'codex'
                ? 'Codex'
                : provider === 'opencode'
                  ? 'OpenCode'
                  : provider === 'agy'
                    ? 'AGY'
                    : 'Claude';
          welcomeMsg = hasSession && resumeSessionId
            ? `\x1b[36mResuming ${providerName} session ${resumeSessionId} in: ${projectPath}\x1b[0m\r\n`
            : `\x1b[36mStarting new ${providerName} session in: ${projectPath}\x1b[0m\r\n`;
        }

        ws.send(
          JSON.stringify({
            type: 'output',
            data: welcomeMsg,
          })
        );
        sendClaudeColorScheme(ws, claudeColorScheme);
        return;
      }

      if (data.type === 'input') {
        const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && activeSession?.ws === ws) {
          const input = readString(data.data);
          applyBrowserUserInputState(activeSession, input);
          shellProcess.write(input);
          // Bind a pre-allocated Claude `--session-id` once the user submits their first prompt.
          if (activeSession.pendingClaudeSessionId && /[\r\n]/.test(input)) {
            const committedId = activeSession.pendingClaudeSessionId;
            activeSession.pendingClaudeSessionId = null;
            bindProviderSession(activeSession, committedId);
          }
        }
        return;
      }

      if (data.type === 'resize') {
        if (shellProcess && ptySessionKey && ptySessionsMap.get(ptySessionKey)?.ws === ws) {
          shellProcess.resize(
            clampTerminalDimension(data.cols, 80, 10, 500),
            clampTerminalDimension(data.rows, 24, 4, 200),
          );
        }
        return;
      }

      if (data.type === 'kill') {
        const closingSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && ptySessionKey && closingSession?.ws === ws) {
          const closingKey = ptySessionKey;
          ptySessionKey = null;
          cleanupSessionResources(closingSession);
          ptySessionsMap.delete(closingKey);
          killPtyProcessTree(shellProcess);
          shellProcess = null;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Shell WebSocket error:', message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `\r\n\x1b[31mError: ${message}\x1b[0m\r\n`,
          })
        );
      }
    }
  });

  ws.on('close', () => {
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    if (!session) {
      return;
    }

    // Mobile networks can deliver an old socket's close after its replacement
    // has attached. Only the socket that currently owns the PTY may detach it.
    if (session.ws !== ws) {
      return;
    }

    clearPendingOutput(session);
    session.ws = null;
    // The server owns the CLI lifetime; once detached, enforce the hot PTY cap / idle TTL
    // so excess idle sessions hibernate cleanly without leaking memory.
    evictHotPtys({
      readAgySummary: dependencies.readAgyConversationSummary,
      readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
    });
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}

import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket } from 'ws';

import {
  COORDINATOR_TASK_ID,
  PTY_BUFFER_LIMIT_BYTES,
} from '@shared/protocol.js';
import {
  isQuotaPoolProvider,
  sanitizeLaunchEnvPatch,
  type QuotaLaunchEnvPatch,
  type QuotaPoolProviderId,
} from '@shared/quota-contract.js';
import { syncAgentLocalSkills } from '@/modules/agents/index.js';
import {
  FRIDAY_ACTOR_TOKEN_ENV,
  getOrCreateLocalDispatchToken,
  mintMcpActorToken,
  redactMcpActorTokens,
} from '@/modules/auth/index.js';
import { getDefaultLocalPeerId, workbenchAgentsDb } from '@/modules/database/index.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import {
  ensurePiSessionFileInitialized,
  FRIDAY_PI_SESSION_ID_ENV,
  getProviderAdapter,
  normalizeSupportedAgentProvider,
  OPENCODE_CONFIG_ENV,
  readAgyConversationSummary,
  resolveCodexCommandLine,
  resolvePiSessionFilePath,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  sanitizeSafeServiceTier,
  SUPPORTED_AGENT_PROVIDERS,
  type AgyConversationStatusSummary,
} from '@/modules/providers/index.js';
import {
  hasClaudeSessionTranscript,
  startClaudeSessionDriftTracker,
} from '@/modules/websocket/services/claude-project-trust.js';
import { ensureCodexProjectTrusted } from '@/modules/websocket/services/codex-project-trust.js';
import {
  createDec2026SyncCoalescer,
  type Dec2026SyncCoalescer,
  type Dec2026SyncEmitMeta,
} from '@/modules/websocket/services/dec2026-sync.service.js';
import {
  detectHeuristicBusyFromOutput,
  extractRecentOutput,
  isTerminalProtocolNoise,
  normalizeClaudeSessionBusyResult,
  normalizePiSessionBusyResult,
  readClaudeSessionBusy,
  readPiSessionBusy,
  startAgyLogSessionTracker,
  startCodexSessionTracker,
  startGeminiSessionTracker,
  startOpenCodeSessionTracker,
  type ReadClaudeSessionBusyFn,
  type ReadPiSessionBusyFn,
} from '@/modules/websocket/services/provider-busy-probe.js';
import {
  buildShellCommand,
  clampTerminalDimension,
  isSafeAgentId,
  readBoolean,
  readString,
  resolvePlainShellLaunch,
  resolveResumeSessionId,
  resolveWindowsPowerShellPath,
  type ShellBuildInternalOptions,
  type ShellColorScheme,
  type ShellIncomingMessage,
  type ShellWebSocketDependencies,
} from '@/modules/websocket/services/shell-command-builder.js';
import { buildAugmentedCliEnv, getPathEnvKey } from '@/shared/cli-paths.js';
import { findApplicationRoot, getModuleDirectory, stripAnsiSequences } from '@/shared/utils.js';
import { registerShellBusySessionReaders } from '@/shared/websocket-bridge.js';

export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';
export const DISPATCH_READY_BRACKETED_PASTE = '\x1b[?2004h';

export const PINNED_COORDINATOR_TASK_ID = COORDINATOR_TASK_ID;
export const DEFAULT_DISPATCH_BUSY_GRACE_MS = 4000;

const USER_TYPING_RECENT_WINDOW_MS = 15_000;
const OUTPUT_COALESCE_WINDOW_MS = 8;
const OUTPUT_COALESCE_MAX_WAIT_MS = 28;
const OUTPUT_COALESCE_MAX_BYTES = 64 * 1024;
const LEADING_EDGE_MAX_BYTES = 64;
const CURSOR_HIDE_MARKER = '\x1b[?25l';
const CURSOR_SHOW_MARKER = '\x1b[?25h';
const TUI_REDRAW_CONTROL_REGEX =
  /\x1b(?:\[(?:[0-3]?[JK]|[0-9;]*[Hf]|[0-9]*[AEFGd]|\?25[lh]|\?1049[hl]|[su])|[78])/;
const STALE_UNBOUND_DISPATCH_IDLE_MS = 10 * 60 * 1000;
const HEURISTIC_PROVIDER_IDLE_SETTLE_MS = 6_000;
const AGY_EXTERNAL_LOCK_REGEX = /conversation\s+is\s+already\s+open/i;
const MAX_REPLAY_CHUNKS = 5000;
const MAX_REPLAY_BYTES = PTY_BUFFER_LIMIT_BYTES;

/** Default maximum number of non-protected idle hot PTYs kept warm in memory. */
export const DEFAULT_MAX_HOT_PTYS = 10;

/** Default idle TTL (30 minutes) after which a non-protected hot PTY is gracefully hibernated. */
export const DEFAULT_IDLE_PTY_TTL_MS = 30 * 60 * 1_000;

/** Default periodic sweep interval (60 seconds) for idle hot PTY reclamation. */
export const DEFAULT_HOT_PTY_SWEEP_INTERVAL_MS = 60_000;

export type PtySessionEntry = {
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
  codexLaunchDirectory?: string;
  requiresCodexTitle?: boolean;
  canBindFreshCodexId?: (id: string) => boolean;
  resolveCodexSessionIdPrefix?: (prefix: string) => string | null;
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  readPiSessionBusy?: ReadPiSessionBusyFn;
  provider: string;
  taskId: string | null;
  agentId: string | null;
  activeChannelId?: string | null;
  createdAt: number;
  lastOutputAt: number | null;
  lastDispatchedAt: number | null;
  lastInjectionCompletedAt: number | null;
  lastClaudeStatusUpdatedAt: number | null;
  lastUserInputAt: number | null;
  hasUnsubmittedUserInput: boolean;
  pendingInjection: boolean;
  cancelPendingInjection?: () => void;
  cancelPostSubmitNudge?: () => void;
  externalLockDetected: boolean;
  externalLockNotified: boolean;
  hibernating: boolean;
  exited: boolean;
  tuiStarted: boolean;
  onSessionBound?: (sessionId: string) => void;
  onDataHooks: Set<(chunk: string) => void>;
  busyStartedAt: number | null;
  lastCodexTurnSettledAt?: number | null;
  lastCodexTurnOutcome?: 'completed' | 'error' | null;
  activityBuffer: string;
  claudeColorScheme: ShellColorScheme | null;
  pendingOutput: string;
  pendingOutputTimer: ReturnType<typeof setTimeout> | null;
  pendingOutputStartedAt: number;
  cursorHiddenDuringCoalesce: boolean;
  lastOutputSentAt: number;
  syncCoalescer: Dec2026SyncCoalescer;
  cleanupTracker?: () => void;
  checkClaudeSessionDrift?: () => void;
  /** Account metadata stamped at PTY spawn time from the local quota account vault. */
  quotaAccountId?: string | null;
  quotaIdentityKey?: string | null;
  quotaAccountRevision?: number | null;
  bypassPermissions?: boolean;
  termCols?: number;
  termRows?: number;
};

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

export type ManagedPtyStatusSnapshot = {
  taskId: string | null;
  agentId?: string | null;
  provider: string;
  sessionId: string | null;
  ptyKey: string | null;
  cwd: string | null;
  alive: boolean;
  attachedClients: number;
  busy: boolean;
  activeChannelId?: string | null;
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
 * Lifecycle notification emitted when a managed PTY transitions from running
 * to idle or exits. Consumed by `group-chat` for auto-fallback announcements
 * and immediate owner wakeup queue draining.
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
  turnOutcome?: 'completed' | 'error';
};

export type SpawnManagedPtyOptions = {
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
  agentId?: string | null;
  onSessionBound?: (sessionId: string) => void;
  onSocketAuthOutput?: (session: PtySessionEntry, chunk: string) => void;
  onProcessExited?: () => void;
  dependencies: ShellWebSocketDependencies;
};

export const ptySessionsMap = new Map<string, PtySessionEntry>();

const hotPtyProtectionChecks = new Set<HotPtyProtectionCheck>();
const managedPtyLifecycleListeners = new Set<(event: ManagedPtyLifecycleEvent) => void>();
let hotPtySweeperTimer: ReturnType<typeof setInterval> | null = null;

export type QuotaLaunchEnvProvider = (provider: QuotaPoolProviderId) => QuotaLaunchEnvPatch | null;

let registeredQuotaLaunchEnvProvider: QuotaLaunchEnvProvider | null = null;

/**
 * Registers the local node's synchronous non-secret launch env provider for pool-managed CLIs
 * (`codex | agy | claude`). Returns an unregister callback for clean test teardown.
 */
export function registerQuotaLaunchEnvProvider(providerFn: QuotaLaunchEnvProvider | null): () => void {
  registeredQuotaLaunchEnvProvider = providerFn;
  return () => {
    if (registeredQuotaLaunchEnvProvider === providerFn) {
      registeredQuotaLaunchEnvProvider = null;
    }
  };
}

export function getRegisteredQuotaLaunchEnvProvider(): QuotaLaunchEnvProvider | null {
  return registeredQuotaLaunchEnvProvider;
}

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

export function clearPendingOutput(session: PtySessionEntry | undefined): void {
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

export function bindProviderSession(
  session: PtySessionEntry,
  nativeId: string,
  options?: { allowRebind?: boolean },
): void {
  if (session.providerSessionId === nativeId) return;
  if (!session.providerSessionId && session.canBindFreshCodexId && !session.canBindFreshCodexId(nativeId)) return;
  if (session.providerSessionId && session.agentId && !options?.allowRebind) {
    // Single-session invariant for agent-owned PTYs: once first-bound, late or spurious
    // session IDs must not silently rebind the live PTY unless explicitly permitted (e.g.
    // verified Claude v2.1.337 transcript drift).
    return;
  }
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

export function cleanupSessionResources(session: PtySessionEntry | undefined): void {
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
  if (session.cancelPostSubmitNudge) {
    const cancelNudge = session.cancelPostSubmitNudge;
    session.cancelPostSubmitNudge = undefined;
    try {
      cancelNudge();
    } catch {
      // Ignore cancellation errors.
    }
  }
  session.onDataHooks.clear();
  session.checkClaudeSessionDrift = undefined;
  if (!session.cleanupTracker) return;
  const cleanup = session.cleanupTracker;
  session.cleanupTracker = undefined;
  try {
    cleanup();
  } catch {
    // Best-effort cleanup of temp tracker resources.
  }
}

/** Terminates the PTY and, on Windows, its entire child process tree (e.g. agy.exe/codex.exe) so session locks release immediately. */
export function killPtyProcessTree(proc: IPty): void {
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

export function sendExternalLockFrame(
  ws: WebSocket,
  provider: string,
  sessionId: string,
  summary: AgyConversationStatusSummary | null,
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      type: 'external_lock',
      provider,
      sessionId,
      message: '该 AGY 会话当前正在外部进程中运行，暂无法同时接管。',
      title: summary?.title ?? null,
      summary: summary?.lastTranscriptEntry?.textPreview ?? summary?.preview ?? null,
      lastModifiedAt: summary?.lastModifiedAt ?? null,
    }),
  );
}

/** Used by this module's session index broadcasts when a shortened Codex title arrives before its disk index. */
export function bindIndexedCodexShellSession(nativeId: string): void {
  for (const session of ptySessionsMap.values()) {
    if (
      session.provider === 'codex'
      && !session.canBindFreshCodexId
      && session.sessionIdPrefix
      && nativeId.startsWith(session.sessionIdPrefix)
      && (session.sessionIdPrefix === nativeId
        || session.resolveCodexSessionIdPrefix?.(session.sessionIdPrefix) === nativeId)
    ) {
      bindProviderSession(session, nativeId);
    }
  }
}

/** Used by providers' running-sessions poll to report actual Codex work, including detached terminal sessions. */
export function listBusyCodexShellSessions() {
  return [...ptySessionsMap.values()].flatMap((session) =>
    session.provider === 'codex' && session.sessionId && session.busyStartedAt !== null
      ? [{ sessionId: session.sessionId, provider: 'codex' as const, startedAt: session.busyStartedAt }]
      : [],
  );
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
    return [
      {
        sessionId,
        provider: 'claude' as const,
        startedAt: session.busyStartedAt ?? session.lastDispatchedAt ?? session.createdAt,
      },
    ];
  });
}

function normalizeSessionLookupId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function normalizeComparableProvider(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  return normalizeSupportedAgentProvider(trimmed) ?? trimmed;
}

export type VerifiedShellAgent = {
  id: string;
  nodeId: string;
  isCoordinator: boolean;
  provider: string;
  sessionId: string | null;
  workspaceDir: string;
  model: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
};

export type VerifyShellAgentResult =
  | { status: 'absent' }
  | { status: 'verified'; agent: VerifiedShellAgent }
  | {
      status: 'rejected';
      reason:
        | 'invalid_id'
        | 'not_found'
        | 'archived'
        | 'node_mismatch'
        | 'provider_mismatch'
        | 'cwd_mismatch';
    };

function lookupAgent(id: string, getAgentById: ShellWebSocketDependencies['getAgentById']) {
  try {
    return getAgentById ? getAgentById(id) : workbenchAgentsDb.getAgent(id);
  } catch {
    return null;
  }
}

/**
 * Verifies an explicit `/shell` `init` agent identity against the local node's authoritative
 * agent record (target node, active status, current engine, and working directory) before
 * attaching to or spawning a managed PTY. Never guesses an agent by directory alone.
 */
export function verifyAgentIdentityForShellInit(options: {
  agentId: string | null | undefined;
  provider: string;
  projectPath?: string;
  requestedNodeId?: string | null;
  requestedSessionIds?: Array<string | null | undefined>;
  localNodeId?: string | null;
  getAgentById?: ShellWebSocketDependencies['getAgentById'];
}): VerifyShellAgentResult {
  const cleanAgentId = typeof options.agentId === 'string' ? options.agentId.trim() : '';
  if (!cleanAgentId) {
    return { status: 'absent' };
  }
  if (!isSafeAgentId(cleanAgentId)) {
    return { status: 'rejected', reason: 'invalid_id' };
  }

  const localNodeId = options.localNodeId?.trim() || resolveLocalSelfPeerIdForPty();
  const requestedNodeId = typeof options.requestedNodeId === 'string' ? options.requestedNodeId.trim() : '';
  if (
    requestedNodeId
    && requestedNodeId !== 'local'
    && requestedNodeId !== 'hub'
    && requestedNodeId !== localNodeId
  ) {
    return { status: 'rejected', reason: 'node_mismatch' };
  }

  const agentRecord = lookupAgent(cleanAgentId, options.getAgentById);
  if (!agentRecord || agentRecord.id?.trim() !== cleanAgentId) {
    return { status: 'rejected', reason: 'not_found' };
  }
  if (agentRecord.status?.trim().toLowerCase() === 'archived') {
    return { status: 'rejected', reason: 'archived' };
  }

  const agentNodeId = agentRecord.nodeId?.trim() || '';
  if (!agentNodeId || (agentNodeId !== 'local' && agentNodeId !== localNodeId)) {
    return { status: 'rejected', reason: 'node_mismatch' };
  }

  const requestedProvider = normalizeComparableProvider(options.provider);
  const agentProvider = normalizeComparableProvider(agentRecord.provider);
  if (agentProvider && requestedProvider && agentProvider !== requestedProvider) {
    return { status: 'rejected', reason: 'provider_mismatch' };
  }

  const normalizedSessionId =
    typeof agentRecord.sessionId === 'string' && agentRecord.sessionId.trim()
      ? agentRecord.sessionId.trim()
      : null;
  const hasMatchingAuthoritativeSession = Boolean(
    normalizedSessionId
    && (options.requestedSessionIds ?? []).some(
      (candidate) =>
        typeof candidate === 'string'
        && candidate.trim().toLowerCase() === normalizedSessionId.toLowerCase(),
    ),
  );

  const workspaceDir = agentRecord.workspaceDir?.trim();
  if (!workspaceDir || !path.isAbsolute(workspaceDir)) return { status: 'rejected', reason: 'cwd_mismatch' };
  // Only an authoritative session may reconnect from a panel with a stale directory.
  if (!hasMatchingAuthoritativeSession && options.projectPath
    && normalizePathForAgentLookup(options.projectPath) !== normalizePathForAgentLookup(workspaceDir)) {
    return { status: 'rejected', reason: 'cwd_mismatch' };
  }

  return {
    status: 'verified',
    agent: {
      id: agentRecord.id.trim(),
      nodeId: agentNodeId === 'local' ? localNodeId : agentNodeId,
      isCoordinator: agentRecord.isCoordinator ?? (agentRecord.id.trim() === COORDINATOR_TASK_ID),
      provider: agentProvider || requestedProvider,
      sessionId: normalizedSessionId,
      workspaceDir: path.resolve(workspaceDir),
      model: agentRecord.model?.trim() || null,
      reasoningEffort: agentRecord.reasoningEffort?.trim() || null,
      serviceTier: agentRecord.serviceTier?.trim() || null,
    },
  };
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

  const targetProvider = normalizeComparableProvider(provider);
  for (const entry of ptySessionsMap.entries()) {
    const [, session] = entry;
    if (session.exited || session.hibernating) continue;
    if (normalizeComparableProvider(session.provider) !== targetProvider) continue;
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

/**
 * Finds an active (non-exited, non-hibernating, non-externally-locked) managed PTY owned by a
 * verified local agent matching exact `(agentId, provider, cwd)` and compatible session state.
 * Prioritizes exact session match, then recently woken/dispatched unbound PTYs (e.g. engine-switch
 * auto-wake before the CLI emits its first session ID). Never guesses by directory alone.
 */
export function findManagedPtyByVerifiedAgent(options: {
  agentId: string;
  provider: string;
  projectPath: string;
  expectedSessionId?: string | null;
}): [string, PtySessionEntry] | null {
  const cleanAgentId = options.agentId.trim();
  const targetProvider = normalizeComparableProvider(options.provider);
  if (!cleanAgentId || !targetProvider || targetProvider === 'plain-shell') return null;

  const requestedDir = normalizePathForAgentLookup(options.projectPath);
  const expectedSid = normalizeSessionLookupId(options.expectedSessionId);

  let bestEntry: [string, PtySessionEntry] | null = null;
  let bestScore = -1;

  for (const entry of ptySessionsMap.entries()) {
    const [, session] = entry;
    if (session.exited || session.hibernating || session.externalLockDetected) continue;
    if (normalizeComparableProvider(session.provider) !== targetProvider) continue;
    if (session.agentId?.trim() !== cleanAgentId) continue;

    const sessionDir = normalizePathForAgentLookup(session.projectPath);
    if (requestedDir !== sessionDir) continue;

    const entrySids = [
      normalizeSessionLookupId(session.providerSessionId),
      normalizeSessionLookupId(session.sessionId),
      normalizeSessionLookupId(session.pendingClaudeSessionId),
    ].filter((value): value is string => value !== null);

    let score = 0;
    if (expectedSid) {
      if (entrySids.includes(expectedSid)) {
        score = 300;
      } else {
        // Authoritative session is already bound to a different ID; do not attach to an unrelated session.
        continue;
      }
    } else if (entrySids.length > 0) {
      // Live PTY just bound a native sessionId in memory before DB/client caught up.
      score = 200;
    } else {
      // Live unbound PTY (e.g. just-woken handoff Codex/AGY/Claude waiting for initial session ID).
      score = session.pendingInjection || session.lastDispatchedAt !== null ? 250 : 150;
    }

    const tieBreaker = session.lastDispatchedAt ?? session.createdAt;
    const totalScore = score * 1e13 + tieBreaker;
    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestEntry = entry;
    }
  }

  return bestEntry;
}

/**
 * Updates user-typing state on a live PTY when browser-originated keyboard input arrives.
 * Exported for unit tests and consumed by `handleShellConnection`.
 */
export function applyBrowserUserInputState(
  state: { lastUserInputAt: number | null; hasUnsubmittedUserInput: boolean; activeChannelId?: string | null },
  rawInput: string,
  now = Date.now(),
): void {
  if (!rawInput || isTerminalProtocolNoise(rawInput)) {
    return;
  }

  state.lastUserInputAt = now;

  const stripped = stripAnsiSequences(
    rawInput
      .replaceAll(BRACKETED_PASTE_START, '')
      .replaceAll(BRACKETED_PASTE_END, ''),
  );

  if (!stripped) {
    return;
  }

  let hasUnsubmitted = state.hasUnsubmittedUserInput;
  for (const ch of stripped) {
    const code = ch.charCodeAt(0);
    if (ch === '\r' || ch === '\n' || code === 0x03 || code === 0x15) {
      hasUnsubmitted = false;
      if ((ch === '\r' || ch === '\n' || code === 0x03) && 'activeChannelId' in state) {
        state.activeChannelId = null;
      }
      continue;
    }
    if (code >= 0x20 || code === 0x08 || code === 0x7f) {
      hasUnsubmitted = true;
    }
  }

  state.hasUnsubmittedUserInput = hasUnsubmitted;
}

/**
 * Reports whether the user is actively typing or holds unsubmitted text in a live PTY.
 * Unsubmitted drafts remain protected until explicitly submitted (`\r`/`\n`) or cleared (`Ctrl+C`/`Ctrl+U`)
 * so an idle pause never causes background dispatch to overwrite or submit a user's unfinished input.
 */
export function isUserTypingActive(
  state: { lastUserInputAt?: number | null; hasUnsubmittedUserInput?: boolean },
  now = Date.now(),
): boolean {
  if (state.hasUnsubmittedUserInput) {
    return true;
  }
  if (state.lastUserInputAt === null || state.lastUserInputAt === undefined) return false;
  const elapsed = now - state.lastUserInputAt;
  if (elapsed < 0) return true;
  return elapsed < USER_TYPING_RECENT_WINDOW_MS;
}

export function isManagedPtyBusy(
  session: PtySessionEntry,
  options?: {
    readAgySummary?: (conversationId: string) => AgyConversationStatusSummary | null;
    readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
    readPiSessionBusy?: ReadPiSessionBusyFn;
    busyGraceMs?: number;
    now?: number;
  },
): boolean {
  if (session.externalLockDetected) return false;
  if (session.pendingInjection) return true;

  const busyGraceMs = options?.busyGraceMs ?? DEFAULT_DISPATCH_BUSY_GRACE_MS;
  const now = options?.now ?? Date.now();

  if (session.provider === 'claude') {
    session.checkClaudeSessionDrift?.();
    const nativeId = session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId;
    const pid =
      typeof session.pty.pid === 'number' && Number.isInteger(session.pty.pid) && session.pty.pid > 0
        ? session.pty.pid
        : null;
    const reader = options?.readClaudeSessionBusy ?? session.readClaudeSessionBusy ?? readClaudeSessionBusy;
    const claudeStatus =
      pid !== null || nativeId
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
      session.activeChannelId = null;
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

    if (session.lastDispatchedAt !== null && now - session.lastDispatchedAt < busyGraceMs) {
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

  if (session.provider === 'pi') {
    const nativeId = session.providerSessionId ?? session.sessionId;
    const pid =
      typeof session.pty.pid === 'number' && Number.isInteger(session.pty.pid) && session.pty.pid > 0
        ? session.pty.pid
        : null;
    const reader = options?.readPiSessionBusy ?? session.readPiSessionBusy ?? readPiSessionBusy;
    const piStatus =
      pid !== null || nativeId
        ? normalizePiSessionBusyResult(reader({ pid, sessionId: nativeId }))
        : null;
    const wasBusy = session.busyStartedAt !== null;

    if (piStatus?.busy) {
      session.busyStartedAt = session.busyStartedAt ?? piStatus.startedAt ?? now;
      return true;
    }

    if (wasBusy) {
      session.busyStartedAt = null;
      session.activeChannelId = null;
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

    if (session.lastDispatchedAt !== null && now - session.lastDispatchedAt < busyGraceMs) {
      const completedAfterDispatch =
        piStatus?.status === 'idle'
        && piStatus.statusUpdatedAt !== null
        && piStatus.statusUpdatedAt >= session.lastDispatchedAt;
      if (!completedAfterDispatch) {
        return true;
      }
    }
    return false;
  }

  if (session.provider === 'opencode' || session.provider === 'gemini') {
    if (session.busyStartedAt !== null) {
      const lastActivity = session.lastOutputAt ?? session.busyStartedAt;
      if (now - lastActivity < HEURISTIC_PROVIDER_IDLE_SETTLE_MS) {
        return true;
      }
      session.busyStartedAt = null;
      session.activeChannelId = null;
      emitManagedPtyLifecycle({
        type: 'turn_idle',
        ptyKey: session.ptyKey,
        taskId: session.taskId,
        provider: session.provider,
        sessionId: session.providerSessionId ?? session.sessionId,
        cwd: session.projectPath,
        recentOutput: extractRecentOutput(session.buffer),
        lastDispatchedAt: session.lastDispatchedAt,
      });
      return false;
    }
    if (session.lastDispatchedAt !== null && now - session.lastDispatchedAt < busyGraceMs) {
      return true;
    }
    return false;
  }

  if (session.busyStartedAt !== null) return true;

  if (session.provider === 'codex') {
    if (session.lastDispatchedAt !== null && now - session.lastDispatchedAt < busyGraceMs) {
      const settledAt = session.lastCodexTurnSettledAt ?? null;
      const completedAfterDispatch = settledAt !== null && settledAt >= session.lastDispatchedAt;
      if (!completedAfterDispatch) {
        return true;
      }
    }
    return false;
  }

  if (session.provider === 'agy') {
    const nativeId = session.providerSessionId ?? session.sessionId;
    const agySummary = nativeId
      ? (options?.readAgySummary ?? readAgyConversationSummary)(nativeId)
      : null;
    if (agySummary?.status === 'running') {
      return true;
    }
    if (session.lastDispatchedAt !== null && now - session.lastDispatchedAt < busyGraceMs) {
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

  if (session.lastDispatchedAt !== null && now - session.lastDispatchedAt < busyGraceMs) {
    return true;
  }

  return false;
}

function resolveLocalSelfPeerIdForPty(): string {
  const envPeer = process.env.FRIDAY_SELF_NODE_ID?.trim();
  if (envPeer && envPeer !== 'local' && envPeer !== 'hub') {
    return envPeer;
  }
  const nodesFilePath =
    process.env.FRIDAY_NODES_PATH
    || path.join(resolveFridayDataDir(), 'nodes.json');
  try {
    if (fs.existsSync(nodesFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(nodesFilePath, 'utf8')) as { selfId?: string };
      const selfId = typeof parsed?.selfId === 'string' ? parsed.selfId.trim() : '';
      if (selfId && selfId !== 'local' && selfId !== 'hub') {
        return selfId;
      }
    }
  } catch {
    // Fallback below.
  }
  return getDefaultLocalPeerId();
}

function normalizePathForAgentLookup(rawPath: string | null | undefined): string {
  const trimmed = rawPath?.trim() || '';
  if (!trimmed) return '';
  let resolved = path.resolve(trimmed);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Directory may not exist yet or be mocked in unit tests.
  }
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

export function resolveAuthoritativeAgentForShell(options: {
  provider?: string | null;
  sessionIds?: string[];
  projectPath?: string | null;
  peerId?: string;
  resolveAgentForShell?: ShellWebSocketDependencies['resolveAgentForShell'];
}): {
  peerId: string;
  agentId: string;
  isCoordinator: boolean;
  provider?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  isSyntheticTaskFallback?: boolean;
} | null {
  const peerId = options.peerId?.trim() || resolveLocalSelfPeerIdForPty();
  const candidateProvider = options.provider?.trim() || '';
  const cleanSessionIds = Array.from(
    new Set((options.sessionIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  const projectPath = options.projectPath?.trim() || '';

  if (options.resolveAgentForShell) {
    try {
      const custom = options.resolveAgentForShell({
        provider: candidateProvider,
        sessionIds: cleanSessionIds,
        projectPath,
      });
      if (custom?.id?.trim()) {
        return {
          peerId: custom.nodeId?.trim() && custom.nodeId !== 'local' ? custom.nodeId.trim() : peerId,
          agentId: custom.id.trim(),
          isCoordinator: custom.isCoordinator ?? (custom.id.trim() === COORDINATOR_TASK_ID),
          provider: custom.provider ?? null,
          model: custom.model ?? null,
          reasoningEffort: custom.reasoningEffort ?? null,
          serviceTier: custom.serviceTier ?? null,
        };
      }
    } catch {
      // Fall through to DB lookup.
    }
  }

  try {
    // 1. Exact/peer-scoped session lookup + case-insensitive fallback across local agents.
    for (const sid of cleanSessionIds) {
      if (candidateProvider) {
        const bySession = workbenchAgentsDb.getAgentBySession?.(candidateProvider, sid, peerId);
        if (bySession) {
          return {
            peerId: bySession.nodeId?.trim() && bySession.nodeId !== 'local' ? bySession.nodeId.trim() : peerId,
            agentId: bySession.id,
            isCoordinator: bySession.isCoordinator,
          };
        }
      }
    }

    const localAgents = workbenchAgentsDb.listAgents({ nodeId: peerId, includeArchived: true });
    if (cleanSessionIds.length > 0) {
      const lowerSids = new Set(cleanSessionIds.map((id) => id.toLowerCase()));
      const matchedBySid = localAgents.find(
        (ag) =>
          typeof ag.sessionId === 'string'
          && lowerSids.has(ag.sessionId.trim().toLowerCase())
          && (!candidateProvider || !ag.provider || ag.provider.toLowerCase() === candidateProvider.toLowerCase()),
      );
      if (matchedBySid) {
        return {
          peerId: matchedBySid.nodeId?.trim() && matchedBySid.nodeId !== 'local' ? matchedBySid.nodeId.trim() : peerId,
          agentId: matchedBySid.id,
          isCoordinator: matchedBySid.isCoordinator,
        };
      }
    }

    // 2. Unbound/fresh/restarted agent shell: match only a personal workspace.
    const normalizedProjectPath = normalizePathForAgentLookup(projectPath);
    if (normalizedProjectPath) {
      const activeLocal = localAgents.filter((ag) => ag.status !== 'archived');
      const byWorkspace = activeLocal.find(
        (ag) => normalizePathForAgentLookup(ag.workspaceDir) === normalizedProjectPath,
      );
      if (byWorkspace) {
        return {
          peerId: byWorkspace.nodeId?.trim() && byWorkspace.nodeId !== 'local' ? byWorkspace.nodeId.trim() : peerId,
          agentId: byWorkspace.id,
          isCoordinator: byWorkspace.isCoordinator,
        };
      }
    }
  } catch {
    // Isolated tests without an initialized DB fall through safely.
  }

  return null;
}

function resolveActorIdentityForManagedPty(options: {
  provider?: string | null;
  agentId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  resumeSessionId?: string | null;
  resolvedProjectPath?: string | null;
  resolveAgentForShell?: ShellWebSocketDependencies['resolveAgentForShell'];
}): {
  peerId: string;
  agentId: string;
  isCoordinator: boolean;
  provider?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  isSyntheticTaskFallback?: boolean;
} | null {
  const peerId = resolveLocalSelfPeerIdForPty();
  const explicitAgentId = options.agentId?.trim() || '';
  const candidateTaskId = options.taskId?.trim() || '';
  const candidateSessionIds = [options.resumeSessionId, options.sessionId]
    .map((value) => value?.trim() || '')
    .filter(Boolean);
  const candidateProvider = options.provider?.trim() || '';

  try {
    if (explicitAgentId) {
      const found = workbenchAgentsDb.getAgent(explicitAgentId);
      if (found) {
        return {
          peerId: found.nodeId?.trim() && found.nodeId !== 'local' ? found.nodeId.trim() : peerId,
          agentId: found.id,
          isCoordinator: found.isCoordinator,
        };
      }
      return {
        peerId,
        agentId: explicitAgentId,
        isCoordinator: explicitAgentId === COORDINATOR_TASK_ID,
      };
    }

    const resolvedFromShell = resolveAuthoritativeAgentForShell({
      provider: candidateProvider,
      sessionIds: candidateSessionIds,
      projectPath: options.resolvedProjectPath,
      peerId,
      resolveAgentForShell: options.resolveAgentForShell,
    });
    if (resolvedFromShell) {
      return resolvedFromShell;
    }

    if (candidateTaskId) {
      const direct = workbenchAgentsDb.getAgent(candidateTaskId);
      if (direct) {
        return {
          peerId: direct.nodeId?.trim() && direct.nodeId !== 'local' ? direct.nodeId.trim() : peerId,
          agentId: direct.id,
          isCoordinator: direct.isCoordinator,
        };
      }
      if (candidateTaskId === COORDINATOR_TASK_ID) {
        const localAgents = workbenchAgentsDb.listAgents({ includeArchived: false });
        const coord = localAgents.find((a) => a.isCoordinator);
        if (coord) {
          return {
            peerId: coord.nodeId?.trim() && coord.nodeId !== 'local' ? coord.nodeId.trim() : peerId,
            agentId: coord.id,
            isCoordinator: coord.isCoordinator,
          };
        }
        return { peerId, agentId: COORDINATOR_TASK_ID, isCoordinator: true };
      }
      return { peerId, agentId: candidateTaskId, isCoordinator: false, isSyntheticTaskFallback: true };
    }
  } catch {
    if (explicitAgentId || candidateTaskId) {
      const id = explicitAgentId || candidateTaskId;
      return {
        peerId,
        agentId: id,
        isCoordinator: id === COORDINATOR_TASK_ID,
        isSyntheticTaskFallback: !explicitAgentId && id !== COORDINATOR_TASK_ID,
      };
    }
  }

  return null;
}

function readQuotaLaunchPatch(provider: QuotaPoolProviderId): QuotaLaunchEnvPatch | null {
  try {
    const raw = registeredQuotaLaunchEnvProvider?.(provider);
    return raw ? sanitizeLaunchEnvPatch(raw) : null;
  } catch {
    throw new Error('无法核实本机号池的启动身份，已取消启动。请检查账号和密钥环后重试。');
  }
}

// Never pass account material, PTY auth or the user's prompt to a capability probe.
function probeCodex(command: string[], args: string[]): string {
  let tempCodexHome: string | null = null;
  try {
    tempCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-probe-'));
  } catch {
    tempCodexHome = null;
  }
  try {
    const result = spawnSync(command[0], [...command.slice(1), ...args], {
      encoding: 'utf8', windowsHide: true, timeout: 2000, killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot,
        USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR,
        ...(tempCodexHome ? { CODEX_HOME: tempCodexHome } : {}),
      },
    });
    return result.status === 0 ? result.stdout : '';
  } finally {
    if (tempCodexHome) {
      try {
        fs.rmSync(tempCodexHome, { recursive: true, force: true });
      } catch {
        // Ignore best-effort cleanup errors.
      }
    }
  }
}

type OfficialCodexCatalogEntry = {
  slug: string;
  supportedEfforts: string[] | null;
  supportedServiceTiers: string[] | null;
};

export type ManagedCodexLaunchOptions = {
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  codexHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
};

function mergeOfficialCodexCatalogEntries(
  rawJson: string,
  target: Map<string, OfficialCodexCatalogEntry>,
): void {
  if (!rawJson) return;
  try {
    const parsed = JSON.parse(rawJson) as { models?: unknown };
    const list = Array.isArray(parsed?.models) ? parsed.models : [];
    for (const rawItem of list) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      // Strictly require `visibility === 'list'` so hidden/reserve models are never confirmed as public official models.
      if (item.visibility !== 'list') continue;
      const slug = sanitizeSafeModelId(item.slug);
      if (!slug) continue;
      let supportedEfforts: string[] | null = null;
      if (Array.isArray(item.supported_reasoning_levels)) {
        const efforts: string[] = [];
        const seen = new Set<string>();
        for (const lvl of item.supported_reasoning_levels) {
          const rawEffort =
            typeof lvl === 'string'
              ? lvl
              : lvl && typeof lvl === 'object'
                ? (lvl as Record<string, unknown>).effort
                : null;
          const clean = sanitizeSafeReasoningEffort(rawEffort);
          if (clean && !seen.has(clean)) {
            seen.add(clean);
            efforts.push(clean);
          }
        }
        if (efforts.length > 0) {
          supportedEfforts = efforts;
        }
      }
      let supportedServiceTiers: string[] | null = null;
      if (Array.isArray(item.service_tiers)) {
        const tiers: string[] = [];
        const seenTiers = new Set<string>();
        for (const tierItem of item.service_tiers) {
          const rawTier =
            typeof tierItem === 'string'
              ? tierItem
              : tierItem && typeof tierItem === 'object'
                ? (tierItem as Record<string, unknown>).id
                : null;
          const clean = sanitizeSafeServiceTier(rawTier);
          if (clean && !seenTiers.has(clean)) {
            seenTiers.add(clean);
            tiers.push(clean);
          }
        }
        supportedServiceTiers = tiers;
      }
      const existing = target.get(slug);
      if (!existing) {
        target.set(slug, { slug, supportedEfforts, supportedServiceTiers });
      } else {
        if (supportedEfforts) {
          if (!existing.supportedEfforts) {
            existing.supportedEfforts = supportedEfforts;
          } else {
            const merged = new Set(existing.supportedEfforts);
            for (const effort of supportedEfforts) merged.add(effort);
            existing.supportedEfforts = [...merged];
          }
        }
        if (supportedServiceTiers) {
          if (!existing.supportedServiceTiers) {
            existing.supportedServiceTiers = supportedServiceTiers;
          } else {
            const mergedTiers = new Set(existing.supportedServiceTiers);
            for (const tier of supportedServiceTiers) mergedTiers.add(tier);
            existing.supportedServiceTiers = [...mergedTiers];
          }
        }
      }
    }
  } catch {
    // Older CLIs or malformed caches fall through cleanly.
  }
}

function resolveCodexModelsCachePath(options?: ManagedCodexLaunchOptions): string | null {
  const explicitCodexHome = options?.codexHome?.trim();
  if (explicitCodexHome) {
    return path.join(path.resolve(explicitCodexHome), 'models_cache.json');
  }
  const env = options?.env ?? process.env;
  const envCodexHome = env.CODEX_HOME?.trim();
  if (envCodexHome) {
    return path.join(path.resolve(envCodexHome), 'models_cache.json');
  }
  const explicitHome = options?.homeDir?.trim();
  if (explicitHome) {
    return path.join(path.resolve(explicitHome), '.codex', 'models_cache.json');
  }
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (envHome) {
    return path.join(path.resolve(envHome), '.codex', 'models_cache.json');
  }
  if (options?.env) {
    return null;
  }
  return path.join(os.homedir(), '.codex', 'models_cache.json');
}

function readOfficialCodexCatalog(
  command: string[],
  options?: ManagedCodexLaunchOptions,
): Map<string, OfficialCodexCatalogEntry> {
  const catalog = new Map<string, OfficialCodexCatalogEntry>();
  // Primary: offline CLI bundled catalog (`codex debug models --bundled`).
  mergeOfficialCodexCatalogEntries(probeCodex(command, ['debug', 'models', '--bundled']), catalog);
  // Fallback/supplement: `$CODEX_HOME/models_cache.json` or `~/.codex/models_cache.json`.
  const cachePath = resolveCodexModelsCachePath(options);
  if (cachePath) {
    try {
      const stat = fs.statSync(cachePath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 4 * 1024 * 1024) {
        mergeOfficialCodexCatalogEntries(fs.readFileSync(cachePath, 'utf8'), catalog);
      }
    } catch {
      // Missing or unreadable cache is non-fatal.
    }
  }
  return catalog;
}

function confirmedOfficialModel(
  command: string[],
  agentModel?: string | null,
  options?: ManagedCodexLaunchOptions,
  catalog?: ReadonlyMap<string, OfficialCodexCatalogEntry>,
): OfficialCodexCatalogEntry | null {
  const candidate = sanitizeSafeModelId(agentModel);
  if (!candidate) return null;
  const resolvedCatalog = catalog ?? readOfficialCodexCatalog(command, options);
  return resolvedCatalog.get(candidate) ?? null;
}

// Use the exact executable (including any npm wrapper) the PTY will run.
// Never retry without isolation or forward raw CLI diagnostics to the socket.
export function prepareManagedCodexLaunch(
  patch: QuotaLaunchEnvPatch,
  agentModel: string | null | undefined,
  resume: boolean,
  resolveCommand = resolveCodexCommandLine,
  options?: ManagedCodexLaunchOptions,
  agentServiceTier?: string | null,
): { command: string[]; model: string | null; reasoningEffort: string | null; serviceTier: string | null } {
  const { accountId, identityKey, kind, model } = patch;
  if (!accountId?.trim() || !identityKey?.trim() || (kind !== 'api' && kind !== 'official')) {
    throw new Error('Codex 号池身份不完整，请重新确认当前账号。');
  }
  let command: string[] | null;
  try {
    command = resolveCommand();
    const args = ['--no-daemon', ...(resume ? ['resume'] : []), '--help'];
    const help = command?.[0] ? probeCodex(command, args) : '';
    if (!command || !/(?:^|\s)--no-daemon\b/.test(help) || !/(?:^|\s)-m[,\s]/.test(help)) {
      throw new Error();
    }
  } catch {
    throw new Error('无法确认 Codex 支持 --no-daemon 和 -m，请检查或升级 CLI 后重试。');
  }

  const safePatchModel = sanitizeSafeModelId(model);
  const safeAgentModel = sanitizeSafeModelId(agentModel);
  const safeAgentEffort = sanitizeSafeReasoningEffort(options?.reasoningEffort);
  const safeAgentServiceTier = sanitizeSafeServiceTier(
    agentServiceTier !== undefined ? agentServiceTier : options?.serviceTier,
  );

  let target: string | null;
  let reasoningEffort: string | null = safeAgentEffort;
  let serviceTier: string | null = safeAgentServiceTier;

  if (kind === 'api') {
    // Strictly pin third-party API accounts to the account's own model to prevent cross-account leakage.
    target = safePatchModel;
    serviceTier = null;
    if (!target) {
      throw new Error('请在额度页编辑 Codex API 账号并填写有效模型，或切回原账号后重试。');
    }
    if (!safeAgentModel || target !== safeAgentModel) {
      reasoningEffort = null;
    }
  } else {
    if (model != null && !safePatchModel) {
      throw new Error('无法确认 Codex 官方模型，请在人员设置中选择官方模型，或切回原账号后重试。');
    }
    const officialCatalog = readOfficialCodexCatalog(command, options);
    const confirmedAgent = confirmedOfficialModel(command, safeAgentModel, options, officialCatalog);
    target = confirmedAgent ? confirmedAgent.slug : safePatchModel;
    if (!target && resume) {
      throw new Error('无法确认 Codex 官方模型，请在人员设置中选择官方模型，或切回原账号后重试。');
    }

    const targetEntry = target ? (officialCatalog.get(target) ?? null) : null;
    const fellBackFromAgentModel = Boolean(safeAgentModel && target !== safeAgentModel);

    if (reasoningEffort) {
      if (fellBackFromAgentModel) {
        reasoningEffort = null;
      } else if (!safeAgentModel && target && !targetEntry) {
        reasoningEffort = null;
      } else if (targetEntry?.supportedEfforts && !targetEntry.supportedEfforts.includes(reasoningEffort)) {
        reasoningEffort = null;
      }
    }

    if (serviceTier) {
      if (fellBackFromAgentModel) {
        serviceTier = null;
      } else if (!safeAgentModel && target && !targetEntry) {
        serviceTier = null;
      } else if (targetEntry) {
        const allowedTiers = ['default', ...(targetEntry.supportedServiceTiers ?? [])];
        if (!allowedTiers.includes(serviceTier)) {
          serviceTier = null;
        }
      }
    }
  }

  return { command: [...command, '--no-daemon'], model: target, reasoningEffort, serviceTier };
}

export function spawnManagedPtyEntry(options: SpawnManagedPtyOptions): {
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
    agentId = null,
    onSessionBound,
    onSocketAuthOutput,
    onProcessExited,
    dependencies,
  } = options;

  const isPlainShellProvider = readBoolean(message.isPlainShell) || provider === 'plain-shell';
  if (agentId && resumeSessionId && !isPlainShellProvider && !options.isLoginCommand) {
    const record = workbenchAgentsDb.getBoundResumeRecord(agentId, provider);
    if (record && (record.sessionId !== resumeSessionId || !record.transcriptPath
      || !fs.existsSync(record.transcriptPath) || fs.statSync(record.transcriptPath).size === 0
    )) {
      throw new Error('上次会话不可读，请重试或选择新建会话');
    }
    if (provider === 'claude') {
      const readable = dependencies.hasClaudeSessionTranscript?.(resolvedProjectPath, resumeSessionId)
        ?? hasClaudeSessionTranscript(resolvedProjectPath, resumeSessionId, { claudeConfigDir: dependencies.claudeConfigDir });
      if (!readable) throw new Error('Claude 原会话不可读，请重试或选择新建');
    }
    if (provider === 'pi') {
      const sessionFile = resolvePiSessionFilePath(resumeSessionId, resolvedProjectPath);
      const stat = fs.lstatSync(sessionFile, { throwIfNoEntry: false });
      if (!stat?.isFile() || !stat.size) throw new Error('Pi 原会话不存在');
    }
  }
  // Never install on behalf of inferred task/cwd identities. Interactive shells
  // must have requested the verified agent explicitly, headless dispatch supplies its ID.
  if (agentId && !isPlainShellProvider && !options.isLoginCommand && (!ws || (typeof message.agentId === 'string' && message.agentId.trim() === agentId))) {
    const localNode = dependencies.getLocalNodeId?.() || resolveLocalSelfPeerIdForPty();
    const agent = lookupAgent(agentId, dependencies.getAgentById);
    if (agent?.id === agentId && agent.status === 'active' && agent.provider === provider
      && (agent.nodeId === localNode || agent.nodeId === 'local') && agent.workspaceDir) {
      const workbenchRoot = process.env.WORKBENCH_ROOT || path.resolve(findApplicationRoot(getModuleDirectory(import.meta.url)), '..');
      syncAgentLocalSkills(workbenchRoot, { id: agentId, workspaceDir: agent.workspaceDir }, provider);
    }
  }
  let actorToken: string | undefined;
  // Server-generated only; NEVER read from external WS `message` payload (v3.1.0 P0-2 / v3.3.0 CR-1).
  let adapterEnv: Record<string, string> = {};
  const internalBuildOptions: ShellBuildInternalOptions = { agentWorkspace: Boolean(agentId && !options.isLoginCommand) };
  let effectiveAgentId = agentId;
  let effectiveTaskId = taskId;

  if (!isPlainShellProvider) {
    const actorIdentity = resolveActorIdentityForManagedPty({
      provider,
      agentId,
      taskId,
      sessionId,
      resumeSessionId,
      resolvedProjectPath,
      resolveAgentForShell: dependencies.resolveAgentForShell,
    });
    if (actorIdentity) {
      if (!actorIdentity.isSyntheticTaskFallback) {
        effectiveAgentId = effectiveAgentId || actorIdentity.agentId;
      }
      effectiveTaskId = effectiveTaskId || actorIdentity.agentId;
      // Resolve persisted model, reasoningEffort & serviceTier for this agent (only when provider matches).
      try {
        const persistedAgent = dependencies.getAgentById
          ? dependencies.getAgentById(actorIdentity.agentId)
          : workbenchAgentsDb.getAgent(actorIdentity.agentId);
        const matchesProvider =
          !persistedAgent?.provider
          || persistedAgent.provider.trim().toLowerCase() === provider.trim().toLowerCase();
        if (persistedAgent && matchesProvider) {
          if (persistedAgent.model) {
            internalBuildOptions.model = persistedAgent.model;
          }
          if (persistedAgent.reasoningEffort) {
            internalBuildOptions.reasoningEffort = persistedAgent.reasoningEffort;
          }
          if (persistedAgent.serviceTier) {
            internalBuildOptions.serviceTier = persistedAgent.serviceTier;
          }
        }
      } catch {
        // Isolated tests without an initialized DB fall through safely.
      }
      const mockMatchesProvider =
        !actorIdentity.provider
        || actorIdentity.provider.trim().toLowerCase() === provider.trim().toLowerCase();
      if (mockMatchesProvider) {
        if (!internalBuildOptions.model && actorIdentity.model) {
          internalBuildOptions.model = actorIdentity.model;
        }
        if (!internalBuildOptions.reasoningEffort && actorIdentity.reasoningEffort) {
          internalBuildOptions.reasoningEffort = actorIdentity.reasoningEffort;
        }
        if (!internalBuildOptions.serviceTier && actorIdentity.serviceTier) {
          internalBuildOptions.serviceTier = actorIdentity.serviceTier;
        }
      }
      try {
        const dispatchSecret = getOrCreateLocalDispatchToken();
        actorToken = mintMcpActorToken(actorIdentity, dispatchSecret);
        const serverPort = Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001;
        const adapter = getProviderAdapter(provider);
        if (adapter) {
          const effectivePiSessionId =
            provider === 'pi'
              ? (resumeSessionId || sessionId || crypto.randomUUID())
              : (resumeSessionId || sessionId || null);
          const injection = adapter.prepareMcpInjection({
            agentId: actorIdentity.agentId,
            isCoordinator: actorIdentity.isCoordinator,
            actorToken,
            dispatchToken: dispatchSecret,
            serverPort,
            cwd: resolvedProjectPath,
            workspaceDir: resolvedProjectPath,
            sessionId: effectivePiSessionId,
            model: internalBuildOptions.model ?? null,
            reasoningEffort: internalBuildOptions.reasoningEffort ?? null,
            serviceTier: internalBuildOptions.serviceTier ?? null,
            bypassPermissions: readBoolean(message.bypassPermissions),
            colorScheme,
            platform: os.platform(),
          });
          adapterEnv = { ...injection.env };
          if (provider === 'claude' && injection.privateConfigFiles?.[0]) {
            internalBuildOptions.claudeMcpConfigPath = injection.privateConfigFiles[0];
          } else if (provider === 'pi') {
            const extIdx = injection.extraArgs.indexOf('-e');
            if (extIdx >= 0 && injection.extraArgs[extIdx + 1]) {
              internalBuildOptions.piExtensionPath = injection.extraArgs[extIdx + 1];
            }
            if (effectivePiSessionId) {
              const piSessionFile = resolvePiSessionFilePath(effectivePiSessionId, resolvedProjectPath);
              try {
                if (!resumeSessionId) ensurePiSessionFileInitialized(piSessionFile, effectivePiSessionId, resolvedProjectPath);
              } catch {
                // Best-effort Pi v3 session header initialization.
              }
              internalBuildOptions.piSessionFilePath = piSessionFile;
              internalBuildOptions.piSessionId = effectivePiSessionId;
              adapterEnv[FRIDAY_PI_SESSION_ID_ENV] = effectivePiSessionId;
            }
          }
          if (injection.ensureGlobalBridge && provider === 'gemini') {
            try {
              injection.ensureGlobalBridge();
            } catch (bridgeError) {
              console.warn(
                '[WARN] Shell: failed to ensure global MCP bridge for gemini:',
                redactMcpActorTokens(bridgeError instanceof Error ? bridgeError.message : String(bridgeError)),
              );
            }
          }
        }
      } catch (error) {
        console.warn(
          '[WARN] Shell: failed to mint FRIDAY_ACTOR_TOKEN for PTY:',
          redactMcpActorTokens(error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }

  const launchDependencies = { ...dependencies };
  if (agentId && resumeSessionId) launchDependencies.resolveProviderSessionId = () => resumeSessionId;
  const customShell = readString(message.initialCommand) && !readBoolean(message.hasSession);
  if (provider === 'codex' && !isPlainShellProvider && !customShell && !options.isLoginCommand) {
    const preTrustCodexWorkspace =
      dependencies.ensureCodexProjectTrusted
      ?? ((dir: string) =>
        ensureCodexProjectTrusted(dir, {
          codexHome: dependencies.codexHome,
          homeDir: dependencies.sessionDiscoveryHomeDir,
          env: dependencies.sessionDiscoveryEnv,
        }));
    try {
      preTrustCodexWorkspace(resolvedProjectPath);
    } catch {
      // Best-effort Codex pre-trust must never abort PTY launch.
    }
  }
  const quotaLaunchPatch = !isPlainShellProvider && !customShell && !options.isLoginCommand && isQuotaPoolProvider(provider)
    ? readQuotaLaunchPatch(provider)
    : null;
  if (provider === 'codex' && quotaLaunchPatch?.accountId != null) {
    const resume = Boolean(resumeSessionId || readBoolean(message.hasSession));
    if (resume) {
      if (!resumeSessionId || resolveResumeSessionId(message, launchDependencies) !== resumeSessionId) {
        throw new Error('无法核实 Codex 原会话编号，已取消续接。');
      }
      launchDependencies.resolveProviderSessionId = () => resumeSessionId;
    }
    // One authoritative snapshot for both PTY metadata and argv. Never inherit
    // the previous account's stored model, even when resuming the same ID.
    const launch = prepareManagedCodexLaunch(
      quotaLaunchPatch,
      internalBuildOptions.model,
      resume,
      dependencies.resolveCodexCommandLine,
      {
        reasoningEffort: internalBuildOptions.reasoningEffort,
        serviceTier: internalBuildOptions.serviceTier,
        codexHome: dependencies.codexHome,
        homeDir: dependencies.sessionDiscoveryHomeDir,
        env: dependencies.sessionDiscoveryEnv,
      },
    );
    internalBuildOptions.model = launch.model;
    internalBuildOptions.reasoningEffort = launch.reasoningEffort;
    internalBuildOptions.serviceTier = launch.serviceTier;
    launchDependencies.resolveCodexCommandLine = () => launch.command;
  }
  const hasInternalBuildOptions = Boolean(
    internalBuildOptions.agentWorkspace
    || internalBuildOptions.claudeMcpConfigPath
    || internalBuildOptions.piExtensionPath
    || internalBuildOptions.piSessionFilePath
    || internalBuildOptions.model
    || internalBuildOptions.reasoningEffort
    || internalBuildOptions.serviceTier,
  );
  const {
    command: shellCommand,
    claudeFollowsAppTheme,
    pendingClaudeSessionId,
    pendingPiSessionId,
    agyLogFile,
  } = buildShellCommand(
    message,
    launchDependencies,
    resolvedProjectPath,
    hasInternalBuildOptions ? internalBuildOptions : undefined,
  );
  // Ensure Pi's `--session <path>` JSONL file always exists with a valid Pi v3 header before launch,
  // even for ad-hoc browser shells where `actorIdentity` was not resolved above (`v3.3.0 P0-4`).
  if (provider === 'pi') {
    const piInitSessionId = internalBuildOptions.piSessionId || pendingPiSessionId || resumeSessionId || null;
    const piInitFilePath =
      internalBuildOptions.piSessionFilePath
      || (piInitSessionId ? resolvePiSessionFilePath(piInitSessionId, resolvedProjectPath) : null);
    if (piInitSessionId && piInitFilePath) {
      try {
        if (!resumeSessionId) ensurePiSessionFileInitialized(piInitFilePath, piInitSessionId, resolvedProjectPath);
      } catch {
        // Best-effort Pi v3 session header initialization.
      }
      if (!adapterEnv[FRIDAY_PI_SESSION_ID_ENV]) {
        adapterEnv[FRIDAY_PI_SESSION_ID_ENV] = piInitSessionId;
      }
    }
    if (!adapterEnv.FRIDAY_DATA_DIR) {
      adapterEnv.FRIDAY_DATA_DIR = resolveFridayDataDir();
    }
  }
  const claudeColorScheme = claudeFollowsAppTheme ? colorScheme : null;
  const augmentedEnv = buildAugmentedCliEnv({
    env: process.env,
    platform: os.platform(),
    prioritizeNpmGlobal: true,
  });
  // Never leak ambient parent-process actor/config env vars into spawned PTYs (especially plain-shell).
  delete augmentedEnv[FRIDAY_ACTOR_TOKEN_ENV];
  delete augmentedEnv[OPENCODE_CONFIG_ENV];
  delete augmentedEnv[FRIDAY_PI_SESSION_ID_ENV];
  const pathKey = getPathEnvKey(augmentedEnv);
  const isPlainInteractiveShell =
    (readBoolean(message.isPlainShell) || provider === 'plain-shell') && !shellCommand;
  const plainShellLaunch = isPlainInteractiveShell
    ? (dependencies.resolvePlainShellLaunch ?? resolvePlainShellLaunch)({ env: augmentedEnv })
    : null;
  const shell = plainShellLaunch
    ? plainShellLaunch.shell
    : os.platform() === 'win32'
      ? resolveWindowsPowerShellPath({ env: augmentedEnv })
      : 'bash';
  const shellArgs = plainShellLaunch
    ? plainShellLaunch.args
    : os.platform() === 'win32'
      ? ['-NoExit', '-Command', shellCommand]
      : shellCommand
        ? ['-c', shellCommand]
        : ['-l'];
  const termCols = clampTerminalDimension(message.cols, 80, 10, 500);
  const termRows = clampTerminalDimension(message.rows, 24, 4, 200);

  const spawnEnv: Record<string, string | undefined> = {
    ...augmentedEnv,
    ...(plainShellLaunch?.envShell ? { SHELL: plainShellLaunch.envShell } : {}),
    ...adapterEnv,
    ...(actorToken ? { [FRIDAY_ACTOR_TOKEN_ENV]: actorToken } : {}),
    [pathKey]: augmentedEnv[pathKey],
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    FORCE_COLOR: '3',
    ...(colorScheme ? { COLORFGBG: colorScheme === 'light' ? '0;15' : '15;0' } : {}),
  };
  if (quotaLaunchPatch) {
    for (const unsetKey of quotaLaunchPatch.unset) {
      delete spawnEnv[unsetKey];
    }
    for (const [key, value] of Object.entries(quotaLaunchPatch.set)) {
      spawnEnv[key] = value;
    }
  }

  // The executable probe can overlap a switch by another server process.
  // Do not stamp or launch a stale account/model pair.
  if (provider === 'codex' && quotaLaunchPatch?.accountId != null) {
    const latest = readQuotaLaunchPatch(provider);
    if (!latest || latest.accountId !== quotaLaunchPatch.accountId
      || latest.identityKey !== quotaLaunchPatch.identityKey || latest.revision !== quotaLaunchPatch.revision
      || latest.kind !== quotaLaunchPatch.kind || latest.model !== quotaLaunchPatch.model) {
      throw new Error('Codex 当前账号或模型已变化，已取消启动。请刷新后重试。');
    }
  }
  // The CLI can create its rollout before spawn returns.
  const spawnedAt = Date.now();
  const shellProcess = (dependencies.spawnPty ?? pty.spawn)(shell, shellArgs, {
    useConptyDll: os.platform() === 'win32',
    name: 'xterm-256color',
    cols: termCols,
    rows: termRows,
    cwd: resolvedProjectPath,
    env: spawnEnv,
  });

  let lastDispatchedAtValue: number | null = null;
  const sessionEntry: PtySessionEntry = {
    ptyKey,
    pty: shellProcess,
    ws,
    buffer: [],
    bufferBytes: 0,
    projectPath: displayProjectPath,
    sessionId: sessionId ?? null,
    providerSessionId: resumeSessionId || null,
    pendingClaudeSessionId: pendingClaudeSessionId ?? null,
    sessionIdPrefix: null,
    resolveCodexSessionIdPrefix: dependencies.resolveCodexSessionIdPrefix,
    readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
    readPiSessionBusy: dependencies.readPiSessionBusy,
    provider,
    taskId: effectiveTaskId,
    agentId: effectiveAgentId?.trim() || null,
    activeChannelId: null,
    createdAt: spawnedAt,
    lastOutputAt: null,
    get lastDispatchedAt(): number | null {
      return lastDispatchedAtValue;
    },
    set lastDispatchedAt(value: number | null) {
      lastDispatchedAtValue = value;
      if (
        provider === 'codex'
        && (value === null || (!sessionEntry.pendingInjection && sessionEntry.busyStartedAt === null))
      ) {
        // A fresh turn dispatch invalidates any prior Codex OSC 7501 turn settlement, even
        // when two consecutive turns occur within the same millisecond.
        sessionEntry.lastCodexTurnSettledAt = null;
        sessionEntry.lastCodexTurnOutcome = null;
      }
    },
    lastInjectionCompletedAt: null,
    lastClaudeStatusUpdatedAt: null,
    lastUserInputAt: null,
    hasUnsubmittedUserInput: false,
    pendingInjection: false,
    externalLockDetected: false,
    externalLockNotified: false,
    hibernating: false,
    exited: false,
    tuiStarted: false,
    onSessionBound,
    onDataHooks: new Set(),
    busyStartedAt: null,
    lastCodexTurnSettledAt: null,
    lastCodexTurnOutcome: null,
    activityBuffer: '',
    claudeColorScheme,
    pendingOutput: '',
    pendingOutputTimer: null,
    pendingOutputStartedAt: 0,
    cursorHiddenDuringCoalesce: false,
    lastOutputSentAt: 0,
    quotaAccountId: quotaLaunchPatch?.accountId ?? null,
    quotaIdentityKey: quotaLaunchPatch?.identityKey ?? null,
    quotaAccountRevision: quotaLaunchPatch ? quotaLaunchPatch.revision : null,
    bypassPermissions: readBoolean(message.bypassPermissions),
    termCols,
    termRows,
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
  const cleanupTrackers: Array<() => void> = [];
  if (agyLogFile) {
    cleanupTrackers.push(
      startAgyLogSessionTracker(agyLogFile, (conversationId) => {
        bindProviderSession(sessionEntry, conversationId);
      }),
    );
  }
  if (provider === 'claude' && pendingClaudeSessionId) {
    const collectOtherClaudeSessionIds = (): Set<string> => {
      const excluded = new Set<string>();
      for (const [otherKey, other] of ptySessionsMap.entries()) {
        if (otherKey === ptyKey || other.provider !== 'claude') continue;
        for (const candidate of [other.providerSessionId, other.sessionId, other.pendingClaudeSessionId]) {
          const clean = candidate?.trim().toLowerCase();
          if (clean) excluded.add(clean);
        }
      }
      return excluded;
    };
    const driftTracker = startClaudeSessionDriftTracker({
      cwd: resolvedProjectPath,
      claudeConfigDir: dependencies.claudeConfigDir,
      pollIntervalMs: dependencies.claudeDriftPollIntervalMs,
      getCurrentSessionId: () =>
        sessionEntry.providerSessionId ?? sessionEntry.sessionId ?? sessionEntry.pendingClaudeSessionId,
      getWindowStartMs: () => sessionEntry.lastDispatchedAt ?? sessionEntry.createdAt,
      getExcludedSessionIds: collectOtherClaudeSessionIds,
      isSessionOwnedElsewhere: (candidateId) => {
        const owner = findManagedPtyBySessionId('claude', [candidateId]);
        return Boolean(owner && owner[0] !== ptyKey);
      },
      onSessionDrifted: (realSessionId) => {
        const previousId =
          sessionEntry.providerSessionId ?? sessionEntry.sessionId ?? sessionEntry.pendingClaudeSessionId ?? '-';
        sessionEntry.pendingClaudeSessionId = null;
        console.log(
          `[INFO] PTY rebound drifted Claude session ptyKey=${ptyKey} from=${previousId} to=${realSessionId}`,
        );
        bindProviderSession(sessionEntry, realSessionId, { allowRebind: true });
      },
    });
    sessionEntry.checkClaudeSessionDrift = driftTracker.checkNow;
    cleanupTrackers.push(driftTracker.stop);
  }
  if ((provider === 'opencode' || provider === 'gemini' || provider === 'codex') && !resumeSessionId) {
    const targetProvider = provider;
    const collectOtherProviderSessionIds = (): Set<string> => {
      const excluded = new Set<string>();
      for (const [otherKey, other] of ptySessionsMap.entries()) {
        if (otherKey === ptyKey || other.provider !== targetProvider) continue;
        for (const candidate of [other.providerSessionId, other.sessionId]) {
          const clean = candidate?.trim();
          if (clean) excluded.add(clean);
        }
      }
      return excluded;
    };
    if (targetProvider === 'codex') {
      sessionEntry.codexLaunchDirectory = normalizePathForAgentLookup(resolvedProjectPath);
      // A peer can exit before the first poll and leave its rollout behind. Require a
      // title on both launches even after that peer is no longer in the pool.
      for (const other of ptySessionsMap.values()) {
        if (other.provider !== 'codex' || other.exited || other.providerSessionId) continue;
        if (other.codexLaunchDirectory !== sessionEntry.codexLaunchDirectory) continue;
        other.requiresCodexTitle = true;
        sessionEntry.requiresCodexTitle = true;
      }
      if (sessionEntry.agentId) {
        const nodeId = dependencies.getLocalNodeId?.() || resolveLocalSelfPeerIdForPty();
        sessionEntry.canBindFreshCodexId = (id) => {
          const prefix = sessionEntry.sessionIdPrefix;
          if (!prefix && sessionEntry.requiresCodexTitle) return false;
          const key = id.toLowerCase();
          if (prefix && !key.startsWith(prefix)) return false;
          for (const other of ptySessionsMap.values()) {
            if (other === sessionEntry || other.provider !== 'codex') continue;
            if (other.providerSessionId?.toLowerCase() === key || other.sessionId?.toLowerCase() === key) return false;
            if (!other.providerSessionId && other.sessionIdPrefix && key.startsWith(other.sessionIdPrefix)) return false;
          }
          try {
            return !workbenchAgentsDb.isKnownCodexSession(id, nodeId);
          } catch {
            // Keep polling if ownership cannot be verified yet.
            return false;
          }
        };
      }
    }
    const trackerOptions = {
      acceptFreshCodexSession: sessionEntry.canBindFreshCodexId,
      getExcludedSessionIds: collectOtherProviderSessionIds,
      isAlreadyBound: () => Boolean(sessionEntry.providerSessionId),
      pollIntervalMs: dependencies.sessionDiscoveryPollIntervalMs,
      homeDir: dependencies.sessionDiscoveryHomeDir,
      env: dependencies.sessionDiscoveryEnv,
    };
    const startTracker =
      targetProvider === 'opencode'
        ? startOpenCodeSessionTracker
        : targetProvider === 'gemini'
          ? startGeminiSessionTracker
          : startCodexSessionTracker;
    cleanupTrackers.push(
      startTracker(
        resolvedProjectPath,
        sessionEntry.createdAt,
        (discoveredSessionId) => {
          bindProviderSession(sessionEntry, discoveredSessionId);
        },
        trackerOptions,
      ),
    );
  }
  if (cleanupTrackers.length > 0) {
    sessionEntry.cleanupTracker = () => {
      for (const stopTracker of cleanupTrackers) {
        try {
          stopTracker();
        } catch {
          // Best-effort tracker cleanup.
        }
      }
    };
  }
  ptySessionsMap.set(ptyKey, sessionEntry);
  if (provider === 'pi' && pendingPiSessionId && !resumeSessionId) {
    bindProviderSession(sessionEntry, pendingPiSessionId);
  }
  ensureHotPtySweeperStarted();

  const readAgySummary = dependencies.readAgyConversationSummary ?? readAgyConversationSummary;
  const readClaudeBusy = dependencies.readClaudeSessionBusy;

  shellProcess.onData((chunk) => {
    const session = ptySessionsMap.get(ptyKey);
    if (!session || session.pty !== shellProcess) {
      return;
    }

    session.lastOutputAt = Date.now();

    session.buffer.push(chunk);
    session.bufferBytes += chunk.length;
    while (
      session.buffer.length > MAX_REPLAY_CHUNKS
      || (session.buffer.length > 1 && session.bufferBytes > MAX_REPLAY_BYTES)
    ) {
      const removed = session.buffer.shift();
      if (removed) session.bufferBytes -= removed.length;
    }

    if (session.provider === 'codex') {
      session.activityBuffer = `${session.activityBuffer}${chunk}`;
      const frames =
        /\x1b\](?:[02];([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-(?:[0-9a-f]{12}|[0-9a-f]{1,11}(?:\.{3}|…)))|7501;(?:[^\x07\x1b]*[:;])?state=(working|idle|blocked|done|clear|error)(?:[:;][^\x07\x1b]*)?)(?:\x07|\x1b\\)/gi;
      let parsedThrough = 0;
      for (const match of session.activityBuffer.matchAll(frames)) {
        if (match[1]) {
          const prefix = match[1].replace(/[.…]+$/u, '');
          // A title (even a full UUID) or its global index may refer to an archived
          // thread. Only let the fresh rollout tracker commit the first agent binding.
          session.sessionIdPrefix = session.canBindFreshCodexId ? prefix.toLowerCase() : prefix;
          if (!session.canBindFreshCodexId) {
            const nativeId = prefix.length === 36 ? prefix : dependencies.resolveCodexSessionIdPrefix?.(prefix);
            if (nativeId) bindProviderSession(session, nativeId);
            else if (!session.agentId && session.providerSessionId && !session.providerSessionId.startsWith(prefix)) {
              session.providerSessionId = null;
              session.sessionId = null;
              session.busyStartedAt = null;
            }
          }
        } else if (match[2]) {
          const oscState = match[2].toLowerCase() as 'working' | 'idle' | 'blocked' | 'done' | 'clear' | 'error';
          const wasBusy = session.busyStartedAt !== null;
          const nextBusy = oscState === 'working';
          session.busyStartedAt = nextBusy ? (session.busyStartedAt ?? Date.now()) : null;
          if (nextBusy) {
            session.lastCodexTurnSettledAt = null;
            session.lastCodexTurnOutcome = null;
          } else if (wasBusy) {
            const turnOutcome: 'completed' | 'error' = oscState === 'error' ? 'error' : 'completed';
            if (!session.pendingInjection) {
              session.lastCodexTurnSettledAt = Math.max(Date.now(), session.lastDispatchedAt ?? 0);
              session.lastCodexTurnOutcome = turnOutcome;
              session.activeChannelId = null;
            }
            emitManagedPtyLifecycle({
              type: 'turn_idle',
              ptyKey,
              taskId: session.taskId,
              provider: session.provider,
              sessionId: session.providerSessionId ?? session.sessionId,
              cwd: session.projectPath,
              recentOutput: extractRecentOutput(session.buffer),
              lastDispatchedAt: session.lastDispatchedAt,
              turnOutcome,
            });
            evictHotPtys({ readAgySummary, readClaudeSessionBusy: readClaudeBusy });
          }
        }
        parsedThrough = match.index! + match[0].length;
      }
      session.activityBuffer = session.activityBuffer.slice(parsedThrough).slice(-1024);
    }

    if (session.provider === 'claude') {
      const wasBusy = session.busyStartedAt !== null;
      const isNowBusy = isManagedPtyBusy(session, { readClaudeSessionBusy: readClaudeBusy });
      if (wasBusy && !isNowBusy) {
        evictHotPtys({ readAgySummary, readClaudeSessionBusy: readClaudeBusy });
      }
    } else if (session.provider === 'pi') {
      const wasBusy = session.busyStartedAt !== null;
      const isNowBusy = isManagedPtyBusy(session, { readPiSessionBusy: dependencies.readPiSessionBusy });
      if (wasBusy && !isNowBusy) {
        evictHotPtys({ readAgySummary, readClaudeSessionBusy: readClaudeBusy });
      }
    } else if (
      (session.provider === 'opencode' || session.provider === 'gemini')
      && detectHeuristicBusyFromOutput(session.provider, chunk)
    ) {
      session.busyStartedAt = session.busyStartedAt ?? Date.now();
    }

    if (!session.tuiStarted && (chunk.includes(DISPATCH_READY_BRACKETED_PASTE) || chunk.includes('\x1b[?1049h'))) {
      session.tuiStarted = true;
    }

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
    enqueueShellOutput(session, outputData);
  });

  shellProcess.onExit((exitCode) => {
    const session = ptySessionsMap.get(ptyKey);
    if (session && session.pty !== shellProcess) {
      return;
    }
    if (session) {
      session.exited = true;
      session.activeChannelId = null;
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
        }),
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
  return (
    !session.providerSessionId
    && !session.sessionId
    && !session.pendingClaudeSessionId
    && session.ws === null
  );
}

export function findReusableUnboundDispatchPty(
  taskId: string,
  provider: string,
  resolvedCwd: string,
  agentId?: string | null,
): [string, PtySessionEntry] | null {
  const targetCwdKey = normalizeDirectoryCompareKey(resolvedCwd);
  const targetProvider = normalizeComparableProvider(provider);
  const cleanAgentId = agentId?.trim() || null;

  if (cleanAgentId) {
    let bestEntry: [string, PtySessionEntry] | null = null;
    let bestScore = -1;
    for (const entry of ptySessionsMap.entries()) {
      const [, session] = entry;
      if (session.exited || session.hibernating || session.externalLockDetected) continue;
      if (normalizeComparableProvider(session.provider) !== targetProvider) continue;
      if (session.agentId?.trim() !== cleanAgentId) continue;
      if (normalizeDirectoryCompareKey(session.projectPath) !== targetCwdKey) continue;

      const sameTaskBonus = session.taskId === taskId ? 100 : 0;
      const unboundBonus = !session.providerSessionId && !session.sessionId ? 50 : 0;
      const tieBreaker = session.lastDispatchedAt ?? session.createdAt;
      const totalScore = (sameTaskBonus + unboundBonus) * 1e13 + tieBreaker;
      if (totalScore > bestScore) {
        bestScore = totalScore;
        bestEntry = entry;
      }
    }
    return bestEntry;
  }

  for (const entry of ptySessionsMap.entries()) {
    const [, session] = entry;
    if (session.agentId?.trim()) {
      continue;
    }
    if (
      !session.exited
      && !session.hibernating
      && session.taskId === taskId
      && normalizeComparableProvider(session.provider) === targetProvider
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

    session.busyStartedAt = null;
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
  if (session.taskId === PINNED_COORDINATOR_TASK_ID) return true;
  if (session.ws !== null && session.ws.readyState === WebSocket.OPEN) return true;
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

  session.hibernating = true;
  cleanupSessionResources(session);
  ptySessionsMap.delete(ptyKey);
  killPtyProcessTree(session.pty);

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
  const maxHotPtys =
    typeof options?.maxHotPtys === 'number' && Number.isFinite(options.maxHotPtys)
      ? Math.max(0, Math.floor(options.maxHotPtys))
      : resolveMaxHotPtys();
  const idleTtlMs =
    typeof options?.idleTtlMs === 'number' && Number.isFinite(options.idleTtlMs)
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

  for (const candidate of candidates) {
    if (now - candidate.lastActivityAt >= idleTtlMs) {
      evicted.push(
        hibernateHotPtyEntry(candidate.ptyKey, candidate.session, 'idle_ttl', candidate.lastActivityAt),
      );
    } else {
      stillHot.push(candidate);
    }
  }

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
  const intervalMs =
    typeof options?.intervalMs === 'number' && Number.isFinite(options.intervalMs) && options.intervalMs > 0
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
 * Immediately stops and removes all live managed PTYs associated with an archived or deleted agent
 * (matching either explicit `agentId` or any of the agent's bound `sessionId` values).
 */
export function stopManagedPtysForAgent(options: {
  agentId: string;
  sessionId?: string | null;
  provider?: string | null;
  closeReason?: string | null;
}): { stoppedCount: number; ptyKeys: string[] } {
  const targetAgentId = options.agentId.trim();
  const targetSessionId = normalizeSessionLookupId(options.sessionId);
  const targetProvider = options.provider?.trim().toLowerCase() || null;
  const closeReason = options.closeReason?.trim() || 'Agent stopped';
  const stoppedKeys: string[] = [];

  for (const [key, session] of [...ptySessionsMap.entries()]) {
    const matchesAgentId = Boolean(targetAgentId && session.agentId && session.agentId === targetAgentId);
    const sessionIds = [
      normalizeSessionLookupId(session.providerSessionId),
      normalizeSessionLookupId(session.sessionId),
      normalizeSessionLookupId(session.pendingClaudeSessionId),
    ];
    const matchesSession = Boolean(
      targetSessionId
      && (!targetProvider || session.provider.toLowerCase() === targetProvider)
      && sessionIds.some((id) => id !== null && id === targetSessionId),
    );
    if (!matchesAgentId && !matchesSession) continue;

    session.hibernating = true;
    session.busyStartedAt = null;
    cleanupSessionResources(session);
    ptySessionsMap.delete(key);
    const attachedWs = session.ws;
    session.ws = null;
    if (attachedWs && attachedWs.readyState === WebSocket.OPEN) {
      try {
        attachedWs.close(1000, closeReason);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      killPtyProcessTree(session.pty);
    } catch {
      // Best-effort process tree cleanup.
    }
    stoppedKeys.push(key);
  }

  if (ptySessionsMap.size === 0) {
    stopHotPtyPoolSweeper();
  }

  return { stoppedCount: stoppedKeys.length, ptyKeys: stoppedKeys };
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
      for (const candidateProvider of [...SUPPORTED_AGENT_PROVIDERS, 'cursor']) {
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
  const sessionId =
    matchedSession?.providerSessionId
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
      agentId: null,
      provider,
      sessionId,
      ptyKey: null,
      cwd: null,
      alive: false,
      attachedClients: 0,
      busy: externalRunning,
      activeChannelId: null,
      state: externalRunning ? 'external_locked' : agySummary ? 'exited' : 'unknown',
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
      && (matchedSession.lastDispatchedAt === null
        || !Number.isFinite(lastModifiedMs)
        || lastModifiedMs >= matchedSession.lastDispatchedAt - 1000)
    : null;
  const codexTurnCompleted =
    provider === 'codex'
    && matchedSession.lastCodexTurnOutcome !== undefined
    && matchedSession.lastCodexTurnOutcome !== null
      ? !busy && matchedSession.lastCodexTurnOutcome === 'completed'
      : null;

  const state: ManagedPtyStatusSnapshot['state'] = matchedSession.externalLockDetected
    ? 'external_locked'
    : busy
      ? 'running'
      : 'idle';

  return {
    taskId: matchedSession.taskId ?? options.taskId ?? null,
    agentId: matchedSession.agentId ?? null,
    provider,
    sessionId,
    ptyKey: matchedKey,
    cwd: matchedSession.projectPath,
    alive: true,
    attachedClients: matchedSession.ws && matchedSession.ws.readyState === WebSocket.OPEN ? 1 : 0,
    busy,
    activeChannelId: busy ? (matchedSession.activeChannelId ?? null) : null,
    state,
    turnCompleted: provider === 'agy' ? agyTurnCompleted : codexTurnCompleted,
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
    snapshots.push(
      getManagedPtySnapshot({
        taskId,
        provider: session.provider,
        sessionId: session.providerSessionId ?? session.sessionId,
        ptyKey,
        readAgySummary: options?.readAgySummary,
        readClaudeSessionBusy: options?.readClaudeSessionBusy,
      }),
    );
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
    snapshots.push(
      getManagedPtySnapshot({
        taskId: session.taskId,
        provider: session.provider,
        sessionId: session.providerSessionId ?? session.sessionId ?? session.pendingClaudeSessionId,
        ptyKey,
        readAgySummary: options?.readAgySummary,
        readClaudeSessionBusy: options?.readClaudeSessionBusy,
      }),
    );
  }
  return snapshots;
}

registerShellBusySessionReaders({
  listBusyClaudeShellSessions,
  listBusyCodexShellSessions,
});

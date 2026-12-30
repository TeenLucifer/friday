import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * Global fallback env switch for FRIDAY v3.7.1 Phase 2 headless background dispatch.
 * Enabled by default; explicitly set `FRIDAY_HEADLESS_DISPATCH=0` to revert to legacy PTY dispatch.
 */
export const FRIDAY_HEADLESS_DISPATCH_ENV = 'FRIDAY_HEADLESS_DISPATCH';

export const HEADLESS_PROVIDERS = ['claude', 'agy', 'codex'] as const;

/**
 * Contract G structural types (zero cross-branch compile dependency with `shared/headless-runtime-contract.ts`).
 * Keep field names and signatures 100% aligned with `PHASE2_HEADLESS_SPEC.md`.
 */
export type HeadlessProvider = (typeof HEADLESS_PROVIDERS)[number];
export type HeadlessTurnOutcome = 'completed' | 'error' | 'interrupted';

export type HeadlessDispatchRequest = {
  taskId: string;
  agentId?: string;
  channelId?: string | null;
  provider: HeadlessProvider;
  prompt: string;
  sessionId?: string;
  requireResume?: boolean;
  cwd: string;
  addDirs?: string[];
  bypassPermissions?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  env: NodeJS.ProcessEnv;
  onSessionBound?: (sessionId: string) => void;
  onTurnCompleted?: (info: {
    provider: HeadlessProvider;
    sessionId: string | null;
    agentId?: string;
    channelId?: string | null;
    outcome: HeadlessTurnOutcome;
    errorMessage?: string;
  }) => void;
};

export type HeadlessDispatchResult = {
  status: 'reused' | 'created' | 'busy';
  runnerKey: string;
  sessionId: string | null;
  provider: HeadlessProvider;
  cwd: string;
  dispatchedAt: number;
};

export type HeadlessInventoryItem = {
  runnerKey: string;
  pid: number | null;
  provider: HeadlessProvider;
  agentId: string | null;
  taskId: string | null;
  sessionId: string | null;
  cwd: string;
  busy: boolean;
  activeChannelId: string | null;
  idleMs: number;
  state: 'starting' | 'idle' | 'busy' | 'stopping' | 'exited';
  lastActivity: string | null;
};

export type HeadlessRuntimeBridgeStatus = {
  alive: boolean;
  busy: boolean;
  runnerKey: string;
  sessionId: string | null;
  activeChannelId: string | null;
  pid: number | null;
};

export type HeadlessReleaseForPtyTakeoverResult =
  | { ok: true; released: boolean; runnerKey?: string }
  | {
      ok: false;
      reason: 'busy';
      runnerKey: string;
      sessionId: string | null;
      activeChannelId: string | null;
    };

export type HeadlessRuntimeBridge = {
  dispatch(request: HeadlessDispatchRequest): Promise<HeadlessDispatchResult>;
  findStatus(query: {
    provider?: string;
    sessionId?: string | null;
    agentId?: string | null;
  }): HeadlessRuntimeBridgeStatus | null;
  interrupt(query: {
    provider?: string;
    sessionId?: string | null;
    agentId?: string | null;
  }): Promise<{ interrupted: boolean; runnerKey?: string }>;
  releaseForPtyTakeover(query: {
    provider?: string;
    sessionId?: string | null;
    agentId?: string | null;
    forceInterrupt?: boolean;
  }): Promise<HeadlessReleaseForPtyTakeoverResult>;
  listInventory(): HeadlessInventoryItem[];
  shutdownAll(): Promise<void>;
};

export type PendingHeadlessDispatchEntry = {
  id: string;
  generation: number;
  runnerKey: string;
  provider: HeadlessProvider;
  taskId: string;
  agentId: string | null;
  sessionId: string | null;
  cwd: string;
  activeChannelId: string | null;
  dispatchedAt: number;
  cancelled: boolean;
  onCancel?: () => void;
};

let registeredHeadlessBridge: HeadlessRuntimeBridge | null = null;
let nextPendingHeadlessGeneration = 0;
const pendingHeadlessDispatches = new Map<string, PendingHeadlessDispatchEntry>();
const headlessRunnerKeyAliases = new Map<string, string>();
const DISABLED_HEADLESS_DISPATCH_VALUES: ReadonlySet<string> = new Set(['0', 'false', 'no', 'off']);

function normalizeLookupString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function normalizeCwdKey(cwd: string | null | undefined): string | null {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const resolved = path.resolve(cwd.trim()).replace(/[\\/]+$/, '');
  return os.platform() === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Deterministic canonical runnerKey matching Track 1 `headless-pool.service.ts`
 * (`headless:<provider>:agent:<agentId>` | `headless:<provider>:session:<sessionId>` | `headless:<provider>:task:<taskId>:<cwdHash>`).
 */
export function buildCanonicalHeadlessRunnerKey(input: {
  provider: HeadlessProvider;
  agentId?: string | null;
  sessionId?: string | null;
  taskId: string;
  cwd: string;
}): string {
  const cleanAgentId = input.agentId?.trim() || null;
  if (cleanAgentId) {
    return `headless:${input.provider}:agent:${cleanAgentId}`;
  }
  const cleanSessionId = input.sessionId?.trim() || null;
  if (cleanSessionId) {
    return `headless:${input.provider}:session:${cleanSessionId}`;
  }
  const cwdHash = crypto
    .createHash('sha256')
    .update(path.resolve(input.cwd))
    .digest('hex')
    .slice(0, 12);
  return `headless:${input.provider}:task:${input.taskId}:${cwdHash}`;
}

export function registerHeadlessRunnerKeyAlias(reservedKey: string, actualKey: string): void {
  const from = reservedKey.trim();
  const to = actualKey.trim();
  if (!from || !to || from === to) return;
  headlessRunnerKeyAliases.set(from, to);
}

export function resolveHeadlessRunnerKeyAlias(key: string): string {
  const trimmed = key.trim();
  return headlessRunnerKeyAliases.get(trimmed) ?? trimmed;
}

export function clearHeadlessRunnerKeyAlias(reservedKey: string): void {
  headlessRunnerKeyAliases.delete(reservedKey.trim());
}

/** Returns true when `provider` supports FRIDAY v3.7.1 native headless execution (`claude` | `agy` | `codex`). */
export function isHeadlessProvider(provider: string | null | undefined): provider is HeadlessProvider {
  if (typeof provider !== 'string') return false;
  const normalized = provider.trim().toLowerCase();
  return normalized === 'claude' || normalized === 'agy' || normalized === 'codex';
}

/**
 * Returns true unless the global fallback switch `FRIDAY_HEADLESS_DISPATCH` is explicitly disabled
 * (`0` / `false` / `no` / `off`, aligned with `shared/headless-runtime-contract.ts`).
 */
export function isHeadlessDispatchEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[FRIDAY_HEADLESS_DISPATCH_ENV]?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_HEADLESS_DISPATCH_VALUES.has(raw);
}

/**
 * Registers the active headless runtime bridge (`headlessPool`) for background dispatch,
 * interactive `/shell` takeover, runtime health reporting, and graceful shutdown.
 * Returns an unregister callback for clean server shutdown and test teardown.
 */
export function registerHeadlessRuntimeBridge(bridge: HeadlessRuntimeBridge | null): () => void {
  registeredHeadlessBridge = bridge;
  if (!bridge) {
    clearAllPendingHeadlessDispatches();
  }
  return () => {
    if (registeredHeadlessBridge === bridge) {
      registeredHeadlessBridge = null;
      clearAllPendingHeadlessDispatches();
    }
  };
}

/** Returns the currently registered headless runtime bridge, or `null` when unwired. */
export function getHeadlessRuntimeBridge(): HeadlessRuntimeBridge | null {
  return registeredHeadlessBridge;
}

/**
 * Synchronously reserves an in-flight headless dispatch slot before the async `bridge.dispatch()`
 * finishes spawning/handshaking, preventing concurrent double-dispatch races and blocking
 * premature `/shell` PTY takeovers until interrupted or settled.
 */
export function reservePendingHeadlessDispatch(input: {
  runnerKey?: string | null;
  provider: HeadlessProvider;
  taskId: string;
  agentId?: string | null;
  sessionId?: string | null;
  cwd: string;
  activeChannelId?: string | null;
  dispatchedAt?: number;
  onCancel?: () => void;
}): PendingHeadlessDispatchEntry {
  const id = crypto.randomUUID();
  const generation = ++nextPendingHeadlessGeneration;
  const dispatchedAt = input.dispatchedAt ?? Date.now();
  const cleanAgentId = input.agentId?.trim() || null;
  const cleanSessionId = input.sessionId?.trim() || null;
  const runnerKey =
    input.runnerKey?.trim()
    || buildCanonicalHeadlessRunnerKey({
      provider: input.provider,
      agentId: cleanAgentId,
      sessionId: cleanSessionId,
      taskId: input.taskId,
      cwd: input.cwd,
    });
  const entry: PendingHeadlessDispatchEntry = {
    id,
    generation,
    runnerKey,
    provider: input.provider,
    taskId: input.taskId,
    agentId: cleanAgentId,
    sessionId: cleanSessionId,
    cwd: input.cwd,
    activeChannelId: input.activeChannelId?.trim() || null,
    dispatchedAt,
    cancelled: false,
    onCancel: input.onCancel,
  };
  pendingHeadlessDispatches.set(id, entry);
  return entry;
}

/** Returns true while an in-flight headless dispatch reservation is still active and has not been invalidated. */
export function isPendingHeadlessDispatchValid(entry: PendingHeadlessDispatchEntry): boolean {
  if (entry.cancelled) return false;
  const current = pendingHeadlessDispatches.get(entry.id);
  return Boolean(current && current.generation === entry.generation && !current.cancelled);
}

export function releasePendingHeadlessDispatch(id: string): void {
  pendingHeadlessDispatches.delete(id);
}

export function matchesPendingHeadlessQuery(
  entry: PendingHeadlessDispatchEntry,
  query: {
    runnerKey?: string | null;
    provider?: string | null;
    sessionId?: string | null;
    agentId?: string | null;
    taskId?: string | null;
    cwd?: string | null;
  },
): boolean {
  if (entry.cancelled) return false;
  const targetKey = query.runnerKey?.trim();
  if (targetKey && entry.runnerKey === targetKey) {
    return true;
  }

  const targetProvider = normalizeLookupString(query.provider);
  if (targetProvider && entry.provider !== targetProvider) {
    return false;
  }

  const targetAgent = query.agentId?.trim() || null;
  if (targetAgent && entry.agentId && entry.agentId === targetAgent) {
    return true;
  }

  const targetSession = normalizeLookupString(query.sessionId);
  const entrySession = normalizeLookupString(entry.sessionId);
  if (targetSession && entrySession && entrySession === targetSession) {
    return true;
  }

  const targetTask = query.taskId?.trim() || null;
  const targetCwd = normalizeCwdKey(query.cwd);
  const entryCwd = normalizeCwdKey(entry.cwd);
  if (!targetAgent && !entry.agentId && !targetSession && targetTask && entry.taskId === targetTask) {
    if (!targetCwd || !entryCwd || targetCwd === entryCwd) {
      return true;
    }
  }

  return false;
}

export function findPendingHeadlessDispatch(query: {
  runnerKey?: string | null;
  provider?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  taskId?: string | null;
  cwd?: string | null;
}): PendingHeadlessDispatchEntry | null {
  for (const entry of pendingHeadlessDispatches.values()) {
    if (matchesPendingHeadlessQuery(entry, query)) {
      return entry;
    }
  }
  return null;
}

export function listPendingHeadlessDispatches(): PendingHeadlessDispatchEntry[] {
  const result: PendingHeadlessDispatchEntry[] = [];
  for (const entry of pendingHeadlessDispatches.values()) {
    if (!entry.cancelled) {
      result.push(entry);
    }
  }
  return result;
}

export function cancelPendingHeadlessDispatches(query: {
  runnerKey?: string | null;
  provider?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  taskId?: string | null;
  cwd?: string | null;
}): string[] {
  const cancelledKeys: string[] = [];
  for (const [id, entry] of [...pendingHeadlessDispatches.entries()]) {
    if (!matchesPendingHeadlessQuery(entry, query)) continue;
    entry.cancelled = true;
    pendingHeadlessDispatches.delete(id);
    cancelledKeys.push(entry.runnerKey);
    try {
      entry.onCancel?.();
    } catch {
      // Best-effort cancellation callback.
    }
  }
  return cancelledKeys;
}

export function clearAllPendingHeadlessDispatches(): number {
  let count = 0;
  headlessRunnerKeyAliases.clear();
  for (const [id, entry] of [...pendingHeadlessDispatches.entries()]) {
    entry.cancelled = true;
    pendingHeadlessDispatches.delete(id);
    count += 1;
    try {
      entry.onCancel?.();
    } catch {
      // Best-effort cancellation callback.
    }
  }
  return count;
}

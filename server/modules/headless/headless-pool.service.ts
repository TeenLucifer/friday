import crypto from 'node:crypto';
import path from 'node:path';

import {
  DEFAULT_HEADLESS_IDLE_TTL_MS,
  DEFAULT_HEADLESS_INTERRUPT_TIMEOUT_MS,
  DEFAULT_HEADLESS_TAKEOVER_TIMEOUT_MS,
  FRIDAY_HEADLESS_IDLE_TTL_MS_ENV,
  isHeadlessProvider,
  resolveHeadlessIdleTtlMs,
  type HeadlessDispatchRequest,
  type HeadlessDispatchResult,
  type HeadlessInterruptResult,
  type HeadlessInventoryItem,
  type HeadlessProvider,
  type HeadlessRunnerQuery,
  type HeadlessRunnerState,
  type HeadlessStatusSnapshot,
  type HeadlessTakeoverQuery,
  type HeadlessTakeoverResult,
  type HeadlessTurnCompletedInfo,
} from '@shared/headless-runtime-contract.js';
import { redactMcpActorTokens } from '@/modules/auth/index.js';
import { sanitizeAddDirs, validateSafeSessionId } from '@/modules/providers/index.js';

import type {
  HeadlessPoolService,
  HeadlessProviderRunner,
  HeadlessRunnerFactory,
  HeadlessRunnerLaunchConfig,
} from './headless.types.js';
import {
  createStreamJsonRunnerFactory,
  type StreamJsonRunnerOptions,
} from './stream-json.runner.js';

/** Environment keys that determine CLI identity, account isolation, or upstream routing. */
const FINGERPRINT_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'ANTIGRAVITY_CLI_DIR',
  'FRIDAY_SERVER_URL',
  'FRIDAY_ACTOR_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
] as const;

export type HeadlessPoolServiceOptions = {
  /**
   * Explicit idle TTL (ms) override. When omitted, resolves `FRIDAY_HEADLESS_IDLE_TTL_MS`
   * from request env -> `options.env` -> `process.env`, falling back to `DEFAULT_HEADLESS_IDLE_TTL_MS` (3 min).
   */
  idleTtlMs?: number;
  /** Environment object used to read `FRIDAY_HEADLESS_IDLE_TTL_MS` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Injectable clock for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
  /** Maximum wait (ms) for idle/forced runner shutdown during `releaseForPtyTakeover` (defaults to 2500ms). */
  takeoverTimeoutMs?: number;
  /** Maximum wait (ms) for turn cancellation during `interrupt` (defaults to 2500ms). */
  interruptTimeoutMs?: number;
  /** Optional custom runner factories overriding defaults for specific providers. */
  runnerFactories?: Partial<Record<HeadlessProvider, HeadlessRunnerFactory>>;
  /** Optional options passed to the built-in `StreamJsonRunner` factory (`claude` & `agy`). */
  streamJsonOptions?: StreamJsonRunnerOptions;
};

type PoolEntry = {
  runnerKey: string;
  provider: HeadlessProvider;
  agentId: string | null;
  taskId: string;
  cwd: string;
  configFingerprint: string;
  runner: HeadlessProviderRunner | null;
  state: HeadlessRunnerState;
  busy: boolean;
  sessionId: string | null;
  activeChannelId: string | null;
  lastActivity: string | null;
  lastActivityAt: number;
  idleSinceAt: number | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastIdleTtlOverrideMs: number | null;
  startPromise: Promise<void> | null;
  stopPromise: Promise<void> | null;
  abortBeforeReady: boolean;
  pendingTurnCompletedCallback: ((info: HeadlessTurnCompletedInfo) => void) | null;
  pendingSessionBoundCallback: ((sessionId: string) => void) | null;
  lastAnnouncedSessionId: string | null;
  turnSeq: number;
  turnCallbacksInvokedForCurrentTurn: boolean;
};

function computeConfigFingerprint(request: HeadlessDispatchRequest, resolvedCwd: string): string {
  const hash = crypto.createHash('sha256');
  const envPayload: Record<string, string> = {};
  for (const key of FINGERPRINT_ENV_KEYS) {
    const val = request.env[key];
    if (typeof val === 'string' && val.length > 0) {
      envPayload[key] = val;
    }
  }
  hash.update(
    JSON.stringify({
      provider: request.provider,
      cwd: resolvedCwd,
      addDirs: sanitizeAddDirs(request.addDirs),
      bypassPermissions: Boolean(request.bypassPermissions),
      model: request.model?.trim() || null,
      reasoningEffort: request.reasoningEffort?.trim().toLowerCase() || null,
      serviceTier: request.serviceTier?.trim().toLowerCase() || null,
      env: envPayload,
    }),
  );
  return hash.digest('hex');
}

function buildCanonicalRunnerKey(input: {
  provider: HeadlessProvider;
  agentId: string | null;
  sessionId: string | null;
  taskId: string;
  resolvedCwd: string;
}): string {
  if (input.agentId) {
    return `headless:${input.provider}:agent:${input.agentId}`;
  }
  if (input.sessionId) {
    return `headless:${input.provider}:session:${input.sessionId}`;
  }
  const cwdHash = crypto
    .createHash('sha256')
    .update(input.resolvedCwd)
    .digest('hex')
    .slice(0, 12);
  return `headless:${input.provider}:task:${input.taskId}:${cwdHash}`;
}

function normalizeProviderFilter(provider: string | undefined): string {
  return typeof provider === 'string' ? provider.trim().toLowerCase() : '';
}

function normalizeSessionLookup(sessionId: string | null | undefined): string {
  return typeof sessionId === 'string' ? sessionId.trim().toLowerCase() : '';
}

function normalizeAgentLookup(agentId: string | null | undefined): string {
  return typeof agentId === 'string' ? agentId.trim() : '';
}

/**
 * Creates the on-demand Headless Runner Pool implementing Contract G (`HeadlessRuntimeBridge`)
 * with pluggable provider factories (`claude`/`agy` built-in via `StreamJsonRunner`, plus
 * `registerRunnerFactory('codex', ...)` for `codex app-server`).
 *
 * Lifecycle guarantees:
 * - On-demand spawn: zero background runners exist until the first `dispatch()`.
 * - Automatic idle reclamation: after a turn finishes, arms `DEFAULT_HEADLESS_IDLE_TTL_MS`
 *   (3 min, overrideable via `FRIDAY_HEADLESS_IDLE_TTL_MS`; `0` exits immediately on turn completion).
 * - Never evicts a `busy` or `starting` runner on idle TTL.
 * - Safe interactive PTY takeover: `releaseForPtyTakeover({ forceInterrupt: false })` stops idle
 *   runners cleanly and returns `{ ok: false, reason: 'busy', ... }` for busy ones; `forceInterrupt: true`
 *   interrupts and kills the runner so file/conversation locks are released before PTY `--resume`.
 * - Never touches chat DB or fabricates fallback replies.
 */
export function createHeadlessPoolService(
  options: HeadlessPoolServiceOptions = {},
): HeadlessPoolService {
  const now = options.now ?? (() => Date.now());
  const takeoverTimeoutMs = Math.max(
    100,
    options.takeoverTimeoutMs ?? DEFAULT_HEADLESS_TAKEOVER_TIMEOUT_MS,
  );
  const interruptTimeoutMs = Math.max(
    100,
    options.interruptTimeoutMs ?? DEFAULT_HEADLESS_INTERRUPT_TIMEOUT_MS,
  );

  const builtInStreamJsonFactory = createStreamJsonRunnerFactory(options.streamJsonOptions);
  const factories = new Map<HeadlessProvider, HeadlessRunnerFactory>([
    ['claude', builtInStreamJsonFactory],
    ['agy', builtInStreamJsonFactory],
  ]);
  if (options.runnerFactories) {
    for (const [provider, factory] of Object.entries(options.runnerFactories) as Array<
      [HeadlessProvider, HeadlessRunnerFactory | undefined]
    >) {
      if (factory) {
        factories.set(provider, factory);
      }
    }
  }

  const entries = new Map<string, PoolEntry>();

  function resolveEffectiveIdleTtlMs(entry: PoolEntry): number {
    if (typeof options.idleTtlMs === 'number' && Number.isFinite(options.idleTtlMs) && options.idleTtlMs >= 0) {
      return Math.floor(options.idleTtlMs);
    }
    if (entry.lastIdleTtlOverrideMs !== null) {
      return entry.lastIdleTtlOverrideMs;
    }
    const baseEnv = options.env ?? process.env;
    return resolveHeadlessIdleTtlMs(baseEnv, DEFAULT_HEADLESS_IDLE_TTL_MS);
  }

  function extractRequestIdleTtlOverride(env: Record<string, string | undefined>): number | null {
    const raw = env[FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]?.trim();
    if (!raw) return null;
    return resolveHeadlessIdleTtlMs(env, DEFAULT_HEADLESS_IDLE_TTL_MS);
  }

  function clearIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function syncEntryFromRunner(entry: PoolEntry): void {
    const runner = entry.runner;
    if (!runner) return;
    if (runner.sessionId) {
      entry.sessionId = runner.sessionId;
    }
    if (runner.lastActivity) {
      entry.lastActivity = runner.lastActivity;
    }
    if (runner.lastActivityAt > entry.lastActivityAt) {
      entry.lastActivityAt = runner.lastActivityAt;
    }
    if (runner.state === 'exited') {
      entry.state = 'exited';
      entry.busy = false;
      entry.activeChannelId = null;
    } else if (entry.state !== 'stopping') {
      entry.state = runner.state;
      entry.busy = runner.busy || runner.state === 'starting' || runner.state === 'busy';
      if (runner.busy) {
        entry.activeChannelId = runner.activeChannelId ?? entry.activeChannelId;
      } else if (runner.state === 'idle') {
        entry.activeChannelId = null;
      }
    }
  }

  function isEntryBusy(entry: PoolEntry): boolean {
    syncEntryFromRunner(entry);
    return (
      entry.state === 'starting'
      || entry.state === 'busy'
      || entry.busy
      || Boolean(entry.runner?.busy)
    );
  }

  function removeEntryIfCurrent(entry: PoolEntry): void {
    clearIdleTimer(entry);
    if (entries.get(entry.runnerKey) === entry) {
      entries.delete(entry.runnerKey);
    }
  }

  function scheduleIdleReclamation(entry: PoolEntry): void {
    clearIdleTimer(entry);
    if (entry.state !== 'idle' || isEntryBusy(entry)) {
      return;
    }
    if (entries.get(entry.runnerKey) !== entry) {
      return;
    }

    const ttlMs = resolveEffectiveIdleTtlMs(entry);
    if (ttlMs === 0) {
      // Immediate teardown on turn completion (FRIDAY_HEADLESS_IDLE_TTL_MS=0).
      void stopEntry(entry, { force: false, timeoutMs: takeoverTimeoutMs });
      return;
    }

    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entries.get(entry.runnerKey) !== entry) return;
      if (entry.state !== 'idle' || isEntryBusy(entry)) return;
      void stopEntry(entry, { force: false, timeoutMs: takeoverTimeoutMs });
    }, ttlMs);
    entry.idleTimer.unref?.();
  }

  function buildRunnerStopOptions(stopOptions: { force: boolean; timeoutMs: number }) {
    const budget = Math.max(100, stopOptions.timeoutMs);
    const interruptBudget = Math.max(100, Math.min(Math.floor(budget * 0.35), 800));
    const gracefulBudget = Math.max(100, Math.min(Math.floor(budget * 0.3), 600));
    const killBudget = Math.max(100, budget - gracefulBudget);
    return {
      force: stopOptions.force,
      forceInterrupt: stopOptions.force,
      timeoutMs: budget,
      interruptTimeoutMs: interruptBudget,
      gracefulTimeoutMs: gracefulBudget,
      killTimeoutMs: killBudget,
    };
  }

  async function stopEntry(
    entry: PoolEntry,
    stopOptions: { force: boolean; timeoutMs: number },
  ): Promise<void> {
    clearIdleTimer(entry);

    if (entry.state === 'exited') {
      removeEntryIfCurrent(entry);
      return;
    }

    const runnerStopOpts = buildRunnerStopOptions(stopOptions);
    if (entry.stopPromise) {
      if (stopOptions.force && entry.runner) {
        await entry.runner.stop(runnerStopOpts);
      }
      return entry.stopPromise;
    }

    entry.abortBeforeReady = true;
    entry.state = 'stopping';
    entry.lastActivityAt = now();
    entry.lastActivity = stopOptions.force ? 'stopping:force' : 'stopping:graceful';

    entry.stopPromise = (async () => {
      try {
        if (entry.startPromise) {
          try {
            await entry.startPromise;
          } catch {
            // Startup failure already handled.
          }
        }
        if (entry.runner) {
          await entry.runner.stop(runnerStopOpts);
        }
      } finally {
        entry.state = 'exited';
        entry.busy = false;
        entry.activeChannelId = null;
        entry.idleSinceAt = null;
        removeEntryIfCurrent(entry);
        entry.stopPromise = null;
      }
    })();

    return entry.stopPromise;
  }

  function findMatchingEntries(query: HeadlessRunnerQuery): PoolEntry[] {
    const targetProvider = normalizeProviderFilter(query.provider);
    const targetSessionId = normalizeSessionLookup(query.sessionId);
    const targetAgentId = normalizeAgentLookup(query.agentId);

    if (!targetSessionId && !targetAgentId) {
      return [];
    }

    const liveEntries: PoolEntry[] = [];
    for (const entry of entries.values()) {
      syncEntryFromRunner(entry);
      if (entry.state === 'exited') {
        removeEntryIfCurrent(entry);
        continue;
      }
      if (targetProvider && entry.provider !== targetProvider) continue;
      liveEntries.push(entry);
    }

    const matched: PoolEntry[] = [];
    const seen = new Set<PoolEntry>();

    // Pass 1: exact sessionId match (highest specificity).
    if (targetSessionId) {
      for (const entry of liveEntries) {
        if (normalizeSessionLookup(entry.sessionId) === targetSessionId) {
          seen.add(entry);
          matched.push(entry);
        }
      }
    }

    // Pass 2: exact agentId match (either no sessionId filter, or sessionId matches / not bound yet).
    if (targetAgentId) {
      for (const entry of liveEntries) {
        if (seen.has(entry)) continue;
        if (entry.agentId !== targetAgentId) continue;
        const entrySession = normalizeSessionLookup(entry.sessionId);
        if (!targetSessionId || !entrySession || entrySession === targetSessionId) {
          seen.add(entry);
          matched.push(entry);
        }
      }
    }

    return matched;
  }

  function findExistingEntryForDispatch(input: {
    provider: HeadlessProvider;
    agentId: string | null;
    sessionId: string | null;
    runnerKey: string;
  }): PoolEntry | null {
    // 1. Named agents have at most one live headless runner across providers (prevents dual-provider overlaps).
    if (input.agentId) {
      for (const entry of entries.values()) {
        syncEntryFromRunner(entry);
        if (entry.state === 'exited') {
          removeEntryIfCurrent(entry);
          continue;
        }
        if (entry.agentId === input.agentId) {
          return entry;
        }
      }
    }

    // 2. Session-scoped lookup within same provider.
    if (input.sessionId) {
      const targetSession = normalizeSessionLookup(input.sessionId);
      for (const entry of entries.values()) {
        syncEntryFromRunner(entry);
        if (entry.state === 'exited') {
          removeEntryIfCurrent(entry);
          continue;
        }
        if (entry.provider === input.provider && normalizeSessionLookup(entry.sessionId) === targetSession) {
          return entry;
        }
      }
    }

    // 3. Direct runnerKey lookup (covers anonymous tasks).
    const direct = entries.get(input.runnerKey);
    if (direct) {
      syncEntryFromRunner(direct);
      if (direct.state === 'exited') {
        removeEntryIfCurrent(direct);
        return null;
      }
      return direct;
    }

    return null;
  }

  function canReuseIdleEntry(
    entry: PoolEntry,
    request: HeadlessDispatchRequest,
    configFingerprint: string,
    safeSessionId: string | null,
  ): boolean {
    if (entry.state !== 'idle' || isEntryBusy(entry) || !entry.runner) {
      return false;
    }
    if (entry.provider !== request.provider) {
      return false;
    }
    if (entry.configFingerprint !== configFingerprint) {
      return false;
    }
    if (safeSessionId) {
      const currentSession = normalizeSessionLookup(entry.sessionId);
      if (!currentSession || currentSession !== normalizeSessionLookup(safeSessionId)) {
        return false;
      }
    }
    return true;
  }

  function handleEntrySessionBound(entry: PoolEntry, sessionId: string): void {
    const valid = validateSafeSessionId(sessionId);
    if (!valid) return;
    const changed = entry.sessionId !== valid;
    entry.sessionId = valid;
    entry.lastActivityAt = now();
    if (!changed && entry.lastAnnouncedSessionId === valid) {
      return;
    }
    entry.lastAnnouncedSessionId = valid;
    const cb = entry.pendingSessionBoundCallback;
    if (cb) {
      try {
        cb(valid);
      } catch {
        // Isolate observer errors.
      }
    }
  }

  function handleEntryTurnCompleted(
    entry: PoolEntry,
    info: HeadlessTurnCompletedInfo,
    expectedTurnSeq?: number,
  ): void {
    if (expectedTurnSeq !== undefined && expectedTurnSeq !== entry.turnSeq) {
      return;
    }
    if (entry.turnCallbacksInvokedForCurrentTurn) {
      return;
    }
    entry.turnCallbacksInvokedForCurrentTurn = true;
    if (info.sessionId) {
      entry.sessionId = info.sessionId;
    }
    entry.busy = false;
    entry.activeChannelId = null;
    entry.lastActivityAt = now();
    entry.lastActivity = `result:${info.outcome}`;
    if (entry.state !== 'stopping' && entry.state !== 'exited') {
      entry.state = 'idle';
      entry.idleSinceAt = now();
    }

    const cb = entry.pendingTurnCompletedCallback;
    entry.pendingTurnCompletedCallback = null;
    entry.pendingSessionBoundCallback = null;

    if (cb) {
      try {
        cb({
          ...info,
          sessionId: info.sessionId ?? entry.sessionId,
          ...(entry.agentId ? { agentId: entry.agentId } : {}),
        });
      } catch {
        // Isolate observer errors from pool idle reclamation.
      }
    }

    // Re-check state AFTER callback in case `onTurnCompleted` chained a new `dispatch()` or takeover.
    if (entry.state === 'idle' && !isEntryBusy(entry) && entries.get(entry.runnerKey) === entry) {
      scheduleIdleReclamation(entry);
    }
  }

  function handleEntryExit(entry: PoolEntry): void {
    clearIdleTimer(entry);
    entry.state = 'exited';
    entry.busy = false;
    entry.activeChannelId = null;
    entry.idleSinceAt = null;
    removeEntryIfCurrent(entry);
  }

  return {
    registerRunnerFactory(provider: HeadlessProvider, factory: HeadlessRunnerFactory): void {
      if (!isHeadlessProvider(provider)) {
        throw new Error(`Unsupported headless provider "${String(provider)}".`);
      }
      factories.set(provider, factory);
    },

    unregisterRunnerFactory(provider: HeadlessProvider): void {
      factories.delete(provider);
    },

    hasRunnerFactory(provider: HeadlessProvider): boolean {
      return factories.has(provider);
    },

    async dispatch(request: HeadlessDispatchRequest): Promise<HeadlessDispatchResult> {
      if (!isHeadlessProvider(request.provider)) {
        throw new Error(`Unsupported headless provider "${String(request.provider)}".`);
      }
      const factory = factories.get(request.provider);
      if (!factory) {
        throw new Error(
          `No headless runner factory registered for provider "${request.provider}".`,
        );
      }
      const cwdInput = request.cwd?.trim();
      if (!cwdInput) {
        throw new Error('Headless dispatch requires a non-empty cwd.');
      }
      if (typeof request.prompt !== 'string' || request.prompt.length === 0) {
        throw new Error('Headless dispatch requires a non-empty prompt.');
      }

      const rawSessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
      const safeSessionId = rawSessionId ? validateSafeSessionId(rawSessionId) : null;
      if (rawSessionId && !safeSessionId) {
        throw new Error(`Invalid sessionId supplied for headless ${request.provider} dispatch.`);
      }
      if (request.requireResume && !safeSessionId) {
        throw new Error(
          `Headless ${request.provider} dispatch requires a valid sessionId when requireResume=true.`,
        );
      }

      const resolvedCwd = path.resolve(cwdInput);
      const agentId = normalizeAgentLookup(request.agentId) || null;
      const configFingerprint = computeConfigFingerprint(request, resolvedCwd);
      const runnerKey = buildCanonicalRunnerKey({
        provider: request.provider,
        agentId,
        sessionId: safeSessionId,
        taskId: request.taskId,
        resolvedCwd,
      });

      const existing = findExistingEntryForDispatch({
        provider: request.provider,
        agentId,
        sessionId: safeSessionId,
        runnerKey,
      });

      if (existing) {
        if (existing.state === 'stopping' || isEntryBusy(existing)) {
          return {
            status: 'busy',
            runnerKey: existing.runnerKey,
            sessionId: existing.sessionId,
            provider: existing.provider,
            cwd: existing.cwd,
            dispatchedAt: now(),
          };
        }

        if (canReuseIdleEntry(existing, request, configFingerprint, safeSessionId)) {
          clearIdleTimer(existing);
          const dispatchedAt = now();
          existing.taskId = request.taskId;
          existing.state = 'busy';
          existing.busy = true;
          existing.idleSinceAt = null;
          existing.activeChannelId = request.channelId ?? null;
          existing.lastActivityAt = dispatchedAt;
          existing.lastActivity = 'turn_dispatched';
          existing.lastIdleTtlOverrideMs = extractRequestIdleTtlOverride(request.env);
          existing.pendingSessionBoundCallback = request.onSessionBound ?? null;
          existing.pendingTurnCompletedCallback = request.onTurnCompleted ?? null;
          existing.turnSeq += 1;
          existing.turnCallbacksInvokedForCurrentTurn = false;
          const reuseTurnSeq = existing.turnSeq;

          try {
            await existing.runner!.sendTurn({
              prompt: request.prompt,
              channelId: request.channelId ?? null,
              onSessionBound: (boundId) => handleEntrySessionBound(existing, boundId),
              onTurnCompleted: (info) => handleEntryTurnCompleted(existing, info, reuseTurnSeq),
            });
            syncEntryFromRunner(existing);
            return {
              status: 'reused',
              runnerKey: existing.runnerKey,
              sessionId: existing.sessionId,
              provider: existing.provider,
              cwd: existing.cwd,
              dispatchedAt,
            };
          } catch {
            // Idle process died between idle wait and stdin write; clear callbacks and cold-respawn below.
            const previousSessionId = existing.sessionId;
            existing.pendingTurnCompletedCallback = null;
            existing.pendingSessionBoundCallback = null;
            await stopEntry(existing, { force: true, timeoutMs: takeoverTimeoutMs });
            if (previousSessionId && !safeSessionId) {
              request = { ...request, sessionId: previousSessionId };
            }
          }
        } else {
          // Incompatible idle runner (provider/session/model/cwd/account changed): stop before spawning fresh.
          await stopEntry(existing, { force: false, timeoutMs: takeoverTimeoutMs });
        }
      }

      const effectiveSessionId =
        (typeof request.sessionId === 'string' && validateSafeSessionId(request.sessionId))
        || safeSessionId
        || null;

      // Re-check canonical key in case another concurrent dispatch claimed it while awaiting stale teardown.
      const racedExisting = findExistingEntryForDispatch({
        provider: request.provider,
        agentId,
        sessionId: effectiveSessionId,
        runnerKey,
      });
      if (racedExisting) {
        return {
          status: 'busy',
          runnerKey: racedExisting.runnerKey,
          sessionId: racedExisting.sessionId,
          provider: racedExisting.provider,
          cwd: racedExisting.cwd,
          dispatchedAt: now(),
        };
      }

      const dispatchedAt = now();
      const entry: PoolEntry = {
        runnerKey,
        provider: request.provider,
        agentId,
        taskId: request.taskId,
        cwd: resolvedCwd,
        configFingerprint,
        runner: null,
        state: 'starting',
        busy: true,
        sessionId: effectiveSessionId,
        activeChannelId: request.channelId ?? null,
        lastActivity: 'starting',
        lastActivityAt: dispatchedAt,
        idleSinceAt: null,
        idleTimer: null,
        lastIdleTtlOverrideMs: extractRequestIdleTtlOverride(request.env),
        startPromise: null,
        stopPromise: null,
        abortBeforeReady: false,
        pendingSessionBoundCallback: request.onSessionBound ?? null,
        pendingTurnCompletedCallback: request.onTurnCompleted ?? null,
        lastAnnouncedSessionId: null,
        turnSeq: 1,
        turnCallbacksInvokedForCurrentTurn: false,
      };

      // Reserve slot synchronously BEFORE any await so concurrent dispatches observe `busy`.
      entries.set(runnerKey, entry);

      const launchConfig: HeadlessRunnerLaunchConfig = {
        runnerKey,
        provider: request.provider,
        taskId: request.taskId,
        agentId,
        cwd: resolvedCwd,
        sessionId: effectiveSessionId,
        requireResume: request.requireResume,
        addDirs: sanitizeAddDirs(request.addDirs),
        bypassPermissions: Boolean(request.bypassPermissions),
        model: request.model ?? null,
        reasoningEffort: request.reasoningEffort ?? null,
        serviceTier: request.serviceTier ?? null,
        env: { ...request.env },
        onSessionBound: (boundId) => handleEntrySessionBound(entry, boundId),
        onTurnCompleted: (info) => handleEntryTurnCompleted(entry, info),
        onExit: () => handleEntryExit(entry),
      };

      const startWork = (async () => {
        const runner = await factory(launchConfig);
        entry.runner = runner;
        if (entry.abortBeforeReady) {
          await runner.stop(buildRunnerStopOptions({ force: true, timeoutMs: takeoverTimeoutMs }));
          throw new Error(`Headless ${request.provider} runner "${runnerKey}" was cancelled during startup.`);
        }
      })();
      entry.startPromise = startWork;

      try {
        await startWork;
        entry.startPromise = null;

        await entry.runner!.sendTurn({
          prompt: request.prompt,
          channelId: request.channelId ?? null,
          onSessionBound: (boundId) => handleEntrySessionBound(entry, boundId),
          onTurnCompleted: (info) => handleEntryTurnCompleted(entry, info, entry.turnSeq),
        });
        syncEntryFromRunner(entry);

        return {
          status: 'created',
          runnerKey: entry.runnerKey,
          sessionId: entry.sessionId,
          provider: entry.provider,
          cwd: entry.cwd,
          dispatchedAt,
        };
      } catch (error) {
        entry.startPromise = null;
        entry.pendingTurnCompletedCallback = null;
        entry.pendingSessionBoundCallback = null;
        if (entry.runner) {
          try {
            await entry.runner.stop(buildRunnerStopOptions({ force: true, timeoutMs: takeoverTimeoutMs }));
          } catch {
            // Best-effort cleanup.
          }
        }
        entry.state = 'exited';
        entry.busy = false;
        entry.activeChannelId = null;
        removeEntryIfCurrent(entry);
        const rawMessage = error instanceof Error ? error.message : String(error);
        let message = redactMcpActorTokens(rawMessage);
        const actorToken = request.env.FRIDAY_ACTOR_TOKEN?.trim();
        if (actorToken && actorToken.length >= 6 && message.includes(actorToken)) {
          message = message.split(actorToken).join('[REDACTED]');
        }
        throw new Error(message);
      }
    },

    findStatus(query: HeadlessRunnerQuery): HeadlessStatusSnapshot | null {
      const matched = findMatchingEntries(query);
      if (matched.length === 0) return null;

      // Prefer a busy entry if multiple match.
      const chosen = matched.find((item) => isEntryBusy(item)) ?? matched[0]!;
      syncEntryFromRunner(chosen);

      return {
        alive: chosen.state !== 'exited',
        busy: isEntryBusy(chosen),
        runnerKey: chosen.runnerKey,
        sessionId: chosen.sessionId,
        activeChannelId: chosen.activeChannelId,
        pid: chosen.runner?.pid ?? null,
      };
    },

    async interrupt(query: HeadlessRunnerQuery): Promise<HeadlessInterruptResult> {
      const matched = findMatchingEntries(query);
      if (matched.length === 0) {
        return { interrupted: false };
      }

      const busyEntry = matched.find((item) => isEntryBusy(item));
      if (!busyEntry) {
        return { interrupted: false, runnerKey: matched[0]!.runnerKey };
      }

      clearIdleTimer(busyEntry);
      if (busyEntry.startPromise || !busyEntry.runner) {
        busyEntry.abortBeforeReady = true;
        await stopEntry(busyEntry, { force: true, timeoutMs: interruptTimeoutMs });
        return { interrupted: true, runnerKey: busyEntry.runnerKey };
      }

      const rawInterrupted = await busyEntry.runner.interrupt({ timeoutMs: interruptTimeoutMs });
      const interrupted =
        typeof rawInterrupted === 'boolean'
          ? rawInterrupted
          : Boolean(rawInterrupted?.interrupted);
      syncEntryFromRunner(busyEntry);
      if (busyEntry.state === 'idle' && !isEntryBusy(busyEntry)) {
        if (busyEntry.idleSinceAt === null) {
          busyEntry.idleSinceAt = now();
        }
        scheduleIdleReclamation(busyEntry);
      }
      return { interrupted, runnerKey: busyEntry.runnerKey };
    },

    async releaseForPtyTakeover(query: HeadlessTakeoverQuery): Promise<HeadlessTakeoverResult> {
      const matched = findMatchingEntries(query);
      if (matched.length === 0) {
        return { ok: true, released: false };
      }

      const busyEntry = matched.find((item) => isEntryBusy(item));
      if (busyEntry && !query.forceInterrupt) {
        syncEntryFromRunner(busyEntry);
        return {
          ok: false,
          reason: 'busy',
          runnerKey: busyEntry.runnerKey,
          sessionId: busyEntry.sessionId,
          activeChannelId: busyEntry.activeChannelId,
        };
      }

      const primaryKey = (busyEntry ?? matched[0]!).runnerKey;
      await Promise.all(
        matched.map(async (entry) => {
          if (query.forceInterrupt && isEntryBusy(entry) && entry.runner && !entry.startPromise) {
            try {
              await entry.runner.interrupt({ timeoutMs: Math.min(interruptTimeoutMs, 600) });
            } catch {
              // Proceed directly to forced stop.
            }
          }
          await stopEntry(entry, {
            force: Boolean(query.forceInterrupt),
            timeoutMs: takeoverTimeoutMs,
          });
        }),
      );

      return {
        ok: true,
        released: true,
        runnerKey: primaryKey,
      };
    },

    listInventory(): HeadlessInventoryItem[] {
      const currentNow = now();
      const items: HeadlessInventoryItem[] = [];
      for (const entry of entries.values()) {
        syncEntryFromRunner(entry);
        if (entry.state === 'exited') {
          removeEntryIfCurrent(entry);
          continue;
        }
        const busy = isEntryBusy(entry);
        const idleMs =
          !busy && entry.state === 'idle' && entry.idleSinceAt !== null
            ? Math.max(0, currentNow - entry.idleSinceAt)
            : 0;
        items.push({
          runnerKey: entry.runnerKey,
          pid: entry.runner?.pid ?? null,
          provider: entry.provider,
          agentId: entry.agentId,
          taskId: entry.taskId,
          sessionId: entry.sessionId,
          cwd: entry.cwd,
          busy,
          activeChannelId: entry.activeChannelId,
          idleMs,
          state: entry.state,
          lastActivity: entry.lastActivity,
        });
      }
      return items;
    },

    async shutdownAll(): Promise<void> {
      const snapshot = Array.from(entries.values());
      await Promise.allSettled(
        snapshot.map((entry) =>
          stopEntry(entry, {
            force: true,
            timeoutMs: takeoverTimeoutMs,
          }),
        ),
      );
      for (const entry of entries.values()) {
        clearIdleTimer(entry);
      }
      entries.clear();
    },
  };
}

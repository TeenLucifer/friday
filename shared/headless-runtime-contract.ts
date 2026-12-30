/**
 * FRIDAY v3.7.1 Phase 2 Contract G:
 * Shared cross-end contract for on-demand headless Coding Agent runners
 * (Claude Code / AGY `stream-json` and Codex `app-server`), idle TTL auto-reclamation,
 * interactive PTY takeover, and `headless_busy` WebSocket framing.
 *
 * Pure dependency-free, browser-safe TypeScript (zero `node:*` / `NodeJS.*` references)
 * so both `server/` and `src/` can import types and helpers safely.
 */

export const HEADLESS_PROVIDERS = ['claude', 'agy', 'codex'] as const;

export type HeadlessProvider = (typeof HEADLESS_PROVIDERS)[number];

export type HeadlessTurnOutcome = 'completed' | 'error' | 'interrupted';

export type HeadlessRunnerState = 'starting' | 'idle' | 'busy' | 'stopping' | 'exited';

export const FRIDAY_HEADLESS_DISPATCH_ENV = 'FRIDAY_HEADLESS_DISPATCH';
export const FRIDAY_HEADLESS_IDLE_TTL_MS_ENV = 'FRIDAY_HEADLESS_IDLE_TTL_MS';

/** Default idle lifetime (3 minutes) before an idle headless runner exits to reclaim memory. */
export const DEFAULT_HEADLESS_IDLE_TTL_MS = 3 * 60 * 1000;

/** Upper bound (24 hours) preventing Node.js 32-bit setTimeout overflow on huge env overrides. */
export const MAX_HEADLESS_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

/** Default maximum wait (ms) for a headless runner to release locks before PTY takeover. */
export const DEFAULT_HEADLESS_TAKEOVER_TIMEOUT_MS = 2_500;

/** Default maximum wait (ms) for a graceful turn interrupt before escalating to forced stop. */
export const DEFAULT_HEADLESS_INTERRUPT_TIMEOUT_MS = 2_500;

const HEADLESS_PROVIDER_SET: ReadonlySet<string> = new Set<string>(HEADLESS_PROVIDERS);
const DISABLED_ENV_VALUES: ReadonlySet<string> = new Set(['0', 'false', 'no', 'off']);

/** Returns true when `provider` supports FRIDAY's native headless protocol (`claude` | `agy` | `codex`). */
export function isHeadlessProvider(provider: string | null | undefined): provider is HeadlessProvider {
  if (typeof provider !== 'string') return false;
  return HEADLESS_PROVIDER_SET.has(provider.trim().toLowerCase());
}

/**
 * Returns true unless headless background dispatch is explicitly disabled via
 * `FRIDAY_HEADLESS_DISPATCH=0` (or `false`/`no`/`off`). Enabled by default in v3.7.1+.
 */
export function isHeadlessDispatchEnabled(
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env?.[FRIDAY_HEADLESS_DISPATCH_ENV]?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_ENV_VALUES.has(raw);
}

/**
 * Parses `FRIDAY_HEADLESS_IDLE_TTL_MS` into a non-negative integer duration in milliseconds.
 * - `'0'` means exit immediately after each turn completes (zero idle retention).
 * - Unset / empty / invalid values fall back to `fallbackMs` (default `DEFAULT_HEADLESS_IDLE_TTL_MS`).
 */
export function resolveHeadlessIdleTtlMs(
  env?: Readonly<Record<string, string | undefined>>,
  fallbackMs: number = DEFAULT_HEADLESS_IDLE_TTL_MS,
): number {
  const normalizedFallback =
    Number.isFinite(fallbackMs) && fallbackMs >= 0
      ? Math.min(Math.floor(fallbackMs), MAX_HEADLESS_IDLE_TTL_MS)
      : DEFAULT_HEADLESS_IDLE_TTL_MS;
  const raw = env?.[FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]?.trim();
  if (!raw) return normalizedFallback;
  if (!/^\d+$/.test(raw)) return normalizedFallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return normalizedFallback;
  return Math.min(parsed, MAX_HEADLESS_IDLE_TTL_MS);
}

export type HeadlessTurnCompletedInfo = {
  provider: HeadlessProvider;
  sessionId: string | null;
  agentId?: string;
  channelId?: string | null;
  outcome: HeadlessTurnOutcome;
  errorMessage?: string;
};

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
  env: Record<string, string | undefined>;
  onSessionBound?: (sessionId: string) => void;
  onTurnCompleted?: (info: HeadlessTurnCompletedInfo) => void;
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
  state: HeadlessRunnerState;
  lastActivity: string | null;
};

export type HeadlessRunnerQuery = {
  provider?: string;
  sessionId?: string | null;
  agentId?: string | null;
};

export type HeadlessStatusSnapshot = {
  alive: boolean;
  busy: boolean;
  runnerKey: string;
  sessionId: string | null;
  activeChannelId: string | null;
  pid: number | null;
};

export type HeadlessInterruptResult = {
  interrupted: boolean;
  runnerKey?: string;
};

export type HeadlessTakeoverQuery = HeadlessRunnerQuery & {
  forceInterrupt?: boolean;
};

export type HeadlessTakeoverResult =
  | { ok: true; released: boolean; runnerKey?: string }
  | {
      ok: false;
      reason: 'busy';
      runnerKey: string;
      sessionId: string | null;
      activeChannelId: string | null;
    };

export type HeadlessBusyWsFrame = {
  type: 'headless_busy';
  agentId: string | null;
  provider: HeadlessProvider;
  sessionId: string | null;
  activeChannelId: string | null;
  message: string;
};

export type HeadlessRuntimeBridge = {
  dispatch(request: HeadlessDispatchRequest): Promise<HeadlessDispatchResult>;
  findStatus(query: HeadlessRunnerQuery): HeadlessStatusSnapshot | null;
  interrupt(query: HeadlessRunnerQuery): Promise<HeadlessInterruptResult>;
  releaseForPtyTakeover(query: HeadlessTakeoverQuery): Promise<HeadlessTakeoverResult>;
  listInventory(): HeadlessInventoryItem[];
  shutdownAll(): Promise<void>;
};

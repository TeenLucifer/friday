import type {
  HeadlessDispatchRequest,
  HeadlessDispatchResult,
  HeadlessInterruptResult,
  HeadlessInventoryItem,
  HeadlessProvider,
  HeadlessRunnerQuery,
  HeadlessRunnerState,
  HeadlessRuntimeBridge,
  HeadlessStatusSnapshot,
  HeadlessTakeoverQuery,
  HeadlessTakeoverResult,
  HeadlessTurnCompletedInfo,
  HeadlessTurnOutcome,
} from '@shared/headless-runtime-contract.js';

export type {
  HeadlessDispatchRequest,
  HeadlessDispatchResult,
  HeadlessInterruptResult,
  HeadlessInventoryItem,
  HeadlessProvider,
  HeadlessRunnerQuery,
  HeadlessRunnerState,
  HeadlessRuntimeBridge,
  HeadlessStatusSnapshot,
  HeadlessTakeoverQuery,
  HeadlessTakeoverResult,
  HeadlessTurnCompletedInfo,
  HeadlessTurnOutcome,
};

export type StreamJsonProvider = 'claude' | 'agy';

export type HeadlessRunnerExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  runnerKey?: string;
  sessionId?: string | null;
  unexpected?: boolean;
};

export type HeadlessTurnInput = {
  prompt: string;
  channelId?: string | null;
  onSessionBound?: (sessionId: string) => void;
  onTurnCompleted?: (info: HeadlessTurnCompletedInfo) => void;
};

export type HeadlessRunnerStopOptions = {
  force?: boolean;
  forceInterrupt?: boolean;
  timeoutMs?: number;
  interruptTimeoutMs?: number;
  gracefulTimeoutMs?: number;
  killTimeoutMs?: number;
};

export type HeadlessRunnerInterruptOptions = {
  timeoutMs?: number;
};

export type HeadlessRunnerInterruptReturn = boolean | { interrupted: boolean; turnId?: string | null };

/**
 * Provider-agnostic headless runner interface implemented by both the built-in
 * `stream-json` runner (`claude` / `agy`) and external runners registered via
 * `registerRunnerFactory` (e.g. `codex app-server`).
 */
export type HeadlessProviderRunner = {
  readonly runnerKey: string;
  readonly provider: HeadlessProvider;
  readonly pid: number | null;
  readonly sessionId: string | null;
  readonly state: HeadlessRunnerState;
  readonly busy: boolean;
  readonly activeChannelId: string | null;
  readonly lastActivity: string | null;
  readonly lastActivityAt: number;
  start?(): Promise<unknown>;
  sendTurn(input: HeadlessTurnInput): Promise<unknown>;
  interrupt(options?: HeadlessRunnerInterruptOptions): Promise<HeadlessRunnerInterruptReturn>;
  stop(options?: HeadlessRunnerStopOptions): Promise<void>;
};

export type HeadlessRunnerLaunchConfig = {
  runnerKey: string;
  provider: HeadlessProvider;
  taskId: string;
  agentId: string | null;
  cwd: string;
  sessionId: string | null;
  requireResume?: boolean;
  addDirs?: string[];
  bypassPermissions?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  env: NodeJS.ProcessEnv;
  onSessionBound?: (sessionId: string) => void;
  onTurnCompleted?: (info: HeadlessTurnCompletedInfo) => void;
  onExit?: (info: HeadlessRunnerExitInfo) => void;
};

export type HeadlessRunnerFactory = (
  config: HeadlessRunnerLaunchConfig,
) => HeadlessProviderRunner | Promise<HeadlessProviderRunner>;

export type HeadlessPoolService = HeadlessRuntimeBridge & {
  registerRunnerFactory(provider: HeadlessProvider, factory: HeadlessRunnerFactory): void;
  unregisterRunnerFactory(provider: HeadlessProvider): void;
  hasRunnerFactory(provider: HeadlessProvider): boolean;
};

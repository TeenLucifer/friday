import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import {
  findExecutableInPath,
  resolveCodexCommandLine,
  sanitizeAddDirs,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  sanitizeSafeServiceTier,
  validateSafeSessionId,
} from '@/modules/providers/index.js';

export type HeadlessProvider = 'claude' | 'agy' | 'codex';
export type HeadlessTurnOutcome = 'completed' | 'error' | 'interrupted';
export type HeadlessRunnerState = 'starting' | 'idle' | 'busy' | 'stopping' | 'exited';

export type HeadlessTurnCompletedEvent = {
  provider: HeadlessProvider;
  sessionId: string | null;
  agentId?: string;
  channelId?: string | null;
  outcome: HeadlessTurnOutcome;
  errorMessage?: string;
};

export type CodexTurnCompletedEvent = Omit<HeadlessTurnCompletedEvent, 'provider'> & {
  provider: 'codex';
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
  env: NodeJS.ProcessEnv;
  onSessionBound?: (sessionId: string) => void;
  onTurnCompleted?: (info: HeadlessTurnCompletedEvent) => void;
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

export type CodexTurnRequest = {
  prompt: string;
  taskId?: string;
  agentId?: string;
  channelId?: string | null;
  sessionId?: string;
  requireResume?: boolean;
  cwd?: string;
  addDirs?: string[];
  bypassPermissions?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  env?: NodeJS.ProcessEnv;
  onSessionBound?: (sessionId: string) => void;
  onTurnCompleted?: (info: CodexTurnCompletedEvent) => void;
};

export type CodexTurnStartResult = {
  sessionId: string;
  turnId: string | null;
  dispatchedAt: number;
};

export type CodexInterruptResult = {
  interrupted: boolean;
  turnId: string | null;
};

export type CodexStopOptions = {
  forceInterrupt?: boolean;
  interruptTimeoutMs?: number;
  gracefulTimeoutMs?: number;
  killTimeoutMs?: number;
};

export type CodexItemEvent = {
  phase: 'started' | 'completed';
  threadId: string | null;
  turnId: string | null;
  itemType: string;
  itemId: string | null;
};

export type CodexRunnerExitEvent = {
  runnerKey: string;
  sessionId: string | null;
  code: number | null;
  signal: NodeJS.Signals | null;
  unexpected: boolean;
};

export type CodexCommandSpec = {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
};

export type CodexSpawnFunction = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ['pipe', 'pipe', 'pipe'];
    shell?: boolean;
    windowsHide?: boolean;
  },
) => ChildProcess;

/**
 * Structural runner contract compatible with Track 1's `HeadlessProviderRunner`
 * (defined locally to preserve zero cross-branch import coupling).
 */
export type HeadlessProviderRunner = {
  readonly runnerKey: string;
  readonly provider: HeadlessProvider;
  readonly pid: number | null;
  readonly sessionId: string | null;
  readonly agentId: string | null;
  readonly taskId: string | null;
  readonly cwd: string;
  readonly state: HeadlessRunnerState;
  readonly busy: boolean;
  readonly activeChannelId: string | null;
  readonly lastActivity: string | null;
  readonly lastActivityAt: number;
  readonly lastIdleAt: number | null;
  isAlive(): boolean;
  isBusy(): boolean;
  getSnapshot(now?: number): HeadlessInventoryItem;
  sendTurn(request: CodexTurnRequest): Promise<CodexTurnStartResult>;
  interrupt(options?: { timeoutMs?: number }): Promise<CodexInterruptResult>;
  stop(options?: CodexStopOptions): Promise<void>;
};

export type CodexAppServerRunnerOptions = {
  runnerKey: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  taskId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  requireResume?: boolean;
  addDirs?: string[];
  bypassPermissions?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  /** Optional explicit `CODEX_HOME` override (propagated into child env without touching host `~/.codex`). */
  codexHome?: string | null;
  /** Optional explicit command line (e.g. `[process.execPath, fakeScriptPath]`) for tests or custom installs. */
  commandLine?: readonly string[];
  /** Optional custom command resolver (takes precedence over default Codex CLI discovery). */
  resolveCommand?: (env: NodeJS.ProcessEnv) => CodexCommandSpec;
  /** Optional custom process spawner for deterministic tests. */
  spawnProcess?: CodexSpawnFunction;
  /** Optional clock override for deterministic idle-time tests. */
  now?: () => number;
  clientName?: string;
  clientVersion?: string;
  initializeTimeoutMs?: number;
  rpcTimeoutMs?: number;
  interruptTimeoutMs?: number;
  gracefulTimeoutMs?: number;
  killTimeoutMs?: number;
  onSessionBound?: (sessionId: string) => void;
  onTurnCompleted?: (info: CodexTurnCompletedEvent) => void;
  onItemEvent?: (event: CodexItemEvent) => void;
  onStateChange?: (state: HeadlessRunnerState, prevState: HeadlessRunnerState) => void;
  onExit?: (event: CodexRunnerExitEvent) => void;
};

export type CodexAppServerErrorCode =
  | 'INVALID_PROMPT'
  | 'INVALID_CWD'
  | 'INVALID_SESSION_ID'
  | 'SESSION_MISMATCH'
  | 'RUNNER_BUSY'
  | 'RUNNER_CLOSED'
  | 'SPAWN_FAILED'
  | 'RPC_ERROR'
  | 'RPC_TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'RESUME_FAILED'
  | 'PROCESS_EXITED'
  | 'INTERRUPTED';

export class CodexAppServerError extends Error {
  readonly code: CodexAppServerErrorCode;
  readonly rpcCode?: number;

  constructor(code: CodexAppServerErrorCode, message: string, options?: { rpcCode?: number; cause?: unknown }) {
    super(message);
    this.name = 'CodexAppServerError';
    this.code = code;
    this.rpcCode = options?.rpcCode;
    if (options?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

const DEFAULT_CLIENT_NAME = 'friday-workbench';
const DEFAULT_CLIENT_VERSION = '3.7.1';
const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 800;
const DEFAULT_GRACEFUL_TIMEOUT_MS = 600;
const DEFAULT_KILL_TIMEOUT_MS = 800;
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BUFFER_CHARS = 8 * 1024;

type JsonRpcId = number | string;

type PendingRpcRequest = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

type ActiveTurnState = {
  turnId: string | null;
  channelId: string | null;
  agentId: string | undefined;
  onTurnCompleted?: (info: CodexTurnCompletedEvent) => void;
  lastErrorMessage: string | null;
  interruptRequested: boolean;
  interruptSent: boolean;
  completed: boolean;
  completionPromise: Promise<CodexTurnCompletedEvent>;
  resolveCompletion: (event: CodexTurnCompletedEvent) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function collectSecretValues(env: NodeJS.ProcessEnv): string[] {
  const secrets: string[] = [];
  const sensitiveKeys = [
    'FRIDAY_ACTOR_TOKEN',
    'FRIDAY_DISPATCH_TOKEN',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
  ];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length < 8) continue;
    if (
      sensitiveKeys.includes(key)
      || /(?:^|_)(?:TOKEN|SECRET|API_KEY|PASSWORD|CREDENTIAL)$/i.test(key)
    ) {
      secrets.push(trimmed);
    }
  }
  return secrets;
}

function redactSensitiveText(input: string, env: NodeJS.ProcessEnv): string {
  let out = input;
  for (const secret of collectSecretValues(env)) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out
    .replace(/\bfmat1\.[A-Za-z0-9._-]+/g, '[REDACTED_ACTOR_TOKEN]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]');
  return out;
}

function describeItemActivity(itemType: string, phase: 'started' | 'completed'): string {
  switch (itemType) {
    case 'commandExecution':
      return phase === 'started' ? 'running command' : 'command completed';
    case 'fileChange':
      return phase === 'started' ? 'editing files' : 'files updated';
    case 'agentMessage':
      return phase === 'started' ? 'responding' : 'response completed';
    case 'reasoning':
      return phase === 'started' ? 'reasoning' : 'reasoning completed';
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return phase === 'started' ? 'calling tool' : 'tool completed';
    case 'collabAgentToolCall':
    case 'subAgentActivity':
      return phase === 'started' ? 'coordinating subagent' : 'subagent completed';
    case 'webSearch':
      return phase === 'started' ? 'searching web' : 'web search completed';
    case 'contextCompaction':
      return phase === 'started' ? 'compacting context' : 'context compacted';
    default:
      return phase === 'started' ? `working (${itemType})` : `completed (${itemType})`;
  }
}

function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  codexHome?: string | null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (codexHome?.trim()) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'codex_home') {
        delete env[key];
      }
    }
    env.CODEX_HOME = path.resolve(codexHome.trim());
  }
  return env;
}

function splitPathEntries(rawPath: string | undefined, platform: NodeJS.Platform): string[] {
  if (!rawPath) return [];
  const delimiter = platform === 'win32' ? ';' : ':';
  return rawPath
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isExecutableCandidate(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function findCodexDirectlyInDirs(dirs: readonly string[], platform: NodeJS.Platform): string | null {
  const names = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex'];
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = pathMod.join(dir, name);
      if (isExecutableCandidate(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Resolves the `codex app-server` spawn command across macOS, Linux, and Windows,
 * preferring FRIDAY's version-aware Codex CLI resolver (`resolveCodexCommandLine`)
 * while honoring any `codex` binary placed inside caller-added PATH directories
 * (without letting a prepended `<dataDir>/bin` for `friday` bypass `resolveCodexCommandLine`).
 */
export function resolveCodexAppServerCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CodexCommandSpec {
  const envPath = platform === 'win32'
    ? Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1]
    : env.PATH;
  const processPath = platform === 'win32'
    ? Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1]
    : process.env.PATH;

  if (envPath && envPath !== processPath) {
    const normalizeDir = (d: string) => (platform === 'win32' ? d.toLowerCase() : d);
    const inheritedDirs = new Set(splitPathEntries(processPath, platform).map(normalizeDir));
    const addedDirs = splitPathEntries(envPath, platform).filter(
      (dir) => !inheritedDirs.has(normalizeDir(dir)),
    );
    if (addedDirs.length > 0) {
      const overridden = findCodexDirectlyInDirs(addedDirs, platform);
      if (overridden) {
        return {
          command: overridden,
          args: ['app-server'],
          shell: platform === 'win32' && /\.(?:cmd|bat)$/i.test(overridden),
        };
      }
    }
  }

  const resolved = resolveCodexCommandLine();
  if (resolved && resolved.length > 0) {
    const [command, ...leadingArgs] = resolved;
    return {
      command: command!,
      args: [...leadingArgs, 'app-server'],
      shell: platform === 'win32' && /\.(?:cmd|bat)$/i.test(command!),
    };
  }

  const fallback = findExecutableInPath(['codex'], env, platform) ?? 'codex';
  return {
    command: fallback,
    args: ['app-server'],
    shell: platform === 'win32' && (fallback === 'codex' || /\.(?:cmd|bat)$/i.test(fallback)),
  };
}

/**
 * Native Codex `codex app-server` v2 JSON-RPC 2.0 headless runner.
 *
 * Lifecycle:
 * - Spawns `codex app-server` on demand with isolated `CODEX_HOME` & caller `env`.
 * - Performs `initialize` -> `initialized` handshake once per process lifetime.
 * - Binds conversation via `thread/resume` (when `sessionId` provided) or `thread/start`.
 * - Executes turns via `turn/start` and tracks `item/started`, `item/completed`,
 *   `error`, and terminal `turn/completed` notifications (`completed` | `interrupted` | `failed`).
 * - Transitions `busy` -> `idle` immediately upon `turn/completed` with zero chat DB writes.
 * - Supports `turn/interrupt` and bounded graceful shutdown (`stdin.end` -> `SIGTERM` -> `SIGKILL`).
 */
export class CodexAppServerRunner implements HeadlessProviderRunner {
  readonly runnerKey: string;
  readonly provider = 'codex' as const;
  readonly cwd: string;

  private _taskId: string | null;
  private _agentId: string | null;
  private _sessionId: string | null;
  private _requireResume: boolean;
  private _addDirs: string[];
  private _bypassPermissions: boolean;
  private _model: string | null;
  private _reasoningEffort: string | null;
  private _serviceTier: string | null;
  private _codexHome: string | null;
  private _env: NodeJS.ProcessEnv;

  private _state: HeadlessRunnerState = 'idle';
  private _pid: number | null = null;
  private _activeChannelId: string | null = null;
  private _lastActivity: string | null = null;
  private _lastActivityAt: number;
  private _lastIdleAt: number | null = null;
  private _serverCodexHome: string | null = null;

  private _child: ChildProcess | null = null;
  private _initialized = false;
  private _nextRpcId = 1;
  private _pendingRequests = new Map<string, PendingRpcRequest>();
  private _activeTurn: ActiveTurnState | null = null;
  private _earlyCompletedTurnIds = new Set<string>();
  private _stdoutDecoder = new StringDecoder('utf8');
  private _stdoutBuffer = '';
  private _stderrTail = '';
  private _startPromise: Promise<{ sessionId: string; codexHome: string | null }> | null = null;
  private _stopPromise: Promise<void> | null = null;
  private _exitPromise: Promise<void> | null = null;
  private _resolveExit: (() => void) | null = null;
  private _exitNotified = false;
  private _bootstrapAbortRequested = false;

  private readonly _commandLine?: readonly string[];
  private readonly _resolveCommand?: (env: NodeJS.ProcessEnv) => CodexCommandSpec;
  private readonly _spawnProcess: CodexSpawnFunction;
  private readonly _now: () => number;
  private readonly _clientName: string;
  private readonly _clientVersion: string;
  private readonly _initializeTimeoutMs: number;
  private readonly _rpcTimeoutMs: number;
  private readonly _interruptTimeoutMs: number;
  private readonly _gracefulTimeoutMs: number;
  private readonly _killTimeoutMs: number;
  private readonly _onSessionBound?: (sessionId: string) => void;
  private readonly _onTurnCompleted?: (info: CodexTurnCompletedEvent) => void;
  private readonly _onItemEvent?: (event: CodexItemEvent) => void;
  private readonly _onStateChange?: (state: HeadlessRunnerState, prevState: HeadlessRunnerState) => void;
  private readonly _onExit?: (event: CodexRunnerExitEvent) => void;

  constructor(options: CodexAppServerRunnerOptions) {
    if (!options.cwd || !options.cwd.trim()) {
      throw new CodexAppServerError('INVALID_CWD', 'Codex headless runner requires a non-empty cwd');
    }
    this.runnerKey = options.runnerKey;
    this.cwd = path.resolve(options.cwd.trim());
    this._taskId = readNonEmptyString(options.taskId);
    this._agentId = readNonEmptyString(options.agentId);
    const rawSessionId = readNonEmptyString(options.sessionId);
    if (rawSessionId) {
      const safe = validateSafeSessionId(rawSessionId);
      if (!safe) {
        throw new CodexAppServerError('INVALID_SESSION_ID', 'Invalid Codex sessionId');
      }
      this._sessionId = safe;
    } else {
      this._sessionId = null;
    }
    this._requireResume = Boolean(options.requireResume);
    this._addDirs = sanitizeAddDirs(options.addDirs);
    this._bypassPermissions = options.bypassPermissions ?? true;
    this._model = sanitizeSafeModelId(options.model);
    this._reasoningEffort = sanitizeSafeReasoningEffort(options.reasoningEffort);
    this._serviceTier = sanitizeSafeServiceTier(options.serviceTier);
    this._codexHome = readNonEmptyString(options.codexHome);
    this._env = buildChildEnv(options.env ?? process.env, this._codexHome);

    this._commandLine = options.commandLine;
    this._resolveCommand = options.resolveCommand;
    this._spawnProcess = options.spawnProcess ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
    this._now = options.now ?? (() => Date.now());
    this._clientName = readNonEmptyString(options.clientName) ?? DEFAULT_CLIENT_NAME;
    this._clientVersion = readNonEmptyString(options.clientVersion) ?? DEFAULT_CLIENT_VERSION;
    this._initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
    this._rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this._interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
    this._gracefulTimeoutMs = options.gracefulTimeoutMs ?? DEFAULT_GRACEFUL_TIMEOUT_MS;
    this._killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    this._onSessionBound = options.onSessionBound;
    this._onTurnCompleted = options.onTurnCompleted;
    this._onItemEvent = options.onItemEvent;
    this._onStateChange = options.onStateChange;
    this._onExit = options.onExit;

    const nowMs = this._now();
    this._lastActivityAt = nowMs;
    this._lastIdleAt = null;
  }

  get pid(): number | null {
    return this._pid;
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  get agentId(): string | null {
    return this._agentId;
  }

  get taskId(): string | null {
    return this._taskId;
  }

  get state(): HeadlessRunnerState {
    return this._state;
  }

  get busy(): boolean {
    return this._state === 'busy' || this._state === 'starting';
  }

  get activeChannelId(): string | null {
    return this._activeChannelId;
  }

  get activeTurnId(): string | null {
    return this._activeTurn?.turnId ?? null;
  }

  get lastActivity(): string | null {
    return this._lastActivity;
  }

  get lastActivityAt(): number {
    return this._lastActivityAt;
  }

  get lastIdleAt(): number | null {
    return this._lastIdleAt;
  }

  get serverCodexHome(): string | null {
    return this._serverCodexHome;
  }

  isAlive(): boolean {
    return this._state !== 'exited' && (this._child !== null || this._startPromise !== null);
  }

  isBusy(): boolean {
    return this.busy;
  }

  getSnapshot(now?: number): HeadlessInventoryItem {
    const currentNow = now ?? this._now();
    const idleMs =
      this._state === 'idle' && this._lastIdleAt !== null
        ? Math.max(0, currentNow - this._lastIdleAt)
        : 0;
    return {
      runnerKey: this.runnerKey,
      pid: this._pid,
      provider: this.provider,
      agentId: this._agentId,
      taskId: this._taskId,
      sessionId: this._sessionId,
      cwd: this.cwd,
      busy: this.busy,
      activeChannelId: this._activeChannelId,
      idleMs,
      state: this._state,
      lastActivity: this._lastActivity,
    };
  }

  private currentState(): HeadlessRunnerState {
    return this._state;
  }

  private isClosedState(): boolean {
    return this._state === 'stopping' || this._state === 'exited';
  }

  private setState(nextState: HeadlessRunnerState): void {
    const prevState = this._state;
    if (prevState === nextState) return;
    this._state = nextState;
    if (nextState === 'idle') {
      this._lastIdleAt = this._now();
    } else if (nextState === 'busy' || nextState === 'starting') {
      this._lastIdleAt = null;
    }
    if (this._onStateChange) {
      try {
        this._onStateChange(nextState, prevState);
      } catch {
        // Isolate observer callback failures.
      }
    }
  }

  private touchActivity(summary: string): void {
    this._lastActivityAt = this._now();
    this._lastActivity = redactSensitiveText(summary, this._env);
  }

  private notifySessionBound(sessionId: string, requestCallback?: (sid: string) => void): void {
    if (this._onSessionBound) {
      try {
        this._onSessionBound(sessionId);
      } catch {
        // Isolate observer callback failures.
      }
    }
    if (requestCallback && requestCallback !== this._onSessionBound) {
      try {
        requestCallback(sessionId);
      } catch {
        // Isolate observer callback failures.
      }
    }
  }

  private assertValidCwdDirectory(): void {
    try {
      const stats = fs.statSync(this.cwd);
      if (!stats.isDirectory()) {
        throw new Error('Not a directory');
      }
    } catch (error) {
      throw new CodexAppServerError('INVALID_CWD', `Invalid Codex working directory: ${this.cwd}`, {
        cause: error,
      });
    }
  }

  /**
   * Starts the `codex app-server` child process (if not already running), completes
   * `initialize` + `initialized`, and binds the thread via `thread/resume` or `thread/start`.
   */
  async start(override?: {
    sessionId?: string;
    requireResume?: boolean;
    model?: string | null;
    reasoningEffort?: string | null;
    serviceTier?: string | null;
    bypassPermissions?: boolean;
    addDirs?: string[];
    env?: NodeJS.ProcessEnv;
    onSessionBound?: (sessionId: string) => void;
    /** Internal: when invoked by `sendTurn()`, stays in `'starting'` until `turn/start` enters `'busy'` to avoid a transient `'idle'` blink. */
    keepStartingForTurn?: boolean;
  }): Promise<{ sessionId: string; codexHome: string | null }> {
    if (this._state === 'stopping' || this._state === 'exited') {
      throw new CodexAppServerError('RUNNER_CLOSED', 'Codex headless runner is closed');
    }
    if (this._initialized && this._child && this._sessionId) {
      const requested = readNonEmptyString(override?.sessionId);
      if (requested) {
        const safe = validateSafeSessionId(requested);
        if (!safe) {
          throw new CodexAppServerError('INVALID_SESSION_ID', 'Invalid Codex sessionId');
        }
        if (safe !== this._sessionId) {
          throw new CodexAppServerError(
            'SESSION_MISMATCH',
            `Codex runner is bound to session ${this._sessionId}, cannot start session ${safe}`,
          );
        }
      }
      return { sessionId: this._sessionId, codexHome: this._serverCodexHome };
    }
    if (this._startPromise) {
      return this._startPromise;
    }

    if (override?.env) {
      this._env = buildChildEnv(override.env, this._codexHome);
    }
    if (override?.model !== undefined) {
      this._model = sanitizeSafeModelId(override.model);
    }
    if (override?.reasoningEffort !== undefined) {
      this._reasoningEffort = sanitizeSafeReasoningEffort(override.reasoningEffort);
    }
    if (override?.serviceTier !== undefined) {
      this._serviceTier = sanitizeSafeServiceTier(override.serviceTier);
    }
    if (override?.bypassPermissions !== undefined) {
      this._bypassPermissions = override.bypassPermissions;
    }
    if (override?.addDirs !== undefined) {
      this._addDirs = sanitizeAddDirs(override.addDirs);
    }
    if (override?.requireResume !== undefined) {
      this._requireResume = override.requireResume;
    }
    if (override?.sessionId !== undefined) {
      const trimmed = readNonEmptyString(override.sessionId);
      if (trimmed) {
        const safe = validateSafeSessionId(trimmed);
        if (!safe) {
          throw new CodexAppServerError('INVALID_SESSION_ID', 'Invalid Codex sessionId');
        }
        this._sessionId = safe;
      }
    }

    this.assertValidCwdDirectory();
    this._bootstrapAbortRequested = false;
    this.setState('starting');
    this.touchActivity('starting codex app-server');

    const startPromise = this.bootstrapProcess(
      override?.onSessionBound,
      override?.keepStartingForTurn ?? false,
    );
    this._startPromise = startPromise;
    try {
      const result = await startPromise;
      return result;
    } finally {
      if (this._startPromise === startPromise) {
        this._startPromise = null;
      }
    }
  }

  private async bootstrapProcess(
    requestOnSessionBound?: (sessionId: string) => void,
    keepStartingForTurn = false,
  ): Promise<{ sessionId: string; codexHome: string | null }> {
    const commandSpec = this.resolveSpawnSpec();
    const childEnv = commandSpec.env ? buildChildEnv(commandSpec.env, this._codexHome) : this._env;

    let child: ChildProcess;
    try {
      child = this._spawnProcess(commandSpec.command, commandSpec.args, {
        cwd: this.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(commandSpec.shell ? { shell: true } : {}),
        windowsHide: true,
      });
    } catch (error) {
      this.setState('exited');
      throw new CodexAppServerError(
        'SPAWN_FAILED',
        `Failed to spawn codex app-server: ${redactSensitiveText(error instanceof Error ? error.message : String(error), this._env)}`,
        { cause: error },
      );
    }

    this._child = child;
    this._pid = typeof child.pid === 'number' ? child.pid : null;
    this._exitPromise = new Promise<void>((resolve) => {
      this._resolveExit = resolve;
    });
    this.attachChildListeners(child);

    try {
      // Step 1: JSON-RPC initialize -> wait response -> initialized notification.
      const initResult = await this.sendRequest(
        'initialize',
        {
          clientInfo: {
            name: this._clientName,
            version: this._clientVersion,
          },
          capabilities: null,
        },
        this._initializeTimeoutMs,
      );

      if (isRecord(initResult)) {
        this._serverCodexHome = readNonEmptyString(initResult.codexHome);
      }

      if (this._bootstrapAbortRequested || this.isClosedState()) {
        throw new CodexAppServerError('INTERRUPTED', 'Codex app-server startup interrupted');
      }

      this.sendNotification('initialized', {});
      this._initialized = true;
      this.touchActivity('codex app-server initialized');

      // Step 2: Bind conversation thread via thread/resume or thread/start.
      const approvalPolicy = this._bypassPermissions ? 'never' : 'on-request';
      const sandbox = this._bypassPermissions ? 'danger-full-access' : 'workspace-write';

      let boundThreadId: string;
      if (this._sessionId) {
        const resumeParams: Record<string, unknown> = {
          threadId: this._sessionId,
          cwd: this.cwd,
          approvalPolicy,
          sandbox,
          excludeTurns: true,
        };
        if (this._model) {
          resumeParams.model = this._model;
        }
        if (this._serviceTier) {
          resumeParams.serviceTier = this._serviceTier;
        }

        let resumeResult: unknown;
        try {
          resumeResult = await this.sendRequest('thread/resume', resumeParams, this._rpcTimeoutMs);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new CodexAppServerError(
            'RESUME_FAILED',
            `Codex thread/resume failed for ${this._sessionId}: ${redactSensitiveText(detail, this._env)}`,
            {
              rpcCode: error instanceof CodexAppServerError ? error.rpcCode : undefined,
              cause: error,
            },
          );
        }
        boundThreadId = this.extractThreadIdFromResponse(resumeResult) ?? this._sessionId;
      } else {
        if (this._requireResume) {
          throw new CodexAppServerError(
            'RESUME_FAILED',
            'requireResume is true but no Codex sessionId was provided',
          );
        }
        const startParams: Record<string, unknown> = {
          cwd: this.cwd,
          approvalPolicy,
          sandbox,
        };
        if (this._model) {
          startParams.model = this._model;
        }
        if (this._serviceTier) {
          startParams.serviceTier = this._serviceTier;
        }
        const startResult = await this.sendRequest('thread/start', startParams, this._rpcTimeoutMs);
        const extracted = this.extractThreadIdFromResponse(startResult);
        if (!extracted) {
          throw new CodexAppServerError(
            'INVALID_RESPONSE',
            'Codex thread/start response did not include thread.id',
          );
        }
        boundThreadId = extracted;
      }

      if (this._bootstrapAbortRequested || this.isClosedState()) {
        throw new CodexAppServerError('INTERRUPTED', 'Codex app-server startup interrupted');
      }

      this._sessionId = boundThreadId;
      this.touchActivity('thread ready');
      this.notifySessionBound(boundThreadId, requestOnSessionBound);
      if (this.currentState() === 'starting' && !keepStartingForTurn) {
        this.setState('idle');
      }
      return { sessionId: boundThreadId, codexHome: this._serverCodexHome };
    } catch (error) {
      // Never leak a half-initialized child process when bootstrap fails.
      await this.forceCleanupChildAfterBootstrapFailure();
      throw error;
    }
  }

  private resolveSpawnSpec(): CodexCommandSpec {
    if (this._resolveCommand) {
      return this._resolveCommand(this._env);
    }
    if (this._commandLine && this._commandLine.length > 0) {
      const [command, ...args] = this._commandLine;
      return { command: command!, args };
    }
    return resolveCodexAppServerCommand(this._env);
  }

  private extractThreadIdFromResponse(result: unknown): string | null {
    if (!isRecord(result)) return null;
    if (isRecord(result.thread)) {
      const id = readNonEmptyString(result.thread.id);
      if (id) return id;
    }
    return readNonEmptyString(result.threadId);
  }

  private async forceCleanupChildAfterBootstrapFailure(): Promise<void> {
    if (this._state !== 'exited') {
      await this.stop({
        forceInterrupt: false,
        gracefulTimeoutMs: 200,
        killTimeoutMs: 300,
      }).catch(() => {});
    }
  }

  /**
   * Dispatches a single user prompt turn to Codex `app-server`.
   *
   * Resolves as soon as `turn/start` is acknowledged while keeping `busy === true`
   * until the terminal `turn/completed` notification (or process exit) settles the turn.
   */
  async sendTurn(request: CodexTurnRequest): Promise<CodexTurnStartResult> {
    if (typeof request.prompt !== 'string' || !request.prompt.trim()) {
      throw new CodexAppServerError('INVALID_PROMPT', 'Codex headless prompt must be non-empty');
    }
    if (this._state === 'stopping' || this._state === 'exited') {
      throw new CodexAppServerError('RUNNER_CLOSED', 'Codex headless runner is closed');
    }
    if (this._activeTurn && !this._activeTurn.completed) {
      throw new CodexAppServerError('RUNNER_BUSY', 'Codex headless runner is already executing a turn');
    }
    if (this._state === 'busy' || this._state === 'starting') {
      throw new CodexAppServerError('RUNNER_BUSY', 'Codex headless runner is busy');
    }

    const requestedSessionId = readNonEmptyString(request.sessionId);
    if (requestedSessionId) {
      const safe = validateSafeSessionId(requestedSessionId);
      if (!safe) {
        throw new CodexAppServerError('INVALID_SESSION_ID', 'Invalid Codex sessionId');
      }
      if (this._initialized && this._sessionId && this._sessionId !== safe) {
        throw new CodexAppServerError(
          'SESSION_MISMATCH',
          `Codex runner is bound to session ${this._sessionId}, cannot run session ${safe}`,
        );
      }
    }

    if (request.taskId?.trim()) {
      this._taskId = request.taskId.trim();
    }
    if (request.agentId?.trim()) {
      this._agentId = request.agentId.trim();
    }

    const turnChannelId = readNonEmptyString(request.channelId);
    this._activeChannelId = turnChannelId;

    const effectiveModel =
      request.model !== undefined ? sanitizeSafeModelId(request.model) : this._model;
    const effectiveEffort =
      request.reasoningEffort !== undefined
        ? sanitizeSafeReasoningEffort(request.reasoningEffort)
        : this._reasoningEffort;
    const effectiveServiceTier =
      request.serviceTier !== undefined
        ? sanitizeSafeServiceTier(request.serviceTier)
        : this._serviceTier;
    const effectiveBypass =
      request.bypassPermissions !== undefined ? request.bypassPermissions : this._bypassPermissions;
    const effectiveAddDirs =
      request.addDirs !== undefined ? sanitizeAddDirs(request.addDirs) : this._addDirs;

    if (!this._initialized || !this._child || !this._sessionId) {
      try {
        await this.start({
          sessionId: request.sessionId,
          requireResume: request.requireResume,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          serviceTier: effectiveServiceTier,
          bypassPermissions: effectiveBypass,
          addDirs: effectiveAddDirs,
          env: request.env,
          onSessionBound: request.onSessionBound,
          keepStartingForTurn: true,
        });
      } catch (error) {
        this._activeChannelId = null;
        throw error;
      }
    } else if (request.onSessionBound && this._sessionId) {
      this.notifySessionBound(this._sessionId, request.onSessionBound);
    }

    const threadId = this._sessionId;
    if (!threadId || !this._child || this.isClosedState()) {
      this._activeChannelId = null;
      throw new CodexAppServerError('RUNNER_CLOSED', 'Codex headless runner is no longer available');
    }

    let resolveCompletion!: (event: CodexTurnCompletedEvent) => void;
    const completionPromise = new Promise<CodexTurnCompletedEvent>((resolve) => {
      resolveCompletion = resolve;
    });

    const activeTurn: ActiveTurnState = {
      turnId: null,
      channelId: turnChannelId,
      agentId: request.agentId?.trim() || this._agentId || undefined,
      onTurnCompleted: request.onTurnCompleted,
      lastErrorMessage: null,
      interruptRequested: false,
      interruptSent: false,
      completed: false,
      completionPromise,
      resolveCompletion,
    };
    this._activeTurn = activeTurn;
    this._earlyCompletedTurnIds.clear();
    this.setState('busy');
    this.touchActivity('starting turn');

    const turnParams: Record<string, unknown> = {
      threadId,
      input: [
        {
          type: 'text',
          text: request.prompt,
          text_elements: [],
        },
      ],
    };
    if (effectiveEffort) {
      turnParams.effort = effectiveEffort;
    }
    if (effectiveModel) {
      turnParams.model = effectiveModel;
    }
    if (effectiveServiceTier) {
      turnParams.serviceTier = effectiveServiceTier;
    }
    if (!effectiveBypass && effectiveAddDirs.length > 0) {
      turnParams.sandboxPolicy = {
        type: 'workspaceWrite',
        writableRoots: effectiveAddDirs,
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    }

    const dispatchedAt = this._now();
    let startResult: unknown;
    try {
      startResult = await this.sendRequest('turn/start', turnParams, this._rpcTimeoutMs);
    } catch (error) {
      if (!activeTurn.completed) {
        this._activeTurn = null;
        this._activeChannelId = null;
        if (this.currentState() === 'busy') {
          this.setState('idle');
        }
      }
      throw error;
    }

    let returnedTurnId: string | null = null;
    let returnedStatus: string | null = null;
    let returnedErrorMessage: string | null = null;
    if (isRecord(startResult) && isRecord(startResult.turn)) {
      returnedTurnId = readNonEmptyString(startResult.turn.id);
      returnedStatus = readNonEmptyString(startResult.turn.status);
      if (isRecord(startResult.turn.error)) {
        returnedErrorMessage = readNonEmptyString(startResult.turn.error.message);
      }
    }

    if (returnedTurnId && !activeTurn.turnId) {
      activeTurn.turnId = returnedTurnId;
    }

    if (!activeTurn.completed) {
      if (
        returnedStatus === 'completed'
        || returnedStatus === 'interrupted'
        || returnedStatus === 'failed'
      ) {
        const outcome: HeadlessTurnOutcome =
          returnedStatus === 'interrupted'
            ? 'interrupted'
            : returnedStatus === 'failed'
              ? 'error'
              : 'completed';
        this.finalizeActiveTurn(activeTurn, outcome, returnedErrorMessage ?? undefined);
      } else if (activeTurn.interruptRequested && !activeTurn.interruptSent && activeTurn.turnId) {
        this.dispatchTurnInterrupt(threadId, activeTurn);
      }
    }

    return {
      sessionId: threadId,
      turnId: activeTurn.turnId ?? returnedTurnId,
      dispatchedAt,
    };
  }

  /**
   * Awaits completion of the currently executing turn (resolves `null` if idle).
   */
  async waitForCurrentTurn(timeoutMs?: number): Promise<CodexTurnCompletedEvent | null> {
    const activeTurn = this._activeTurn;
    if (!activeTurn) {
      return null;
    }
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return activeTurn.completionPromise;
    }
    return new Promise<CodexTurnCompletedEvent | null>((resolve) => {
      const timer = setTimeout(() => {
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      void activeTurn.completionPromise.then((event) => {
        clearTimeout(timer);
        resolve(event);
      });
    });
  }

  /**
   * Interrupts the active Codex turn via `turn/interrupt` `{ threadId, turnId }`.
   * If `turn/start` or bootstrap is still in-flight, marks interrupt pending so the turn
   * is interrupted immediately once `turnId` arrives (or aborted before `turn/start`).
   */
  async interrupt(options?: { timeoutMs?: number }): Promise<CodexInterruptResult> {
    const timeoutMs = options?.timeoutMs ?? this._interruptTimeoutMs;

    if (this._state === 'starting' && !this._activeTurn) {
      this._bootstrapAbortRequested = true;
      const pendingList = Array.from(this._pendingRequests.values());
      this._pendingRequests.clear();
      for (const pending of pendingList) {
        if (pending.timer) {
          clearTimeout(pending.timer);
        }
        pending.reject(
          new CodexAppServerError('INTERRUPTED', 'Codex app-server startup interrupted'),
        );
      }
      return { interrupted: true, turnId: null };
    }

    const activeTurn = this._activeTurn;
    if (!activeTurn || activeTurn.completed) {
      return { interrupted: false, turnId: null };
    }

    activeTurn.interruptRequested = true;
    const threadId = this._sessionId;
    const turnId = activeTurn.turnId;

    if (threadId && turnId && !activeTurn.interruptSent) {
      await this.dispatchTurnInterrupt(threadId, activeTurn);
    }

    await this.waitForCurrentTurn(timeoutMs);
    return {
      interrupted: true,
      turnId: activeTurn.turnId,
    };
  }

  private async dispatchTurnInterrupt(threadId: string, activeTurn: ActiveTurnState): Promise<void> {
    if (!activeTurn.turnId || activeTurn.interruptSent || !this._child) {
      return;
    }
    activeTurn.interruptSent = true;
    this.touchActivity('interrupting turn');
    try {
      await this.sendRequest(
        'turn/interrupt',
        { threadId, turnId: activeTurn.turnId },
        Math.min(this._interruptTimeoutMs, 2_000),
      );
    } catch {
      // Best-effort: process may exit or turn may already have completed concurrently.
    }
  }

  /**
   * Gracefully shuts down the `codex app-server` child process:
   * optional `turn/interrupt` -> `stdin.end()` -> `SIGTERM` -> `SIGKILL`.
   * Idempotent under concurrent calls and guaranteed to settle within bounded timeouts.
   */
  async stop(options?: CodexStopOptions): Promise<void> {
    if (this._state === 'exited' && !this._child) {
      return;
    }
    if (this._stopPromise) {
      return this._stopPromise;
    }

    const forceInterrupt = options?.forceInterrupt ?? false;
    const interruptTimeoutMs = options?.interruptTimeoutMs ?? this._interruptTimeoutMs;
    const gracefulTimeoutMs = options?.gracefulTimeoutMs ?? this._gracefulTimeoutMs;
    const killTimeoutMs = options?.killTimeoutMs ?? this._killTimeoutMs;

    const runStop = async () => {
      const wasBusy = this._activeTurn !== null && !this._activeTurn.completed;
      if (this._state === 'starting') {
        this._bootstrapAbortRequested = true;
      }
      if (this._state !== 'exited') {
        this.setState('stopping');
        this.touchActivity('stopping codex app-server');
      }

      if (
        (forceInterrupt || wasBusy)
        && this._activeTurn
        && !this._activeTurn.completed
        && this._sessionId
        && this._child
      ) {
        this._activeTurn.interruptRequested = true;
        if (this._activeTurn.turnId && !this._activeTurn.interruptSent) {
          await this.dispatchTurnInterrupt(this._sessionId, this._activeTurn);
        }
        await this.waitForCurrentTurn(interruptTimeoutMs);
      }

      const child = this._child;
      if (!child) {
        this.finalizeProcessExit(null, null);
        return;
      }

      // 1. Close stdin so app-server exits cleanly on EOF.
      try {
        child.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }

      if (await this.waitForChildExit(gracefulTimeoutMs)) {
        return;
      }

      // 2. Escalate to SIGTERM.
      try {
        if (process.platform === 'win32') {
          child.kill();
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // Ignore ESRCH if process exited concurrently.
      }

      if (await this.waitForChildExit(killTimeoutMs)) {
        return;
      }

      // 3. Final hard kill fallback.
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore ESRCH.
      }

      await this.waitForChildExit(500);
      this.finalizeProcessExit(child.exitCode, child.signalCode);
    };

    const stopPromise = runStop();
    this._stopPromise = stopPromise;
    try {
      await stopPromise;
    } finally {
      if (this._stopPromise === stopPromise) {
        this._stopPromise = null;
      }
    }
  }

  private async waitForChildExit(timeoutMs: number): Promise<boolean> {
    if (this._state === 'exited' || !this._exitPromise) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(this._state === 'exited');
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      void this._exitPromise?.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private attachChildListeners(child: ChildProcess): void {
    child.stdin?.on('error', () => {
      // Swallow EPIPE when child exits concurrently with a write.
    });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : this._stdoutDecoder.write(chunk);
      this.consumeStdoutChunk(text);
    });

    child.stdout?.on('end', () => {
      const trailing = this._stdoutDecoder.end();
      if (trailing) {
        this.consumeStdoutChunk(trailing);
      }
      if (this._stdoutBuffer.trim()) {
        const leftover = this._stdoutBuffer;
        this._stdoutBuffer = '';
        this.handleStdoutLine(leftover);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.appendStderrTail(text);
    });

    child.on('error', (error: Error) => {
      this.appendStderrTail(error.message);
      this.finalizeProcessExit(null, null, error);
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.finalizeProcessExit(code, signal);
    });
  }

  private appendStderrTail(chunk: string): void {
    if (!chunk) return;
    const redacted = redactSensitiveText(chunk, this._env);
    this._stderrTail = `${this._stderrTail}${redacted}`.slice(-MAX_STDERR_BUFFER_CHARS);
  }

  private consumeStdoutChunk(chunk: string): void {
    if (!chunk) return;
    if (this._stdoutBuffer.length + chunk.length > MAX_STDOUT_LINE_BYTES) {
      // Drop oversized garbage line to prevent unbounded memory growth.
      const lastNewline = chunk.lastIndexOf('\n');
      this._stdoutBuffer = lastNewline >= 0 ? chunk.slice(lastNewline + 1) : '';
      return;
    }
    this._stdoutBuffer += chunk;

    let newlineIndex = this._stdoutBuffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const rawLine = this._stdoutBuffer.slice(0, newlineIndex);
      this._stdoutBuffer = this._stdoutBuffer.slice(newlineIndex + 1);
      this.handleStdoutLine(rawLine);
      newlineIndex = this._stdoutBuffer.indexOf('\n');
    }
  }

  private handleStdoutLine(rawLine: string): void {
    const trimmed = rawLine.replace(/\r$/, '').trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Ignore stray non-JSON stdout banner/log lines safely.
      return;
    }
    if (!isRecord(parsed)) return;

    const hasId = parsed.id !== undefined && parsed.id !== null;
    const method = typeof parsed.method === 'string' ? parsed.method : null;

    // 1. Response to one of our outgoing JSON-RPC requests.
    if (hasId && !method && ('result' in parsed || 'error' in parsed)) {
      this.handleRpcResponse(parsed.id as JsonRpcId, parsed.result, parsed.error);
      return;
    }

    // 2. Server-initiated JSON-RPC request (must reply so headless mode never deadlocks).
    if (hasId && method) {
      this.handleServerRequest(parsed.id as JsonRpcId, method, parsed.params);
      return;
    }

    // 3. Server notification.
    if (method) {
      this.handleServerNotification(method, parsed.params);
    }
  }

  private handleRpcResponse(id: JsonRpcId, result: unknown, rpcError: unknown): void {
    const key = String(id);
    const pending = this._pendingRequests.get(key);
    if (!pending) return;
    this._pendingRequests.delete(key);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }

    if (rpcError !== undefined && rpcError !== null) {
      const errObj = isRecord(rpcError) ? rpcError : null;
      const rpcCode = typeof errObj?.code === 'number' ? errObj.code : undefined;
      const rawMessage =
        readNonEmptyString(errObj?.message)
        ?? `JSON-RPC ${pending.method} failed`;
      pending.reject(
        new CodexAppServerError(
          'RPC_ERROR',
          redactSensitiveText(rawMessage, this._env),
          { rpcCode },
        ),
      );
      return;
    }

    pending.resolve(result);
  }

  private handleServerRequest(id: JsonRpcId, method: string, _params: unknown): void {
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        this.writeJsonMessage({
          jsonrpc: '2.0',
          id,
          result: {
            decision: this._bypassPermissions ? 'acceptForSession' : 'decline',
          },
        });
        return;

      case 'applyPatchApproval':
      case 'execCommandApproval':
        this.writeJsonMessage({
          jsonrpc: '2.0',
          id,
          result: {
            decision: this._bypassPermissions ? 'approved_for_session' : 'denied',
          },
        });
        return;

      case 'item/permissions/requestApproval':
        this.writeJsonMessage({
          jsonrpc: '2.0',
          id,
          result: {
            permissions: {},
            scope: 'turn',
          },
        });
        return;

      case 'item/tool/requestUserInput':
        this.writeJsonMessage({
          jsonrpc: '2.0',
          id,
          result: {
            answers: {},
          },
        });
        return;

      case 'mcpServer/elicitation/request':
        this.writeJsonMessage({
          jsonrpc: '2.0',
          id,
          result: {
            action: 'decline',
            content: null,
            _meta: null,
          },
        });
        return;

      default:
        this.writeJsonMessage({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Headless client does not handle server request: ${method}`,
          },
        });
    }
  }

  private handleServerNotification(method: string, params: unknown): void {
    const rec = isRecord(params) ? params : {};

    switch (method) {
      case 'turn/started': {
        const threadId = readNonEmptyString(rec.threadId);
        if (threadId && this._sessionId && threadId !== this._sessionId) return;
        const turnRec = isRecord(rec.turn) ? rec.turn : null;
        const turnId = readNonEmptyString(turnRec?.id) ?? readNonEmptyString(rec.turnId);
        if (this._activeTurn && !this._activeTurn.completed && turnId && !this._activeTurn.turnId) {
          this._activeTurn.turnId = turnId;
          if (this._activeTurn.interruptRequested && !this._activeTurn.interruptSent && this._sessionId) {
            void this.dispatchTurnInterrupt(this._sessionId, this._activeTurn);
          }
        }
        this.touchActivity('turn started');
        return;
      }

      case 'item/started':
      case 'item/completed': {
        const phase = method === 'item/started' ? 'started' : 'completed';
        const threadId = readNonEmptyString(rec.threadId);
        if (threadId && this._sessionId && threadId !== this._sessionId) return;
        const turnId = readNonEmptyString(rec.turnId);
        const item = isRecord(rec.item) ? rec.item : null;
        const itemType = readNonEmptyString(item?.type) ?? 'item';
        const itemId = readNonEmptyString(item?.id);
        this.touchActivity(describeItemActivity(itemType, phase));
        if (this._onItemEvent) {
          try {
            this._onItemEvent({ phase, threadId, turnId, itemType, itemId });
          } catch {
            // Isolate observer callback failures.
          }
        }
        return;
      }

      case 'error': {
        const threadId = readNonEmptyString(rec.threadId);
        if (threadId && this._sessionId && threadId !== this._sessionId) return;
        const turnId = readNonEmptyString(rec.turnId);
        const willRetry = rec.willRetry === true;
        const errRec = isRecord(rec.error) ? rec.error : null;
        const rawMessage =
          readNonEmptyString(errRec?.message)
          ?? readNonEmptyString(rec.message)
          ?? 'Codex app-server reported an error';
        const cleanMessage = redactSensitiveText(rawMessage, this._env);
        this.touchActivity(willRetry ? 'retrying after error' : 'error');
        if (
          this._activeTurn
          && !this._activeTurn.completed
          && (!this._activeTurn.turnId || !turnId || this._activeTurn.turnId === turnId)
        ) {
          this._activeTurn.lastErrorMessage = cleanMessage;
        }
        return;
      }

      case 'turn/completed': {
        const threadId = readNonEmptyString(rec.threadId);
        if (threadId && this._sessionId && threadId !== this._sessionId) return;
        const turnRec = isRecord(rec.turn) ? rec.turn : null;
        const turnId = readNonEmptyString(turnRec?.id) ?? readNonEmptyString(rec.turnId);
        const status = readNonEmptyString(turnRec?.status);
        const errRec = isRecord(turnRec?.error) ? turnRec.error : null;
        const turnErrorMessage = readNonEmptyString(errRec?.message);

        const activeTurn = this._activeTurn;
        if (!activeTurn || activeTurn.completed) {
          return;
        }
        if (activeTurn.turnId && turnId && activeTurn.turnId !== turnId) {
          return;
        }
        if (turnId && this._earlyCompletedTurnIds.has(turnId)) {
          return;
        }
        if (turnId) {
          activeTurn.turnId = turnId;
          this._earlyCompletedTurnIds.add(turnId);
        }

        let outcome: HeadlessTurnOutcome;
        if (status === 'interrupted') {
          outcome = 'interrupted';
        } else if (status === 'failed') {
          outcome = 'error';
        } else if (status === 'completed') {
          outcome = 'completed';
        } else {
          outcome = turnErrorMessage ? 'error' : 'completed';
        }

        const errorMessage =
          outcome === 'error'
            ? redactSensitiveText(
                turnErrorMessage ?? activeTurn.lastErrorMessage ?? 'Codex turn failed',
                this._env,
              )
            : undefined;

        this.finalizeActiveTurn(activeTurn, outcome, errorMessage);
        return;
      }

      default:
        // Stream deltas / status notifications refresh activity timestamp when busy.
        if (this._activeTurn && !this._activeTurn.completed) {
          this._lastActivityAt = this._now();
        }
    }
  }

  private finalizeActiveTurn(
    activeTurn: ActiveTurnState,
    outcome: HeadlessTurnOutcome,
    errorMessage?: string,
  ): void {
    if (activeTurn.completed) return;
    activeTurn.completed = true;

    if (this._activeTurn === activeTurn) {
      this._activeTurn = null;
    }
    this._activeChannelId = null;

    if (this._state === 'busy') {
      this.setState('idle');
    }
    this.touchActivity(`turn ${outcome}`);

    const event: CodexTurnCompletedEvent = {
      provider: 'codex',
      sessionId: this._sessionId,
      ...(activeTurn.agentId ? { agentId: activeTurn.agentId } : {}),
      channelId: activeTurn.channelId,
      outcome,
      ...(errorMessage ? { errorMessage: redactSensitiveText(errorMessage, this._env) } : {}),
    };

    activeTurn.resolveCompletion(event);

    if (this._onTurnCompleted) {
      try {
        this._onTurnCompleted(event);
      } catch {
        // Isolate observer callback failures.
      }
    }
    if (activeTurn.onTurnCompleted && activeTurn.onTurnCompleted !== this._onTurnCompleted) {
      try {
        activeTurn.onTurnCompleted(event);
      } catch {
        // Isolate observer callback failures.
      }
    }
  }

  private finalizeProcessExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ): void {
    const wasStopping = this._state === 'stopping';
    const wasAlreadyExited = this._state === 'exited';

    this._child = null;
    this._pid = null;
    this._initialized = false;
    this.setState('exited');

    const exitSummary = spawnError
      ? `Codex app-server error: ${redactSensitiveText(spawnError.message, this._env)}`
      : `Codex app-server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
          this._stderrTail.trim() ? `: ${this._stderrTail.trim()}` : ''
        }`;

    // Reject all in-flight RPC requests cleanly so callers never hang.
    if (this._pendingRequests.size > 0) {
      const pendingList = Array.from(this._pendingRequests.values());
      this._pendingRequests.clear();
      for (const pending of pendingList) {
        if (pending.timer) {
          clearTimeout(pending.timer);
        }
        pending.reject(
          new CodexAppServerError(
            wasStopping ? 'RUNNER_CLOSED' : 'PROCESS_EXITED',
            exitSummary,
            spawnError ? { cause: spawnError } : undefined,
          ),
        );
      }
    }

    // Settle any active turn cleanly on unexpected crash or stop.
    if (this._activeTurn && !this._activeTurn.completed) {
      const activeTurn = this._activeTurn;
      const interrupted = wasStopping || activeTurn.interruptRequested;
      this.finalizeActiveTurn(
        activeTurn,
        interrupted ? 'interrupted' : 'error',
        interrupted ? undefined : exitSummary,
      );
    } else {
      this._activeChannelId = null;
    }

    if (this._resolveExit) {
      const resolve = this._resolveExit;
      this._resolveExit = null;
      resolve();
    }

    if (!wasAlreadyExited && !this._exitNotified) {
      this._exitNotified = true;
      if (this._onExit) {
        try {
          this._onExit({
            runnerKey: this.runnerKey,
            sessionId: this._sessionId,
            code,
            signal,
            unexpected: !wasStopping,
          });
        } catch {
          // Isolate observer callback failures.
        }
      }
    }
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!this._child || !this._child.stdin || this._child.stdin.destroyed) {
      return Promise.reject(
        new CodexAppServerError('RUNNER_CLOSED', `Cannot send ${method}: Codex app-server stdin is closed`),
      );
    }

    const id = this._nextRpcId++;
    const key = String(id);

    return new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const entry = this._pendingRequests.get(key);
              if (!entry) return;
              this._pendingRequests.delete(key);
              entry.reject(
                new CodexAppServerError(
                  'RPC_TIMEOUT',
                  `Codex app-server request ${method} timed out after ${timeoutMs}ms`,
                ),
              );
            }, timeoutMs)
          : null;
      timer?.unref?.();

      this._pendingRequests.set(key, { method, resolve, reject, timer });

      const written = this.writeJsonMessage({
        jsonrpc: '2.0',
        id,
        method,
        params,
      });

      if (!written) {
        const entry = this._pendingRequests.get(key);
        if (entry) {
          this._pendingRequests.delete(key);
          if (entry.timer) clearTimeout(entry.timer);
        }
        reject(
          new CodexAppServerError('RUNNER_CLOSED', `Failed to write JSON-RPC ${method} to Codex app-server`),
        );
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeJsonMessage({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  private writeJsonMessage(payload: Record<string, unknown>): boolean {
    const stdin = this._child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }
}

export function createCodexAppServerRunner(
  options: CodexAppServerRunnerOptions,
): CodexAppServerRunner {
  return new CodexAppServerRunner(options);
}

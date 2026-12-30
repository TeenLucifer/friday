import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import {
  DEFAULT_HEADLESS_INTERRUPT_TIMEOUT_MS,
  DEFAULT_HEADLESS_TAKEOVER_TIMEOUT_MS,
} from '@shared/headless-runtime-contract.js';
import { redactMcpActorTokens } from '@/modules/auth/index.js';
import {
  buildProviderModelLaunchArgs,
  findExecutableInPath,
  sanitizeAddDirs,
  validateSafeSessionId,
} from '@/modules/providers/index.js';
import { buildAugmentedCliEnv } from '@/shared/cli-paths.js';

import type {
  HeadlessProviderRunner,
  HeadlessRunnerExitInfo,
  HeadlessRunnerFactory,
  HeadlessRunnerInterruptOptions,
  HeadlessRunnerLaunchConfig,
  HeadlessRunnerState,
  HeadlessRunnerStopOptions,
  HeadlessTurnCompletedInfo,
  HeadlessTurnInput,
  HeadlessTurnOutcome,
  StreamJsonProvider,
} from './headless.types.js';

const MAX_STDOUT_LINE_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = 4 * 1024;
const POST_EXIT_CLOSE_FALLBACK_MS = 500;
const MAX_ERROR_MESSAGE_CHARS = 500;
const MAX_ACTIVITY_LABEL_CHARS = 120;

export type ResolvedStreamJsonCommand = {
  command: string;
  prefixArgs?: string[];
};

export type StreamJsonRunnerOptions = {
  platform?: NodeJS.Platform;
  now?: () => number;
  resolveCommand?: (
    provider: StreamJsonProvider,
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
  ) => ResolvedStreamJsonCommand | null;
  spawnImpl?: typeof spawn;
};

export type ParsedStreamJsonFrame = {
  type: string | null;
  subtype: string | null;
  status: string | null;
  sessionId: string | null;
  isResult: boolean;
  outcome: HeadlessTurnOutcome | null;
  errorMessage?: string;
  activityLabel: string | null;
};

function isStreamJsonProvider(provider: string): provider is StreamJsonProvider {
  return provider === 'claude' || provider === 'agy';
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function quoteWinCmdArg(arg: string): string {
  if (!/[\s"&|<>^()!%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""').replace(/%/g, '%%')}"`;
}

function extractSessionIdFromRecord(record: Record<string, unknown>): string | null {
  const directCandidates: unknown[] = [
    record.session_id,
    record.conversation_id,
    record.sessionId,
    record.conversationId,
  ];
  const nestedContainers = [
    asRecord(record.data),
    asRecord(record.result),
    asRecord(record.init),
    asRecord(record.step_update),
  ];
  for (const nested of nestedContainers) {
    if (!nested) continue;
    directCandidates.push(
      nested.session_id,
      nested.conversation_id,
      nested.sessionId,
      nested.conversationId,
    );
  }
  const nestedSession = asRecord(record.session);
  if (nestedSession) {
    directCandidates.push(nestedSession.id, nestedSession.session_id);
  }
  const nestedConversation = asRecord(record.conversation);
  if (nestedConversation) {
    directCandidates.push(nestedConversation.id, nestedConversation.conversation_id);
  }

  for (const candidate of directCandidates) {
    if (typeof candidate !== 'string') continue;
    const valid = validateSafeSessionId(candidate);
    if (valid) return valid;
  }
  return null;
}

function collectErrorCandidatesFromRecord(source: Record<string, unknown>, candidates: string[]): void {
  const directError = source.error;
  if (typeof directError === 'string' && directError.trim()) {
    candidates.push(directError.trim());
  } else {
    const errObj = asRecord(directError);
    const errMsg = readTrimmedString(errObj?.message) ?? readTrimmedString(errObj?.error);
    if (errMsg) candidates.push(errMsg);
  }

  const directMessage = readTrimmedString(source.message);
  if (directMessage) candidates.push(directMessage);

  if (Array.isArray(source.errors)) {
    for (const item of source.errors) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push(item.trim());
      } else {
        const itemObj = asRecord(item);
        const itemMsg = readTrimmedString(itemObj?.message) ?? readTrimmedString(itemObj?.error);
        if (itemMsg) candidates.push(itemMsg);
      }
    }
  }
}

function extractErrorMessageFromResult(record: Record<string, unknown>): string | undefined {
  const candidates: string[] = [];
  collectErrorCandidatesFromRecord(record, candidates);

  const nestedResult = asRecord(record.result);
  if (nestedResult) {
    collectErrorCandidatesFromRecord(nestedResult, candidates);
  }

  const resultText = readTrimmedString(record.result);
  if (resultText) candidates.push(resultText);

  const finishedReason =
    readTrimmedString(record.finished_reason)
    ?? readTrimmedString(nestedResult?.finished_reason);
  if (finishedReason) candidates.push(finishedReason);

  if (candidates.length === 0) return undefined;
  return redactMcpActorTokens(candidates[0]!).slice(0, MAX_ERROR_MESSAGE_CHARS);
}

/**
 * Formats a single bidirectional `stream-json` NDJSON user turn line:
 * - Claude Code (`claude -p --input-format stream-json --output-format stream-json --verbose`):
 *   `{"type":"user","message":{"role":"user","content":...}}\n`
 * - AGY (`agy --input-format stream-json --output-format stream-json`):
 *   `{"event":"user","message":{"role":"user","content":...}}\n`
 */
export function formatStreamJsonUserTurnMessage(
  prompt: string,
  provider: StreamJsonProvider = 'claude',
): string {
  const payload =
    provider === 'agy'
      ? {
          event: 'user',
          message: {
            role: 'user',
            content: prompt,
          },
        }
      : {
          type: 'user',
          message: {
            role: 'user',
            content: prompt,
          },
        };
  return `${JSON.stringify(payload)}\n`;
}

/**
 * Parses one NDJSON stdout line from Claude Code (`type`) or AGY (`event`) `stream-json` mode.
 * Returns `null` for blank or non-JSON lines (e.g. startup noise).
 */
export function parseStreamJsonLine(rawLine: string): ParsedStreamJsonFrame | null {
  const trimmed = rawLine.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const record = asRecord(parsed);
  if (!record) return null;

  const type =
    readTrimmedString(record.type)?.toLowerCase()
    ?? readTrimmedString(record.event)?.toLowerCase()
    ?? null;
  const nestedResult = asRecord(record.result);
  const nestedStepUpdate = asRecord(record.step_update);
  const subtype =
    readTrimmedString(record.subtype)?.toLowerCase()
    ?? readTrimmedString(nestedResult?.subtype)?.toLowerCase()
    ?? null;
  const statusRaw =
    readTrimmedString(record.status)
    ?? readTrimmedString(nestedResult?.status);
  const status = statusRaw ? statusRaw.toUpperCase() : null;
  const finishedReason =
    (
      readTrimmedString(record.finished_reason)
      ?? readTrimmedString(nestedResult?.finished_reason)
    )?.toLowerCase() ?? null;
  const sessionId = extractSessionIdFromRecord(record);

  if (type === 'result') {
    const isInterrupted =
      subtype === 'interrupted'
      || subtype === 'cancelled'
      || subtype === 'canceled'
      || status === 'INTERRUPTED'
      || status === 'CANCELLED'
      || status === 'CANCELED'
      || finishedReason === 'interrupted'
      || finishedReason === 'cancelled'
      || finishedReason === 'canceled';
    const isError =
      !isInterrupted
      && (
        record.is_error === true
        || nestedResult?.is_error === true
        || subtype === 'error'
        || status === 'ERROR'
        || status === 'FAILED'
        || finishedReason === 'error'
        || finishedReason === 'print_timeout'
        || Boolean(readTrimmedString(nestedResult?.error))
      );
    const outcome: HeadlessTurnOutcome = isInterrupted
      ? 'interrupted'
      : isError
        ? 'error'
        : 'completed';
    const errorMessage = outcome === 'error' ? extractErrorMessageFromResult(record) : undefined;
    return {
      type,
      subtype,
      status,
      sessionId,
      isResult: true,
      outcome,
      ...(errorMessage ? { errorMessage } : {}),
      activityLabel: `result:${outcome}`,
    };
  }

  let activityLabel: string | null = null;
  if (type) {
    const stepType = readTrimmedString(nestedStepUpdate?.step_type);
    const toolName =
      readTrimmedString(record.name)
      ?? readTrimmedString(asRecord(record.tool)?.name);
    const label = subtype
      ? `${type}:${subtype}`
      : stepType
        ? `${type}:${stepType}`
        : toolName
          ? `${type}:${toolName}`
          : type;
    activityLabel = redactMcpActorTokens(label).slice(0, MAX_ACTIVITY_LABEL_CHARS);
  }

  return {
    type,
    subtype,
    status,
    sessionId,
    isResult: false,
    outcome: null,
    activityLabel,
  };
}

/**
 * Builds verified CLI flags for Claude Code / AGY headless `stream-json` execution.
 * Rejects invalid `sessionId` values and enforces `requireResume` before spawning.
 */
export function buildStreamJsonLaunchArgs(config: {
  provider: StreamJsonProvider;
  sessionId?: string | null;
  requireResume?: boolean;
  addDirs?: string[];
  bypassPermissions?: boolean;
  model?: string | null;
  reasoningEffort?: string | null;
}): string[] {
  const rawSessionId = typeof config.sessionId === 'string' ? config.sessionId.trim() : '';
  const safeSessionId = rawSessionId ? validateSafeSessionId(rawSessionId) : null;
  if (rawSessionId && !safeSessionId) {
    throw new Error(`Invalid sessionId supplied for headless ${config.provider} runner.`);
  }
  if (config.requireResume && !safeSessionId) {
    throw new Error(
      `Cannot start headless ${config.provider} runner with requireResume=true without a valid sessionId.`,
    );
  }

  const args: string[] =
    config.provider === 'claude'
      ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
      : ['--input-format', 'stream-json', '--output-format', 'stream-json'];

  if (safeSessionId) {
    args.push('--resume', safeSessionId);
  }
  if (config.bypassPermissions) {
    args.push('--dangerously-skip-permissions');
  }

  args.push(
    ...buildProviderModelLaunchArgs(config.provider, {
      model: config.model,
      reasoningEffort: config.reasoningEffort,
    }),
  );

  for (const dir of sanitizeAddDirs(config.addDirs)) {
    args.push('--add-dir', dir);
  }

  return args;
}

function defaultResolveStreamJsonCommand(
  provider: StreamJsonProvider,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ResolvedStreamJsonCommand | null {
  const commands =
    provider === 'claude'
      ? ['claude']
      : ['agy', 'antigravity-cli', 'antigravity'];
  const binaryPath = findExecutableInPath(commands, env, platform);
  if (!binaryPath) return null;
  return { command: binaryPath };
}

function killProcessTreeBestEffort(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL',
  platform: NodeJS.Platform,
  detachedPosixGroup: boolean,
): void {
  const pid = child.pid;
  if (!pid || pid <= 0) {
    try {
      child.kill(signal);
    } catch {
      // Ignore already-exited child.
    }
    return;
  }

  if (platform === 'win32') {
    if (signal === 'SIGKILL') {
      try {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.unref();
      } catch {
        // Fallback below.
      }
    }
    try {
      child.kill();
    } catch {
      // Ignore already-exited child.
    }
    return;
  }

  if (detachedPosixGroup) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child kill when process group is already gone or mocked.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore already-exited child.
  }
}

/**
 * Bidirectional NDJSON `stream-json` runner for Claude Code and AGY headless execution.
 *
 * Invariants:
 * - Never writes to chat DB or synthesizes chat messages; assistant output only updates
 *   lightweight activity metadata while the agent replies explicitly via `friday chat send`.
 * - Immediately binds `session_id` / `conversation_id` from stdout (`onSessionBound`).
 * - Immediately transitions `busy -> idle` upon receiving `type === 'result'` (`onTurnCompleted`).
 * - Strictly redacts `FRIDAY_ACTOR_TOKEN` (`fmat1.*`) from all surfaced diagnostics/errors.
 */
export class StreamJsonRunner implements HeadlessProviderRunner {
  readonly runnerKey: string;
  readonly provider: StreamJsonProvider;

  private readonly config: HeadlessRunnerLaunchConfig;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly resolveCommand: (
    provider: StreamJsonProvider,
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
  ) => ResolvedStreamJsonCommand | null;
  private readonly spawnImpl: typeof spawn;

  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private detachedPosixGroup = false;
  private _state: HeadlessRunnerState = 'starting';
  private _busy = false;
  private _sessionId: string | null = null;
  private _activeChannelId: string | null = null;
  private _lastActivity: string | null = null;
  private _lastActivityAt: number;

  private announcedSessionId: string | null = null;
  private activeTurnOnSessionBound: ((sessionId: string) => void) | null = null;
  private activeTurnOnCompleted: ((info: HeadlessTurnCompletedInfo) => void) | null = null;
  private hasUnsettledTurn = false;
  private interruptRequested = false;
  private stopRequested = false;
  private exitFinalized = false;

  private stdoutDecoder = new StringDecoder('utf8');
  private stdoutLineBuffer = '';
  private stderrTail = '';

  private exitInfo: HeadlessRunnerExitInfo | null = null;
  private postExitCloseTimer: ReturnType<typeof setTimeout> | null = null;
  private exitPromise: Promise<void>;
  private resolveExitPromise!: () => void;
  private stopPromise: Promise<void> | null = null;
  private turnWaiters = new Set<() => void>();

  constructor(config: HeadlessRunnerLaunchConfig, options: StreamJsonRunnerOptions = {}) {
    if (!isStreamJsonProvider(config.provider)) {
      throw new Error(`StreamJsonRunner only supports "claude" and "agy", got "${config.provider}".`);
    }
    this.config = config;
    this.runnerKey = config.runnerKey;
    this.provider = config.provider;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => Date.now());
    this.resolveCommand = options.resolveCommand ?? defaultResolveStreamJsonCommand;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this._lastActivityAt = this.now();

    const preSession = config.sessionId ? validateSafeSessionId(config.sessionId) : null;
    this._sessionId = preSession;
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExitPromise = resolve;
    });
  }

  get pid(): number | null {
    return typeof this.child?.pid === 'number' && this.child.pid > 0 ? this.child.pid : null;
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  get state(): HeadlessRunnerState {
    return this._state;
  }

  get busy(): boolean {
    return this._busy;
  }

  get activeChannelId(): string | null {
    return this._activeChannelId;
  }

  get lastActivity(): string | null {
    return this._lastActivity;
  }

  get lastActivityAt(): number {
    return this._lastActivityAt;
  }

  async start(): Promise<void> {
    if (this.child) return;
    if (this._state === 'exited' || this.stopRequested) {
      throw new Error(`Cannot start stopped headless ${this.provider} runner "${this.runnerKey}".`);
    }

    const launchArgs = buildStreamJsonLaunchArgs({
      provider: this.provider,
      sessionId: this.config.sessionId,
      requireResume: this.config.requireResume,
      addDirs: this.config.addDirs,
      bypassPermissions: this.config.bypassPermissions,
      model: this.config.model,
      reasoningEffort: this.config.reasoningEffort,
    });

    const explicitHome =
      this.config.env.HOME?.trim()
      || this.config.env.USERPROFILE?.trim()
      || undefined;
    const spawnEnv = buildAugmentedCliEnv({
      env: this.config.env,
      platform: this.platform,
      ...(explicitHome ? { homeDir: explicitHome } : {}),
    });

    const resolved = this.resolveCommand(this.provider, spawnEnv, this.platform);
    if (!resolved) {
      this._state = 'exited';
      this.exitFinalized = true;
      this.resolveExitPromise();
      throw new Error(`Executable not found for headless provider "${this.provider}".`);
    }

    if (this.stopRequested) {
      this._state = 'exited';
      this.exitFinalized = true;
      this.resolveExitPromise();
      throw new Error(`Headless ${this.provider} runner "${this.runnerKey}" stopped before spawn.`);
    }

    const fullArgs = [...(resolved.prefixArgs ?? []), ...launchArgs];
    const useWinCmdShell = this.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolved.command);
    const spawnArgs = useWinCmdShell ? fullArgs.map(quoteWinCmdArg) : fullArgs;
    const detachedPosix = this.platform !== 'win32';

    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = this.spawnImpl(resolved.command, spawnArgs, {
        cwd: this.config.cwd,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: useWinCmdShell,
        detached: detachedPosix,
      }) as ChildProcessByStdio<Writable, Readable, Readable>;
    } catch (error) {
      const sanitized = new Error(
        this.redactText(error instanceof Error ? error.message : String(error)),
      );
      this._state = 'exited';
      this.exitFinalized = true;
      this.resolveExitPromise();
      throw sanitized;
    }

    this.child = child;
    this.detachedPosixGroup = detachedPosix;
    this._lastActivityAt = this.now();
    this._lastActivity = 'spawned';

    // Wait for either the `spawn` event or an immediate startup `error` (e.g. ENOENT).
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onSpawn = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        const sanitized = new Error(this.redactText(err.message));
        this.exitInfo = { code: null, signal: null, error: sanitized };
        this.finalizeExit();
        reject(sanitized);
      };
      const cleanup = () => {
        child.off('spawn', onSpawn);
        child.off('error', onError);
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
    });

    this.attachChildListeners(child);

    if (this.stopRequested || this.exitFinalized) {
      await this.stop({ force: true });
      throw new Error(`Headless ${this.provider} runner "${this.runnerKey}" stopped during startup.`);
    }

    this._state = 'idle';
  }

  async sendTurn(input: HeadlessTurnInput): Promise<void> {
    if (!this.child) {
      await this.start();
    }
    const child = this.child;
    if (!child || this._state === 'exited' || this._state === 'stopping' || this.stopRequested) {
      throw new Error(`Headless ${this.provider} runner "${this.runnerKey}" is not accepting turns (state=${this._state}).`);
    }
    if (this._busy) {
      throw new Error(`Headless ${this.provider} runner "${this.runnerKey}" is already busy.`);
    }
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error(`Headless ${this.provider} runner "${this.runnerKey}" stdin is closed.`);
    }

    const wireLine = formatStreamJsonUserTurnMessage(input.prompt, this.provider);

    this._busy = true;
    this._state = 'busy';
    this._activeChannelId = input.channelId ?? null;
    this._lastActivityAt = this.now();
    this._lastActivity = 'turn_dispatched';
    this.hasUnsettledTurn = true;
    this.interruptRequested = false;
    this.activeTurnOnSessionBound = input.onSessionBound ?? null;
    this.activeTurnOnCompleted = input.onTurnCompleted ?? null;

    const rollbackUndeliveredTurn = () => {
      this.hasUnsettledTurn = false;
      this._busy = false;
      this._activeChannelId = null;
      this.activeTurnOnSessionBound = null;
      this.activeTurnOnCompleted = null;
      if (this._state === 'busy') {
        this._state = 'idle';
      }
      this.notifyTurnWaiters();
    };

    await new Promise<void>((resolve, reject) => {
      try {
        child.stdin.write(wireLine, 'utf8', (err) => {
          if (err) {
            const sanitized = new Error(this.redactText(err.message));
            if (this.hasUnsettledTurn) {
              rollbackUndeliveredTurn();
            }
            reject(sanitized);
            return;
          }
          resolve();
        });
      } catch (err) {
        const sanitized = new Error(
          this.redactText(err instanceof Error ? err.message : String(err)),
        );
        if (this.hasUnsettledTurn) {
          rollbackUndeliveredTurn();
        }
        reject(sanitized);
      }
    });
  }

  async interrupt(options: HeadlessRunnerInterruptOptions = {}): Promise<boolean> {
    if (!this.child || this._state === 'exited') {
      return false;
    }
    if (!this._busy && !this.hasUnsettledTurn) {
      return false;
    }

    const timeoutMs = Math.max(
      100,
      options.timeoutMs ?? DEFAULT_HEADLESS_INTERRUPT_TIMEOUT_MS,
    );
    this.interruptRequested = true;
    this._lastActivityAt = this.now();
    this._lastActivity = 'interrupt_requested';

    if (this.platform === 'win32') {
      // Windows non-console children lack POSIX SIGINT turn cancellation; stop cleanly so locks release.
      await this.stop({ force: true, timeoutMs });
      return true;
    }

    const turnSettledPromise = this.waitForTurnIdleOrExit();
    killProcessTreeBestEffort(this.child, 'SIGINT', this.platform, this.detachedPosixGroup);

    const settledInTime = await this.raceWithTimeout(turnSettledPromise, timeoutMs);
    if (!settledInTime && (this._busy || this.hasUnsettledTurn)) {
      await this.stop({ force: true, timeoutMs: Math.min(timeoutMs, DEFAULT_HEADLESS_TAKEOVER_TIMEOUT_MS) });
    }
    return true;
  }

  async stop(options: HeadlessRunnerStopOptions = {}): Promise<void> {
    if (this.exitFinalized || this._state === 'exited') {
      return;
    }

    const force = options.force === true;
    const timeoutMs = Math.max(
      100,
      options.timeoutMs ?? DEFAULT_HEADLESS_TAKEOVER_TIMEOUT_MS,
    );

    if (this.stopPromise) {
      if (force && this.child) {
        killProcessTreeBestEffort(this.child, 'SIGKILL', this.platform, this.detachedPosixGroup);
      }
      return this.stopPromise;
    }

    this.stopRequested = true;
    if (this._busy || this.hasUnsettledTurn) {
      this.interruptRequested = true;
    }
    this._state = 'stopping';
    this._lastActivityAt = this.now();
    this._lastActivity = force ? 'stopping:force' : 'stopping:graceful';

    const child = this.child;
    if (!child) {
      this.finalizeExit();
      return;
    }

    this.stopPromise = (async () => {
      try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          try {
            child.stdin.end();
          } catch {
            // Ignore closed stdin.
          }
        }

        if (force) {
          killProcessTreeBestEffort(child, 'SIGTERM', this.platform, this.detachedPosixGroup);
          const termWaitMs = Math.max(100, Math.min(Math.floor(timeoutMs * 0.6), 1_500));
          const exitedOnTerm = await this.raceWithTimeout(this.exitPromise, termWaitMs);
          if (!exitedOnTerm && !this.exitFinalized) {
            killProcessTreeBestEffort(child, 'SIGKILL', this.platform, this.detachedPosixGroup);
            const killWaitMs = Math.max(100, timeoutMs - termWaitMs);
            await this.raceWithTimeout(this.exitPromise, killWaitMs);
          }
        } else {
          const eofWaitMs = Math.max(50, Math.min(Math.floor(timeoutMs * 0.25), 500));
          const exitedOnEof = await this.raceWithTimeout(this.exitPromise, eofWaitMs);
          if (!exitedOnEof && !this.exitFinalized) {
            killProcessTreeBestEffort(child, 'SIGTERM', this.platform, this.detachedPosixGroup);
            const termWaitMs = Math.max(100, Math.floor((timeoutMs - eofWaitMs) * 0.65));
            const exitedOnTerm = await this.raceWithTimeout(this.exitPromise, termWaitMs);
            if (!exitedOnTerm && !this.exitFinalized) {
              killProcessTreeBestEffort(child, 'SIGKILL', this.platform, this.detachedPosixGroup);
              const killWaitMs = Math.max(100, timeoutMs - eofWaitMs - termWaitMs);
              await this.raceWithTimeout(this.exitPromise, killWaitMs);
            }
          }
        }

        if (!this.exitFinalized) {
          // Last-resort stream teardown so a leaked grandchild never wedges takeover/shutdown.
          this.destroyChildStreams(child);
          this.finalizeExit();
        }
      } finally {
        this.stopPromise = null;
      }
    })();

    return this.stopPromise;
  }

  private attachChildListeners(child: ChildProcessByStdio<Writable, Readable, Readable>): void {
    child.stdin.on('error', () => {
      // Absorb EPIPE when child terminates concurrently with stdin write/end.
    });

    child.stdout.on('data', (chunk: Buffer | string) => {
      this.handleStdoutChunk(chunk);
    });

    child.stdout.on('end', () => {
      this.flushStdoutDecoder();
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (!text) return;
      this.stderrTail += text;
      if (this.stderrTail.length > MAX_STDERR_TAIL_BYTES) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_TAIL_BYTES);
      }
    });

    child.on('error', (err: Error) => {
      const sanitized = new Error(redactMcpActorTokens(err.message));
      if (!this.exitInfo) {
        this.exitInfo = { code: null, signal: null, error: sanitized };
      }
      this.finalizeExit();
    });

    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (!this.exitInfo) {
        this.exitInfo = { code, signal };
      }
      if (!this.exitFinalized && !this.postExitCloseTimer) {
        this.postExitCloseTimer = setTimeout(() => {
          this.postExitCloseTimer = null;
          if (!this.exitFinalized) {
            this.destroyChildStreams(child);
            this.finalizeExit();
          }
        }, POST_EXIT_CLOSE_FALLBACK_MS);
        this.postExitCloseTimer.unref?.();
      }
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (!this.exitInfo) {
        this.exitInfo = { code, signal };
      }
      this.flushStdoutDecoder();
      this.finalizeExit();
    });
  }

  private handleStdoutChunk(chunk: Buffer | string): void {
    const decoded = Buffer.isBuffer(chunk)
      ? this.stdoutDecoder.write(chunk)
      : String(chunk);
    if (!decoded) return;

    this.stdoutLineBuffer += decoded;
    if (this.stdoutLineBuffer.length > MAX_STDOUT_LINE_BUFFER_BYTES) {
      // Protect memory against unbounded non-newline output by keeping the latest complete tail.
      const lastNewline = this.stdoutLineBuffer.lastIndexOf('\n');
      this.stdoutLineBuffer =
        lastNewline >= 0 ? this.stdoutLineBuffer.slice(lastNewline + 1) : '';
    }

    let newlineIdx = this.stdoutLineBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.stdoutLineBuffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.stdoutLineBuffer = this.stdoutLineBuffer.slice(newlineIdx + 1);
      this.processStdoutLine(line);
      newlineIdx = this.stdoutLineBuffer.indexOf('\n');
    }
  }

  private flushStdoutDecoder(): void {
    const tail = this.stdoutDecoder.end();
    if (tail) {
      this.stdoutLineBuffer += tail;
    }
    if (this.stdoutLineBuffer.length > 0) {
      const remaining = this.stdoutLineBuffer.replace(/\r$/, '');
      this.stdoutLineBuffer = '';
      this.processStdoutLine(remaining);
    }
  }

  private processStdoutLine(line: string): void {
    const frame = parseStreamJsonLine(line);
    if (!frame) return;

    this._lastActivityAt = this.now();
    if (frame.activityLabel) {
      this._lastActivity = frame.activityLabel;
    }

    if (frame.sessionId) {
      this.bindSessionId(frame.sessionId);
    }

    if (frame.isResult && frame.outcome) {
      const effectiveOutcome: HeadlessTurnOutcome =
        this.interruptRequested ? 'interrupted' : frame.outcome;
      this.settleActiveTurn(
        effectiveOutcome,
        effectiveOutcome === 'error' ? frame.errorMessage : undefined,
      );
    }
  }

  private bindSessionId(validSessionId: string): void {
    const isNew = this._sessionId !== validSessionId;
    this._sessionId = validSessionId;
    if (!isNew && this.announcedSessionId === validSessionId) {
      return;
    }
    this.announcedSessionId = validSessionId;

    const callbacks: Array<(sessionId: string) => void> = [];
    if (this.config.onSessionBound) callbacks.push(this.config.onSessionBound);
    if (this.activeTurnOnSessionBound && this.activeTurnOnSessionBound !== this.config.onSessionBound) {
      callbacks.push(this.activeTurnOnSessionBound);
    }
    for (const cb of callbacks) {
      try {
        cb(validSessionId);
      } catch {
        // Isolate observer callback errors from the NDJSON reader loop.
      }
    }
  }

  private settleActiveTurn(outcome: HeadlessTurnOutcome, errorMessage?: string): void {
    if (!this.hasUnsettledTurn) return;

    this.hasUnsettledTurn = false;
    this._busy = false;
    const completedChannelId = this._activeChannelId;
    this._activeChannelId = null;
    this.interruptRequested = false;
    this._lastActivityAt = this.now();
    this._lastActivity = `result:${outcome}`;
    if (this._state !== 'stopping' && this._state !== 'exited') {
      this._state = 'idle';
    }

    const turnCb = this.activeTurnOnCompleted;
    this.activeTurnOnCompleted = null;
    this.activeTurnOnSessionBound = null;

    this.notifyTurnWaiters();

    const info: HeadlessTurnCompletedInfo = {
      provider: this.provider,
      sessionId: this._sessionId,
      ...(this.config.agentId ? { agentId: this.config.agentId } : {}),
      channelId: completedChannelId,
      outcome,
      ...(errorMessage ? { errorMessage: this.redactText(errorMessage).slice(0, MAX_ERROR_MESSAGE_CHARS) } : {}),
    };

    const completionCb = turnCb ?? this.config.onTurnCompleted;
    if (completionCb) {
      try {
        completionCb(info);
      } catch {
        // Never allow user callback exceptions to crash the runner event loop.
      }
    }
  }

  private finalizeExit(): void {
    if (this.exitFinalized) return;
    this.exitFinalized = true;

    if (this.postExitCloseTimer) {
      clearTimeout(this.postExitCloseTimer);
      this.postExitCloseTimer = null;
    }

    const info = this.exitInfo ?? { code: null, signal: null };
    this._state = 'exited';
    this._lastActivityAt = this.now();

    if (this.hasUnsettledTurn) {
      const wasInterrupted =
        this.interruptRequested
        || this.stopRequested
        || info.signal === 'SIGINT';
      const stderrSummary = this.redactText(this.stderrTail.trim());
      const errorMessage = wasInterrupted
        ? undefined
        : info.error?.message
          || (stderrSummary
            ? `Headless ${this.provider} process exited unexpectedly (code=${info.code ?? 'null'}, signal=${info.signal ?? 'null'}): ${stderrSummary}`
            : `Headless ${this.provider} process exited unexpectedly (code=${info.code ?? 'null'}, signal=${info.signal ?? 'null'})`);
      this.settleActiveTurn(wasInterrupted ? 'interrupted' : 'error', errorMessage);
    } else {
      this._busy = false;
      this._activeChannelId = null;
      this.notifyTurnWaiters();
    }

    this.resolveExitPromise();

    if (this.config.onExit) {
      try {
        this.config.onExit(info);
      } catch {
        // Ignore observer errors on teardown.
      }
    }
  }

  private redactText(raw: string): string {
    if (!raw) return raw;
    let out = redactMcpActorTokens(raw);
    const actorToken = this.config.env.FRIDAY_ACTOR_TOKEN?.trim();
    if (actorToken && actorToken.length >= 6 && out.includes(actorToken)) {
      out = out.split(actorToken).join('[REDACTED]');
    }
    return out;
  }

  private destroyChildStreams(child: ChildProcessByStdio<Writable, Readable, Readable>): void {
    try {
      child.stdout.destroy();
    } catch {
      // Ignore.
    }
    try {
      child.stderr.destroy();
    } catch {
      // Ignore.
    }
    try {
      child.stdin.destroy();
    } catch {
      // Ignore.
    }
  }

  private waitForTurnIdleOrExit(): Promise<void> {
    if (!this._busy && !this.hasUnsettledTurn) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.turnWaiters.add(resolve);
    });
  }

  private notifyTurnWaiters(): void {
    if (this.turnWaiters.size === 0) return;
    const waiters = Array.from(this.turnWaiters);
    this.turnWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  private raceWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(false);
      }, timeoutMs);
      timer.unref?.();

      void promise.then(() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/** Creates a `HeadlessRunnerFactory` backed by `StreamJsonRunner` for `claude` or `agy`. */
export function createStreamJsonRunnerFactory(
  options: StreamJsonRunnerOptions = {},
): HeadlessRunnerFactory {
  return (config: HeadlessRunnerLaunchConfig) => new StreamJsonRunner(config, options);
}

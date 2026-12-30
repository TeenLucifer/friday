import {
  createCodexAppServerRunner,
  type CodexAppServerRunnerOptions,
} from './codex-app-server.runner.js';
import {
  createHeadlessPoolService,
  type HeadlessPoolServiceOptions,
} from './headless-pool.service.js';
import type { HeadlessPoolService } from './headless.types.js';

export {
  CodexAppServerError,
  CodexAppServerRunner,
  createCodexAppServerRunner,
  resolveCodexAppServerCommand,
  type CodexAppServerErrorCode,
  type CodexAppServerRunnerOptions,
  type CodexCommandSpec,
  type CodexInterruptResult,
  type CodexItemEvent,
  type CodexRunnerExitEvent,
  type CodexSpawnFunction,
  type CodexStopOptions,
  type CodexTurnCompletedEvent,
  type CodexTurnRequest,
  type CodexTurnStartResult,
} from './codex-app-server.runner.js';
export {
  createHeadlessPoolService,
  type HeadlessPoolServiceOptions,
} from './headless-pool.service.js';
export type {
  HeadlessDispatchRequest,
  HeadlessDispatchResult,
  HeadlessInterruptResult,
  HeadlessInventoryItem,
  HeadlessPoolService,
  HeadlessProvider,
  HeadlessProviderRunner,
  HeadlessRunnerExitInfo,
  HeadlessRunnerFactory,
  HeadlessRunnerInterruptOptions,
  HeadlessRunnerInterruptReturn,
  HeadlessRunnerLaunchConfig,
  HeadlessRunnerQuery,
  HeadlessRunnerState,
  HeadlessRunnerStopOptions,
  HeadlessRuntimeBridge,
  HeadlessStatusSnapshot,
  HeadlessTakeoverQuery,
  HeadlessTakeoverResult,
  HeadlessTurnCompletedInfo,
  HeadlessTurnInput,
  HeadlessTurnOutcome,
  StreamJsonProvider,
} from './headless.types.js';
export {
  buildStreamJsonLaunchArgs,
  createStreamJsonRunnerFactory,
  formatStreamJsonUserTurnMessage,
  parseStreamJsonLine,
  StreamJsonRunner,
  type ParsedStreamJsonFrame,
  type ResolvedStreamJsonCommand,
  type StreamJsonRunnerOptions,
} from './stream-json.runner.js';

export type DefaultHeadlessPoolCodexOptions = Partial<
  Omit<
    CodexAppServerRunnerOptions,
    | 'runnerKey'
    | 'cwd'
    | 'env'
    | 'taskId'
    | 'agentId'
    | 'sessionId'
    | 'requireResume'
    | 'addDirs'
    | 'bypassPermissions'
    | 'model'
    | 'reasoningEffort'
    | 'serviceTier'
    | 'onSessionBound'
    | 'onTurnCompleted'
    | 'onExit'
  >
>;

export type DefaultHeadlessPoolServiceOptions = HeadlessPoolServiceOptions & {
  /** Optional extra defaults forwarded to `createCodexAppServerRunner` (e.g. custom commandLine/timeouts in tests). */
  codexOptions?: DefaultHeadlessPoolCodexOptions;
};

/**
 * Creates the production headless runner pool with all three native v3.7.1 providers wired:
 * - `claude` & `agy`: built-in bidirectional `StreamJsonRunner`
 * - `codex`: `CodexAppServerRunner` (`codex app-server` v2 JSON-RPC 2.0)
 */
export function createDefaultHeadlessPoolService(
  options: DefaultHeadlessPoolServiceOptions = {},
): HeadlessPoolService {
  const { codexOptions, ...poolOptions } = options;
  const pool = createHeadlessPoolService(poolOptions);
  if (!poolOptions.runnerFactories?.codex) {
    if (codexOptions) {
      pool.registerRunnerFactory('codex', (config) =>
        createCodexAppServerRunner({
          ...codexOptions,
          ...config,
        }),
      );
    } else {
      pool.registerRunnerFactory('codex', createCodexAppServerRunner);
    }
  }
  return pool;
}

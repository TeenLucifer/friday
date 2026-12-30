import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  deriveNodeDisplayName,
  getLocalMachineName,
  type NodesService,
  type StoredRemoteNode,
} from '@/modules/nodes/index.js';
import { clearAvailableProvidersCache } from '@/modules/providers/index.js';
import {
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
  collectGeminiQuota,
  collectOpenCodeQuota,
  collectPiQuota,
  DEFAULT_AGY_COLLECTOR_TIMEOUT_MS,
  DEFAULT_COLLECTOR_TIMEOUT_MS,
  defaultFetchJson,
  defaultIsCommandInstalled,
  type ExecCommandResult,
  type HttpJsonRequestOptions,
  type HttpJsonResponse,
  type QuotaCollectorContext,
} from '@/modules/quota/quota.collectors.js';
import {
  inspectProviderSessions,
  reopenProviderSessions,
  type QuotaActiveAccountMeta,
  type QuotaLastSwitchRecord,
  type QuotaSessionsManagerDependencies,
} from '@/modules/quota/quota.sessions.js';
import {
  isQuotaPoolProvider,
  isQuotaProviderId,
  QUOTA_TARGET_NODE_HEADER,
  resolveProviderQuotaEnabled,
  type ProviderQuotaSnapshot,
  type QuotaAccountMutationResponse,
  type QuotaAccountPoolState,
  type QuotaActivateAccountRequest,
  type QuotaActivateAccountResponse,
  type QuotaCachedSnapshot,
  type QuotaCaptureAccountRequest,
  type QuotaCreateApiAccountRequest,
  type QuotaDeleteAccountResponse,
  type QuotaIsolationMode,
  type QuotaOfficialLoginCancelResponse,
  type QuotaOfficialLoginFlowSnapshot,
  type QuotaOfficialLoginPasteRequest,
  type QuotaOfficialLoginStartRequest,
  type QuotaPoolProviderId,
  type QuotaProviderId,
  type QuotaProviderSessionSummary,
  type QuotaRefreshAccountRequest,
  type QuotaRefreshAccountResponse,
  type QuotaReopenSessionsRequest,
  type QuotaResponse,
  type QuotaScope,
  type QuotaSessionReopenResponse,
  type QuotaSettingsUpdateRequest,
  type QuotaSettingsUpdateResponse,
  type QuotaUpdateAccountRequest,
} from '@/modules/quota/quota.types.js';
import {
  normalizeQuotaError,
  QuotaControlError,
  sanitizeLaunchEnvPatch,
  type QuotaAccountVaultPort,
  type QuotaActiveCollectorTarget,
  type QuotaLaunchEnvPatch,
} from '@/modules/quota/quota.vault-port.js';
import { isTestEnvironment, resolveFridayDataDir } from '@/shared/data-dir.js';
import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import {
  getProviderAccountPoolCapabilities,
  isAgyLinuxIsolationAvailable,
} from '@/modules/quota/accounts/agy-login-linux.js';
import {
  createOfficialLoginManager,
  type OfficialLoginOptions,
} from '@/modules/quota/accounts/official-login.js';

const DEFAULT_CACHE_TTL_MS = 3 * 60 * 1000;
const DEFAULT_REMOTE_TIMEOUT_MS = 28_000;
const DEFAULT_OFFLINE_REMOTE_TIMEOUT_MS = 2_000;
const DEFAULT_AUTO_REOPEN_POLL_INTERVAL_MS = 2_000;
const DEFAULT_AUTO_REOPEN_MAX_DURATION_MS = 30 * 60 * 1000;
const DEFAULT_AUTO_REOPEN_IDLE_DEBOUNCE_TICKS = 2;
const DEFAULT_AUTO_SWITCH_COOLDOWN_MS = 60 * 1000;
const AGY_LOGIN_WATCH_DEBOUNCE_MS = 400;

const AGY_WATCHED_FILENAMES = new Set([
  'antigravity-unified-session',
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
  'config.json',
]);

function resolveIsolationModeForProvider(provider: QuotaPoolProviderId): QuotaIsolationMode {
  return provider === 'agy' ? 'native_slot' : 'directory';
}

const PROVIDER_SORT_ORDER: Record<QuotaProviderId, number> = {
  agy: 0,
  codex: 1,
  claude: 2,
  opencode: 3,
  pi: 4,
  gemini: 5,
};

const SUPPORTED_QUOTA_PROVIDER_IDS = new Set<string>(['agy', 'codex', 'claude', 'opencode', 'pi', 'gemini']);

export type QuotaServiceOptions = {
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes'>
    & Partial<Pick<NodesService, 'getSelfId' | 'onNodesChanged' | 'onNodeStatusChanged' | 'getLastKnownStatus'>>;
  accountVault?: QuotaAccountVaultPort | null;
  /** Disables default vault creation when `accountVault` is omitted (useful in tests). */
  disableDefaultAccountVault?: boolean;
  /** Optional override for probing AGY Linux private Secret Service availability (useful in tests). */
  isAgyLinuxIsolationAvailable?: (platform: string) => boolean;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  cacheTtlMs?: number;
  collectorTimeoutMs?: number;
  remoteTimeoutMs?: number;
  offlineRemoteTimeoutMs?: number;
  homeDir?: string;
  getLocalNodeName?: () => string;
  getLocalPlatform?: () => string;
  now?: () => Date;
  execCommand?: (
    command: string,
    args: string[],
    options: { timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string },
  ) => Promise<ExecCommandResult>;
  fetchJson?: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  readTextFile?: (filePath: string) => Promise<string>;
  findRecentCodexSessionFiles?: (sessionsDir: string, limit: number) => Promise<string[]>;
  isCommandInstalled?: (commands: readonly string[]) => boolean;
  readSystemProxy?: QuotaCollectorContext['readSystemProxy'];
  collectLocalSnapshots?: (ctx: QuotaCollectorContext) => Promise<ProviderQuotaSnapshot[]>;
  sessionsDeps?: QuotaSessionsManagerDependencies;
  officialLogin?: OfficialLoginOptions;
  /** Poll interval in ms for post-switch background auto-reopen watcher (default 2_000ms). */
  autoReopenPollIntervalMs?: number;
  /** Max lifetime in ms for a post-switch background auto-reopen watcher (default 30 min). */
  autoReopenMaxDurationMs?: number;
  /** Consecutive idle+draft-free ticks required before background auto-reopen triggers (default 2). */
  autoReopenIdleDebounceTicks?: number;
  /** Minimum cooldown in ms between automatic limit-triggered account switches per provider (default 60_000ms). */
  autoSwitchCooldownMs?: number;
  /** Enables lightweight filesystem watching for external AGY login changes (default true outside tests). */
  enableAgyLoginWatcher?: boolean;
};

type CacheEntry = {
  cachedAtMs: number;
  epochSignature: string;
  response: QuotaResponse;
};

function snapshotQualityRank(item: ProviderQuotaSnapshot): number {
  if (item.status === 'ok' && !item.stale) return 4;
  if (item.status === 'ok' && item.stale) return 3;
  if (item.status === 'unsupported') return 2;
  if (item.status === 'auth_expired' || item.status === 'error') return 1;
  return 0;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function preferBetterSnapshot(a: ProviderQuotaSnapshot, b: ProviderQuotaSnapshot): ProviderQuotaSnapshot {
  const rankDiff = snapshotQualityRank(a) - snapshotQualityRank(b);
  if (rankDiff !== 0) return rankDiff > 0 ? a : b;
  const msA = parseIsoMs(a.fetchedAt);
  const msB = parseIsoMs(b.fetchedAt);
  if (msA !== null && msB !== null && msA !== msB) {
    return msA > msB ? a : b;
  }
  if (msB !== null && msA === null) return b;
  return a;
}

/**
 * Normalizes aggregated local + remote quota snapshots:
 * - Preserves each machine's own AGY / Codex / Claude cards independently (never merges or drops cards across nodes);
 * - Deduplicates only duplicate `(nodeId, provider)` entries within the same node, keeping the healthier/fresher snapshot;
 * - Sorts deterministically by provider (AGY -> Codex -> Claude), local node first, then `nodeName`.
 */
export function normalizeAggregatedQuotaItems(
  rawItems: readonly ProviderQuotaSnapshot[],
  selfPeerId?: string | null,
): ProviderQuotaSnapshot[] {
  const byNodeAndProvider = new Map<string, ProviderQuotaSnapshot>();

  for (const item of rawItems) {
    const key = `${item.nodeId}\0${item.provider}`;
    const existing = byNodeAndProvider.get(key);
    if (existing) {
      byNodeAndProvider.set(key, preferBetterSnapshot(existing, item));
    } else {
      byNodeAndProvider.set(key, item);
    }
  }

  const normalized = [...byNodeAndProvider.values()];
  normalized.sort((a, b) => {
    const providerDiff = (PROVIDER_SORT_ORDER[a.provider] ?? 99) - (PROVIDER_SORT_ORDER[b.provider] ?? 99);
    if (providerDiff !== 0) return providerDiff;
    const aLocal = selfPeerId && a.nodeId === selfPeerId ? 0 : 1;
    const bLocal = selfPeerId && b.nodeId === selfPeerId ? 0 : 1;
    if (aLocal !== bLocal) return aLocal - bLocal;
    return a.nodeName.localeCompare(b.nodeName, 'zh-CN');
  });

  return normalized;
}

function computeAggregateLowestPercent(items: readonly ProviderQuotaSnapshot[]): number | null {
  let lowest: number | null = null;
  for (const item of items) {
    if (typeof item.lowestRemainingPercent !== 'number' || !Number.isFinite(item.lowestRemainingPercent)) {
      continue;
    }
    if (lowest === null || item.lowestRemainingPercent < lowest) {
      lowest = item.lowestRemainingPercent;
    }
  }
  return lowest;
}

function makeFallbackErrorSnapshot(
  provider: QuotaProviderId,
  displayName: string,
  ctx: QuotaCollectorContext,
  errorMessage?: string,
  stale?: boolean,
): ProviderQuotaSnapshot {
  return {
    provider,
    displayName,
    nodeId: ctx.nodeId,
    nodeName: ctx.nodeName,
    platform: ctx.platform,
    installed: true,
    enabled: true,
    supportsAccountPool: isQuotaPoolProvider(provider),
    ...(isQuotaPoolProvider(provider) ? { isolationMode: resolveIsolationModeForProvider(provider) } : {}),
    status: 'error',
    source: `${provider}-collector`,
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    fetchedAt: (ctx.now ? ctx.now() : new Date()).toISOString(),
    ...(stale ? { stale: true } : {}),
    errorMessage: errorMessage || `查询 ${displayName} 额度异常`,
  };
}

function isValidProviderSnapshot(candidate: unknown): candidate is ProviderQuotaSnapshot {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.provider === 'string'
    && SUPPORTED_QUOTA_PROVIDER_IDS.has(obj.provider)
    && typeof obj.installed === 'boolean'
    && typeof obj.status === 'string'
    && Array.isArray(obj.groups)
    && Array.isArray(obj.balances)
  );
}

function hasCacheBlockingError(items: readonly ProviderQuotaSnapshot[]): boolean {
  return items.some((item) => item.installed && item.enabled !== false && item.status === 'error');
}

function buildCachedSnapshotFromProvider(snapshot: ProviderQuotaSnapshot): QuotaCachedSnapshot {
  return {
    status: snapshot.status,
    planLabel: snapshot.planLabel ?? null,
    endpoint: snapshot.endpoint ?? null,
    groups: snapshot.groups,
    balances: snapshot.balances,
    lowestRemainingPercent: snapshot.lowestRemainingPercent,
    capturedAt: snapshot.fetchedAt,
    errorMessage: snapshot.errorMessage ?? null,
  };
}

/**
 * Coordinates local quota collectors, local account-pool control (mutex, revision
 * isolation, anti-crosstalk refresh, active-only snapshot caching), honest
 * live-session tracking, manual safe session reopen, and cross-node aggregation.
 */
export function createQuotaService(options: QuotaServiceOptions = {}) {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const collectorTimeoutMs = options.collectorTimeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
  const remoteTimeoutMs = options.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const offlineRemoteTimeoutMs = options.offlineRemoteTimeoutMs ?? DEFAULT_OFFLINE_REMOTE_TIMEOUT_MS;
  const autoReopenPollIntervalMs = options.autoReopenPollIntervalMs ?? DEFAULT_AUTO_REOPEN_POLL_INTERVAL_MS;
  const autoReopenMaxDurationMs = options.autoReopenMaxDurationMs ?? DEFAULT_AUTO_REOPEN_MAX_DURATION_MS;
  const autoReopenIdleDebounceTicks = Math.max(
    1,
    Math.floor(options.autoReopenIdleDebounceTicks ?? DEFAULT_AUTO_REOPEN_IDLE_DEBOUNCE_TICKS),
  );
  const autoSwitchCooldownMs = Math.max(
    0,
    Math.floor(options.autoSwitchCooldownMs ?? DEFAULT_AUTO_SWITCH_COOLDOWN_MS),
  );
  const resolveNow = options.now ?? (() => new Date());
  const resolveLocalNodeName = options.getLocalNodeName ?? (() => getLocalMachineName());
  const resolveLocalPlatform = options.getLocalPlatform ?? (() => process.platform);
  const fetchJson = options.fetchJson ?? defaultFetchJson;

  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<QuotaResponse>>();
  const lastKnownLocalItems = new Map<QuotaProviderId, ProviderQuotaSnapshot>();
  const autoSwitchOverrideByProvider = new Map<QuotaPoolProviderId, boolean>();
  const autoSwitchInProgress = new Set<QuotaPoolProviderId>();
  const lastAutoSwitchAtByProvider = new Map<QuotaPoolProviderId, number>();
  const providerEpochs: Record<QuotaPoolProviderId, number> = {
    codex: 0,
    agy: 0,
    claude: 0,
  };
  const providerMutexes = new Map<QuotaPoolProviderId, Promise<void>>();
  const lastSwitchByProvider = new Map<QuotaPoolProviderId, QuotaLastSwitchRecord>();

  type AutoReopenWatcherState = {
    provider: QuotaPoolProviderId;
    targetRevision: number;
    targetEpoch: number;
    active: QuotaActiveAccountMeta;
    lastSwitch: QuotaLastSwitchRecord;
    vault: QuotaAccountVaultPort | null;
    ignoredPtyKeys: Set<string>;
    idleStreakByPtyKey: Map<string, number>;
    timer: ReturnType<typeof setInterval>;
    startedAtMs: number;
    runningTick: boolean;
    stopped: boolean;
  };

  const autoReopenWatchers = new Map<QuotaPoolProviderId, AutoReopenWatcherState>();

  function cancelAutoReopenWatcher(provider: QuotaPoolProviderId): void {
    const existing = autoReopenWatchers.get(provider);
    if (!existing) return;
    existing.stopped = true;
    clearInterval(existing.timer);
    autoReopenWatchers.delete(provider);
  }

  function cancelAllAutoReopenWatchers(): void {
    for (const provider of [...autoReopenWatchers.keys()]) {
      cancelAutoReopenWatcher(provider);
    }
  }

  function isAutoReopenWatcherActive(provider: QuotaPoolProviderId): boolean {
    const watcher = autoReopenWatchers.get(provider);
    return Boolean(watcher && !watcher.stopped);
  }

  function withAutoReopenFlag(
    provider: QuotaPoolProviderId,
    sessions: QuotaProviderSessionSummary,
  ): QuotaProviderSessionSummary {
    return {
      ...sessions,
      autoReopenActive: isAutoReopenWatcherActive(provider),
    };
  }

  // Construction performs no IO. The first synchronous spawn must see the same
  // vault as later launches. Only its own ledger can trigger a keyring lookup.
  const platform = resolveLocalPlatform();
  const resolveLocalDataDir = (): string => (
    options.dataDir ?? resolveFridayDataDir({
      homeDir: options.homeDir,
      // Injected CLI environments may omit the outer test runner's flags.
      env: options.env && isTestEnvironment() ? { ...options.env, NODE_ENV: 'test' } : options.env,
    })
  );
  const vaultPort = options.accountVault !== undefined ? options.accountVault
    : options.disableDefaultAccountVault ? null
    : createQuotaAccountVault({
      homeDir: options.homeDir ?? os.homedir(),
      dataDir: resolveLocalDataDir(),
      env: options.env ?? process.env,
      platform: platform === 'darwin' || platform === 'win32' || platform === 'linux'
        ? platform : process.platform,
      now: resolveNow,
    });

  const invalidateAllScopeCache = (): void => {
    for (const key of cache.keys()) {
      if (key.startsWith('all:')) {
        cache.delete(key);
      }
    }
  };
  const unsubscribeNodesChanged = options.nodesService?.onNodesChanged?.(invalidateAllScopeCache) ?? null;
  const unsubscribeNodeStatusChanged = options.nodesService?.onNodeStatusChanged?.(invalidateAllScopeCache) ?? null;

  const resolveLocalNodeId = (): string => options.nodesService?.getSelfId?.() || 'node-self';

  function getEpochSignature(): string {
    return `${providerEpochs.codex}|${providerEpochs.agy}|${providerEpochs.claude}`;
  }

  function bumpProviderEpoch(provider: QuotaPoolProviderId): number {
    cancelAutoReopenWatcher(provider);
    providerEpochs[provider] += 1;
    lastKnownLocalItems.delete(provider);
    cache.clear();
    clearAvailableProvidersCache();
    return providerEpochs[provider];
  }

  async function withProviderLock<T>(
    provider: QuotaPoolProviderId,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = providerMutexes.get(provider) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    providerMutexes.set(provider, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (providerMutexes.get(provider) === chained) {
        providerMutexes.delete(provider);
      }
    }
  }

  function buildBaseCollectorContext(): QuotaCollectorContext {
    return {
      nodeId: resolveLocalNodeId(),
      nodeName: resolveLocalNodeName(),
      platform: resolveLocalPlatform(),
      homeDir: options.homeDir ?? os.homedir(),
      env: options.env,
      timeoutMs: collectorTimeoutMs,
      now: resolveNow,
      execCommand: options.execCommand,
      fetchJson,
      readTextFile: options.readTextFile,
      findRecentCodexSessionFiles: options.findRecentCodexSessionFiles,
      isCommandInstalled: options.isCommandInstalled,
      readSystemProxy: options.readSystemProxy,
    };
  }

  function getProviderCapabilities(provider: QuotaPoolProviderId) {
    const currentPlatform = resolveLocalPlatform();
    if (provider === 'codex' || provider === 'claude') {
      return { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true };
    }
    const agyIsolated = options.isAgyLinuxIsolationAvailable
      ? options.isAgyLinuxIsolationAvailable(currentPlatform)
      : isAgyLinuxIsolationAvailable(currentPlatform);
    return getProviderAccountPoolCapabilities(provider, agyIsolated ? 'linux' : 'other', () => agyIsolated);
  }

  function resolveAutoSwitchOnLimit(
    provider: QuotaPoolProviderId,
    poolSnapshot?: { autoSwitchOnLimit?: boolean } | null,
  ): boolean {
    if (autoSwitchOverrideByProvider.has(provider)) {
      return autoSwitchOverrideByProvider.get(provider)!;
    }
    if (typeof poolSnapshot?.autoSwitchOnLimit === 'boolean') {
      return poolSnapshot.autoSwitchOnLimit;
    }
    return false;
  }

  function attachPoolAndSessions(
    rawSnap: ProviderQuotaSnapshot,
    provider: QuotaPoolProviderId,
    poolSnapshot: Omit<QuotaAccountPoolState, 'sessions'> | null,
  ): ProviderQuotaSnapshot {
    const activeAccount = poolSnapshot?.accounts.find((a) => a.id === poolSnapshot?.activeAccountId) ?? null;
    const lastSwitch = lastSwitchByProvider.get(provider) ?? null;
    const sessions = withAutoReopenFlag(
      provider,
      inspectProviderSessions(
        provider,
        {
          activeAccountId: poolSnapshot?.activeAccountId ?? null,
          activeIdentityKey: poolSnapshot?.activeIdentityKey ?? null,
          activeAccountLabel: activeAccount?.label ?? poolSnapshot?.currentUnmanaged?.suggestedLabel ?? null,
          revision: poolSnapshot?.revision ?? 0,
          selectionRevision: poolSnapshot?.selectionRevision,
        },
        lastSwitch,
        { ...options.sessionsDeps, now: resolveNow },
      ),
    );

    const caps = getProviderCapabilities(provider);
    const isolationMode = poolSnapshot?.isolationMode ?? resolveIsolationModeForProvider(provider);
    const autoSwitchOnLimit = resolveAutoSwitchOnLimit(provider, poolSnapshot);
    const fullPool: QuotaAccountPoolState | null = poolSnapshot
      ? {
          ...poolSnapshot,
          isolationMode,
          autoSwitchOnLimit,
          isolatedOfficialLogin: caps.isolatedOfficialLogin,
          supportsStandbyOfficialRefresh: caps.supportsStandbyOfficialRefresh,
          sessions,
        }
      : null;

    return {
      ...rawSnap,
      supportsAccountPool: true,
      isolationMode,
      autoSwitchOnLimit,
      activeAccountId: poolSnapshot?.activeAccountId ?? rawSnap.activeAccountId ?? null,
      activeAccountLabel: activeAccount?.label ?? rawSnap.activeAccountLabel ?? null,
      activeAccountKind: poolSnapshot?.activeKind ?? rawSnap.activeAccountKind ?? null,
      accountPool: fullPool,
      enabled: resolveProviderQuotaEnabled({
        installed: rawSnap.installed,
        status: rawSnap.status,
        accountPool: fullPool,
      }),
    };
  }

  async function collectSingleLocalProvider(
    provider: QuotaProviderId,
    vault: QuotaAccountVaultPort | null,
    baseCtx: QuotaCollectorContext,
    collectOptions?: { skipAutoSwitch?: boolean },
  ): Promise<ProviderQuotaSnapshot> {
    const runners: Record<
      QuotaProviderId,
      { displayName: string; run: (c: QuotaCollectorContext) => Promise<ProviderQuotaSnapshot> }
    > = {
      agy: { displayName: 'AGY', run: collectAgyQuota },
      codex: { displayName: 'Codex', run: collectCodexQuota },
      claude: { displayName: 'Claude', run: collectClaudeQuota },
      opencode: { displayName: 'OpenCode', run: collectOpenCodeQuota },
      pi: { displayName: 'Pi', run: collectPiQuota },
      gemini: { displayName: 'Gemini CLI', run: collectGeminiQuota },
    };
    const spec = runners[provider];
    const providerCtx: QuotaCollectorContext = {
      ...baseCtx,
      timeoutMs: options.collectorTimeoutMs
        ?? (provider === 'agy' ? DEFAULT_AGY_COLLECTOR_TIMEOUT_MS : DEFAULT_COLLECTOR_TIMEOUT_MS),
    };

    if (!vault || !isQuotaPoolProvider(provider)) {
      try {
        const snap = await spec.run(providerCtx);
        return {
          ...snap,
          supportsAccountPool: isQuotaPoolProvider(provider),
          enabled: resolveProviderQuotaEnabled({
            installed: snap.installed,
            status: snap.status,
            accountPool: snap.accountPool,
          }),
        };
      } catch {
        return makeFallbackErrorSnapshot(provider, spec.displayName, providerCtx);
      }
    }

    // Probe before opening native credentials. A locked or absent keyring
    // must never turn an uninstalled CLI into an installed error card.
    const installed = providerCtx.isCommandInstalled?.([provider])
      ?? (provider === 'agy' && providerCtx.execCommand ? true : defaultIsCommandInstalled([provider], providerCtx));
    if (!installed) {
      return {
        provider, displayName: spec.displayName,
        nodeId: providerCtx.nodeId, nodeName: providerCtx.nodeName, platform: providerCtx.platform,
        installed: false, enabled: false, supportsAccountPool: true,
        isolationMode: resolveIsolationModeForProvider(provider),
        autoSwitchOnLimit: resolveAutoSwitchOnLimit(provider),
        status: 'unconfigured', source: provider + '-cli',
        fetchedAt: resolveNow().toISOString(), groups: [], balances: [], lowestRemainingPercent: null,
        errorMessage: `未安装 ${spec.displayName} CLI`,
      };
    }

    // Active-only collection with strict before/after epoch + revision + identityKey verification.
    // Merges pre-collection read+auto-record and post-collection check+snapshot writeback into 2 vault locks total.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const startEpoch = providerEpochs[provider];
      let poolBefore: Omit<QuotaAccountPoolState, 'sessions'>;
      let activeTarget: QuotaActiveCollectorTarget;
      try {
        if (vault.prepareQuotaCollection) {
          const prepared = await vault.prepareQuotaCollection(provider);
          poolBefore = prepared.pool;
          activeTarget = prepared.target;
        } else {
          [poolBefore, activeTarget] = await Promise.all([
            vault.getProviderPoolState(provider),
            vault.resolveActiveCollectorTarget(provider),
          ]);
        }
      } catch (error) {
        const err = normalizeQuotaError(error);
        return makeFallbackErrorSnapshot(
          provider,
          spec.displayName,
          providerCtx,
          err.message,
        );
      }

      let rawSnap: ProviderQuotaSnapshot;
      try {
        rawSnap = await spec.run({
          ...providerCtx,
          activeTarget,
          disableCodexSessionFallback: true,
        });
      } catch {
        rawSnap = makeFallbackErrorSnapshot(provider, spec.displayName, providerCtx);
      }

      const expectedAccountId = activeTarget.accountId ?? null;
      const expectedIdentityKey = activeTarget.identityKey ?? null;
      const epochMatchesBeforePost = providerEpochs[provider] === startEpoch;
      if (!epochMatchesBeforePost && attempt === 0) {
        continue;
      }

      if (vault.completeQuotaCollection) {
        const cachedSnap =
          epochMatchesBeforePost && expectedAccountId && expectedIdentityKey
            ? buildCachedSnapshotFromProvider(rawSnap)
            : null;
        let completed: Awaited<ReturnType<NonNullable<QuotaAccountVaultPort['completeQuotaCollection']>>>;
        try {
          completed = await vault.completeQuotaCollection({
            provider,
            expectedRevision: poolBefore.revision,
            expectedAccountId,
            expectedIdentityKey,
            snapshot: cachedSnap,
          });
        } catch (error) {
          const err = normalizeQuotaError(error);
          return makeFallbackErrorSnapshot(provider, spec.displayName, providerCtx, err.message);
        }

        const stateUnchanged =
          providerEpochs[provider] === startEpoch
          && poolBefore.revision === activeTarget.revision
          && completed.unchanged;

        if (!stateUnchanged) {
          if (attempt === 0) {
            continue;
          }
          const discardedSnap = makeFallbackErrorSnapshot(
            provider,
            spec.displayName,
            providerCtx,
            '账号刚刚发生切换，当前结果已作废，请刷新获取最新额度',
            true,
          );
          return attachPoolAndSessions(discardedSnap, provider, completed.pool);
        }

        const finalizedSnap = attachPoolAndSessions(rawSnap, provider, completed.pool);
        return collectOptions?.skipAutoSwitch
          ? finalizedSnap
          : maybeAutoSwitchOnLimit(provider, finalizedSnap, vault);
      }

      // Fallback path for synthetic/mock vaults that do not implement merged collection hooks.
      let poolAfter: Omit<QuotaAccountPoolState, 'sessions'>;
      try {
        poolAfter = await vault.getProviderPoolState(provider);
      } catch (error) {
        const err = normalizeQuotaError(error);
        return makeFallbackErrorSnapshot(provider, spec.displayName, providerCtx, err.message);
      }

      const stateUnchanged =
        providerEpochs[provider] === startEpoch
        && poolAfter.revision === poolBefore.revision
        && poolAfter.revision === activeTarget.revision
        && poolAfter.activeAccountId === expectedAccountId
        && poolAfter.activeIdentityKey === expectedIdentityKey;

      if (!stateUnchanged) {
        if (attempt === 0) {
          continue;
        }
        // 2nd attempt still encountered a concurrent switch: STRICTLY DISCARD stale body!
        const discardedSnap = makeFallbackErrorSnapshot(
          provider,
          spec.displayName,
          providerCtx,
          '账号刚刚发生切换，当前结果已作废，请刷新获取最新额度',
          true,
        );
        return attachPoolAndSessions(discardedSnap, provider, poolAfter);
      }

      let finalPool = poolAfter;
      if (expectedAccountId && expectedIdentityKey) {
        const cachedSnap = buildCachedSnapshotFromProvider(rawSnap);
        try {
          await vault.saveActiveQuotaSnapshot({
            provider,
            accountId: expectedAccountId,
            identityKey: expectedIdentityKey,
            snapshot: cachedSnap,
          });
          finalPool = {
            ...poolAfter,
            accounts: poolAfter.accounts.map((acc) =>
              acc.id === expectedAccountId
                ? { ...acc, cachedQuota: cachedSnap }
                : acc,
            ),
          };
        } catch {
          // Best-effort snapshot persistence; never fail active quota response.
        }
      }

      const finalizedSnap = attachPoolAndSessions(rawSnap, provider, finalPool);
      return collectOptions?.skipAutoSwitch
        ? finalizedSnap
        : maybeAutoSwitchOnLimit(provider, finalizedSnap, vault);
    }

    return makeFallbackErrorSnapshot(provider, spec.displayName, providerCtx);
  }

  function hasAllExhaustedWindowsReset(cached: QuotaCachedSnapshot, nowMs: number): boolean {
    const exhaustedWindows = cached.groups
      .flatMap((g) => g.windows)
      .filter((w) => typeof w.remainingPercent === 'number' && w.remainingPercent <= 0);
    if (exhaustedWindows.length === 0) return false;
    return exhaustedWindows.every((w) => {
      if (!w.resetAt) return false;
      const resetMs = Date.parse(w.resetAt);
      return Number.isFinite(resetMs) && resetMs <= nowMs;
    });
  }

  /**
   * Automatically switches a rate-limited / exhausted provider (`lowestRemainingPercent <= 0`)
   * to the healthiest standby account when `autoSwitchOnLimit === true`, with loop/cooldown guards.
   */
  async function maybeAutoSwitchOnLimit(
    provider: QuotaPoolProviderId,
    exhaustedSnap: ProviderQuotaSnapshot,
    vault: QuotaAccountVaultPort,
  ): Promise<ProviderQuotaSnapshot> {
    if (exhaustedSnap.status !== 'ok') return exhaustedSnap;
    if (typeof exhaustedSnap.lowestRemainingPercent !== 'number' || exhaustedSnap.lowestRemainingPercent > 0) {
      return exhaustedSnap;
    }
    const pool = exhaustedSnap.accountPool;
    if (!pool || !resolveAutoSwitchOnLimit(provider, pool)) {
      return exhaustedSnap;
    }
    const currentActiveId = pool.activeAccountId;
    if (!currentActiveId || pool.accounts.length < 2) {
      return exhaustedSnap;
    }
    if (autoSwitchInProgress.has(provider)) {
      return exhaustedSnap;
    }
    const nowMs = resolveNow().getTime();
    const lastSwitchedAt = lastAutoSwitchAtByProvider.get(provider);
    if (lastSwitchedAt !== undefined && nowMs - lastSwitchedAt < autoSwitchCooldownMs) {
      return exhaustedSnap;
    }

    autoSwitchInProgress.add(provider);
    try {
      const candidates = pool.accounts.filter((acc) => acc.id !== currentActiveId);
      const supportsStandbyOfficial = getProviderCapabilities(provider).supportsStandbyOfficialRefresh;
      let bestCandidate: { accountId: string; score: number; cachedQuota?: QuotaCachedSnapshot | null } | null = null;
      let latestRevision = pool.revision;

      for (const candidate of candidates) {
        let cq = candidate.cachedQuota ?? null;
        const capturedMs = cq?.capturedAt ? Date.parse(cq.capturedAt) : Number.NaN;
        const isFresh = Boolean(cq && Number.isFinite(capturedMs) && nowMs - capturedMs < cacheTtlMs);
        const resetElapsed = Boolean(cq && hasAllExhaustedWindowsReset(cq, nowMs));
        const canProbeStandby =
          Boolean(vault.resolveAccountCollectorTarget && vault.saveAccountQuotaSnapshot)
          && (candidate.kind === 'api' || supportsStandbyOfficial);

        if (canProbeStandby && (!cq || !isFresh || resetElapsed)) {
          try {
            const refreshed = await refreshAccount(candidate.id, {
              provider,
              expectedRevision: latestRevision,
            });
            latestRevision = refreshed.revision;
            cq = refreshed.account.cachedQuota ?? cq;
          } catch {
            // Skip candidates whose standby refresh fails or hits a concurrent revision change.
          }
        }

        if (!cq) {
          // For AGY official on macOS/Windows where standby refresh is unsupported, allow unprobed
          // standby accounts only with low fallback score so users with a clean backup can still rotate.
          if (provider === 'agy' && candidate.kind === 'official' && !supportsStandbyOfficial) {
            const score = 0.25;
            if (!bestCandidate || score > bestCandidate.score) {
              bestCandidate = { accountId: candidate.id, score, cachedQuota: null };
            }
          }
          continue;
        }
        if (cq.status === 'auth_expired' || cq.status === 'error') {
          continue;
        }
        if (typeof cq.lowestRemainingPercent === 'number' && Number.isFinite(cq.lowestRemainingPercent)) {
          if (cq.lowestRemainingPercent <= 0) continue;
          const score = cq.lowestRemainingPercent;
          if (!bestCandidate || score > bestCandidate.score) {
            bestCandidate = { accountId: candidate.id, score, cachedQuota: cq };
          }
        } else if (candidate.kind === 'api' && (cq.status === 'ok' || cq.status === 'unsupported')) {
          const score = 0.5;
          if (!bestCandidate || score > bestCandidate.score) {
            bestCandidate = { accountId: candidate.id, score, cachedQuota: cq };
          }
        }
      }

      if (!bestCandidate) {
        return exhaustedSnap;
      }

      lastAutoSwitchAtByProvider.set(provider, resolveNow().getTime());
      const switched = await activateAccount(bestCandidate.accountId, {
        provider,
        expectedRevision: latestRevision,
      });
      return switched.snapshot;
    } catch {
      return exhaustedSnap;
    } finally {
      autoSwitchInProgress.delete(provider);
    }
  }

  async function runLocalCollectors(providerFilter?: QuotaProviderId): Promise<ProviderQuotaSnapshot[]> {
    const baseCtx = buildBaseCollectorContext();
    if (options.collectLocalSnapshots) {
      const customItems = await options.collectLocalSnapshots(baseCtx);
      const filtered = providerFilter
        ? customItems.filter((item) => item.provider === providerFilter)
        : customItems;
      return filtered.map((item) => ({
        ...item,
        supportsAccountPool: isQuotaPoolProvider(item.provider),
        enabled: typeof item.enabled === 'boolean'
          ? item.enabled
          : resolveProviderQuotaEnabled({
              installed: item.installed,
              status: item.status,
              accountPool: item.accountPool,
            }),
      }));
    }

    const providers: QuotaProviderId[] = providerFilter
      ? [providerFilter]
      : ['agy', 'codex', 'claude', 'opencode', 'pi', 'gemini'];

    return Promise.all(
      providers.map((p) => collectSingleLocalProvider(p, vaultPort, baseCtx)),
    );
  }

  async function fetchRemoteNodeQuota(
    node: StoredRemoteNode,
    refresh: boolean,
  ): Promise<ProviderQuotaSnapshot[]> {
    const baseUrl = node.url.replace(/\/+$/, '');
    const query = refresh ? '?scope=local&refresh=1' : '?scope=local';
    const isKnownOffline = options.nodesService?.getLastKnownStatus?.(node.id) === 'offline';
    const effectiveTimeoutMs = isKnownOffline
      ? Math.min(remoteTimeoutMs, offlineRemoteTimeoutMs)
      : remoteTimeoutMs;
    const targetPeerId = (node.peerId || node.id).trim();
    const res = await fetchJson(`${baseUrl}/api/quota${query}`, {
      timeoutMs: effectiveTimeoutMs,
      insecureTls: node.insecureTls,
      bypassProxy: true,
      headers: {
        'X-Node-Token': node.token,
        [QUOTA_TARGET_NODE_HEADER]: targetPeerId,
      },
    });

    if (res.statusCode < 200 || res.statusCode >= 300 || !res.body || typeof res.body !== 'object') {
      return [];
    }

    const body = res.body as { items?: unknown };
    if (!Array.isArray(body.items)) {
      return [];
    }

    const displayName = deriveNodeDisplayName(node.name, node.url, node.remoteHostname);
    return body.items
      .filter(isValidProviderSnapshot)
      .map((item) => ({
        ...item,
        nodeId: node.id,
        nodeName: displayName,
        platform: item.platform?.trim() || node.platform?.trim() || 'unknown',
        supportsAccountPool: isQuotaPoolProvider(item.provider),
        enabled: typeof item.enabled === 'boolean'
          ? item.enabled
          : resolveProviderQuotaEnabled({
              installed: item.installed,
              status: item.status,
              accountPool: item.accountPool,
            }),
      }));
  }

  function syncFullScopeCacheEntry(
    fullKey: 'local:*' | 'all:*',
    updatedItem: ProviderQuotaSnapshot,
    startSignature: string,
    queriedAt: string,
    normalizeAll: boolean,
  ): void {
    const existing = cache.get(fullKey);
    if (!existing) return;
    if (
      existing.epochSignature !== startSignature
      || resolveNow().getTime() - existing.cachedAtMs >= cacheTtlMs
    ) {
      cache.delete(fullKey);
      return;
    }
    let replaced = false;
    const merged = existing.response.items.map((item) => {
      if (item.nodeId === updatedItem.nodeId && item.provider === updatedItem.provider) {
        replaced = true;
        return updatedItem;
      }
      return item;
    });
    if (!replaced) {
      merged.push(updatedItem);
    }
    const nextItems = normalizeAll
      ? normalizeAggregatedQuotaItems(merged, resolveLocalNodeId())
      : merged;
    if (hasCacheBlockingError(nextItems)) {
      cache.delete(fullKey);
      return;
    }
    cache.set(fullKey, {
      cachedAtMs: existing.cachedAtMs,
      epochSignature: existing.epochSignature,
      response: {
        ...existing.response,
        items: nextItems,
        lowestRemainingPercent: computeAggregateLowestPercent(nextItems),
        queriedAt,
      },
    });
  }

  async function executeQuotaQuery(
    scope: QuotaScope,
    refresh: boolean,
    providerFilter?: QuotaProviderId,
  ): Promise<QuotaResponse> {
    const startSignature = getEpochSignature();
    const remoteNodes = scope === 'all' && !providerFilter && options.nodesService
      ? options.nodesService.listStoredRemoteNodes()
      : [];

    const [localItems, ...remoteSettled] = await Promise.all([
      runLocalCollectors(providerFilter),
      ...remoteNodes.map((node) => fetchRemoteNodeQuota(node, refresh).catch(() => [] as ProviderQuotaSnapshot[])),
    ]);

    const combined = [...localItems, ...remoteSettled.flat()];
    const items = scope === 'all' && !providerFilter
      ? normalizeAggregatedQuotaItems(combined, resolveLocalNodeId())
      : localItems;

    const response: QuotaResponse = {
      nodeId: resolveLocalNodeId(),
      nodeName: resolveLocalNodeName(),
      platform: resolveLocalPlatform(),
      items,
      lowestRemainingPercent: computeAggregateLowestPercent(items),
      queriedAt: resolveNow().toISOString(),
      cached: false,
    };

    // Only write to cache if no account switch happened mid-flight AND no installed enabled provider failed!
    if (getEpochSignature() === startSignature) {
      for (const item of localItems) {
        if (item.status !== 'error') {
          lastKnownLocalItems.set(item.provider, item);
        }
      }
      const cacheKey = `${scope}:${providerFilter ?? '*'}`;
      const hasError = hasCacheBlockingError(items);
      if (hasError) {
        cache.delete(cacheKey);
      } else {
        cache.set(cacheKey, {
          cachedAtMs: resolveNow().getTime(),
          epochSignature: startSignature,
          response,
        });
      }

      if (providerFilter) {
        const updatedItem = items.find((item) => item.provider === providerFilter);
        if (hasError || !updatedItem) {
          cache.delete('local:*');
          cache.delete('all:*');
        } else {
          syncFullScopeCacheEntry('local:*', updatedItem, startSignature, response.queriedAt, false);
          syncFullScopeCacheEntry('all:*', updatedItem, startSignature, response.queriedAt, true);
        }
      }
    }

    return response;
  }

  const POOL_PROVIDER_DISPLAY_NAMES: Record<QuotaPoolProviderId, string> = {
    agy: 'AGY',
    codex: 'Codex',
    claude: 'Claude',
  };

  // Return the selected identity immediately. The UI performs one quota refresh
  // outside the mutation lock. Never borrow a prior account's metrics.
  async function snapshotAfterLocalChange(provider: QuotaPoolProviderId, vault: QuotaAccountVaultPort) {
    const ctx = buildBaseCollectorContext();
    const pool = await vault.getProviderPoolState(provider);
    const active = pool.accounts.find((a) => a.id === pool.activeAccountId);
    const cached = active?.cachedQuota;
    const selected = Boolean(active || pool.currentUnmanaged);
    return attachPoolAndSessions(
      {
        provider,
        displayName: POOL_PROVIDER_DISPLAY_NAMES[provider],
        nodeId: ctx.nodeId,
        nodeName: ctx.nodeName,
        platform: ctx.platform,
        installed: true,
        enabled: true,
        supportsAccountPool: true,
        status: cached?.status ?? (selected ? 'ok' : 'unconfigured'),
        source: cached ? `${provider}-vault-cache` : `${provider}-vault-pending`,
        planLabel: cached?.planLabel ?? active?.planLabel ?? null,
        endpoint: cached?.endpoint ?? active?.baseUrl ?? null,
        accountFingerprint: active?.identityKey,
        groups: cached?.groups ?? [],
        balances: cached?.balances ?? [],
        lowestRemainingPercent: cached?.lowestRemainingPercent ?? null,
        fetchedAt: cached?.capturedAt ?? resolveNow().toISOString(),
        stale: true,
        ...(cached?.errorMessage ? { errorMessage: cached.errorMessage } : {}),
      },
      provider,
      pool,
    );
  }

  function onStandbyChanged(provider: QuotaPoolProviderId, revision: number): void {
    const watcher = autoReopenWatchers.get(provider);
    providerEpochs[provider] += 1;
    lastKnownLocalItems.delete(provider);
    cache.clear();
    clearAvailableProvidersCache();
    if (watcher && watcher.targetRevision === revision - 1) {
      watcher.targetEpoch = providerEpochs[provider];
      watcher.targetRevision = revision;
      watcher.active.selectionRevision ??= watcher.active.revision;
      watcher.active.revision = revision;
    }
  }

  async function tryBuildFastLocalResponse(currentSignature: string): Promise<QuotaResponse | null> {
    const baseCtx = buildBaseCollectorContext();
    const poolProviders: readonly QuotaPoolProviderId[] = ['agy', 'codex', 'claude'];
    const nonPoolProviders: readonly QuotaProviderId[] = ['opencode', 'pi', 'gemini'];
    const items: ProviderQuotaSnapshot[] = [];
    let hasAtLeastOneFastPoolItem = false;

    for (const provider of poolProviders) {
      const displayName = POOL_PROVIDER_DISPLAY_NAMES[provider];
      if (!vaultPort) {
        const lastKnown = lastKnownLocalItems.get(provider);
        if (lastKnown && lastKnown.status !== 'error') {
          items.push({ ...lastKnown, stale: true });
          hasAtLeastOneFastPoolItem = true;
        }
        continue;
      }

      const installed = baseCtx.isCommandInstalled?.([provider])
        ?? (provider === 'agy' && baseCtx.execCommand ? true : defaultIsCommandInstalled([provider], baseCtx));
      if (!installed) {
        items.push({
          provider,
          displayName,
          nodeId: baseCtx.nodeId,
          nodeName: baseCtx.nodeName,
          platform: baseCtx.platform,
          installed: false,
          enabled: false,
          supportsAccountPool: true,
          isolationMode: resolveIsolationModeForProvider(provider),
          autoSwitchOnLimit: resolveAutoSwitchOnLimit(provider),
          status: 'unconfigured',
          source: `${provider}-cli`,
          fetchedAt: resolveNow().toISOString(),
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          errorMessage: `未安装 ${displayName} CLI`,
        });
        continue;
      }

      let pool: Omit<QuotaAccountPoolState, 'sessions'> | null = null;
      try {
        pool = await vaultPort.getProviderPoolState(provider);
      } catch {
        pool = null;
      }
      if (!pool) continue;

      const activeAccount = pool.accounts.find((a) => a.id === pool.activeAccountId) ?? null;
      const lastKnown = lastKnownLocalItems.get(provider);
      const lastKnownMatchesPool = Boolean(
        lastKnown
        && lastKnown.status !== 'error'
        && lastKnown.accountPool?.revision === pool.revision
        && (lastKnown.accountPool?.activeAccountId ?? null) === pool.activeAccountId
        && (lastKnown.accountPool?.activeIdentityKey ?? null) === pool.activeIdentityKey,
      );

      if (lastKnownMatchesPool && lastKnown) {
        items.push(attachPoolAndSessions({ ...lastKnown, stale: true }, provider, pool));
        hasAtLeastOneFastPoolItem = true;
        continue;
      }

      if (activeAccount?.cachedQuota && activeAccount.cachedQuota.status !== 'error') {
        const cq = activeAccount.cachedQuota;
        items.push(
          attachPoolAndSessions(
            {
              provider,
              displayName,
              nodeId: baseCtx.nodeId,
              nodeName: baseCtx.nodeName,
              platform: baseCtx.platform,
              installed: true,
              enabled: true,
              supportsAccountPool: true,
              status: cq.status,
              source: `${provider}-vault-cache`,
              planLabel: cq.planLabel ?? activeAccount.planLabel ?? null,
              endpoint: cq.endpoint ?? activeAccount.baseUrl ?? null,
              accountFingerprint: activeAccount.identityKey,
              groups: structuredClone(cq.groups),
              balances: structuredClone(cq.balances),
              lowestRemainingPercent: cq.lowestRemainingPercent,
              fetchedAt: cq.capturedAt,
              stale: true,
              ...(cq.errorMessage ? { errorMessage: cq.errorMessage } : {}),
            },
            provider,
            pool,
          ),
        );
        hasAtLeastOneFastPoolItem = true;
        continue;
      }

      // Active account has no cachedQuota yet (e.g. freshly switched account): never serve an old
      // account's data; emit a clean pending placeholder carrying the new activeAccountId & pool.
      if (activeAccount || pool.currentUnmanaged) {
        items.push(
          attachPoolAndSessions(
            {
              provider,
              displayName,
              nodeId: baseCtx.nodeId,
              nodeName: baseCtx.nodeName,
              platform: baseCtx.platform,
              installed: true,
              enabled: true,
              supportsAccountPool: true,
              status: 'ok',
              source: `${provider}-vault-pending`,
              planLabel: activeAccount?.planLabel ?? pool.currentUnmanaged?.planLabel ?? null,
              endpoint: activeAccount?.baseUrl ?? pool.currentUnmanaged?.baseUrl ?? null,
              accountFingerprint: pool.activeIdentityKey,
              groups: [],
              balances: [],
              lowestRemainingPercent: null,
              fetchedAt: resolveNow().toISOString(),
              stale: true,
            },
            provider,
            pool,
          ),
        );
      }
    }

    if (!hasAtLeastOneFastPoolItem) {
      return null;
    }

    for (const provider of nonPoolProviders) {
      const lastKnown = lastKnownLocalItems.get(provider);
      if (lastKnown && lastKnown.status !== 'error') {
        items.push({ ...lastKnown, stale: true });
      }
    }

    // Revalidate epoch before serving SWR so an in-flight switch never leaks stale data.
    if (getEpochSignature() !== currentSignature) {
      return null;
    }

    return {
      nodeId: baseCtx.nodeId,
      nodeName: baseCtx.nodeName,
      platform: baseCtx.platform,
      items,
      lowestRemainingPercent: computeAggregateLowestPercent(items),
      queriedAt: resolveNow().toISOString(),
      cached: true,
      stale: true,
    };
  }

  function withLiveLocalSessions(response: QuotaResponse): QuotaResponse {
    const localNodeId = resolveLocalNodeId();
    const deps: QuotaSessionsManagerDependencies = {
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...options.sessionsDeps,
      now: resolveNow,
    };
    let changed = false;
    const nextItems = response.items.map((item) => {
      if (item.nodeId !== localNodeId || !isQuotaPoolProvider(item.provider) || !item.accountPool) {
        return item;
      }
      const activeAccount = item.accountPool.accounts.find((a) => a.id === item.accountPool?.activeAccountId) ?? null;
      const liveSessions = withAutoReopenFlag(
        item.provider,
        inspectProviderSessions(
          item.provider,
          {
            activeAccountId: item.accountPool.activeAccountId,
            activeIdentityKey: item.accountPool.activeIdentityKey,
            activeAccountLabel:
              activeAccount?.label
              ?? item.activeAccountLabel
              ?? item.accountPool.currentUnmanaged?.suggestedLabel
              ?? null,
            revision: item.accountPool.revision,
          },
          lastSwitchByProvider.get(item.provider) ?? null,
          deps,
        ),
      );
      changed = true;
      return {
        ...item,
        accountPool: {
          ...item.accountPool,
          sessions: liveSessions,
        },
      };
    });
    if (!changed) return response;
    return {
      ...response,
      items: nextItems,
    };
  }

  function warmSingleProviderCache(
    provider: QuotaPoolProviderId,
    snapshot: ProviderQuotaSnapshot,
    startSignature: string,
  ): void {
    if (getEpochSignature() !== startSignature) return;
    if (snapshot.status !== 'error') {
      lastKnownLocalItems.set(provider, snapshot);
    }
    const cacheKey = `local:${provider}`;
    if (hasCacheBlockingError([snapshot])) {
      cache.delete(cacheKey);
      return;
    }
    const now = resolveNow();
    cache.set(cacheKey, {
      cachedAtMs: now.getTime(),
      epochSignature: startSignature,
      response: {
        nodeId: resolveLocalNodeId(),
        nodeName: resolveLocalNodeName(),
        platform: resolveLocalPlatform(),
        items: [snapshot],
        lowestRemainingPercent: computeAggregateLowestPercent([snapshot]),
        queriedAt: now.toISOString(),
        cached: false,
      },
    });
  }

  async function getQuota(params: {
    scope?: QuotaScope;
    refresh?: boolean;
    provider?: QuotaProviderId;
    fast?: boolean;
  } = {}): Promise<QuotaResponse> {
    const scope: QuotaScope = params.scope === 'all' ? 'all' : 'local';
    const refresh = Boolean(params.refresh);
    const fast = Boolean(params.fast);
    const providerFilter = params.provider && isQuotaProviderId(params.provider) ? params.provider : undefined;
    const cacheKey = `${scope}:${providerFilter ?? '*'}`;
    const currentSignature = getEpochSignature();

    if (!refresh) {
      const existingCache = cache.get(cacheKey);
      if (
        existingCache
        && existingCache.epochSignature === currentSignature
        && resolveNow().getTime() - existingCache.cachedAtMs < cacheTtlMs
      ) {
        const refreshedResponse = withLiveLocalSessions(existingCache.response);
        return {
          ...refreshedResponse,
          cached: true,
          ...(fast ? { stale: false } : {}),
        };
      }
    }

    const flightKey = `${cacheKey}:${refresh ? 'refresh' : 'normal'}:${currentSignature}`;

    if (fast && !refresh && !providerFilter && scope === 'local') {
      const fastResponse = await tryBuildFastLocalResponse(currentSignature);
      if (fastResponse) {
        if (!inFlight.has(flightKey)) {
          const bg = executeQuotaQuery('local', false, undefined).finally(() => {
            inFlight.delete(flightKey);
          });
          inFlight.set(flightKey, bg);
          bg.catch(() => { /* swallow background SWR refresh failure */ });
        }
        return fastResponse;
      }
    }

    const existingFlight = inFlight.get(flightKey);
    if (existingFlight) {
      const res = await existingFlight;
      return fast ? { ...res, stale: false } : res;
    }

    const pending = executeQuotaQuery(scope, refresh, providerFilter).finally(() => {
      inFlight.delete(flightKey);
    });
    inFlight.set(flightKey, pending);
    const result = await pending;
    return fast ? { ...result, stale: false } : result;
  }

  async function requireVault(): Promise<QuotaAccountVaultPort> {
    const vault = vaultPort;
    if (!vault) {
      throw new QuotaControlError('QUOTA_VAULT_UNAVAILABLE', '本机账号存储模块尚未就绪');
    }
    return vault;
  }

  async function captureAccount(input: QuotaCaptureAccountRequest): Promise<QuotaAccountMutationResponse> {
    const vault = await requireVault();
    return withProviderLock(input.provider, async () => {
      const captured = await vault.captureCurrentLogin({
        provider: input.provider,
        label: input.label,
        expectedRevision: input.expectedRevision,
      });
      bumpProviderEpoch(input.provider);
      const snapshot = await collectSingleLocalProvider(
        input.provider,
        vault,
        buildBaseCollectorContext(),
        { skipAutoSwitch: true },
      );
      const updatedAccount =
        snapshot.accountPool?.accounts.find((a) => a.id === captured.account.id) ?? captured.account;
      return {
        ok: true,
        nodeId: resolveLocalNodeId(),
        provider: input.provider,
        revision: captured.revision,
        account: updatedAccount,
        snapshot,
      };
    });
  }

  function scheduleAutoReopenWatcher(params: {
    provider: QuotaPoolProviderId;
    active: QuotaActiveAccountMeta;
    lastSwitch: QuotaLastSwitchRecord;
    vault: QuotaAccountVaultPort | null;
    ignoredPtyKeys: Set<string>;
  }): void {
    cancelAutoReopenWatcher(params.provider);

    const targetEpoch = providerEpochs[params.provider];
    const watcher: AutoReopenWatcherState = {
      provider: params.provider,
      targetRevision: params.active.revision,
      targetEpoch,
      active: params.active,
      lastSwitch: params.lastSwitch,
      vault: params.vault,
      ignoredPtyKeys: new Set(params.ignoredPtyKeys),
      idleStreakByPtyKey: new Map(),
      startedAtMs: resolveNow().getTime(),
      runningTick: false,
      stopped: false,
      timer: undefined as unknown as ReturnType<typeof setInterval>,
    };

    const runTick = async (): Promise<void> => {
      if (watcher.stopped || watcher.runningTick) return;
      if (
        providerEpochs[watcher.provider] !== watcher.targetEpoch
        || resolveNow().getTime() - watcher.startedAtMs >= autoReopenMaxDurationMs
      ) {
        cancelAutoReopenWatcher(watcher.provider);
        return;
      }

      watcher.runningTick = true;
      try {
        // Re-verify live vault state still matches (provider, targetRevision, activeAccountId, activeIdentityKey).
        if (watcher.vault) {
          try {
            const livePool = await watcher.vault.getProviderPoolState(watcher.provider);
            if (
              watcher.stopped
              || providerEpochs[watcher.provider] !== watcher.targetEpoch
              || livePool.revision !== watcher.targetRevision
              || livePool.activeAccountId !== watcher.active.activeAccountId
              || livePool.activeIdentityKey !== watcher.active.activeIdentityKey
            ) {
              cancelAutoReopenWatcher(watcher.provider);
              return;
            }
          } catch {
            // Keep watching if transient vault read fails; next tick will recheck or expire.
            return;
          }
        }

        const deps: QuotaSessionsManagerDependencies = {
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          ...(options.env ? { env: options.env } : {}),
          ...options.sessionsDeps,
          now: resolveNow,
        };
        const currentSummary = inspectProviderSessions(watcher.provider, watcher.active, watcher.lastSwitch, deps);
        const liveKeys = new Set<string>();
        const readyPtyKeys: string[] = [];
        let hasWatchableRemaining = false;

        for (const item of currentSummary.sessions) {
          liveKeys.add(item.ptyKey);
          if (!item.needsReopen || watcher.ignoredPtyKeys.has(item.ptyKey)) {
            watcher.idleStreakByPtyKey.delete(item.ptyKey);
            continue;
          }
          if (item.canReopenNow) {
            const nextStreak = (watcher.idleStreakByPtyKey.get(item.ptyKey) ?? 0) + 1;
            watcher.idleStreakByPtyKey.set(item.ptyKey, nextStreak);
            if (nextStreak >= autoReopenIdleDebounceTicks) {
              readyPtyKeys.push(item.ptyKey);
            } else {
              hasWatchableRemaining = true;
            }
          } else if (item.busy || item.hasDraft) {
            // Reset debounce streak whenever session is busy or user has draft/typing.
            watcher.idleStreakByPtyKey.set(item.ptyKey, 0);
            hasWatchableRemaining = true;
          } else {
            // External locked or untracked sessionId: ignore for this switch round.
            watcher.ignoredPtyKeys.add(item.ptyKey);
            watcher.idleStreakByPtyKey.delete(item.ptyKey);
          }
        }

        for (const trackedKey of [...watcher.idleStreakByPtyKey.keys()]) {
          if (!liveKeys.has(trackedKey)) {
            watcher.idleStreakByPtyKey.delete(trackedKey);
          }
        }

        if (readyPtyKeys.length > 0 && !watcher.stopped) {
          await withProviderLock(watcher.provider, async () => {
            if (watcher.stopped || providerEpochs[watcher.provider] !== watcher.targetEpoch) {
              return;
            }
            const res = await reopenProviderSessions({
              nodeId: resolveLocalNodeId(),
              provider: watcher.provider,
              ptyKeys: readyPtyKeys,
              active: watcher.active,
              lastSwitch: watcher.lastSwitch,
              vault: watcher.vault,
              deps,
            });
            for (const row of res.results) {
              if (row.outcome === 'reopened') {
                watcher.idleStreakByPtyKey.delete(row.ptyKey);
              } else if (
                row.outcome === 'failed'
                || row.outcome === 'incompatible'
                || row.outcome === 'skipped_locked'
                || row.outcome === 'skipped_shared_session'
              ) {
                watcher.ignoredPtyKeys.add(row.ptyKey);
                watcher.idleStreakByPtyKey.delete(row.ptyKey);
              } else if (row.outcome === 'skipped_busy' || row.outcome === 'skipped_draft') {
                watcher.idleStreakByPtyKey.set(row.ptyKey, 0);
                hasWatchableRemaining = true;
              }
            }
            const postHasWatchable = res.sessions.sessions.some(
              (s) => s.needsReopen && !watcher.ignoredPtyKeys.has(s.ptyKey) && (s.canReopenNow || s.busy || s.hasDraft),
            );
            if (!postHasWatchable) {
              hasWatchableRemaining = false;
            }
          });
        }

        if (!hasWatchableRemaining) {
          cancelAutoReopenWatcher(watcher.provider);
        }
      } catch {
        // Best-effort background watcher; never crash the server process.
      } finally {
        watcher.runningTick = false;
      }
    };

    watcher.timer = setInterval(() => {
      void runTick();
    }, autoReopenPollIntervalMs);
    watcher.timer.unref();
    autoReopenWatchers.set(params.provider, watcher);
  }

  async function runPostSwitchAutoReopen(params: {
    provider: QuotaPoolProviderId;
    active: QuotaActiveAccountMeta;
    lastSwitch: QuotaLastSwitchRecord;
    vault: QuotaAccountVaultPort | null;
  }): Promise<{
    autoReopen: QuotaSessionReopenResponse | null;
    sessions: QuotaProviderSessionSummary;
  }> {
    const deps: QuotaSessionsManagerDependencies = {
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...options.sessionsDeps,
      now: resolveNow,
    };
    const initialSessions = inspectProviderSessions(params.provider, params.active, params.lastSwitch, deps);
    if (initialSessions.liveTotal === 0 || initialSessions.staleCount === 0) {
      cancelAutoReopenWatcher(params.provider);
      return { autoReopen: null, sessions: withAutoReopenFlag(params.provider, initialSessions) };
    }

    const ignoredPtyKeys = new Set<string>();
    for (const s of initialSessions.sessions) {
      if (s.needsReopen && !s.canReopenNow && !s.busy && !s.hasDraft) {
        ignoredPtyKeys.add(s.ptyKey);
      }
    }

    let autoReopen: QuotaSessionReopenResponse | null = null;
    let latestSessions = initialSessions;
    const eligiblePtyKeys = initialSessions.sessions
      .filter((s) => s.canReopenNow)
      .map((s) => s.ptyKey);

    if (eligiblePtyKeys.length > 0) {
      try {
        const reopenRes = await reopenProviderSessions({
          nodeId: resolveLocalNodeId(),
          provider: params.provider,
          ptyKeys: eligiblePtyKeys,
          active: params.active,
          lastSwitch: params.lastSwitch,
          vault: params.vault,
          deps,
        });
        autoReopen = reopenRes;
        latestSessions = reopenRes.sessions;
        for (const row of reopenRes.results) {
          if (
            row.outcome === 'failed'
            || row.outcome === 'incompatible'
            || row.outcome === 'skipped_locked'
            || row.outcome === 'skipped_shared_session'
          ) {
            ignoredPtyKeys.add(row.ptyKey);
          }
        }
      } catch {
        // Auto-reopen failure MUST NEVER break a successful account switch (`ok: true`).
        latestSessions = inspectProviderSessions(params.provider, params.active, params.lastSwitch, deps);
      }
    }

    const hasDeferredBusyOrDraft = latestSessions.busyCount > 0 || latestSessions.draftCount > 0;
    if (hasDeferredBusyOrDraft) {
      scheduleAutoReopenWatcher({
        provider: params.provider,
        active: params.active,
        lastSwitch: params.lastSwitch,
        vault: params.vault,
        ignoredPtyKeys,
      });
    } else {
      cancelAutoReopenWatcher(params.provider);
    }

    const decoratedSessions = withAutoReopenFlag(params.provider, latestSessions);
    const decoratedAutoReopen = autoReopen
      ? { ...autoReopen, sessions: withAutoReopenFlag(params.provider, autoReopen.sessions) }
      : null;

    return { autoReopen: decoratedAutoReopen, sessions: decoratedSessions };
  }

  async function refreshAccount(
    accountId: string,
    input: QuotaRefreshAccountRequest,
  ): Promise<QuotaRefreshAccountResponse> {
    const vault = await requireVault();
    if (!vault.resolveAccountCollectorTarget || !vault.saveAccountQuotaSnapshot) {
      throw new QuotaControlError('QUOTA_VAULT_UNAVAILABLE', '当前账号存储不支持单账号刷新');
    }

    const resolved = await vault.resolveAccountCollectorTarget({
      provider: input.provider,
      accountId,
      expectedRevision: input.expectedRevision,
    });

    // Active account: run normal single-provider live refresh and update active snapshot.
    if (resolved.isActive) {
      const refreshed = await getQuota({ scope: 'local', refresh: true, provider: input.provider });
      const snapshot = refreshed.items.find((item) => item.provider === input.provider);
      if (!snapshot) {
        throw new QuotaControlError('QUOTA_INTERNAL_ERROR', '未能刷新当前活跃账号额度');
      }
      const updatedAccount =
        snapshot.accountPool?.accounts.find((a) => a.id === accountId) ?? resolved.account;
      return {
        ok: true,
        nodeId: resolveLocalNodeId(),
        provider: input.provider,
        accountId,
        revision: snapshot.accountPool?.revision ?? resolved.revision,
        account: updatedAccount,
        snapshot,
      };
    }

    // AGY official standby refresh requires a Linux host with private Secret Service support.
    const agyOfficial = input.provider === 'agy' && resolved.target.mode === 'official';
    const supportsStandbyOfficialRefresh = getProviderCapabilities(input.provider).supportsStandbyOfficialRefresh;
    if (agyOfficial && (!supportsStandbyOfficialRefresh || !vault.withIsolatedAgyUsage)) {
      throw new QuotaControlError(
        'QUOTA_STANDBY_REFRESH_UNSUPPORTED',
        'AGY 官方备用号需切到该号后才能查最新额度',
      );
    }

    const baseCtx = buildBaseCollectorContext();
    const providerCtx: QuotaCollectorContext = {
      ...baseCtx,
      timeoutMs: options.collectorTimeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS,
      activeTarget: resolved.target,
      disableCodexSessionFallback: true,
      standbyTargetOnly: true,
    };

    const standbyRunners: Record<QuotaPoolProviderId, (c: QuotaCollectorContext) => Promise<ProviderQuotaSnapshot>> = {
      agy: collectAgyQuota,
      codex: collectCodexQuota,
      claude: collectClaudeQuota,
    };

    let standbySnap: ProviderQuotaSnapshot;
    if (agyOfficial && supportsStandbyOfficialRefresh && vault.withIsolatedAgyUsage) {
      try {
        standbySnap = await vault.withIsolatedAgyUsage(
          { accountId, expectedRevision: resolved.revision },
          (isolatedEnv) => collectAgyQuota({ ...providerCtx, homeDir: isolatedEnv.HOME!, env: isolatedEnv }),
        );
      } catch (error) {
        if (error instanceof QuotaControlError) throw error;
        throw new QuotaControlError('QUOTA_INTERNAL_ERROR', 'AGY 额度查询失败，请重试。');
      }
    } else if (resolved.target.mode === 'official' && !resolved.target.accessToken?.trim()) {
      standbySnap = {
        provider: input.provider,
        displayName: POOL_PROVIDER_DISPLAY_NAMES[input.provider],
        nodeId: baseCtx.nodeId,
        nodeName: baseCtx.nodeName,
        platform: baseCtx.platform,
        installed: true,
        enabled: true,
        supportsAccountPool: true,
        status: 'auth_expired',
        source: `${input.provider}-standby`,
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        fetchedAt: resolveNow().toISOString(),
        errorMessage: '备用号登录凭证已失效，请切到该号后重新登录',
      };
    } else {
      try {
        standbySnap = await standbyRunners[input.provider](providerCtx);
      } catch {
        standbySnap = makeFallbackErrorSnapshot(
          input.provider,
          POOL_PROVIDER_DISPLAY_NAMES[input.provider],
          providerCtx,
        );
      }
    }

    const cachedSnap = buildCachedSnapshotFromProvider(standbySnap);
    const saved = await vault.saveAccountQuotaSnapshot({
      provider: input.provider,
      accountId,
      identityKey: resolved.target.identityKey ?? resolved.account.identityKey,
      snapshot: cachedSnap,
    });

    // Build complete provider snapshot preserving active account's metrics untouched and ONLY
    // updating `accountPool` with the refreshed standby account's `cachedQuota`.
    // NEVER mutate `lastKnownLocalItems` or active account's `cachedQuota`.
    const pool = saved.pool;
    const currentSig = getEpochSignature();
    const findMatchingCachedItem = (): ProviderQuotaSnapshot | null => {
      const candidates: Array<ProviderQuotaSnapshot | undefined> = [
        cache.get(`local:${input.provider}`)?.epochSignature === currentSig
          ? cache.get(`local:${input.provider}`)?.response.items.find((i) => i.provider === input.provider)
          : undefined,
        cache.get('local:*')?.epochSignature === currentSig
          ? cache.get('local:*')?.response.items.find((i) => i.provider === input.provider)
          : undefined,
        lastKnownLocalItems.get(input.provider),
      ];
      for (const candidate of candidates) {
        if (!candidate) continue;
        if (
          candidate.accountPool?.revision === pool.revision
          && (candidate.accountPool?.activeAccountId ?? null) === pool.activeAccountId
          && (candidate.accountPool?.activeIdentityKey ?? null) === pool.activeIdentityKey
        ) {
          return candidate;
        }
      }
      return null;
    };

    const existingActiveSnap = findMatchingCachedItem();
    const activeAccount = pool.accounts.find((a) => a.id === pool.activeAccountId) ?? null;
    const baseActiveSnap: ProviderQuotaSnapshot = existingActiveSnap
      ? { ...existingActiveSnap }
      : activeAccount?.cachedQuota
        ? {
            provider: input.provider,
            displayName: POOL_PROVIDER_DISPLAY_NAMES[input.provider],
            nodeId: baseCtx.nodeId,
            nodeName: baseCtx.nodeName,
            platform: baseCtx.platform,
            installed: true,
            enabled: true,
            supportsAccountPool: true,
            status: activeAccount.cachedQuota.status,
            source: `${input.provider}-vault-cache`,
            planLabel: activeAccount.cachedQuota.planLabel ?? activeAccount.planLabel ?? null,
            endpoint: activeAccount.cachedQuota.endpoint ?? activeAccount.baseUrl ?? null,
            accountFingerprint: activeAccount.identityKey,
            groups: structuredClone(activeAccount.cachedQuota.groups),
            balances: structuredClone(activeAccount.cachedQuota.balances),
            lowestRemainingPercent: activeAccount.cachedQuota.lowestRemainingPercent,
            fetchedAt: activeAccount.cachedQuota.capturedAt,
            ...(activeAccount.cachedQuota.errorMessage ? { errorMessage: activeAccount.cachedQuota.errorMessage } : {}),
          }
        : {
            provider: input.provider,
            displayName: POOL_PROVIDER_DISPLAY_NAMES[input.provider],
            nodeId: baseCtx.nodeId,
            nodeName: baseCtx.nodeName,
            platform: baseCtx.platform,
            installed: true,
            enabled: true,
            supportsAccountPool: true,
            status: activeAccount ? 'ok' : 'unconfigured',
            source: `${input.provider}-vault-cache`,
            planLabel: activeAccount?.planLabel ?? null,
            endpoint: activeAccount?.baseUrl ?? null,
            accountFingerprint: pool.activeIdentityKey,
            groups: [],
            balances: [],
            lowestRemainingPercent: null,
            fetchedAt: resolveNow().toISOString(),
          };

    const updatedSnapshot = attachPoolAndSessions(baseActiveSnap, input.provider, pool);

    // Update ONLY `accountPool` in warm response cache entries (keeping active metrics & lastKnownLocalItems untouched).
    if (getEpochSignature() === currentSig && updatedSnapshot.accountPool) {
      for (const [key, entry] of cache.entries()) {
        if (entry.epochSignature !== currentSig) continue;
        const idx = entry.response.items.findIndex(
          (i) => i.nodeId === baseCtx.nodeId && i.provider === input.provider,
        );
        if (idx === -1) continue;
        const nextItems = entry.response.items.map((item, i) =>
          i === idx ? { ...item, accountPool: updatedSnapshot.accountPool } : item,
        );
        cache.set(key, {
          ...entry,
          response: {
            ...entry.response,
            items: nextItems,
          },
        });
      }
    }

    return {
      ok: true,
      nodeId: resolveLocalNodeId(),
      provider: input.provider,
      accountId,
      revision: pool.revision,
      account: saved.account,
      snapshot: updatedSnapshot,
    };
  }

  function canSetDefault(provider: QuotaPoolProviderId): boolean {
    const sessions = inspectProviderSessions(
      provider,
      {
        activeAccountId: null,
        activeIdentityKey: null,
        activeAccountLabel: null,
        revision: 0,
      },
      null,
      { ...options.sessionsDeps, now: resolveNow },
    );
    return (
      sessions.busyCount === 0
      && sessions.draftCount === 0
      && sessions.sessions.every((s) => !s.busy && !s.hasDraft)
    );
  }

  async function createApiAccount(input: QuotaCreateApiAccountRequest): Promise<QuotaAccountMutationResponse> {
    const vault = await requireVault();
    return withProviderLock(input.provider, async () => {
      let prevAccountId: string | null = null;
      let prevAccountLabel: string | null = null;
      let activate = input.activate;
      if (activate !== false) {
        const before = await vault.getProviderPoolState(input.provider);
        const revisionOk = input.expectedRevision === undefined || before.revision === input.expectedRevision;
        activate = !before.activeKind
          && !before.currentUnmanaged
          && !before.activeAccountId
          && revisionOk
          && canSetDefault(input.provider);
      }
      if (activate) {
        try {
          const prePool = await vault.getProviderPoolState(input.provider);
          prevAccountId = prePool.activeAccountId;
          prevAccountLabel = prePool.accounts.find((a) => a.id === prevAccountId)?.label ?? null;
        } catch {
          // Ignore best-effort pre-switch label lookup.
        }
      }
      const created = await vault.createApiAccount({
        provider: input.provider,
        label: input.label,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        model: input.model,
        protocol: input.protocol,
        wireProtocol: input.wireProtocol,
        activate,
        expectedRevision: input.expectedRevision,
      });
      if (!created.activated) {
        onStandbyChanged(input.provider, created.revision);
      } else {
        bumpProviderEpoch(input.provider);
      }
      let autoReopen: QuotaSessionReopenResponse | null = null;
      if (created.activated) {
        const switchRecord: QuotaLastSwitchRecord = {
          provider: input.provider,
          previousAccountId: prevAccountId,
          previousAccountLabel: prevAccountLabel,
          targetAccountId: created.account.id,
          targetAccountLabel: created.account.label,
          revision: created.revision,
          switchedAt: resolveNow().toISOString(),
        };
        lastSwitchByProvider.set(input.provider, switchRecord);
        if (prevAccountId !== created.account.id) {
          const outcome = await runPostSwitchAutoReopen({
            provider: input.provider,
            active: {
              activeAccountId: created.account.id,
              activeIdentityKey: created.account.identityKey,
              activeAccountLabel: created.account.label,
              revision: created.revision,
            },
            lastSwitch: switchRecord,
            vault,
          });
          autoReopen = outcome.autoReopen;
        }
      }
      const snapshot = await snapshotAfterLocalChange(input.provider, vault);
      const updatedAccount =
        snapshot.accountPool?.accounts.find((a) => a.id === created.account.id) ?? created.account;
      return {
        ok: true,
        nodeId: resolveLocalNodeId(),
        provider: input.provider,
        revision: created.revision,
        account: updatedAccount,
        snapshot,
        ...(autoReopen !== null ? { autoReopen } : {}),
      };
    });
  }

  async function updateAccount(
    accountId: string,
    input: QuotaUpdateAccountRequest,
  ): Promise<QuotaAccountMutationResponse> {
    const vault = await requireVault();
    return withProviderLock(input.provider, async () => {
      const updated = await vault.updateAccount({
        provider: input.provider,
        accountId,
        label: input.label,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        model: input.model,
        protocol: input.protocol,
        wireProtocol: input.wireProtocol,
        expectedRevision: input.expectedRevision,
      });
      const modifiesLive = updated.isActive && (
        [input.baseUrl, input.model, input.protocol, input.wireProtocol].some((value) => value !== undefined)
        || Boolean(input.apiKey?.trim())
      );
      if (!modifiesLive) {
        onStandbyChanged(input.provider, updated.revision);
      } else {
        bumpProviderEpoch(input.provider);
      }
      const snapshot = await snapshotAfterLocalChange(input.provider, vault);
      const latestAccount =
        snapshot.accountPool?.accounts.find((a) => a.id === updated.account.id) ?? updated.account;
      return {
        ok: true,
        nodeId: resolveLocalNodeId(),
        provider: input.provider,
        revision: updated.revision,
        account: latestAccount,
        snapshot,
      };
    });
  }

  async function deleteAccount(input: {
    provider: QuotaPoolProviderId;
    accountId: string;
    expectedRevision?: number;
  }): Promise<QuotaDeleteAccountResponse> {
    const vault = await requireVault();
    return withProviderLock(input.provider, async () => {
      const deleted = await vault.deleteAccount({
        provider: input.provider,
        accountId: input.accountId,
        expectedRevision: input.expectedRevision,
      });
      if (!deleted.wasActive) {
        onStandbyChanged(input.provider, deleted.revision);
      } else {
        bumpProviderEpoch(input.provider);
      }
      const lastSwitch = lastSwitchByProvider.get(input.provider);
      if (lastSwitch?.previousAccountId === deleted.deletedAccountId) {
        lastSwitchByProvider.set(input.provider, {
          ...lastSwitch,
          previousAccountId: null,
          previousAccountLabel: null,
        });
      }
      const snapshot = await snapshotAfterLocalChange(input.provider, vault);
      return {
        ok: true,
        nodeId: resolveLocalNodeId(),
        provider: input.provider,
        revision: deleted.revision,
        deletedAccountId: deleted.deletedAccountId,
        snapshot,
      };
    });
  }

  async function activateAccount(
    accountId: string,
    input: QuotaActivateAccountRequest,
  ): Promise<QuotaActivateAccountResponse> {
    const vault = await requireVault();
    const idempotencyKey = input.idempotencyKey?.trim() || undefined;

    // Always delegate target/revision/identity/idempotency verification to the vault
    // inside the per-provider mutex so cross-process switches can never be bypassed by stale memory cache.
    return withProviderLock(input.provider, async () => {
      const result = await vault.activateAccount({
        provider: input.provider,
        accountId,
        expectedRevision: input.expectedRevision,
        idempotencyKey,
      });

      let autoReopen: QuotaSessionReopenResponse | null = null;
      let autoReopenSessions: QuotaProviderSessionSummary | null = null;
      if (!result.alreadyActive) {
        bumpProviderEpoch(input.provider);
        const switchRecord: QuotaLastSwitchRecord = {
          provider: input.provider,
          previousAccountId: result.previousAccountId,
          previousAccountLabel: result.previousAccountLabel,
          targetAccountId: result.activeAccount.id,
          targetAccountLabel: result.activeAccount.label,
          revision: result.revision,
          switchedAt: resolveNow().toISOString(),
        };
        lastSwitchByProvider.set(input.provider, switchRecord);
        const outcome = await runPostSwitchAutoReopen({
          provider: input.provider,
          active: {
            activeAccountId: result.activeAccount.id,
            activeIdentityKey: result.activeAccount.identityKey,
            activeAccountLabel: result.activeAccount.label,
            revision: result.revision,
          },
          lastSwitch: switchRecord,
          vault,
        });
        autoReopen = outcome.autoReopen;
        autoReopenSessions = outcome.sessions;
      }

      const snapshot = await snapshotAfterLocalChange(input.provider, vault);
      const sessions = snapshot.accountPool?.sessions ?? autoReopenSessions ?? withAutoReopenFlag(
        input.provider,
        inspectProviderSessions(
          input.provider,
          {
            activeAccountId: result.activeAccount.id,
            activeIdentityKey: result.activeAccount.identityKey,
            activeAccountLabel: result.activeAccount.label,
            revision: result.revision,
          },
          lastSwitchByProvider.get(input.provider) ?? null,
          { ...options.sessionsDeps, now: resolveNow },
        ),
      );
      const latestAccount =
        snapshot.accountPool?.accounts.find((a) => a.id === result.activeAccount.id) ?? result.activeAccount;

      return {
        ok: true,
        nodeId: resolveLocalNodeId(),
        provider: input.provider,
        revision: result.revision,
        alreadyActive: result.alreadyActive,
        previousAccountId: result.previousAccountId,
        previousAccountLabel: result.previousAccountLabel,
        activeAccountId: result.activeAccount.id,
        account: latestAccount,
        snapshot,
        sessions,
        skippedSessions: sessions.skippedSessions ?? [],
        autoReopen,
      };
    });
  }

  async function updateSettings(
    input: QuotaSettingsUpdateRequest,
  ): Promise<QuotaSettingsUpdateResponse> {
    if (!isQuotaPoolProvider(input.provider)) {
      throw new QuotaControlError('QUOTA_INVALID_REQUEST', '仅 Codex、AGY、Claude Code 支持账号池设置');
    }
    if (typeof input.autoSwitchOnLimit !== 'boolean') {
      throw new QuotaControlError('QUOTA_INVALID_REQUEST', 'autoSwitchOnLimit 必须为布尔值');
    }
    return withProviderLock(input.provider, async () => {
      let revision = 0;
      if (vaultPort?.updateProviderSettings) {
        const updated = await vaultPort.updateProviderSettings({
          provider: input.provider,
          autoSwitchOnLimit: input.autoSwitchOnLimit,
          expectedRevision: input.expectedRevision,
        });
        revision = updated.revision;
        autoSwitchOverrideByProvider.set(input.provider, updated.autoSwitchOnLimit);
      } else {
        if (vaultPort) {
          const pool = await vaultPort.getProviderPoolState(input.provider);
          if (input.expectedRevision !== undefined && pool.revision !== input.expectedRevision) {
            throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号列表已变化，请刷新。', {
              revision: pool.revision,
            });
          }
          revision = pool.revision;
        } else if (input.expectedRevision !== undefined && input.expectedRevision !== 0) {
          throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号列表已变化，请刷新。', { revision: 0 });
        }
        autoSwitchOverrideByProvider.set(input.provider, input.autoSwitchOnLimit);
      }

      const localNodeId = resolveLocalNodeId();
      const applySettingsFlag = (item: ProviderQuotaSnapshot): ProviderQuotaSnapshot => {
        if (item.nodeId !== localNodeId || item.provider !== input.provider) return item;
        return {
          ...item,
          isolationMode: resolveIsolationModeForProvider(input.provider),
          autoSwitchOnLimit: input.autoSwitchOnLimit,
          ...(item.accountPool
            ? {
                accountPool: {
                  ...item.accountPool,
                  isolationMode: resolveIsolationModeForProvider(input.provider),
                  autoSwitchOnLimit: input.autoSwitchOnLimit,
                },
              }
            : {}),
        };
      };

      const existingKnown = lastKnownLocalItems.get(input.provider);
      if (existingKnown) {
        lastKnownLocalItems.set(input.provider, applySettingsFlag(existingKnown));
      }
      for (const [key, entry] of cache.entries()) {
        const idx = entry.response.items.findIndex(
          (item) => item.nodeId === localNodeId && item.provider === input.provider,
        );
        if (idx === -1) continue;
        cache.set(key, {
          ...entry,
          response: {
            ...entry.response,
            items: entry.response.items.map(applySettingsFlag),
          },
        });
      }

      let snapshot: ProviderQuotaSnapshot | undefined;
      if (vaultPort) {
        try {
          snapshot = await snapshotAfterLocalChange(input.provider, vaultPort);
        } catch {
          snapshot = lastKnownLocalItems.get(input.provider);
        }
      } else {
        snapshot = lastKnownLocalItems.get(input.provider);
      }

      return {
        ok: true,
        nodeId: localNodeId,
        provider: input.provider,
        autoSwitchOnLimit: input.autoSwitchOnLimit,
        revision,
        ...(snapshot ? { snapshot } : {}),
      };
    });
  }

  async function reopenSessions(input: QuotaReopenSessionsRequest): Promise<QuotaSessionReopenResponse> {
    const vault = vaultPort;
    return withProviderLock(input.provider, async () => {
      const poolState = vault ? await vault.getProviderPoolState(input.provider) : null;
      if (
        typeof input.expectedRevision === 'number'
        && poolState
        && poolState.revision !== input.expectedRevision
      ) {
        throw new QuotaControlError(
          'QUOTA_REVISION_CONFLICT',
          '账号状态已发生变化，请刷新后再执行重开生效',
          { revision: poolState.revision },
        );
      }

      const activeAccount = poolState?.accounts.find((a) => a.id === poolState.activeAccountId) ?? null;
      const lastSwitch = lastSwitchByProvider.get(input.provider) ?? null;

      const reopened = await reopenProviderSessions({
        nodeId: resolveLocalNodeId(),
        provider: input.provider,
        ptyKeys: input.ptyKeys,
        agentIds: input.agentIds,
        active: {
          activeAccountId: poolState?.activeAccountId ?? null,
          activeIdentityKey: poolState?.activeIdentityKey ?? null,
          activeAccountLabel: activeAccount?.label ?? poolState?.currentUnmanaged?.suggestedLabel ?? null,
          revision: poolState?.revision ?? 0,
        },
        lastSwitch,
        vault,
        deps: {
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          ...(options.env ? { env: options.env } : {}),
          ...options.sessionsDeps,
          now: resolveNow,
        },
      });
      if (reopened.sessions.staleCount === 0) {
        cancelAutoReopenWatcher(input.provider);
      }
      const decoratedSessions = withAutoReopenFlag(input.provider, reopened.sessions);
      return {
        ...reopened,
        sessions: decoratedSessions,
        skippedSessions: decoratedSessions.skippedSessions ?? [],
      };
    });
  }

  /**
   * Synchronous non-secret launch env resolver for `pty-pool.service.ts`.
   * NEVER swallows vault load or read errors: if the local vault fails to load or
   * throws (e.g. keyring locked / corrupt managed state), the error propagates so
   * managed CLI launch refuses to proceed with stale credentials.
   */
  function getLaunchEnv(provider: QuotaPoolProviderId): QuotaLaunchEnvPatch | null {
    if (!vaultPort) return null;
    try {
      return sanitizeLaunchEnvPatch(vaultPort.getLaunchEnv(provider));
    } catch (error) {
      throw normalizeQuotaError(error);
    }
  }

  const officialLoginManager = createOfficialLoginManager({
    isProviderIsolated: (provider) => getProviderCapabilities(provider).isolatedOfficialLogin,
    canSetDefault,
    onStandbyChanged,
    getDataDir: resolveLocalDataDir,
    getLocalNodeId: resolveLocalNodeId,
    getLocalPlatform: resolveLocalPlatform,
    homeDir: options.homeDir ?? os.homedir(),
    env: options.env,
    now: resolveNow,
    vault: vaultPort,
    isCommandInstalled: options.isCommandInstalled,
    readSystemProxy: options.readSystemProxy,
    withProviderLock,
    onAccountActivated: async (record) => {
      const switchRecord: QuotaLastSwitchRecord = {
        provider: record.provider,
        previousAccountId: record.previousAccountId,
        previousAccountLabel: record.previousAccountLabel,
        targetAccountId: record.targetAccountId,
        targetAccountLabel: record.targetAccountLabel,
        revision: record.revision,
        switchedAt: resolveNow().toISOString(),
      };
      lastSwitchByProvider.set(record.provider, switchRecord);
      const outcome = await runPostSwitchAutoReopen({
        provider: record.provider,
        active: {
          activeAccountId: record.targetAccountId,
          activeIdentityKey: record.targetIdentityKey,
          activeAccountLabel: record.targetAccountLabel,
          revision: record.revision,
        },
        lastSwitch: switchRecord,
        vault: vaultPort,
      });
      return outcome.autoReopen;
    },
    bumpProviderEpoch,
    refreshProviderSnapshot: async (provider) => {
      if (vaultPort) return snapshotAfterLocalChange(provider, vaultPort);
      const refreshed = await getQuota({ scope: 'local', refresh: true, provider });
      return refreshed.items.find((item) => item.provider === provider) ?? null;
    },
    options: options.officialLogin,
  });

  async function startOfficialLogin(
    input: QuotaOfficialLoginStartRequest & { isRemoteProxy?: boolean },
  ): Promise<QuotaOfficialLoginFlowSnapshot> {
    return officialLoginManager.startLogin(input);
  }

  function getOfficialLoginFlow(
    flowId: string,
    provider?: QuotaPoolProviderId,
  ): QuotaOfficialLoginFlowSnapshot {
    return officialLoginManager.getFlow(flowId, provider);
  }

  async function submitOfficialLoginPaste(
    flowId: string,
    input: QuotaOfficialLoginPasteRequest,
  ): Promise<QuotaOfficialLoginFlowSnapshot> {
    return officialLoginManager.submitPaste(flowId, input);
  }

  async function cancelOfficialLogin(
    flowId: string,
    provider?: QuotaPoolProviderId,
  ): Promise<QuotaOfficialLoginCancelResponse> {
    return officialLoginManager.cancelLogin(flowId, provider);
  }

  // Lightweight passive filesystem watcher for AGY external login changes (auto-sync self-healing).
  const agyWatchers: fs.FSWatcher[] = [];
  let agyWatchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let agySyncInFlight = false;
  let serviceDisposed = false;

  const scheduleAgyExternalLoginSync = (): void => {
    if (serviceDisposed || !vaultPort?.prepareQuotaCollection) return;
    if (agyWatchDebounceTimer) clearTimeout(agyWatchDebounceTimer);
    agyWatchDebounceTimer = setTimeout(() => {
      agyWatchDebounceTimer = null;
      if (serviceDisposed || agySyncInFlight || !vaultPort?.prepareQuotaCollection) return;
      agySyncInFlight = true;
      void withProviderLock('agy', async () => {
        if (serviceDisposed || !vaultPort?.prepareQuotaCollection) return;
        const prevKey = lastKnownLocalItems.get('agy')?.accountPool?.activeIdentityKey ?? null;
        const prepared = await vaultPort.prepareQuotaCollection('agy');
        if (prepared.autoRecorded || (prevKey !== null && prepared.pool.activeIdentityKey !== prevKey)) {
          bumpProviderEpoch('agy');
        }
      })
        .catch(() => {
          // Best-effort background sync; never crash or surface transient file-write noise.
        })
        .finally(() => {
          agySyncInFlight = false;
        });
    }, AGY_LOGIN_WATCH_DEBOUNCE_MS);
    agyWatchDebounceTimer.unref();
  };

  const shouldWatchAgyLogin =
    Boolean(vaultPort?.prepareQuotaCollection)
    && (options.enableAgyLoginWatcher === true || (!isTestEnvironment() && options.enableAgyLoginWatcher !== false));
  if (shouldWatchAgyLogin) {
    const agyHome = options.homeDir ?? os.homedir();
    const watchDirs = [
      path.join(agyHome, '.gemini'),
      path.join(agyHome, '.gemini', 'antigravity-cli'),
      path.join(agyHome, '.gemini', 'config'),
    ];
    for (const dir of watchDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          const name = typeof filename === 'string' ? filename : '';
          if (!name || AGY_WATCHED_FILENAMES.has(name)) {
            scheduleAgyExternalLoginSync();
          }
        });
        watcher.on('error', () => { /* ignore transient fs.watch errors */ });
        agyWatchers.push(watcher);
      } catch {
        // Non-fatal on filesystems where fs.watch is unavailable.
      }
    }
  }

  function clearCache(): void {
    cache.clear();
  }

  function dispose(): void {
    serviceDisposed = true;
    if (agyWatchDebounceTimer) {
      clearTimeout(agyWatchDebounceTimer);
      agyWatchDebounceTimer = null;
    }
    for (const watcher of agyWatchers.splice(0)) {
      try { watcher.close(); } catch { /* ignore */ }
    }
    cancelAllAutoReopenWatchers();
    officialLoginManager.dispose();
    unsubscribeNodesChanged?.();
    unsubscribeNodeStatusChanged?.();
  }

  return {
    getLocalNodeId: resolveLocalNodeId,
    getQuota,
    captureAccount,
    createApiAccount,
    updateAccount,
    deleteAccount,
    activateAccount,
    refreshAccount,
    reopenSessions,
    updateSettings,
    startOfficialLogin,
    getOfficialLoginFlow,
    submitOfficialLoginPaste,
    cancelOfficialLogin,
    getLaunchEnv,
    clearCache,
    dispose,
  };
}

export type QuotaService = ReturnType<typeof createQuotaService>;

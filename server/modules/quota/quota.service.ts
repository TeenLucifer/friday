import os from 'node:os';

import {
  deriveNodeDisplayName,
  getLocalMachineName,
  type NodesService,
  type StoredRemoteNode,
} from '@/modules/nodes/index.js';
import {
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
  collectGeminiQuota,
  collectOpenCodeQuota,
  collectPiQuota,
  defaultFetchJson,
  type ExecCommandResult,
  type HttpJsonRequestOptions,
  type HttpJsonResponse,
  type QuotaCollectorContext,
} from '@/modules/quota/quota.collectors.js';
import type {
  ProviderQuotaSnapshot,
  QuotaProviderId,
  QuotaResponse,
  QuotaScope,
} from '@/modules/quota/quota.types.js';

const DEFAULT_CACHE_TTL_MS = 3 * 60 * 1000;
const DEFAULT_COLLECTOR_TIMEOUT_MS = 8_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 10_000;
const DEFAULT_OFFLINE_REMOTE_TIMEOUT_MS = 2_000;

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
    options: { timeoutMs: number },
  ) => Promise<ExecCommandResult>;
  fetchJson?: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  readTextFile?: (filePath: string) => Promise<string>;
  findRecentCodexSessionFiles?: (sessionsDir: string, limit: number) => Promise<string[]>;
  isCommandInstalled?: (commands: readonly string[]) => boolean;
  collectLocalSnapshots?: (ctx: QuotaCollectorContext) => Promise<ProviderQuotaSnapshot[]>;
};

type CacheEntry = {
  cachedAtMs: number;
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
): ProviderQuotaSnapshot {
  return {
    provider,
    displayName,
    nodeId: ctx.nodeId,
    nodeName: ctx.nodeName,
    platform: ctx.platform,
    installed: true,
    status: 'error',
    source: `${provider}-collector`,
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    fetchedAt: (ctx.now ? ctx.now() : new Date()).toISOString(),
    errorMessage: `查询 ${displayName} 额度异常`,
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

/** Coordinates read-only local quota collectors, 3-minute caching, in-flight coalescing, and cross-node aggregation. */
export function createQuotaService(options: QuotaServiceOptions = {}) {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const collectorTimeoutMs = options.collectorTimeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
  const remoteTimeoutMs = options.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const offlineRemoteTimeoutMs = options.offlineRemoteTimeoutMs ?? DEFAULT_OFFLINE_REMOTE_TIMEOUT_MS;
  const resolveNow = options.now ?? (() => new Date());
  const resolveLocalNodeName = options.getLocalNodeName ?? (() => getLocalMachineName());
  const resolveLocalPlatform = options.getLocalPlatform ?? (() => process.platform);
  const fetchJson = options.fetchJson ?? defaultFetchJson;

  const cache = new Map<QuotaScope, CacheEntry>();
  const inFlight = new Map<string, Promise<QuotaResponse>>();

  const invalidateAllScopeCache = (): void => {
    cache.delete('all');
  };
  const unsubscribeNodesChanged = options.nodesService?.onNodesChanged?.(invalidateAllScopeCache) ?? null;
  const unsubscribeNodeStatusChanged = options.nodesService?.onNodeStatusChanged?.(invalidateAllScopeCache) ?? null;

  const resolveLocalNodeId = (): string => options.nodesService?.getSelfId?.() || 'node-self';

  async function runLocalCollectors(): Promise<ProviderQuotaSnapshot[]> {
    const ctx: QuotaCollectorContext = {
      nodeId: resolveLocalNodeId(),
      nodeName: resolveLocalNodeName(),
      platform: resolveLocalPlatform(),
      homeDir: options.homeDir ?? os.homedir(),
      timeoutMs: collectorTimeoutMs,
      now: resolveNow,
      execCommand: options.execCommand,
      fetchJson,
      readTextFile: options.readTextFile,
      findRecentCodexSessionFiles: options.findRecentCodexSessionFiles,
      isCommandInstalled: options.isCommandInstalled,
    };

    if (options.collectLocalSnapshots) {
      return options.collectLocalSnapshots(ctx);
    }

    const specs: Array<{
      provider: QuotaProviderId;
      displayName: string;
      run: (c: QuotaCollectorContext) => Promise<ProviderQuotaSnapshot>;
    }> = [
      { provider: 'agy', displayName: 'AGY', run: collectAgyQuota },
      { provider: 'codex', displayName: 'Codex', run: collectCodexQuota },
      { provider: 'claude', displayName: 'Claude', run: collectClaudeQuota },
      { provider: 'opencode', displayName: 'OpenCode', run: collectOpenCodeQuota },
      { provider: 'pi', displayName: 'Pi', run: collectPiQuota },
      { provider: 'gemini', displayName: 'Gemini CLI', run: collectGeminiQuota },
    ];

    const settled = await Promise.allSettled(specs.map((spec) => spec.run(ctx)));
    return settled.map((result, idx) => {
      const spec = specs[idx]!;
      if (result.status === 'fulfilled') {
        return result.value;
      }
      return makeFallbackErrorSnapshot(spec.provider, spec.displayName, ctx);
    });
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
    const res = await fetchJson(`${baseUrl}/api/quota${query}`, {
      timeoutMs: effectiveTimeoutMs,
      insecureTls: node.insecureTls,
      headers: {
        'X-Node-Token': node.token,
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
      }));
  }

  async function executeQuotaQuery(scope: QuotaScope, refresh: boolean): Promise<QuotaResponse> {
    const remoteNodes = scope === 'all' && options.nodesService
      ? options.nodesService.listStoredRemoteNodes()
      : [];

    const [localItems, ...remoteSettled] = await Promise.all([
      runLocalCollectors(),
      ...remoteNodes.map((node) => fetchRemoteNodeQuota(node, refresh).catch(() => [] as ProviderQuotaSnapshot[])),
    ]);

    const combined = [...localItems, ...remoteSettled.flat()];
    const items = scope === 'all'
      ? normalizeAggregatedQuotaItems(combined, resolveLocalNodeId())
      : localItems;

    const response: QuotaResponse = {
      items,
      lowestRemainingPercent: computeAggregateLowestPercent(items),
      queriedAt: resolveNow().toISOString(),
      cached: false,
    };

    cache.set(scope, {
      cachedAtMs: resolveNow().getTime(),
      response,
    });

    return response;
  }

  async function getQuota(params: { scope?: QuotaScope; refresh?: boolean } = {}): Promise<QuotaResponse> {
    const scope: QuotaScope = params.scope === 'all' ? 'all' : 'local';
    const refresh = Boolean(params.refresh);

    if (!refresh) {
      const existingCache = cache.get(scope);
      if (existingCache && resolveNow().getTime() - existingCache.cachedAtMs < cacheTtlMs) {
        return {
          ...existingCache.response,
          cached: true,
        };
      }
    }

    const flightKey = `${scope}:${refresh ? 'refresh' : 'normal'}`;
    const existingFlight = inFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const pending = executeQuotaQuery(scope, refresh).finally(() => {
      inFlight.delete(flightKey);
    });
    inFlight.set(flightKey, pending);
    return pending;
  }

  function clearCache(): void {
    cache.clear();
  }

  function dispose(): void {
    unsubscribeNodesChanged?.();
    unsubscribeNodeStatusChanged?.();
  }

  return {
    getQuota,
    clearCache,
    dispose,
  };
}

export type QuotaService = ReturnType<typeof createQuotaService>;

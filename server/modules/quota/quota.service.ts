import os from 'node:os';

import {
  deriveNodeDisplayName,
  getLocalMachineName,
  LOCAL_NODE_ID,
  type NodesService,
  type StoredRemoteNode,
} from '@/modules/nodes/index.js';
import {
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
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
const RESET_TIME_MATCH_TOLERANCE_MS = 120_000;

const PROVIDER_SORT_ORDER: Record<QuotaProviderId, number> = {
  agy: 0,
  codex: 1,
  claude: 2,
};

export type QuotaServiceOptions = {
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes'>;
  cacheTtlMs?: number;
  collectorTimeoutMs?: number;
  remoteTimeoutMs?: number;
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

function preferBetterSnapshot(a: ProviderQuotaSnapshot, b: ProviderQuotaSnapshot): ProviderQuotaSnapshot {
  const rankDiff = snapshotQualityRank(a) - snapshotQualityRank(b);
  if (rankDiff !== 0) return rankDiff > 0 ? a : b;
  const aLocal = a.nodeId === LOCAL_NODE_ID;
  const bLocal = b.nodeId === LOCAL_NODE_ID;
  if (aLocal !== bLocal) return aLocal ? a : b;
  return a;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function agyResetWindowsMatch(a: ProviderQuotaSnapshot, b: ProviderQuotaSnapshot): boolean {
  if (a.status !== 'ok' || b.status !== 'ok') return false;
  if (a.groups.length === 0 || a.groups.length !== b.groups.length) return false;

  const groupKeyA = a.groups.map((g) => g.name.toLowerCase()).join('|');
  const groupKeyB = b.groups.map((g) => g.name.toLowerCase()).join('|');
  if (groupKeyA !== groupKeyB) return false;

  let comparedResetPairs = 0;
  for (let gi = 0; gi < a.groups.length; gi += 1) {
    const groupA = a.groups[gi]!;
    const groupB = b.groups[gi]!;
    if (groupA.windows.length !== groupB.windows.length) return false;

    for (let wi = 0; wi < groupA.windows.length; wi += 1) {
      const winA = groupA.windows[wi]!;
      const winB = groupB.windows[wi]!;
      const msA = parseIsoMs(winA.resetAt);
      const msB = parseIsoMs(winB.resetAt);
      if (msA !== null && msB !== null) {
        comparedResetPairs += 1;
        if (Math.abs(msA - msB) > RESET_TIME_MATCH_TOLERANCE_MS) {
          return false;
        }
      }
    }
  }

  return comparedResetPairs > 0;
}

function codexResetWindowsMatch(a: ProviderQuotaSnapshot, b: ProviderQuotaSnapshot): boolean {
  if (a.status !== 'ok' || b.status !== 'ok') return false;
  if ((a.planLabel ?? '') !== (b.planLabel ?? '')) return false;
  const resetA = parseIsoMs(a.groups[0]?.windows[0]?.resetAt);
  const resetB = parseIsoMs(b.groups[0]?.windows[0]?.resetAt);
  if (resetA === null || resetB === null) return false;
  return Math.abs(resetA - resetB) <= RESET_TIME_MATCH_TOLERANCE_MS;
}

function isSameSharedAccount(a: ProviderQuotaSnapshot, b: ProviderQuotaSnapshot): boolean {
  if (a.provider !== b.provider) return false;

  if (a.provider === 'codex') {
    if (a.accountFingerprint && b.accountFingerprint) {
      return a.accountFingerprint === b.accountFingerprint;
    }
    return codexResetWindowsMatch(a, b);
  }

  if (a.provider === 'agy') {
    if (a.accountFingerprint && b.accountFingerprint) {
      return a.accountFingerprint === b.accountFingerprint;
    }
    return agyResetWindowsMatch(a, b);
  }

  // Claude: only deduplicate when BOTH fingerprint and endpoint match (keep DeepSeek vs OneAPI distinct).
  if (a.provider === 'claude') {
    if (!a.accountFingerprint || !b.accountFingerprint) return false;
    return a.accountFingerprint === b.accountFingerprint
      && (a.endpoint ?? '').toLowerCase() === (b.endpoint ?? '').toLowerCase();
  }

  return false;
}

/**
 * Deduplicates shared accounts across local + remote nodes while preserving distinct provider channels
 * (e.g. Mac DeepSeek vs Win OneAPI) and dropping redundant `unconfigured` noise when another node is configured.
 */
export function deduplicateQuotaItems(rawItems: readonly ProviderQuotaSnapshot[]): ProviderQuotaSnapshot[] {
  const merged: ProviderQuotaSnapshot[] = [];

  for (const item of rawItems) {
    const existingIdx = merged.findIndex((existing) => isSameSharedAccount(existing, item));
    if (existingIdx >= 0) {
      merged[existingIdx] = preferBetterSnapshot(merged[existingIdx]!, item);
    } else {
      merged.push(item);
    }
  }

  const configuredProviders = new Set<QuotaProviderId>();
  for (const item of merged) {
    if (item.status !== 'unconfigured') {
      configuredProviders.add(item.provider);
    }
  }

  const filtered: ProviderQuotaSnapshot[] = [];
  const seenUnconfiguredProviders = new Set<QuotaProviderId>();
  for (const item of merged) {
    if (item.status === 'unconfigured') {
      if (configuredProviders.has(item.provider)) {
        continue;
      }
      if (seenUnconfiguredProviders.has(item.provider)) {
        continue;
      }
      seenUnconfiguredProviders.add(item.provider);
    }
    filtered.push(item);
  }

  filtered.sort((a, b) => {
    const providerDiff = (PROVIDER_SORT_ORDER[a.provider] ?? 99) - (PROVIDER_SORT_ORDER[b.provider] ?? 99);
    if (providerDiff !== 0) return providerDiff;
    const aLocal = a.nodeId === LOCAL_NODE_ID ? 0 : 1;
    const bLocal = b.nodeId === LOCAL_NODE_ID ? 0 : 1;
    if (aLocal !== bLocal) return aLocal - bLocal;
    return a.nodeName.localeCompare(b.nodeName, 'zh-CN');
  });

  return filtered;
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
    (obj.provider === 'agy' || obj.provider === 'codex' || obj.provider === 'claude')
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
  const resolveNow = options.now ?? (() => new Date());
  const resolveLocalNodeName = options.getLocalNodeName ?? (() => getLocalMachineName());
  const resolveLocalPlatform = options.getLocalPlatform ?? (() => process.platform);
  const fetchJson = options.fetchJson ?? defaultFetchJson;

  const cache = new Map<QuotaScope, CacheEntry>();
  const inFlight = new Map<string, Promise<QuotaResponse>>();

  async function runLocalCollectors(): Promise<ProviderQuotaSnapshot[]> {
    const ctx: QuotaCollectorContext = {
      nodeId: LOCAL_NODE_ID,
      nodeName: resolveLocalNodeName(),
      platform: resolveLocalPlatform(),
      homeDir: options.homeDir ?? os.homedir(),
      timeoutMs: collectorTimeoutMs,
      now: resolveNow,
      execCommand: options.execCommand,
      fetchJson,
      readTextFile: options.readTextFile,
      findRecentCodexSessionFiles: options.findRecentCodexSessionFiles,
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
    const res = await fetchJson(`${baseUrl}/api/quota${query}`, {
      timeoutMs: remoteTimeoutMs,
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
      ? deduplicateQuotaItems(combined)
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

  return {
    getQuota,
    clearCache,
  };
}

export type QuotaService = ReturnType<typeof createQuotaService>;

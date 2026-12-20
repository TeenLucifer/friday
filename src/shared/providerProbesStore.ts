import { useSyncExternalStore } from 'react';

import { api } from '@/shared/api';
import { isLocalNode } from '@/shared/nodeRouting';
import type {
  ProviderInstallProbe,
  ProviderServiceTierOption,
  SupportedAgentProvider,
} from '@/shared/types';

export type { ProviderServiceTierOption };

export type SharedProviderModelOption = {
  id: string;
  label?: string;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: string[];
  defaultServiceTier?: string | null;
  supportedServiceTiers?: ProviderServiceTierOption[];
};

export type SharedProviderProbeInfo = ProviderInstallProbe & {
  models?: SharedProviderModelOption[];
  defaultModel?: string | null;
  defaultReasoningEffort?: string | null;
  defaultServiceTier?: string | null;
  quotaAccountKind?: 'official' | 'api' | null;
  quotaLockedModel?: string | null;
};

export type CachedProviderProbes = {
  probes: SharedProviderProbeInfo[];
  cachedAt: number;
};

/**
 * Shared module-level per-node cache for `GET /api/providers/available` responses so
 * `AgentDetailDrawer`, `TeamBoard`, `SidebarAgentsPanel`, `AgentSwitchProviderModal`,
 * and `GroupChatContext` reuse warm probe snapshots and stay reactively synchronized.
 */
export const availableProvidersCacheByNode = new Map<string, CachedProviderProbes>();

const inFlightNodeRequests = new Map<string, Promise<SharedProviderProbeInfo[] | null>>();
const listeners = new Set<() => void>();
let cacheVersion = 0;

function notifyListeners(): void {
  cacheVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function setNodeProviderProbes(
  nodeId: string,
  probes: SharedProviderProbeInfo[],
): void {
  availableProvidersCacheByNode.set(nodeId, {
    probes,
    cachedAt: Date.now(),
  });
  notifyListeners();
}

export function getNodeProviderProbes(nodeId: string): SharedProviderProbeInfo[] {
  return availableProvidersCacheByNode.get(nodeId)?.probes ?? [];
}

export function getProviderProbesVersion(): number {
  return cacheVersion;
}

export function subscribeProviderProbes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reactive hook returning the current cache revision whenever any node's provider probes update. */
export function useProviderProbesVersion(): number {
  return useSyncExternalStore(
    subscribeProviderProbes,
    getProviderProbesVersion,
    getProviderProbesVersion,
  );
}

/** Deduplicated background probe loader per nodeId (reuses warm cache or in-flight request). */
export function ensureNodeProviderProbes(
  nodeId: string,
  fetcher: () => Promise<SharedProviderProbeInfo[] | null>,
): Promise<SharedProviderProbeInfo[] | null> {
  const existing = availableProvidersCacheByNode.get(nodeId);
  if (existing && existing.probes.length > 0) {
    return Promise.resolve(existing.probes);
  }
  const pending = inFlightNodeRequests.get(nodeId);
  if (pending) {
    return pending;
  }
  const request = Promise.resolve()
    .then(() => fetcher())
    .then((probes) => {
      if (probes && probes.length > 0) {
        setNodeProviderProbes(nodeId, probes);
      }
      return probes;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightNodeRequests.get(nodeId) === request) {
        inFlightNodeRequests.delete(nodeId);
      }
    });
  inFlightNodeRequests.set(nodeId, request);
  return request;
}

/** Looks up a single provider's probe info from a node's cached probes list. */
export function findProviderProbe(
  probes: readonly SharedProviderProbeInfo[] | null | undefined,
  provider: string | null | undefined,
): SharedProviderProbeInfo | null {
  if (!probes || probes.length === 0) return null;
  const clean = (provider ?? 'agy').trim().toLowerCase() as SupportedAgentProvider;
  return probes.find((entry) => entry.provider === clean) ?? null;
}

const VALID_SHARED_PROVIDERS: ReadonlySet<string> = new Set([
  'agy',
  'claude',
  'codex',
  'opencode',
  'pi',
  'gemini',
]);

function normalizeOptionalString(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeOptionalServiceTier(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

function parseServiceTierOptions(raw: unknown): ProviderServiceTierOption[] {
  if (!Array.isArray(raw)) return [];
  const result: ProviderServiceTierOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawId = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    const label =
      typeof rec.label === 'string' && rec.label.trim()
        ? rec.label.trim()
        : typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim()
          : rawId;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    result.push({
      id: rawId,
      label,
      ...(description ? { description } : {}),
    });
  }
  return result;
}

function normalizeQuotaAccountKind(value: unknown): 'official' | 'api' | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const clean = value.trim().toLowerCase();
  if (clean === 'official' || clean === 'api') return clean;
  return null;
}

export function parseSharedProviderProbes(payload: unknown): SharedProviderProbeInfo[] {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;
  const rawList: unknown[] = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { providers?: unknown }).providers)
      ? (body as { providers: unknown[] }).providers
      : [];
  const probes: SharedProviderProbeInfo[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawProvider = typeof rec.provider === 'string' ? rec.provider.trim().toLowerCase() : '';
    if (!VALID_SHARED_PROVIDERS.has(rawProvider) || seen.has(rawProvider)) continue;
    seen.add(rawProvider);
    const rawQuotaAccountKind =
      'quotaAccountKind' in rec ? rec.quotaAccountKind : rec.quota_account_kind;
    const rawQuotaLockedModel =
      'quotaLockedModel' in rec ? rec.quotaLockedModel : rec.quota_locked_model;
    const quotaAccountKind = normalizeQuotaAccountKind(rawQuotaAccountKind);
    const quotaLockedModel = normalizeOptionalString(rawQuotaLockedModel);
    const isApiQuotaAccount = quotaAccountKind === 'api';

    const rawModels = Array.isArray(rec.models) ? rec.models : [];
    const models: SharedProviderModelOption[] = [];
    for (const modelItem of rawModels) {
      if (!modelItem || typeof modelItem !== 'object') continue;
      const mRec = modelItem as Record<string, unknown>;
      const id = typeof mRec.id === 'string' ? mRec.id.trim() : '';
      if (!id) continue;
      const label =
        typeof mRec.label === 'string' && mRec.label.trim()
          ? mRec.label.trim()
          : typeof mRec.displayName === 'string' && mRec.displayName.trim()
            ? mRec.displayName.trim()
            : undefined;
      const rawDefaultEffort =
        'defaultReasoningEffort' in mRec ? mRec.defaultReasoningEffort : mRec.default_reasoning_effort;
      const defaultReasoningEffort = normalizeOptionalString(rawDefaultEffort);
      const rawSupported = Array.isArray(mRec.supportedReasoningEfforts)
        ? mRec.supportedReasoningEfforts
        : Array.isArray(mRec.supported_reasoning_levels)
          ? mRec.supported_reasoning_levels
          : Array.isArray(mRec.supported_reasoning_efforts)
            ? mRec.supported_reasoning_efforts
            : [];
      const supportedReasoningEfforts = rawSupported
        .map((entry) =>
          typeof entry === 'string'
            ? entry.trim()
            : entry && typeof entry === 'object' && typeof (entry as { effort?: unknown }).effort === 'string'
              ? (entry as { effort: string }).effort.trim()
              : '',
        )
        .filter(Boolean);
      const rawModelDefaultServiceTier =
        'defaultServiceTier' in mRec ? mRec.defaultServiceTier : mRec.default_service_tier;
      const defaultServiceTier = isApiQuotaAccount
        ? undefined
        : normalizeOptionalServiceTier(rawModelDefaultServiceTier);
      const rawServiceTiers =
        mRec.supportedServiceTiers ?? mRec.service_tiers ?? mRec.supported_service_tiers;
      const supportedServiceTiers = isApiQuotaAccount ? [] : parseServiceTierOptions(rawServiceTiers);
      models.push({
        id,
        ...(label ? { label } : {}),
        ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
        ...(supportedReasoningEfforts.length > 0 ? { supportedReasoningEfforts } : {}),
        ...(defaultServiceTier !== undefined ? { defaultServiceTier } : {}),
        ...(supportedServiceTiers.length > 0 ? { supportedServiceTiers } : {}),
      });
    }
    const rawDefaultModel = 'defaultModel' in rec ? rec.defaultModel : rec.default_model;
    const rawDefaultEffort =
      'defaultReasoningEffort' in rec ? rec.defaultReasoningEffort : rec.default_reasoning_effort;
    const rawDefaultServiceTier =
      'defaultServiceTier' in rec ? rec.defaultServiceTier : rec.default_service_tier;
    const defaultModel = normalizeOptionalString(rawDefaultModel);
    const defaultReasoningEffort = normalizeOptionalString(rawDefaultEffort);
    const defaultServiceTier = isApiQuotaAccount
      ? null
      : normalizeOptionalServiceTier(rawDefaultServiceTier);
    probes.push({
      provider: rawProvider as SupportedAgentProvider,
      installed: Boolean(rec.installed),
      binaryPath: typeof rec.binaryPath === 'string' && rec.binaryPath.trim() ? rec.binaryPath.trim() : null,
      version: typeof rec.version === 'string' && rec.version.trim() ? rec.version.trim() : null,
      supportsManagedAgent:
        rec.supportsManagedAgent === undefined ? true : Boolean(rec.supportsManagedAgent),
      ...(typeof rec.diagnostics === 'string' && rec.diagnostics.trim()
        ? { diagnostics: rec.diagnostics.trim() }
        : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(defaultServiceTier !== undefined ? { defaultServiceTier } : {}),
      ...(quotaAccountKind !== undefined ? { quotaAccountKind } : {}),
      ...(quotaLockedModel !== undefined ? { quotaLockedModel } : {}),
    });
  }
  return probes;
}

/**
 * Deduplicated background fetcher for `GET /api/providers/available` for a given node.
 * Pass `{ refresh: true }` to bypass warm client & server caches (e.g. after switching quota accounts).
 * Silently no-ops if `api.providers.available` is unavailable or the request fails.
 */
export function fetchAndCacheNodeProviderProbes(
  nodeId: string,
  selfPeerId?: string,
  options?: { refresh?: boolean },
): Promise<SharedProviderProbeInfo[] | null> {
  if (!nodeId || typeof api.providers?.available !== 'function') {
    return Promise.resolve(null);
  }
  const runFetch = async (): Promise<SharedProviderProbeInfo[] | null> => {
    const response = await api.providers.available(
      isLocalNode(nodeId, selfPeerId) ? undefined : nodeId,
      options?.refresh ? { refresh: true } : undefined,
    );
    if (!response?.ok) return null;
    const payload = await response.json().catch(() => null);
    if (!payload) return null;
    const probes = parseSharedProviderProbes(payload);
    return probes.length > 0 ? probes : null;
  };
  if (options?.refresh) {
    return runFetch()
      .then((probes) => {
        if (probes && probes.length > 0) {
          setNodeProviderProbes(nodeId, probes);
        }
        return probes;
      })
      .catch(() => null);
  }
  return ensureNodeProviderProbes(nodeId, runFetch);
}

export function clearAvailableProvidersCache(): void {
  inFlightNodeRequests.clear();
  if (availableProvidersCacheByNode.size > 0) {
    availableProvidersCacheByNode.clear();
    notifyListeners();
  }
}

import { useCallback, useEffect, useLayoutEffect, useSyncExternalStore } from 'react';

import { isNodeOnline, useNodes } from '@/modules/nodes';
import { api, readApiJson } from '@/shared/api';
import { getCurrentSelfPeerId, normalizePeerId } from '@/shared/nodeRouting';
import type { ProviderQuotaSnapshot, QuotaProviderId, QuotaResponse } from '@/shared/types';

export const DEFAULT_QUOTA_POLL_INTERVAL_MS = 180_000;
export const QUOTA_REMOUNT_STALE_MS = 60_000;

export type QuotaStoreState = {
  data: QuotaResponse | null;
  isLoading: boolean;
  isRefreshing: boolean;
  isBackgroundRefreshing: boolean;
  refreshingProviders: Partial<Record<QuotaProviderId, boolean>>;
  error: string | null;
  lastFetchedAtMs: number | null;
};

const INITIAL_STATE: QuotaStoreState = {
  data: null,
  isLoading: false,
  isRefreshing: false,
  isBackgroundRefreshing: false,
  refreshingProviders: {},
  error: null,
  lastFetchedAtMs: null,
};

let storeState: QuotaStoreState = INITIAL_STATE;
const listeners = new Set<() => void>();
let inFlightRequest: { promise: Promise<QuotaResponse | null>; isRefresh: boolean; epoch: number } | null = null;
// The global selection owns a single short-lived cache. Never reuse it after A → B → A.
let nodeEpoch = 0;
let storeEpoch = 0;
let requestSeqCounter = 0;
let latestExplicitFullSeq = 0;
let owner = '';
let subscribers = 0;
let pending: AbortController | null = null;
const providerInFlight = new Map<
  QuotaProviderId,
  {
    promise: Promise<ProviderQuotaSnapshot | null>;
    controller: AbortController;
    seq: number;
    nodeEpoch: number;
    silent: boolean;
  }
>();
const providerLastSuccessSeq = new Map<QuotaProviderId, number>();

function abortAllProviderRequests() {
  for (const entry of providerInFlight.values()) {
    entry.controller.abort();
  }
  providerInFlight.clear();
}

function selectNode(nodeId: string) {
  nodeEpoch += 1;
  storeEpoch += 1;
  latestExplicitFullSeq = ++requestSeqCounter;
  pending?.abort();
  pending = null;
  inFlightRequest = null;
  abortAllProviderRequests();
  providerLastSuccessSeq.clear();
  owner = nodeId;
  setStoreState(() => INITIAL_STATE);
}

/** Abort pending network work on same-node unmount while preserving the node's cached snapshot for instant remount. */
function suspendActiveRequests() {
  storeEpoch += 1;
  pending?.abort();
  pending = null;
  inFlightRequest = null;
  abortAllProviderRequests();
  setStoreState((prev) => {
    if (
      !prev.isLoading
      && !prev.isRefreshing
      && !prev.isBackgroundRefreshing
      && Object.keys(prev.refreshingProviders).length === 0
    ) {
      return prev;
    }
    return {
      ...prev,
      isLoading: false,
      isRefreshing: false,
      isBackgroundRefreshing: false,
      refreshingProviders: {},
    };
  });
}
const pollSubscribers = new Map<symbol, number>();
let sharedPollTimerId: number | null = null;
let sharedPollIntervalMs: number | null = null;

function syncSharedPollTimer() {
  if (typeof window === 'undefined') return;
  let nextInterval: number | null = null;
  for (const ms of pollSubscribers.values()) {
    if (ms > 0 && (nextInterval === null || ms < nextInterval)) {
      nextInterval = ms;
    }
  }
  if (nextInterval === null) {
    if (sharedPollTimerId !== null) {
      window.clearInterval(sharedPollTimerId);
      sharedPollTimerId = null;
    }
    sharedPollIntervalMs = null;
    return;
  }
  if (sharedPollTimerId !== null && sharedPollIntervalMs === nextInterval) {
    return;
  }
  if (sharedPollTimerId !== null) {
    window.clearInterval(sharedPollTimerId);
  }
  sharedPollIntervalMs = nextInterval;
  sharedPollTimerId = window.setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }
    void fetchQuotaSnapshot({ silent: true });
  }, nextInterval);
}

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function setStoreState(updater: (prev: QuotaStoreState) => QuotaStoreState) {
  const next = updater(storeState);
  if (next === storeState) return;
  storeState = next;
  emitChange();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): QuotaStoreState {
  return storeState;
}

function isQuotaResponsePayload(value: unknown): value is QuotaResponse {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<QuotaResponse>;
  return Array.isArray(candidate.items);
}

function computeLowestRemainingPercent(items: ProviderQuotaSnapshot[]): number | null {
  let lowest: number | null = null;
  for (const item of items) {
    if (item.status !== 'ok') continue;
    if (typeof item.lowestRemainingPercent === 'number' && Number.isFinite(item.lowestRemainingPercent)) {
      if (lowest === null || item.lowestRemainingPercent < lowest) {
        lowest = item.lowestRemainingPercent;
      }
      continue;
    }
    for (const group of item.groups ?? []) {
      for (const win of group.windows ?? []) {
        if (typeof win.remainingPercent === 'number' && Number.isFinite(win.remainingPercent)) {
          if (lowest === null || win.remainingPercent < lowest) {
            lowest = win.remainingPercent;
          }
        }
      }
    }
  }
  return lowest;
}

/** Only fetch the selected machine’s active providers. */
export async function fetchQuotaSnapshot(options?: {
  refresh?: boolean;
  silent?: boolean;
  afterMutation?: boolean;
  fast?: boolean;
}): Promise<QuotaResponse | null> {
  const nodeId = subscribers ? owner : getCurrentSelfPeerId();
  if (!nodeId) return null;
  const refresh = Boolean(options?.refresh);
  const silent = Boolean(options?.silent);
  const fast = Boolean(options?.fast && !refresh && !options?.afterMutation);
  const explicitRefresh = refresh || Boolean(options?.afterMutation);

  if (inFlightRequest && !options?.afterMutation && (!refresh || inFlightRequest.isRefresh)) {
    return inFlightRequest.promise;
  }

  storeEpoch += 1;
  const requestEpoch = storeEpoch;
  const requestNodeEpoch = nodeEpoch;
  const requestSeq = ++requestSeqCounter;
  if (explicitRefresh) {
    latestExplicitFullSeq = requestSeq;
    abortAllProviderRequests();
  }
  pending?.abort();
  const controller = new AbortController();
  pending = controller;

  if (!silent) {
    setStoreState((prev) => ({
      ...prev,
      isLoading: !refresh && prev.data === null,
      isRefreshing: refresh || prev.data !== null,
      isBackgroundRefreshing: false,
      refreshingProviders: explicitRefresh ? {} : prev.refreshingProviders,
      error: refresh || prev.data === null ? null : prev.error,
    }));
  } else {
    setStoreState((prev) => (prev.isBackgroundRefreshing ? prev : { ...prev, isBackgroundRefreshing: true }));
  }

  const run = async (): Promise<QuotaResponse | null> => {
    try {
      if (typeof api.quota?.get !== 'function') {
        if (requestEpoch === storeEpoch) {
          setStoreState((prev) => ({
            ...prev,
            isLoading: silent ? prev.isLoading : false,
            isRefreshing: silent ? prev.isRefreshing : false,
            isBackgroundRefreshing: false,
          }));
        }
        return null;
      }
      const queryParams: {
        nodeId: string;
        scope: 'local';
        refresh?: boolean;
        fast?: boolean;
      } = {
        nodeId,
        scope: 'local',
        refresh: refresh ? true : undefined,
      };
      if (fast) {
        queryParams.fast = true;
      }
      const response = await api.quota.get(queryParams, { signal: controller.signal });
      const payload = await readApiJson<QuotaResponse>(response);
      if (!isQuotaResponsePayload(payload) || (payload.nodeId !== undefined && payload.nodeId !== nodeId)) {
        throw new Error('额度响应格式异常');
      }
      if (requestEpoch !== storeEpoch || requestNodeEpoch !== nodeEpoch) {
        return null;
      }
      const rawItems = payload.items.filter((item) => item.nodeId === nodeId);
      // A delayed cache result must never re-label the newly activated account with old quota.
      const items = explicitRefresh
        ? rawItems.map((item) => {
            const current = storeState.data?.items.find((prev) => prev.provider === item.provider)?.accountPool;
            if (current && item.accountPool && item.accountPool.revision < current.revision) throw new Error();
            return item;
          })
        : rawItems.map((item) => {
            const currentItem = storeState.data?.items.find((prev) => prev.provider === item.provider);
            if (!currentItem) return item;
            const incomingRevision = item.accountPool?.revision ?? 0;
            const currentRevision = currentItem.accountPool?.revision ?? 0;
            if (currentItem.accountPool && item.accountPool && incomingRevision < currentRevision) {
              return currentItem;
            }
            const newerProviderSeq = providerLastSuccessSeq.get(item.provider) ?? 0;
            if (newerProviderSeq > requestSeq && incomingRevision <= currentRevision) {
              return currentItem;
            }
            return item;
          });
      const changed = items.length !== payload.items.length || items.some((item, idx) => item !== payload.items[idx]);
      const data = !changed ? payload : {
        ...payload, items, lowestRemainingPercent: computeLowestRemainingPercent(items),
      };
      setStoreState((prev) => ({
        data,
        isLoading: false,
        isRefreshing: false,
        isBackgroundRefreshing: false,
        refreshingProviders: explicitRefresh ? {} : prev.refreshingProviders,
        error: null,
        lastFetchedAtMs: Date.now(),
      }));
      if (fast && data.stale && subscribers > 0 && requestNodeEpoch === nodeEpoch && requestEpoch === storeEpoch) {
        if (inFlightRequest?.epoch === requestEpoch) {
          inFlightRequest = null;
          pending = null;
        }
        void fetchQuotaSnapshot({ silent: true });
      }
      return data;
    } catch {
      if (requestEpoch !== storeEpoch || requestNodeEpoch !== nodeEpoch) {
        return null;
      }
      if (!silent) {
        const message = '额度查询失败，请检查机器连接后重试';
        setStoreState((prev) => ({
          ...prev,
          isLoading: false,
          isRefreshing: false,
          isBackgroundRefreshing: false,
          error: message,
        }));
      } else {
        setStoreState((prev) => (prev.isBackgroundRefreshing ? { ...prev, isBackgroundRefreshing: false } : prev));
      }
      return null;
    }
  };

  const promise = run().finally(() => {
    if (inFlightRequest?.epoch === requestEpoch) {
      inFlightRequest = null;
      pending = null;
    }
  });
  inFlightRequest = { promise, isRefresh: refresh, epoch: requestEpoch };
  return promise;
}

/** Refresh a single provider on the currently selected machine without blocking other cards. */
export async function fetchProviderQuota(
  provider: QuotaProviderId,
  options?: { force?: boolean; afterMutation?: boolean; silent?: boolean },
): Promise<ProviderQuotaSnapshot | null> {
  const nodeId = subscribers ? owner : getCurrentSelfPeerId();
  if (!nodeId) return null;
  const force = Boolean(options?.force);
  const afterMutation = Boolean(options?.afterMutation);
  const silent = Boolean(options?.silent);

  const existing = providerInFlight.get(provider);
  if (existing && existing.nodeEpoch === nodeEpoch) {
    if (!force && !(existing.silent && !silent)) {
      return existing.promise;
    }
    existing.controller.abort();
    providerInFlight.delete(provider);
  }

  if (typeof api.quota?.get !== 'function') {
    return null;
  }

  const requestNodeEpoch = nodeEpoch;
  const requestExplicitFullSeq = latestExplicitFullSeq;
  const requestSeq = ++requestSeqCounter;
  const controller = new AbortController();

  if (!silent) {
    setStoreState((prev) => ({
      ...prev,
      refreshingProviders: { ...prev.refreshingProviders, [provider]: true },
    }));
  }

  const isStaleRequest = () =>
    requestNodeEpoch !== nodeEpoch
    || requestExplicitFullSeq !== latestExplicitFullSeq
    || providerInFlight.get(provider)?.seq !== requestSeq;

  const clearProviderRefreshing = (prev: QuotaStoreState): QuotaStoreState['refreshingProviders'] => {
    if (!prev.refreshingProviders[provider]) return prev.refreshingProviders;
    const next = { ...prev.refreshingProviders };
    delete next[provider];
    return next;
  };

  const run = async (): Promise<ProviderQuotaSnapshot | null> => {
    try {
      const response = await api.quota.get(
        {
          nodeId,
          scope: 'local',
          refresh: silent ? undefined : true,
          provider,
        },
        { signal: controller.signal },
      );
      const payload = await readApiJson<QuotaResponse>(response);
      if (!isQuotaResponsePayload(payload) || (payload.nodeId !== undefined && payload.nodeId !== nodeId)) {
        throw new Error('额度响应格式异常');
      }
      if (isStaleRequest()) {
        return null;
      }
      const nextItem = payload.items.find((item) => item.nodeId === nodeId && item.provider === provider);
      if (!nextItem) {
        throw new Error('缺少目标引擎额度数据');
      }
      const current = storeState.data?.items.find((prev) => prev.provider === provider)?.accountPool;
      if (current && nextItem.accountPool && nextItem.accountPool.revision < current.revision) {
        if (afterMutation) {
          throw new Error();
        }
        setStoreState((prev) => ({
          ...prev,
          refreshingProviders: clearProviderRefreshing(prev),
        }));
        return null;
      }
      providerLastSuccessSeq.set(provider, requestSeq);
      setStoreState((prev) => {
        const nextRefreshing = clearProviderRefreshing(prev);
        const prevItems = prev.data?.items ?? [];
        const hasExisting = prevItems.some((item) => item.provider === provider);
        const mergedItems = hasExisting
          ? prevItems.map((item) => {
              if (item.provider !== provider) return item;
              if (item.accountPool && nextItem.accountPool && nextItem.accountPool.revision < item.accountPool.revision) {
                return item;
              }
              return nextItem;
            })
          : [...prevItems, nextItem];
        const nextData: QuotaResponse = prev.data
          ? {
              ...prev.data,
              items: mergedItems,
              lowestRemainingPercent: computeLowestRemainingPercent(mergedItems),
              queriedAt: payload.queriedAt || prev.data.queriedAt,
            }
          : {
              ...payload,
              items: mergedItems,
              lowestRemainingPercent: computeLowestRemainingPercent(mergedItems),
            };
        return {
          ...prev,
          data: nextData,
          refreshingProviders: nextRefreshing,
          error: null,
          lastFetchedAtMs: Date.now(),
        };
      });
      return nextItem;
    } catch {
      if (isStaleRequest()) {
        return null;
      }
      if (!silent) {
        setStoreState((prev) => ({
          ...prev,
          refreshingProviders: clearProviderRefreshing(prev),
          error: '额度查询失败，请检查机器连接后重试',
        }));
      }
      return null;
    }
  };

  const entry: {
    promise: Promise<ProviderQuotaSnapshot | null>;
    controller: AbortController;
    seq: number;
    nodeEpoch: number;
    silent: boolean;
  } = {
    promise: Promise.resolve(null),
    controller,
    seq: requestSeq,
    nodeEpoch: requestNodeEpoch,
    silent,
  };
  providerInFlight.set(provider, entry);

  const promise = run().finally(() => {
    if (providerInFlight.get(provider)?.seq === requestSeq) {
      providerInFlight.delete(provider);
    }
  });
  entry.promise = promise;
  return promise;
}

/** Resets the module-level quota cache (for deterministic unit tests). */
export function resetQuotaStoreForTests() {
  selectNode('');
  pollSubscribers.clear();
  if (typeof window !== 'undefined' && sharedPollTimerId !== null) {
    window.clearInterval(sharedPollTimerId);
  }
  sharedPollTimerId = null;
  sharedPollIntervalMs = null;
  storeState = INITIAL_STATE;
  emitChange();
}

export type UseQuotaSnapshotOptions = {
  /** Automatically fetch when mounted if no snapshot is loaded yet (default: true). */
  autoFetch?: boolean;
  /** Keep failures/loading quiet (used by Activity Rail background badge polling). */
  silent?: boolean;
  /** Periodic refresh interval in ms; pass 0 to disable polling. */
  pollIntervalMs?: number;
};

/** Shared reactive hook for Coding Agent quota data used by both Activity Rail and SidebarQuotaPanel. */
export function useQuotaSnapshot({
  autoFetch = true,
  silent = false,
  pollIntervalMs = DEFAULT_QUOTA_POLL_INTERVAL_MS,
}: UseQuotaSnapshotOptions = {}) {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const { nodes, selfPeerId, activeNodeId } = useNodes();
  const selected = normalizePeerId(activeNodeId, selfPeerId);
  const nodeId = selfPeerId && isNodeOnline(nodes.find((node) => node.id === selected)) ? selected : '';

  useLayoutEffect(() => {
    subscribers += 1;
    if (owner !== nodeId) {
      selectNode(nodeId);
    }
    return () => {
      subscribers -= 1;
      if (!subscribers) {
        suspendActiveRequests();
      }
    };
  }, [nodeId]);

  useEffect(() => {
    if (!nodeId || !autoFetch || inFlightRequest) return;
    if (!storeState.data) {
      void fetchQuotaSnapshot({ silent, fast: true });
      return;
    }
    const isExpired = storeState.lastFetchedAtMs === null
      || Date.now() - storeState.lastFetchedAtMs >= QUOTA_REMOUNT_STALE_MS;
    if (storeState.data.stale || storeState.error || isExpired) {
      void fetchQuotaSnapshot({ silent: true });
    }
  }, [autoFetch, nodeId, silent]);

  useEffect(() => {
    if (!nodeId || !pollIntervalMs || pollIntervalMs <= 0 || typeof window === 'undefined') {
      return undefined;
    }
    const token = Symbol('quota-poll');
    pollSubscribers.set(token, pollIntervalMs);
    syncSharedPollTimer();
    return () => {
      pollSubscribers.delete(token);
      syncSharedPollTimer();
    };
  }, [nodeId, pollIntervalMs]);

  const refresh = useCallback(() => {
    if (!nodeId || nodeId !== owner) return Promise.resolve(null);
    return fetchQuotaSnapshot({ refresh: true });
  }, [nodeId]);

  const refreshProvider = useCallback((
    provider: QuotaProviderId,
    options?: { silent?: boolean },
  ) => {
    if (!nodeId || nodeId !== owner) return Promise.resolve(null);
    return fetchProviderQuota(provider, options);
  }, [nodeId]);

  const commitProviderSnapshot = useCallback((snapshot: ProviderQuotaSnapshot): boolean => {
    if (!nodeId || nodeId !== owner || snapshot.nodeId !== nodeId || !storeState.data) {
      return false;
    }
    if (inFlightRequest?.isRefresh) {
      storeEpoch += 1;
      pending?.abort();
      pending = null;
      inFlightRequest = null;
    }
    const existingProviderReq = providerInFlight.get(snapshot.provider);
    if (existingProviderReq && existingProviderReq.nodeEpoch === nodeEpoch) {
      existingProviderReq.controller.abort();
      providerInFlight.delete(snapshot.provider);
    }
    providerLastSuccessSeq.set(snapshot.provider, ++requestSeqCounter);
    setStoreState((prev) => {
      if (!prev.data) return prev;
      const exists = prev.data.items.some((item) => item.provider === snapshot.provider);
      const items = exists
        ? prev.data.items.map((item) => (
            item.provider === snapshot.provider
            && (item.accountPool?.revision ?? 0) <= (snapshot.accountPool?.revision ?? 0)
              ? snapshot
              : item
          ))
        : [...prev.data.items, snapshot];
      let nextRefreshingProviders = prev.refreshingProviders;
      if (prev.refreshingProviders[snapshot.provider]) {
        nextRefreshingProviders = { ...prev.refreshingProviders };
        delete nextRefreshingProviders[snapshot.provider];
      }
      return {
        ...prev,
        data: {
          ...prev.data,
          items,
          lowestRemainingPercent: computeLowestRemainingPercent(items),
          queriedAt: snapshot.fetchedAt || prev.data.queriedAt,
        },
        isRefreshing: inFlightRequest?.isRefresh ? prev.isRefreshing : false,
        refreshingProviders: nextRefreshingProviders,
        error: null,
        lastFetchedAtMs: Date.now(),
      };
    });
    return true;
  }, [nodeId]);

  const commitProviderAutoSwitch = useCallback((
    provider: QuotaProviderId,
    autoSwitchOnLimit: boolean,
    revision?: number,
  ): boolean => {
    if (!nodeId || nodeId !== owner || !storeState.data) {
      return false;
    }
    const existingItem = storeState.data.items.find(
      (item) => item.provider === provider && item.nodeId === nodeId,
    );
    if (!existingItem) {
      return false;
    }
    if (inFlightRequest?.isRefresh) {
      storeEpoch += 1;
      pending?.abort();
      pending = null;
      inFlightRequest = null;
    }
    const existingProviderReq = providerInFlight.get(provider);
    if (existingProviderReq && existingProviderReq.nodeEpoch === nodeEpoch) {
      existingProviderReq.controller.abort();
      providerInFlight.delete(provider);
    }
    let matched = false;
    providerLastSuccessSeq.set(provider, ++requestSeqCounter);
    setStoreState((prev) => {
      if (!prev.data) return prev;
      const items = prev.data.items.map((item) => {
        if (item.provider !== provider || item.nodeId !== nodeId) return item;
        matched = true;
        const nextPool = item.accountPool
          ? {
              ...item.accountPool,
              autoSwitchOnLimit,
              ...(typeof revision === 'number' && Number.isInteger(revision) && revision >= item.accountPool.revision
                ? { revision }
                : {}),
            }
          : item.accountPool;
        return {
          ...item,
          autoSwitchOnLimit,
          accountPool: nextPool,
        } as ProviderQuotaSnapshot;
      });
      if (!matched) return prev;
      let nextRefreshingProviders = prev.refreshingProviders;
      if (prev.refreshingProviders[provider]) {
        nextRefreshingProviders = { ...prev.refreshingProviders };
        delete nextRefreshingProviders[provider];
      }
      return {
        ...prev,
        data: {
          ...prev.data,
          items,
        },
        isRefreshing: inFlightRequest?.isRefresh ? prev.isRefreshing : false,
        refreshingProviders: nextRefreshingProviders,
      };
    });
    return matched;
  }, [nodeId]);

  const reloadAfterChange = useCallback((snapshot?: ProviderQuotaSnapshot) => {
    if (!nodeId || nodeId !== owner) return Promise.resolve(null);
    // Commit only the changed provider and refresh only that provider; cancel any pre-switch manual full refresh.
    if (snapshot && snapshot.nodeId === nodeId) {
      if (inFlightRequest?.isRefresh) {
        storeEpoch += 1;
        pending?.abort();
        pending = null;
        inFlightRequest = null;
        setStoreState((prev) => (prev.isRefreshing ? { ...prev, isRefreshing: false } : prev));
      }
      providerLastSuccessSeq.set(snapshot.provider, ++requestSeqCounter);
      setStoreState((prev) => {
        if (!prev.data) return prev;
        const exists = prev.data.items.some((item) => item.provider === snapshot.provider);
        const items = exists
          ? prev.data.items.map((item) => item.provider === snapshot.provider
            && (item.accountPool?.revision ?? 0) <= (snapshot.accountPool?.revision ?? 0) ? snapshot : item)
          : [...prev.data.items, snapshot];
        return { ...prev, data: { ...prev.data, items, lowestRemainingPercent: computeLowestRemainingPercent(items) } };
      });
      return fetchProviderQuota(snapshot.provider, { force: true, afterMutation: true });
    }
    return fetchQuotaSnapshot({ refresh: true, afterMutation: true });
  }, [nodeId]);

  const current = nodeId && owner === nodeId ? state : INITIAL_STATE;
  return {
    ...current,
    lowestRemainingPercent: current.data?.lowestRemainingPercent ?? null,
    refresh,
    refreshProvider,
    commitProviderSnapshot,
    commitProviderAutoSwitch,
    reloadAfterChange,
  };
}

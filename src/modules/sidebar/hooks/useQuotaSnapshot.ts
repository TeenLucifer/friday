import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { isNodeOnline, useNodes } from '@/modules/nodes';
import { api, readApiJson } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type { ProviderQuotaSnapshot, QuotaResponse } from '@/shared/types';

export const DEFAULT_QUOTA_POLL_INTERVAL_MS = 180_000;

export type QuotaStoreState = {
  data: QuotaResponse | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  lastFetchedAtMs: number | null;
};

const INITIAL_STATE: QuotaStoreState = {
  data: null,
  isLoading: false,
  isRefreshing: false,
  error: null,
  lastFetchedAtMs: null,
};

let storeState: QuotaStoreState = INITIAL_STATE;
const listeners = new Set<() => void>();
let inFlightRequest: { promise: Promise<QuotaResponse | null>; isRefresh: boolean; epoch: number } | null = null;
let storeEpoch = 0;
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

/** Fetches `GET /api/quota?scope=all` and updates the shared quota store. */
export async function fetchQuotaSnapshot(options?: {
  refresh?: boolean;
  silent?: boolean;
}): Promise<QuotaResponse | null> {
  const refresh = Boolean(options?.refresh);
  const silent = Boolean(options?.silent);

  if (inFlightRequest && (!refresh || inFlightRequest.isRefresh)) {
    return inFlightRequest.promise;
  }

  storeEpoch += 1;
  const requestEpoch = storeEpoch;

  if (!silent) {
    setStoreState((prev) => ({
      ...prev,
      isLoading: !refresh && prev.data === null,
      isRefreshing: refresh || prev.data !== null,
      error: refresh ? null : prev.error,
    }));
  }

  const run = async (): Promise<QuotaResponse | null> => {
    try {
      if (typeof api.quota?.get !== 'function') {
        if (requestEpoch === storeEpoch && !silent) {
          setStoreState((prev) => ({ ...prev, isLoading: false, isRefreshing: false }));
        }
        return null;
      }
      const response = await api.quota.get({
        scope: 'all',
        refresh: refresh ? true : undefined,
      });
      const payload = await readApiJson<QuotaResponse>(response);
      if (!isQuotaResponsePayload(payload)) {
        throw new Error('额度响应格式异常');
      }
      if (requestEpoch !== storeEpoch) {
        return null;
      }
      setStoreState(() => ({
        data: payload,
        isLoading: false,
        isRefreshing: false,
        error: null,
        lastFetchedAtMs: Date.now(),
      }));
      return payload;
    } catch (err) {
      if (requestEpoch !== storeEpoch) {
        return null;
      }
      if (!silent) {
        const message = err instanceof Error && err.message.trim()
          ? err.message
          : '额度查询失败';
        setStoreState((prev) => ({
          ...prev,
          isLoading: false,
          isRefreshing: false,
          error: message,
        }));
      }
      return null;
    } finally {
      if (inFlightRequest?.epoch === requestEpoch) {
        inFlightRequest = null;
      }
    }
  };

  let settled = false;
  const promise = run().finally(() => {
    settled = true;
    if (inFlightRequest?.epoch === requestEpoch) {
      inFlightRequest = null;
    }
  });
  if (!settled) {
    inFlightRequest = { promise, isRefresh: refresh, epoch: requestEpoch };
  }
  return promise;
}

/** Resets the module-level quota cache (for deterministic unit tests). */
export function resetQuotaStoreForTests() {
  storeEpoch += 1;
  inFlightRequest = null;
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
  const nodesCtx = useNodes();
  const isNodesLoading = Boolean(nodesCtx?.isLoading);

  const selfPeerId = nodesCtx?.selfPeerId ?? '';
  const ctxNodes = nodesCtx?.nodes;
  const ctxOnlineNodes = nodesCtx?.onlineNodes;

  const { onlineNodeIdSet, onlineNodeKey, hasNodeDirectory } = useMemo(() => {
    const rawNodes = Array.isArray(ctxNodes) ? ctxNodes : [];
    const onlineList = Array.isArray(ctxOnlineNodes)
      ? ctxOnlineNodes
      : rawNodes.filter((node) => isNodeOnline(node));
    const idSet = new Set<string>();
    if (selfPeerId) idSet.add(selfPeerId);
    for (const node of onlineList) {
      if (isNodeOnline(node)) {
        const nid = normalizePeerId(node.id, selfPeerId);
        if (nid) idSet.add(nid);
      }
    }
    return {
      onlineNodeIdSet: idSet,
      onlineNodeKey: Array.from(idSet).sort().join(','),
      hasNodeDirectory: rawNodes.length > 0 || onlineList.length > 0,
    };
  }, [ctxNodes, ctxOnlineNodes, selfPeerId]);

  useEffect(() => {
    if (!autoFetch) return;
    if (storeState.data === null && !inFlightRequest) {
      void fetchQuotaSnapshot({ silent });
    }
  }, [autoFetch, silent]);

  const prevOnlineNodeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (isNodesLoading) return;
    if (prevOnlineNodeKeyRef.current === null) {
      prevOnlineNodeKeyRef.current = onlineNodeKey;
      return;
    }
    if (prevOnlineNodeKeyRef.current === onlineNodeKey) return;
    prevOnlineNodeKeyRef.current = onlineNodeKey;
    void fetchQuotaSnapshot({ refresh: true, silent: true });
  }, [isNodesLoading, onlineNodeKey]);

  useEffect(() => {
    if (!pollIntervalMs || pollIntervalMs <= 0 || typeof window === 'undefined') {
      return undefined;
    }
    const token = Symbol('quota-poll');
    pollSubscribers.set(token, pollIntervalMs);
    syncSharedPollTimer();
    return () => {
      pollSubscribers.delete(token);
      syncSharedPollTimer();
    };
  }, [pollIntervalMs]);

  const refresh = useCallback(() => {
    return fetchQuotaSnapshot({ refresh: true, silent: false });
  }, []);

  const filteredData = useMemo<QuotaResponse | null>(() => {
    if (!state.data) return null;
    if (!hasNodeDirectory) return state.data;
    const filteredItems = state.data.items.filter((item) => {
      const nid = normalizePeerId(item.nodeId, selfPeerId);
      if (isLocalNode(nid, selfPeerId)) return true;
      return onlineNodeIdSet.has(nid);
    });
    if (filteredItems.length === state.data.items.length) {
      return state.data;
    }
    return {
      ...state.data,
      items: filteredItems,
      lowestRemainingPercent: computeLowestRemainingPercent(filteredItems),
    };
  }, [hasNodeDirectory, onlineNodeIdSet, selfPeerId, state.data]);

  return {
    ...state,
    data: filteredData,
    lowestRemainingPercent: filteredData?.lowestRemainingPercent ?? null,
    refresh,
  };
}

import { useCallback, useSyncExternalStore } from 'react';

import { compareHlc } from '@shared/sync-contract';
import type { GroupChannelSummary } from '@/shared/types';

export const HIDDEN_CHANNELS_STORAGE_KEY = 'friday.v3.groupChat.hiddenChannels';

export type HiddenChannelEntry = {
  hiddenAt: number;
  lastMessageSortKey: string | null;
};

export type HiddenChannelsMap = Readonly<Record<string, HiddenChannelEntry>>;

const EMPTY_HIDDEN_MAP: HiddenChannelsMap = Object.freeze({});
const listeners = new Set<() => void>();

let cachedRaw: string | null | undefined = undefined;
let cachedMap: HiddenChannelsMap = EMPTY_HIDDEN_MAP;
let storageListenerAttached = false;

function normalizeSortKey(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readRawFromStorage(): string | null {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
      return null;
    }
    return window.localStorage.getItem(HIDDEN_CHANNELS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function parseHiddenMap(raw: string | null): HiddenChannelsMap {
  if (!raw) return EMPTY_HIDDEN_MAP;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return EMPTY_HIDDEN_MAP;
    }
    const clean: Record<string, HiddenChannelEntry> = {};
    let count = 0;
    for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
      const key = rawKey.trim();
      if (!key || key === 'group') continue;
      if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
      const entryObj = rawVal as { hiddenAt?: unknown; lastMessageSortKey?: unknown };
      const hiddenAt =
        typeof entryObj.hiddenAt === 'number' && Number.isFinite(entryObj.hiddenAt)
          ? entryObj.hiddenAt
          : 0;
      const lastMessageSortKey = normalizeSortKey(
        typeof entryObj.lastMessageSortKey === 'string' ? entryObj.lastMessageSortKey : null,
      );
      clean[key] = Object.freeze({ hiddenAt, lastMessageSortKey });
      count += 1;
    }
    return count > 0 ? Object.freeze(clean) : EMPTY_HIDDEN_MAP;
  } catch {
    return EMPTY_HIDDEN_MAP;
  }
}

function getHiddenChannelsSnapshot(): HiddenChannelsMap {
  const raw = readRawFromStorage();
  if (raw === cachedRaw) {
    return cachedMap;
  }
  cachedRaw = raw;
  cachedMap = parseHiddenMap(raw);
  return cachedMap;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === HIDDEN_CHANNELS_STORAGE_KEY) {
      cachedRaw = undefined;
      notifyListeners();
    }
  });
}

function subscribe(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function writeHiddenMap(nextMap: Record<string, HiddenChannelEntry>): void {
  const keys = Object.keys(nextMap);
  const frozen: HiddenChannelsMap = keys.length > 0 ? Object.freeze({ ...nextMap }) : EMPTY_HIDDEN_MAP;
  const serialized = keys.length > 0 ? JSON.stringify(frozen) : null;
  cachedRaw = serialized;
  cachedMap = frozen;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      if (serialized === null && typeof window.localStorage.removeItem === 'function') {
        window.localStorage.removeItem(HIDDEN_CHANNELS_STORAGE_KEY);
      } else if (serialized !== null) {
        window.localStorage.setItem(HIDDEN_CHANNELS_STORAGE_KEY, serialized);
      }
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
  notifyListeners();
}

/** Hides a non-main-group channel from the sidebar list while preserving its message history. */
export function hideChannel(channelId: string, lastMessageSortKey?: string | null): boolean {
  const trimmed = channelId.trim();
  if (!trimmed || trimmed === 'group') return false;
  const current = getHiddenChannelsSnapshot();
  const next: Record<string, HiddenChannelEntry> = {
    ...current,
    [trimmed]: Object.freeze({
      hiddenAt: Date.now(),
      lastMessageSortKey: normalizeSortKey(lastMessageSortKey),
    }),
  };
  writeHiddenMap(next);
  return true;
}

/** Restores a previously hidden channel back into the visible sidebar list. */
export function unhideChannel(channelId: string): boolean {
  const trimmed = channelId.trim();
  if (!trimmed || trimmed === 'group') return false;
  const current = getHiddenChannelsSnapshot();
  if (!Object.prototype.hasOwnProperty.call(current, trimmed)) return false;
  const next: Record<string, HiddenChannelEntry> = { ...current };
  delete next[trimmed];
  writeHiddenMap(next);
  return true;
}

/** Batch-restores multiple hidden channels in a single storage write. */
export function unhideChannels(channelIds: readonly string[]): boolean {
  if (channelIds.length === 0) return false;
  const current = getHiddenChannelsSnapshot();
  let changed = false;
  const next: Record<string, HiddenChannelEntry> = { ...current };
  for (const rawId of channelIds) {
    const trimmed = rawId.trim();
    if (trimmed && Object.prototype.hasOwnProperty.call(next, trimmed)) {
      delete next[trimmed];
      changed = true;
    }
  }
  if (!changed) return false;
  writeHiddenMap(next);
  return true;
}

/**
 * Returns true when a channel is currently hidden:
 * - Prefers server-persisted v3 `channel.hidden` boolean when present;
 * - Falls back to local `hiddenMap` (resurfacing when a newer `lastMessageSortKey` arrives).
 */
export function isChannelHidden(
  channel: Pick<GroupChannelSummary, 'id' | 'lastMessageSortKey' | 'hidden'>,
  hiddenMap: HiddenChannelsMap,
): boolean {
  if (!channel.id || channel.id === 'group') return false;
  if (typeof channel.hidden === 'boolean') {
    return channel.hidden;
  }
  const entry = hiddenMap[channel.id];
  if (!entry) return false;
  const currentSortKey = normalizeSortKey(channel.lastMessageSortKey);
  if (currentSortKey && (!entry.lastMessageSortKey || compareHlc(currentSortKey, entry.lastMessageSortKey) > 0)) {
    return false;
  }
  return true;
}

/** React hook keeping hidden-channel state synchronized across sidebar, mobile drawer, and context. */
export function useHiddenChannels() {
  const hiddenMap = useSyncExternalStore(
    subscribe,
    getHiddenChannelsSnapshot,
    () => EMPTY_HIDDEN_MAP,
  );
  const hide = useCallback(
    (channelId: string, lastMessageSortKey?: string | null) => hideChannel(channelId, lastMessageSortKey),
    [],
  );
  const unhide = useCallback((channelId: string) => unhideChannel(channelId), []);
  const unhideMany = useCallback((channelIds: readonly string[]) => unhideChannels(channelIds), []);

  return {
    hiddenMap,
    hideChannel: hide,
    unhideChannel: unhide,
    unhideChannels: unhideMany,
    isChannelHidden,
  };
}

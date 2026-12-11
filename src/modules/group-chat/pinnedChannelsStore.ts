import { useCallback, useMemo, useSyncExternalStore } from 'react';

export const PINNED_CHANNELS_STORAGE_KEY = 'friday.v3.groupChat.pinnedChannels';

const EMPTY_PINNED_IDS: readonly string[] = Object.freeze([]);
const listeners = new Set<() => void>();

let cachedRaw: string | null | undefined = undefined;
let cachedIds: readonly string[] = EMPTY_PINNED_IDS;
let storageListenerAttached = false;

function readRawFromStorage(): string | null {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
      return null;
    }
    return window.localStorage.getItem(PINNED_CHANNELS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function parsePinnedIds(raw: string | null): readonly string[] {
  if (!raw) return EMPTY_PINNED_IDS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_PINNED_IDS;
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || trimmed === 'group' || seen.has(trimmed)) continue;
      seen.add(trimmed);
      clean.push(trimmed);
    }
    return clean.length > 0 ? Object.freeze(clean) : EMPTY_PINNED_IDS;
  } catch {
    return EMPTY_PINNED_IDS;
  }
}

function getPinnedChannelIdsSnapshot(): readonly string[] {
  const raw = readRawFromStorage();
  if (raw === cachedRaw) {
    return cachedIds;
  }
  cachedRaw = raw;
  cachedIds = parsePinnedIds(raw);
  return cachedIds;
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
    if (event.key === null || event.key === PINNED_CHANNELS_STORAGE_KEY) {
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

function writePinnedIds(nextIds: readonly string[]): void {
  const serialized = JSON.stringify(nextIds);
  cachedRaw = serialized;
  cachedIds = nextIds.length > 0 ? Object.freeze([...nextIds]) : EMPTY_PINNED_IDS;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      if (nextIds.length === 0 && typeof window.localStorage.removeItem === 'function') {
        window.localStorage.removeItem(PINNED_CHANNELS_STORAGE_KEY);
        cachedRaw = null;
      } else {
        window.localStorage.setItem(PINNED_CHANNELS_STORAGE_KEY, serialized);
      }
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
  notifyListeners();
}

/** Toggles pin state for a DM channel ID and persists across reloads in localStorage. */
export function togglePinnedDmChannel(channelId: string): boolean {
  const trimmed = channelId.trim();
  if (!trimmed || trimmed === 'group') return false;
  const current = getPinnedChannelIdsSnapshot();
  const alreadyPinned = current.includes(trimmed);
  const next = alreadyPinned
    ? current.filter((id) => id !== trimmed)
    : [trimmed, ...current];
  writePinnedIds(next);
  return !alreadyPinned;
}

/** Unpins a DM/project channel ID if currently pinned. */
export function unpinDmChannel(channelId: string): boolean {
  const trimmed = channelId.trim();
  if (!trimmed || trimmed === 'group') return false;
  const current = getPinnedChannelIdsSnapshot();
  if (!current.includes(trimmed)) return false;
  writePinnedIds(current.filter((id) => id !== trimmed));
  return true;
}

/** React hook keeping DM pin state synchronized across sidebar, mobile drawer, and chat header. */
export function usePinnedDmChannels() {
  const pinnedIds = useSyncExternalStore(
    subscribe,
    getPinnedChannelIdsSnapshot,
    () => EMPTY_PINNED_IDS,
  );
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const isPinned = useCallback((channelId: string) => pinnedSet.has(channelId), [pinnedSet]);
  const togglePin = useCallback((channelId: string) => togglePinnedDmChannel(channelId), []);
  const unpin = useCallback((channelId: string) => unpinDmChannel(channelId), []);

  return {
    pinnedIds,
    pinnedSet,
    isPinned,
    togglePin,
    unpin,
  };
}

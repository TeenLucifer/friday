import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { createPersistedLocalStorageStore } from '@/modules/group-chat/persistedChannelStore';

export const PINNED_CHANNELS_STORAGE_KEY = 'friday.v3.groupChat.pinnedChannels';

const EMPTY_PINNED_IDS: readonly string[] = Object.freeze([]);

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
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      clean.push(trimmed);
    }
    return clean.length > 0 ? Object.freeze(clean) : EMPTY_PINNED_IDS;
  } catch {
    return EMPTY_PINNED_IDS;
  }
}

const pinnedChannelsStore = createPersistedLocalStorageStore<readonly string[]>({
  storageKey: PINNED_CHANNELS_STORAGE_KEY,
  emptySnapshot: EMPTY_PINNED_IDS,
  parse: parsePinnedIds,
  serialize: (ids) => (ids.length > 0 ? JSON.stringify(ids) : null),
});

function writePinnedIds(nextIds: readonly string[]): void {
  pinnedChannelsStore.write(nextIds.length > 0 ? Object.freeze([...nextIds]) : EMPTY_PINNED_IDS);
}

/** Toggles pin state for a DM channel ID and persists across reloads in localStorage. */
export function togglePinnedDmChannel(channelId: string): boolean {
  const trimmed = channelId.trim();
  if (!trimmed) return false;
  const current = pinnedChannelsStore.getSnapshot();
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
  if (!trimmed) return false;
  const current = pinnedChannelsStore.getSnapshot();
  if (!current.includes(trimmed)) return false;
  writePinnedIds(current.filter((id) => id !== trimmed));
  return true;
}

/** React hook keeping DM pin state synchronized across sidebar, mobile drawer, and chat header. */
export function usePinnedDmChannels() {
  const pinnedIds = useSyncExternalStore(
    pinnedChannelsStore.subscribe,
    pinnedChannelsStore.getSnapshot,
    pinnedChannelsStore.getServerSnapshot,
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

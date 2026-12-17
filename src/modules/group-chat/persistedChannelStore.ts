export type PersistedLocalStorageStoreOptions<TSnapshot> = {
  storageKey: string;
  emptySnapshot: TSnapshot;
  parse: (raw: string | null) => TSnapshot;
  /** Returns the JSON string to persist, or `null` to remove the key from `localStorage`. */
  serialize: (snapshot: TSnapshot) => string | null;
};

export type PersistedLocalStorageStore<TSnapshot> = {
  getSnapshot: () => TSnapshot;
  getServerSnapshot: () => TSnapshot;
  subscribe: (listener: () => void) => () => void;
  write: (nextSnapshot: TSnapshot) => void;
};

/**
 * Creates a cached `localStorage`-backed external store compatible with `useSyncExternalStore`,
 * automatically synchronizing cross-tab `storage` events and cleaning up empty keys.
 */
export function createPersistedLocalStorageStore<TSnapshot>(
  options: PersistedLocalStorageStoreOptions<TSnapshot>,
): PersistedLocalStorageStore<TSnapshot> {
  const { storageKey, emptySnapshot, parse, serialize } = options;
  const listeners = new Set<() => void>();

  let cachedRaw: string | null | undefined = undefined;
  let cachedSnapshot: TSnapshot = emptySnapshot;
  let storageListenerAttached = false;

  const readRawFromStorage = (): string | null => {
    try {
      if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
        return null;
      }
      return window.localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  };

  const notifyListeners = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const ensureStorageListener = (): void => {
    if (storageListenerAttached || typeof window === 'undefined') return;
    storageListenerAttached = true;
    window.addEventListener('storage', (event) => {
      if (event.key === null || event.key === storageKey) {
        cachedRaw = undefined;
        notifyListeners();
      }
    });
  };

  const getSnapshot = (): TSnapshot => {
    const raw = readRawFromStorage();
    if (raw === cachedRaw) {
      return cachedSnapshot;
    }
    cachedRaw = raw;
    cachedSnapshot = parse(raw);
    return cachedSnapshot;
  };

  const subscribe = (listener: () => void): (() => void) => {
    ensureStorageListener();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const write = (nextSnapshot: TSnapshot): void => {
    const serialized = serialize(nextSnapshot);
    cachedRaw = serialized;
    cachedSnapshot = nextSnapshot;
    try {
      if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
        if (serialized === null && typeof window.localStorage.removeItem === 'function') {
          window.localStorage.removeItem(storageKey);
        } else if (serialized !== null) {
          window.localStorage.setItem(storageKey, serialized);
        }
      }
    } catch {
      // Ignore storage quota or sandbox restrictions.
    }
    notifyListeners();
  };

  return {
    getSnapshot,
    getServerSnapshot: () => emptySnapshot,
    subscribe,
    write,
  };
}

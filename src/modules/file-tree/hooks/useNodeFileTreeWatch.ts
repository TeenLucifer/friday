import { useEffect, useRef } from 'react';

import { getStoredAuthToken } from '@/shared/authToken';
import { IS_PLATFORM } from '@/shared/utils';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';

const NO_PATHS: string[] = [];
const NO_FILES: string[] = [];

type WatchSubscriber = {
  nodeKey: string;
  nodeId: string | undefined;
  selfPeerId: string | null | undefined;
  paths: string[];
  files: string[];
  onChange: (paths: string[]) => void;
};

type NodeSocketPoolEntry = {
  nodeId: string | undefined;
  selfPeerId: string | null | undefined;
  subscribers: Set<WatchSubscriber>;
  socket: WebSocket | null;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  lastSentPayload: string | null;
};

const poolsByNode = new Map<string, NodeSocketPoolEntry>();

/**
 * Builds the authenticated WebSocket URL for `/file-tree` (local) or `/ws/nodes/:peerId/file-tree` (remote).
 */
export function buildNodeFileTreeWatchWebSocketUrl(
  nodeId?: string | null,
  options?: {
    selfPeerId?: string | null;
    location?: Pick<Location, 'protocol' | 'host'>;
    token?: string | null;
    isPlatform?: boolean;
  },
): string | null {
  if (typeof window === 'undefined' && !options?.location) {
    return null;
  }
  const loc = options?.location ?? window.location;
  const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const pathname = isLocalNode(nodeId, options?.selfPeerId)
    ? '/file-tree'
    : `/ws/nodes/${encodeURIComponent(normalizePeerId(nodeId, options?.selfPeerId))}/file-tree`;

  const isPlatformMode = options?.isPlatform ?? IS_PLATFORM;
  if (isPlatformMode) {
    return `${protocol}//${loc.host}${pathname}`;
  }
  const token = options?.token !== undefined ? options.token : getStoredAuthToken();
  if (!token) {
    return null;
  }
  return `${protocol}//${loc.host}${pathname}?token=${encodeURIComponent(token)}`;
}

function resolvePoolKey(nodeId?: string | null, selfPeerId?: string | null): string {
  if (isLocalNode(nodeId, selfPeerId)) return '__local__';
  return `remote:${normalizePeerId(nodeId, selfPeerId)}`;
}

function buildMergedWatchPayload(entry: NodeSocketPoolEntry): string {
  const mergedPaths: string[] = [];
  const seenPaths = new Set<string>();
  const mergedFiles: string[] = [];
  const seenFiles = new Set<string>();

  for (const sub of entry.subscribers) {
    for (const p of sub.paths) {
      if (p && !seenPaths.has(p)) {
        seenPaths.add(p);
        mergedPaths.push(p);
      }
    }
    for (const f of sub.files) {
      if (f && !seenFiles.has(f)) {
        seenFiles.add(f);
        mergedFiles.push(f);
      }
    }
  }

  return JSON.stringify({
    type: 'watch',
    paths: mergedPaths,
    ...(mergedFiles.length > 0 ? { files: mergedFiles } : {}),
  });
}

function sendMergedWatch(entry: NodeSocketPoolEntry, force = false): void {
  if (!entry.socket || entry.socket.readyState !== WebSocket.OPEN) return;
  const payload = buildMergedWatchPayload(entry);
  if (!force && payload === entry.lastSentPayload) return;
  entry.lastSentPayload = payload;
  entry.socket.send(payload);
}

/**
 * Strips macOS top-level symlink aliases (`/private/tmp`, `/private/var`, `/private/etc`)
 * while preserving original casing for display / relative path derivation.
 */
export function stripMacPrivateAlias(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  const lower = normalized.toLowerCase();
  if (
    lower === '/private/tmp'
    || lower.startsWith('/private/tmp/')
    || lower === '/private/var'
    || lower.startsWith('/private/var/')
    || lower === '/private/etc'
    || lower.startsWith('/private/etc/')
  ) {
    return normalized.slice('/private'.length);
  }
  return normalized;
}

/**
 * Preserve distinct POSIX filenames, fold Windows drive/UNC casing and match macOS `/private/(tmp|var|etc)`
 * realpaths and their logical aliases (`/tmp`, `/var`, `/etc`) as identical.
 */
export function canonicalFilePathKey(raw: string): string {
  if (raw === '/') return raw;
  const path = stripMacPrivateAlias(raw);
  return /^[a-z]:|^\/\//i.test(path) ? path.toLowerCase() : path;
}

/**
 * Maps an incoming macOS `/private/(tmp|var|etc)/...` realpath back to its logical alias
 * (`/tmp/...`, `/var/...`, `/etc/...`) when the reference path does not explicitly use `/private/`.
 */
export function preserveLogicalPathAlias(
  incomingPath: string,
  referencePath?: string | null,
): string {
  if (!incomingPath) return incomingPath;
  const refLower = (referencePath || '').replace(/\\/g, '/').toLowerCase();
  if (
    refLower === '/private/tmp'
    || refLower.startsWith('/private/tmp/')
    || refLower === '/private/var'
    || refLower.startsWith('/private/var/')
    || refLower === '/private/etc'
    || refLower.startsWith('/private/etc/')
  ) {
    return incomingPath;
  }
  const lower = incomingPath.toLowerCase();
  if (
    lower === '/private/tmp'
    || lower.startsWith('/private/tmp/')
    || lower === '/private/var'
    || lower.startsWith('/private/var/')
    || lower === '/private/etc'
    || lower.startsWith('/private/etc/')
  ) {
    return incomingPath.slice('/private'.length);
  }
  return incomingPath;
}

function filterPathsForSubscriber(
  changedPaths: string[],
  sub: WatchSubscriber,
  totalSubscribers: number,
): string[] {
  const normalizedDirs = sub.paths.map(canonicalFilePathKey).filter(Boolean);
  const normalizedFiles = sub.files.map(canonicalFilePathKey).filter(Boolean);
  if (normalizedDirs.length === 0 && normalizedFiles.length === 0) return [];
  // When only a single subscriber owns this node's watch socket, every server-emitted
  // change originates from its own subscription (also covers arbitrary user symlinks).
  if (totalSubscribers <= 1) return changedPaths;

  return changedPaths.filter((raw) => {
    const key = canonicalFilePathKey(raw);
    if (!key) return false;
    for (const fileKey of normalizedFiles) {
      if (key === fileKey) return true;
      // Atomic rename saves may notify the file's parent directory path.
      const slash = fileKey.lastIndexOf('/');
      const parentDir = slash > 0 ? fileKey.slice(0, slash) : '';
      if (parentDir && key === parentDir) return true;
    }
    for (const dirKey of normalizedDirs) {
      if (key === dirKey || key.startsWith(`${dirKey}/`) || dirKey.startsWith(`${key}/`)) {
        return true;
      }
    }
    return false;
  });
}

function connectPoolSocket(entry: NodeSocketPoolEntry): void {
  if (entry.subscribers.size === 0 || entry.socket) return;
  const url = buildNodeFileTreeWatchWebSocketUrl(entry.nodeId, { selfPeerId: entry.selfPeerId });
  if (!url) return;

  const ws = new WebSocket(url);
  entry.socket = ws;
  entry.lastSentPayload = null;

  ws.onopen = () => {
    if (entry.socket !== ws) return;
    sendMergedWatch(entry, true);
  };

  ws.onmessage = (event) => {
    try {
      const message = JSON.parse(String(event.data)) as {
        type?: string;
        paths?: unknown;
      };
      if (message.type === 'ready') {
        for (const sub of [...entry.subscribers]) {
          const targets = [...sub.paths, ...sub.files];
          if (targets.length > 0) {
            sub.onChange(targets);
          }
        }
      } else if (message.type === 'changed' && Array.isArray(message.paths)) {
        const stringPaths = message.paths.filter((p): p is string => typeof p === 'string' && p.length > 0);
        if (stringPaths.length === 0) return;
        const subscriberCount = entry.subscribers.size;
        for (const sub of [...entry.subscribers]) {
          const matched = filterPathsForSubscriber(stringPaths, sub, subscriberCount);
          if (matched.length > 0) {
            sub.onChange(matched);
          }
        }
      }
    } catch {
      // Ignore malformed WS payloads cleanly.
    }
  };

  ws.onclose = () => {
    if (entry.socket === ws) {
      entry.socket = null;
      entry.lastSentPayload = null;
    }
    if (entry.subscribers.size > 0 && !entry.retryTimer) {
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = undefined;
        connectPoolSocket(entry);
      }, 3000);
    }
  };

  ws.onerror = () => ws.close();
}

function teardownPoolIfIdle(nodeKey: string, entry: NodeSocketPoolEntry): void {
  if (entry.subscribers.size > 0) return;
  if (entry.retryTimer) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
  }
  const active = entry.socket;
  entry.socket = null;
  entry.lastSentPayload = null;
  poolsByNode.delete(nodeKey);
  active?.close();
}

/**
 * Node-aware multiplexed `/file-tree` (and remote `/ws/nodes/:nodeId/file-tree`) file watcher hook.
 * Supports watching directory `paths` AND independent single-file `files` even when `paths` is empty
 * (e.g. when the left file tree drawer is collapsed, the active previewed file still hot-reloads on save).
 */
export function useNodeFileTreeWatch(options: {
  nodeId?: string | null;
  selfPeerId?: string | null;
  paths?: string[];
  files?: string[];
  onChange: (changedPaths: string[]) => void;
}) {
  const {
    nodeId,
    selfPeerId,
    paths = NO_PATHS,
    files = NO_FILES,
    onChange,
  } = options;
  const nodeKey = resolvePoolKey(nodeId, selfPeerId);
  const enabled = paths.length + files.length > 0;
  const subscriberRef = useRef<WatchSubscriber>({
    nodeKey,
    nodeId: nodeId ?? undefined,
    selfPeerId,
    paths,
    files,
    onChange,
  });

  useEffect(() => {
    const sub = subscriberRef.current;
    sub.paths = paths;
    sub.files = files;
    sub.onChange = onChange;
    const pool = poolsByNode.get(sub.nodeKey);
    if (pool && pool.subscribers.has(sub)) {
      sendMergedWatch(pool);
    }
  }, [paths, files, onChange]);

  useEffect(() => {
    if (!enabled) return undefined;
    const sub = subscriberRef.current;
    sub.nodeKey = nodeKey;
    sub.nodeId = nodeId ?? undefined;
    sub.selfPeerId = selfPeerId;
    let pool = poolsByNode.get(nodeKey);
    if (!pool) {
      pool = {
        nodeId: nodeId ?? undefined,
        selfPeerId,
        subscribers: new Set(),
        socket: null,
        retryTimer: undefined,
        lastSentPayload: null,
      };
      poolsByNode.set(nodeKey, pool);
    }
    pool.subscribers.add(sub);
    if (pool.socket) {
      sendMergedWatch(pool);
    } else {
      connectPoolSocket(pool);
    }
    return () => {
      const currentPool = poolsByNode.get(nodeKey);
      if (!currentPool) return;
      currentPool.subscribers.delete(sub);
      if (currentPool.subscribers.size === 0) {
        teardownPoolIfIdle(nodeKey, currentPool);
      } else {
        sendMergedWatch(currentPool);
      }
    };
  }, [enabled, nodeId, nodeKey, selfPeerId]);
}

/** Test-only helper to clear any lingering pools between unit tests. */
export function __resetNodeFileTreeWatchPoolsForTests(): void {
  for (const [key, entry] of [...poolsByNode.entries()]) {
    entry.subscribers.clear();
    teardownPoolIfIdle(key, entry);
  }
}

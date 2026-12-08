import { useEffect, useRef } from 'react';

import { api } from '@/shared/api';
import { normalizePathKey } from '@/shared/nodeRouting';

const NO_FILES: string[] = [];

type WatchSubscriber = {
  paths: string[];
  files: string[];
  onChange: (paths: string[]) => void;
};

const subscribers = new Set<WatchSubscriber>();
let sharedSocket: WebSocket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let lastSentWatchPayload: string | null = null;

function buildMergedWatchPayload(): string {
  const mergedPaths: string[] = [];
  const seenPaths = new Set<string>();
  const mergedFiles: string[] = [];
  const seenFiles = new Set<string>();

  for (const sub of subscribers) {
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
    ...(mergedFiles.length ? { files: mergedFiles } : {}),
  });
}

function sendMergedWatch(force = false): void {
  if (!sharedSocket || sharedSocket.readyState !== WebSocket.OPEN) return;
  const payload = buildMergedWatchPayload();
  if (!force && payload === lastSentWatchPayload) return;
  lastSentWatchPayload = payload;
  sharedSocket.send(payload);
}

function filterPathsForSubscriber(changedPaths: string[], sub: WatchSubscriber): string[] {
  if (subscribers.size <= 1) return changedPaths;
  const normalizedDirs = sub.paths.map(normalizePathKey).filter(Boolean);
  const normalizedFiles = sub.files.map(normalizePathKey).filter(Boolean);
  return changedPaths.filter((raw) => {
    const key = normalizePathKey(raw);
    if (!key) return false;
    for (const fileKey of normalizedFiles) {
      if (key === fileKey) return true;
    }
    for (const dirKey of normalizedDirs) {
      if (key === dirKey || key.startsWith(`${dirKey}/`) || dirKey.startsWith(`${key}/`)) {
        return true;
      }
    }
    return false;
  });
}

function connectSharedSocket(): void {
  if (subscribers.size === 0 || sharedSocket) return;
  const url = api.fileWatchWebSocketUrl();
  if (!url) return;

  const ws = new WebSocket(url);
  sharedSocket = ws;
  lastSentWatchPayload = null;

  ws.onopen = () => {
    if (sharedSocket !== ws) return;
    sendMergedWatch(true);
  };

  ws.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      // Catch changes between the first directory read and installing/reconnecting its watcher.
      if (message.type === 'ready') {
        for (const sub of [...subscribers]) {
          sub.onChange([...sub.paths, ...sub.files]);
        }
      } else if (message.type === 'changed' && Array.isArray(message.paths)) {
        for (const sub of [...subscribers]) {
          const matched = filterPathsForSubscriber(message.paths, sub);
          if (matched.length > 0) {
            sub.onChange(matched);
          }
        }
      }
    } catch {
      /* Ignore malformed notifications; the next valid change can still be applied. */
    }
  };

  ws.onclose = () => {
    if (sharedSocket === ws) {
      sharedSocket = null;
      lastSentWatchPayload = null;
    }
    if (subscribers.size > 0 && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        connectSharedSocket();
      }, 3000);
    }
  };

  ws.onerror = () => ws.close();
}

function teardownSharedSocketIfIdle(): void {
  if (subscribers.size > 0) return;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  const active = sharedSocket;
  sharedSocket = null;
  lastSentWatchPayload = null;
  active?.close();
}

/**
 * Shared singleton `/file-tree` watcher hook used by the sidebar and code editors.
 * Multiplexes all active callers over one ref-counted WebSocket connection.
 */
export function useFileSystemWatch(paths: string[], onChange: (paths: string[]) => void, files: string[] = NO_FILES) {
  const subscriberRef = useRef<WatchSubscriber>({ paths, files, onChange });
  const enabled = paths.length + files.length > 0;

  useEffect(() => {
    const sub = subscriberRef.current;
    sub.paths = paths;
    sub.files = files;
    sub.onChange = onChange;
    if (subscribers.has(sub)) {
      sendMergedWatch();
    }
  }, [paths, files, onChange]);

  useEffect(() => {
    if (!enabled) return undefined;
    const sub = subscriberRef.current;
    subscribers.add(sub);
    if (sharedSocket) {
      sendMergedWatch();
    } else {
      connectSharedSocket();
    }
    return () => {
      subscribers.delete(sub);
      if (subscribers.size === 0) {
        teardownSharedSocketIfIdle();
      } else {
        sendMergedWatch();
      }
    };
  }, [enabled]);
}

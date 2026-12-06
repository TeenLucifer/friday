import { useEffect, useRef } from 'react';

import { api } from '@/shared/api';

const NO_FILES: string[] = [];

/** Used by the sidebar and code editor for native directory/file notifications; only connection failures use a retry timer. */
export function useFileSystemWatch(paths: string[], onChange: (paths: string[]) => void, files: string[] = NO_FILES) {
  const latest = useRef({ paths, files, onChange });
  const socket = useRef<WebSocket | null>(null);
  const enabled = paths.length + files.length > 0;
  useEffect(() => {
    latest.current = { paths, files, onChange };
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ type: 'watch', paths, ...(files.length ? { files } : {}) }));
  }, [paths, files, onChange]);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const url = api.fileWatchWebSocketUrl();
      if (disposed || !url) return;
      const ws = new WebSocket(url);
      socket.current = ws;
      ws.onopen = () => ws.send(JSON.stringify({ type: 'watch', paths: latest.current.paths, ...(latest.current.files.length ? { files: latest.current.files } : {}) }));
      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          // Catch changes between the first directory read and installing/reconnecting its watcher.
          if (message.type === 'ready') latest.current.onChange([...latest.current.paths, ...latest.current.files]);
          else if (message.type === 'changed' && Array.isArray(message.paths)) latest.current.onChange(message.paths);
        } catch { /* Ignore malformed notifications; the next valid change can still be applied. */ }
      };
      ws.onclose = () => { if (!disposed) retry = setTimeout(connect, 3000); };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      socket.current?.close();
      socket.current = null;
    };
  }, [enabled]);
}

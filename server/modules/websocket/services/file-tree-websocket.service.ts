import { WebSocket } from 'ws';

import { subscribeFileTreeChanges } from '@/modules/file-tree/index.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';

/** Used by the authenticated websocket gateway; owns one browser's watch subscription and cleanup. */
export function handleFileTreeConnection(ws: WebSocket) {
  const send = (data: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
  const subscription = subscribeFileTreeChanges((paths) => send({ type: 'changed', paths }));
  ws.on('message', async (raw) => {
    try {
      const data = parseIncomingJsonObject(raw.toString());
      const validPaths = (value: unknown): value is string[] => Array.isArray(value)
        && value.every((entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= 32768);
      const paths = data?.paths === undefined && data?.files !== undefined ? [] : data?.paths;
      if (!data || data.type !== 'watch' || !validPaths(paths) || (data.files !== undefined && !validPaths(data.files))) {
        throw new Error('Invalid directory watch request');
      }
      await subscription.update(paths, data.files as string[] | undefined);
      send({ type: 'ready' });
    } catch (error) { send({ type: 'error', message: error instanceof Error ? error.message : String(error) }); }
  });
  ws.once('close', () => subscription.dispose());
  ws.once('error', () => subscription.dispose());
}

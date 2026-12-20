import { WebSocket } from 'ws';

import type { EditorSyncBridge } from '@/modules/editor-sync/editor-sync.bridge.js';
import { sanitizeSyncSessionId } from '@/modules/editor-sync/editor-sync.path-policy.js';
import type { EditorSyncServerMessage } from '@/modules/editor-sync/editor-sync.types.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';

/**
 * Handles an authenticated `/editor-sync` WebSocket connection (local or proxied from a peer node).
 * Streams editor state to attached clients and Markdown snapshots only to the requesting socket.
 */
export function handleEditorSyncWebSocketConnection(
  ws: WebSocket,
  bridge: EditorSyncBridge,
): void {
  // Await each jump in wire order, including asynchronous path validation.
  let jumps = Promise.resolve();
  let activeSessionId: string | null = null;
  let detachCurrent: (() => void) | null = null;

  const send = (payload: EditorSyncServerMessage) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  const cleanup = () => {
    if (detachCurrent) {
      detachCurrent();
      detachCurrent = null;
    }
    activeSessionId = null;
  };

  ws.on('message', async (raw) => {
    const data = parseIncomingJsonObject(raw.toString());
    if (!data || typeof data.type !== 'string') {
      send({ type: 'error', code: 'INVALID_PAYLOAD', message: 'Invalid editor-sync message' });
      return;
    }

    if (data.type === 'attach') {
      const syncSessionId = sanitizeSyncSessionId(data.syncSessionId);
      if (!syncSessionId) {
        send({ type: 'error', code: 'INVALID_SYNC_SESSION_ID', message: 'Invalid syncSessionId' });
        return;
      }
      if (activeSessionId === syncSessionId && detachCurrent) {
        return;
      }
      cleanup();
      try {
        const attachment = bridge.attach(syncSessionId, send);
        activeSessionId = attachment.syncSessionId;
        detachCurrent = attachment.detach;
      } catch (err) {
        send({
          type: 'error',
          code: 'ATTACH_FAILED',
          message: err instanceof Error ? err.message : 'Failed to attach editor sync session',
        });
      }
      return;
    }

    if (data.type === 'preview-subscribe' || data.type === 'preview-unsubscribe') {
      const subscriptionId = typeof data.subscriptionId === 'string' ? data.subscriptionId : '';
      const filePath = typeof data.filePath === 'string' ? data.filePath : '';
      if (!activeSessionId || !subscriptionId.trim() || subscriptionId.length > 128) {
        send({
          type: 'preview-error', subscriptionId, filePath,
          code: 'PREVIEW_UNAVAILABLE', message: '实时预览订阅无效或编辑器尚未连接。',
        });
        return;
      }
      bridge.setPreview(activeSessionId, send, subscriptionId, data.type === 'preview-subscribe' ? filePath : undefined);
      return;
    }

    if (data.type === 'refresh') {
      if (activeSessionId && typeof data.filePath === 'string') {
        // Best effort only. A watch race must not disconnect a usable terminal.
        await bridge.refresh(activeSessionId, data.filePath).catch(() => false);
      }
      return;
    }

    if (data.type === 'read-selection') {
      const requestId =
        typeof data.requestId === 'string' ? data.requestId.trim().slice(0, 128) : '';
      if (!requestId) {
        send({ type: 'error', code: 'INVALID_REQUEST_ID', message: 'Invalid read-selection requestId' });
        return;
      }
      if (!activeSessionId || !detachCurrent) {
        send({ type: 'selection-result', requestId, active: false, mode: 'n', text: '' });
        return;
      }
      const id = activeSessionId;
      const attachment = detachCurrent;
      void bridge
        .readSelection(id)
        .then((result) => {
          if (attachment !== detachCurrent) return;
          send({
            type: 'selection-result',
            requestId,
            active: result.active,
            mode: result.mode,
            text: result.text,
          });
        })
        .catch(() => {
          if (attachment !== detachCurrent) return;
          send({ type: 'selection-result', requestId, active: false, mode: 'n', text: '' });
        });
      return;
    }

    if (data.type === 'jump') {
      if (!activeSessionId) {
        send({ type: 'error', code: 'SESSION_NOT_ATTACHED', message: 'Attach an editor sync session first' });
        return;
      }
      const filePath = typeof data.filePath === 'string' ? data.filePath : '';
      const line = typeof data.line === 'number' && Number.isFinite(data.line) ? data.line : 1;
      const rev = typeof data.rev === 'string' || typeof data.rev === 'number' ? data.rev : undefined;
      const id = activeSessionId;
      const attachment = detachCurrent;
      const receivedAt = Date.now();
      jumps = jumps.then(async () => {
        if (!attachment || attachment !== detachCurrent) return;
        const result = await bridge.jump(id, { filePath, line, origin: 'preview', rev, receivedAt });
        if (attachment !== detachCurrent) return;
        if (!result.ok) {
          send({ type: 'error', code: result.code, message: result.message, rev, ...result.current });
        } else if (rev !== undefined) {
          send({ type: 'jumped', filePath: result.filePath, line: result.line, rev });
        }
      }).catch(() => {
        if (attachment === detachCurrent) send({ type: 'error', code: 'JUMP_FAILED', message: '文件跳转失败', rev });
      });
      return;
    }

    if (data.type === 'detach') {
      cleanup();
      return;
    }

    send({ type: 'error', code: 'UNKNOWN_MESSAGE_TYPE', message: `Unsupported message type: ${data.type}` });
  });

  ws.once('close', cleanup);
  ws.once('error', cleanup);
}

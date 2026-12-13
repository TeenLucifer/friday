import type { Server as HttpServer } from 'node:http';

import { WebSocket, WebSocketServer, type VerifyClientCallbackSync } from 'ws';

import { verifyWebSocketClient } from '@/modules/websocket/services/websocket-auth.service.js';
import { handleShellConnection } from '@/modules/websocket/services/shell-websocket.service.js';
import { handleFileTreeConnection } from '@/modules/websocket/services/file-tree-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

type NodeWsProxyTargetPath = '/shell' | '/editor-sync' | '/file-tree';

type WebSocketServerDependencies = {
  verifyClient: Parameters<typeof verifyWebSocketClient>[1];
  shell: Parameters<typeof handleShellConnection>[1];
  editorSync?: (ws: WebSocket) => void;
  nodeShellProxy?: (ws: WebSocket, nodeId: string, search: string) => void;
  nodeWsProxy?: (ws: WebSocket, nodeId: string, targetPath: NodeWsProxyTargetPath, search: string) => void;
  groupChat?: (ws: WebSocket) => void;
  groupChatSync?: (ws: WebSocket) => void;
};

const NODE_WS_PROXY_PATH_REGEX = /^\/ws\/nodes\/([^/]+)\/(shell|editor-sync|file-tree)$/;

/**
 * Registers a passive `/ws` broadcast client so project, task, agent, and
 * session-upsert deltas fan out to connected workbench UI windows.
 */
function handleBroadcastConnection(ws: WebSocket): void {
  connectedClients.add(ws);

  const cleanup = () => {
    connectedClients.delete(ws);
  };

  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

/**
 * Used by this module's websocket gateway to keep active transports alive and
 * close half-open connections so their route-specific clients can reconnect.
 */
export function attachWebSocketHeartbeat(
  ws: WebSocket,
  intervalMs = 30_000,
  scheduler = {
    setInterval,
    clearInterval,
  },
): () => void {
  let isAlive = true;
  let stopped = false;

  const markAlive = () => {
    isAlive = true;
  };

  const stopHeartbeat = () => {
    if (stopped) {
      return;
    }

    stopped = true;
    scheduler.clearInterval(heartbeat);
    ws.off('pong', markAlive);
    ws.off('close', stopHeartbeat);
    ws.off('error', stopHeartbeat);
  };

  ws.on('pong', markAlive);
  ws.on('close', stopHeartbeat);
  ws.on('error', stopHeartbeat);

  const heartbeat = scheduler.setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }

    // A socket that did not answer the previous ping is half-open from the
    // server's perspective. Terminating it emits close and lets clients resume.
    if (!isAlive) {
      stopHeartbeat();
      ws.terminate();
      return;
    }

    isAlive = false;
    try {
      ws.ping();
    } catch {
      stopHeartbeat();
      ws.terminate();
    }
  }, intervalMs);
  if (heartbeat && typeof (heartbeat as { unref?: () => void }).unref === 'function') {
    (heartbeat as { unref: () => void }).unref();
  }

  return stopHeartbeat;
}

/**
 * Creates and wires the server-wide websocket gateway used for broadcast
 * updates, shell terminals, file-tree watching, and group-chat streams.
 */
export function createWebSocketServer(
  server: HttpServer,
  dependencies: WebSocketServerDependencies
): WebSocketServer {
  const wss = new WebSocketServer({
    server,
    verifyClient: ((
      info: Parameters<VerifyClientCallbackSync<AuthenticatedWebSocketRequest>>[0]
    ) => verifyWebSocketClient(info, dependencies.verifyClient)),
  });

  wss.on('connection', (ws, request) => {
    (ws as WebSocket & { _socket?: { setNoDelay?: (noDelay?: boolean) => void } })._socket?.setNoDelay?.(true);

    const incomingRequest = request as AuthenticatedWebSocketRequest;
    const url = incomingRequest.url ?? '/';
    const parsedUrl = new URL(url, 'http://localhost');
    const pathname = parsedUrl.pathname;

    // `/ws/group-sync` runs its own dedicated 15s heartbeat in `group-chat.sync.ts`;
    // skip the generic 30s gateway heartbeat to avoid stacking dual heartbeats on one socket.
    if (pathname !== '/ws/group-sync') {
      attachWebSocketHeartbeat(ws);
    }

    if (pathname === '/shell') {
      handleShellConnection(ws, dependencies.shell);
      return;
    }

    if (pathname === '/editor-sync' && dependencies.editorSync) {
      dependencies.editorSync(ws);
      return;
    }

    const nodeProxyMatch = NODE_WS_PROXY_PATH_REGEX.exec(pathname);
    if (nodeProxyMatch) {
      let nodeId: string;
      try {
        nodeId = decodeURIComponent(nodeProxyMatch[1]);
      } catch {
        ws.close(1008, 'Invalid nodeId');
        return;
      }
      const targetPath = `/${nodeProxyMatch[2]}` as NodeWsProxyTargetPath;
      if (dependencies.nodeWsProxy) {
        dependencies.nodeWsProxy(ws, nodeId, targetPath, parsedUrl.search);
        return;
      }
      if (targetPath === '/shell' && dependencies.nodeShellProxy) {
        dependencies.nodeShellProxy(ws, nodeId, parsedUrl.search);
        return;
      }
    }

    if (pathname === '/file-tree') {
      handleFileTreeConnection(ws);
      return;
    }

    if (pathname === '/ws') {
      handleBroadcastConnection(ws);
      return;
    }

    if (pathname === '/ws/group' && dependencies.groupChat) {
      dependencies.groupChat(ws);
      return;
    }

    if (pathname === '/ws/group-sync' && dependencies.groupChatSync) {
      dependencies.groupChatSync(ws);
      return;
    }

    console.log('[WARN] Unknown WebSocket path:', pathname);
    ws.close();
  });

  return wss;
}

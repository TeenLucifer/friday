import http from 'node:http';
import https from 'node:https';

import express from 'express';
import { WebSocket, type RawData } from 'ws';

import type { NodesService } from '@/modules/nodes/nodes.service.js';
import { attachWebSocketHeartbeat } from '@/modules/websocket/index.js';

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'authorization',
  'cookie',
  'x-dispatch-token',
  'x-node-token',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'x-auth-error',
  'x-refreshed-token',
]);

const DEFAULT_HTTP_PROXY_TIMEOUT_MS = 30_000;
const MAX_PENDING_WS_FRAMES = 64;

export function buildProxyTargetUrl(nodeBaseUrl: string, reqUrl: string): URL {
  if (typeof reqUrl !== 'string') {
    throw new Error('Proxy path is invalid');
  }
  const rawReqUrl = reqUrl || '/';
  if (/[\r\n]/.test(rawReqUrl)) {
    throw new Error('Proxy path contains forbidden protocol-relative or backslash sequence');
  }
  const pathEndIndex = rawReqUrl.search(/[?#]/);
  const rawPathPart = pathEndIndex === -1 ? rawReqUrl : rawReqUrl.slice(0, pathEndIndex);
  if (rawPathPart.startsWith('//') || rawPathPart.includes('\\') || /%5c/i.test(rawPathPart)) {
    throw new Error('Proxy path contains forbidden protocol-relative or backslash sequence');
  }

  const base = new URL(nodeBaseUrl);
  const cleanBasePath = base.pathname.replace(/\/+$/, '');
  const suffix = rawReqUrl.startsWith('/') ? rawReqUrl : `/${rawReqUrl}`;
  const suffixPathEndIndex = suffix.search(/[?#]/);
  const suffixPathPart = suffixPathEndIndex === -1 ? suffix : suffix.slice(0, suffixPathEndIndex);
  if (suffixPathPart.startsWith('//')) {
    throw new Error('Proxy path must not be protocol-relative');
  }

  const targetUrl = new URL(`${cleanBasePath}${suffix}`, base.origin);
  if (targetUrl.origin !== base.origin) {
    throw new Error('Proxy target origin mismatch');
  }

  if (cleanBasePath && targetUrl.pathname !== cleanBasePath && !targetUrl.pathname.startsWith(`${cleanBasePath}/`)) {
    throw new Error('Proxy target escapes remote node base path');
  }

  const relativePath = cleanBasePath ? targetUrl.pathname.slice(cleanBasePath.length) : targetUrl.pathname;
  const isAllowedPath =
    relativePath === '/health'
    || relativePath === '/api'
    || relativePath.startsWith('/api/');
  if (!isAllowedPath) {
    throw new Error('Proxy path is restricted to /api/ and /health');
  }

  return targetUrl;
}

function buildUpstreamShellWsUrl(nodeBaseUrl: string, incomingSearch: string): string {
  const base = new URL(nodeBaseUrl);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanBasePath = base.pathname.replace(/\/+$/, '');
  const target = new URL(`${cleanBasePath}/shell`, base.origin);

  const incomingParams = new URLSearchParams(incomingSearch);
  for (const [key, value] of incomingParams.entries()) {
    if (key.toLowerCase() === 'token') continue;
    target.searchParams.append(key, value);
  }
  return target.toString();
}

function sanitizeCloseCode(code: number | undefined): number {
  if (typeof code !== 'number') return 1000;
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  return 1011;
}

/**
 * Streams raw HTTP requests from /api/nodes/:nodeId/proxy/* to the target remote node,
 * attaching X-Node-Token server-side and returning 502 JSON when the node is unreachable.
 */
export function createNodeHttpProxyRouter(
  service: NodesService,
  options: { timeoutMs?: number } = {},
): express.Router {
  const router = express.Router({ mergeParams: true });
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_PROXY_TIMEOUT_MS;

  router.use((req, res) => {
    const params = req.params as Record<string, unknown>;
    const nodeId = typeof params.nodeId === 'string' ? params.nodeId : '';
    const node = service.getStoredNodeById(nodeId);
    if (!node) {
      res.status(404).json({
        success: false,
        error: {
          code: 'NODE_NOT_FOUND',
          message: `Remote node "${nodeId}" not found`,
        },
      });
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = buildProxyTargetUrl(node.url, req.url || '/');
    } catch (error) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_PROXY_URL',
          message: error instanceof Error ? error.message : 'Invalid proxy target URL',
        },
      });
      return;
    }

    const forwardHeaders: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
      forwardHeaders[key] = value;
    }
    forwardHeaders['x-node-token'] = node.token;

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;
    let activeUpstreamRes: http.IncomingMessage | null = null;

    const failBadGateway = (code: string, message: string) => {
      if (settled || res.headersSent) return;
      settled = true;
      res.status(502).json({
        success: false,
        error: {
          code,
          message,
        },
      });
    };

    const upstreamReq = transport.request(
      targetUrl,
      {
        method: req.method,
        headers: forwardHeaders,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !node.insecureTls } : {}),
      },
      (upstreamRes) => {
        activeUpstreamRes = upstreamRes;
        settled = true;
        service.markNodeStatus?.(node.id, 'online');
        const responseHeaders: http.OutgoingHttpHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue;
          if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
          responseHeaders[key] = value;
        }
        upstreamRes.on('error', (error) => {
          if (!res.headersSent) {
            settled = false;
            failBadGateway(
              'NODE_STREAM_ERROR',
              `远程节点「${node.name || node.id}」响应流中断: ${error.message || '流读取失败'}`,
            );
          } else if (!res.destroyed) {
            res.destroy(error);
          }
        });
        upstreamRes.on('aborted', () => {
          if (!res.writableEnded && !res.destroyed) {
            res.destroy();
          }
        });
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('timeout', () => {
      service.markNodeStatus?.(node.id, 'offline');
      upstreamReq.destroy(new Error(`Upstream node request timed out (${timeoutMs}ms)`));
      failBadGateway('NODE_TIMEOUT', `远程节点「${node.name || node.id}」请求超时`);
    });

    upstreamReq.on('error', (error) => {
      service.markNodeStatus?.(node.id, 'offline');
      failBadGateway(
        'NODE_UNREACHABLE',
        `无法连接到远程节点「${node.name || node.id}」: ${error.message || '连接失败'}`,
      );
    });

    req.on('error', () => {
      upstreamReq.destroy();
      activeUpstreamRes?.destroy();
    });

    req.on('aborted', () => {
      upstreamReq.destroy();
      activeUpstreamRes?.destroy();
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
        activeUpstreamRes?.destroy();
      }
    });

    if (req.method === 'GET' || req.method === 'HEAD') {
      upstreamReq.end();
    } else {
      req.pipe(upstreamReq);
    }
  });

  return router;
}

/**
 * Transparently relays a browser /ws/nodes/:nodeId/shell WebSocket to the remote node's /shell
 * endpoint, attaching X-Node-Token server-side and buffering early init frames until upstream opens.
 */
export function handleNodeShellProxyConnection(
  clientWs: WebSocket,
  nodeId: string,
  incomingSearch: string,
  service: NodesService,
): void {
  const node = service.getStoredNodeById(nodeId);
  if (!node) {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify({
        type: 'error',
        message: `未找到远程节点「${nodeId}」`,
      }));
      clientWs.close(4404, 'Node not found');
    }
    return;
  }

  let upstreamUrl: string;
  try {
    upstreamUrl = buildUpstreamShellWsUrl(node.url, incomingSearch);
  } catch (error) {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify({
        type: 'error',
        message: error instanceof Error ? error.message : '远程节点地址无效',
      }));
      clientWs.close(1011, 'Invalid node URL');
    }
    return;
  }

  const pendingClientFrames: Array<{ data: RawData; isBinary: boolean }> = [];
  let closed = false;

  const upstreamWs = new WebSocket(upstreamUrl, {
    headers: {
      'X-Node-Token': node.token,
    },
    rejectUnauthorized: !node.insecureTls,
    handshakeTimeout: 8_000,
  });

  const safeClose = (socket: WebSocket, code: number, reason?: string) => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      try {
        socket.close(sanitizeCloseCode(code), reason?.slice(0, 120));
      } catch {
        socket.terminate();
      }
    }
  };

  let stopUpstreamHeartbeat: (() => void) | null = null;
  upstreamWs.on('open', () => {
    service.markNodeStatus?.(node.id, 'online');
    if (typeof upstreamWs.ping === 'function') {
      stopUpstreamHeartbeat = attachWebSocketHeartbeat(upstreamWs, 15_000);
    }
    while (pendingClientFrames.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
      const frame = pendingClientFrames.shift()!;
      upstreamWs.send(frame.data, { binary: frame.isBinary });
    }
  });

  upstreamWs.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  upstreamWs.on('close', (code, reasonBuffer) => {
    stopUpstreamHeartbeat?.();
    stopUpstreamHeartbeat = null;
    if (closed) return;
    closed = true;
    safeClose(clientWs, code, reasonBuffer.toString('utf8'));
  });

  upstreamWs.on('error', (error) => {
    service.markNodeStatus?.(node.id, 'offline');
    stopUpstreamHeartbeat?.();
    stopUpstreamHeartbeat = null;
    if (closed) return;
    closed = true;
    if (clientWs.readyState === WebSocket.OPEN) {
      try {
        clientWs.send(JSON.stringify({
          type: 'error',
          message: `远程节点「${node.name || node.id}」终端连接失败：${error.message || '网络不可达'}`,
        }));
      } catch {
        // Ignore send errors on closing socket.
      }
      safeClose(clientWs, 1011, 'Upstream error');
    }
  });

  clientWs.on('message', (data, isBinary) => {
    if (upstreamWs.readyState === WebSocket.OPEN) {
      upstreamWs.send(data, { binary: isBinary });
    } else if (upstreamWs.readyState === WebSocket.CONNECTING && pendingClientFrames.length < MAX_PENDING_WS_FRAMES) {
      pendingClientFrames.push({ data, isBinary });
    }
  });

  clientWs.on('close', (code, reasonBuffer) => {
    if (closed) return;
    closed = true;
    safeClose(upstreamWs, code, reasonBuffer.toString('utf8'));
  });

  clientWs.on('error', () => {
    if (closed) return;
    closed = true;
    upstreamWs.terminate();
  });
}

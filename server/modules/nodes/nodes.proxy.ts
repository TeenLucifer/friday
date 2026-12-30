import http from 'node:http';
import https from 'node:https';

import express from 'express';
import { WebSocket, type RawData } from 'ws';

import { QUOTA_PROXY_HOP_HEADER, QUOTA_TARGET_NODE_HEADER } from '@shared/quota-contract.js';
import type { SyncOpRecord } from '@shared/sync-contract.js';
import type { NodesService } from '@/modules/nodes/nodes.service.js';
import {
  isQuotaAccountSecretPath,
  isQuotaApiPath,
  QuotaControlError,
  sealQuotaSecretWithPublicKey,
  verifyQuotaSealPublicKeyResponse,
} from '@/modules/quota/index.js';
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
const MAX_PENDING_WS_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_OP_INSPECT_BYTES = 2 * 1024 * 1024;
const MAX_QUOTA_SECRET_BODY_BYTES = 256 * 1024;
const SEAL_KEY_FETCH_TIMEOUT_MS = 5_000;
const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const DEFAULT_WS_PROXY_HIGH_WATER_MARK_BYTES = 1024 * 1024;
export const DEFAULT_WS_PROXY_LOW_WATER_MARK_BYTES = 256 * 1024;
export const DEFAULT_WS_PROXY_DRAIN_POLL_MS = 20;

export type WsProxyBackpressureOptions = {
  highWaterMarkBytes?: number;
  lowWaterMarkBytes?: number;
  drainPollIntervalMs?: number;
  maxPendingFrames?: number;
  maxPendingBytes?: number;
};

export type NodeWsProxyConnectionOptions = WsProxyBackpressureOptions & {
  createUpstreamSocket?: (
    url: string,
    options: {
      headers: Record<string, string>;
      rejectUnauthorized: boolean;
      handshakeTimeout: number;
    },
  ) => WebSocket;
};

type PausableWsLike = Pick<WebSocket, 'readyState' | 'bufferedAmount' | 'send'> & {
  pause?: () => void;
  resume?: () => void;
  _socket?: {
    pause?: () => void;
    resume?: () => void;
  };
};

export type WsBackpressureRelay = {
  forward: (data: RawData, isBinary: boolean) => boolean;
  isPaused: () => boolean;
  isHighWater: () => boolean;
  checkResume: () => void;
  pauseSource: () => void;
  dispose: () => void;
};

function measureRawDataBytes(data: RawData): number {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf8');
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) total += chunk.byteLength;
    return total;
  }
  return data.byteLength;
}

function pauseWsRead(socket: PausableWsLike): void {
  try {
    if (typeof socket.pause === 'function') {
      socket.pause();
      return;
    }
    socket._socket?.pause?.();
  } catch {
    // Best-effort TCP backpressure pause on closing/custom sockets.
  }
}

function resumeWsRead(socket: PausableWsLike): void {
  try {
    if (typeof socket.resume === 'function') {
      socket.resume();
      return;
    }
    socket._socket?.resume?.();
  } catch {
    // Best-effort TCP backpressure resume on closing/custom sockets.
  }
}

/**
 * Enforces high/low watermark `bufferedAmount` backpressure on a single WS relay direction.
 * Pauses reading from `sourceWs` once `targetWs.bufferedAmount >= highWaterMarkBytes` and
 * resumes automatically once `targetWs.bufferedAmount <= lowWaterMarkBytes` (or on close).
 */
export function createWsBackpressureRelay(
  sourceWs: PausableWsLike,
  targetWs: PausableWsLike,
  options?: WsProxyBackpressureOptions & {
    onDrain?: () => void;
    shouldKeepPaused?: () => boolean;
  },
): WsBackpressureRelay {
  const highWaterMark = Math.max(
    1,
    Math.floor(options?.highWaterMarkBytes ?? DEFAULT_WS_PROXY_HIGH_WATER_MARK_BYTES),
  );
  const lowWaterMark = Math.max(
    0,
    Math.min(
      highWaterMark - 1,
      Math.floor(options?.lowWaterMarkBytes ?? DEFAULT_WS_PROXY_LOW_WATER_MARK_BYTES),
    ),
  );
  const pollMs = Math.max(
    5,
    Math.floor(options?.drainPollIntervalMs ?? DEFAULT_WS_PROXY_DRAIN_POLL_MS),
  );

  let paused = false;
  let disposed = false;
  let drainTimer: ReturnType<typeof setInterval> | null = null;

  const stopDrainTimer = () => {
    if (drainTimer !== null) {
      clearInterval(drainTimer);
      drainTimer = null;
    }
  };

  const readBufferedAmount = (): number => {
    const raw = targetWs.bufferedAmount;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
  };

  const isHighWater = (): boolean => readBufferedAmount() >= highWaterMark;

  const checkResume = () => {
    if (disposed || !paused) return;
    const isClosingOrClosed =
      targetWs.readyState === WebSocket.CLOSING || targetWs.readyState === WebSocket.CLOSED;
    const isOpenAndDrained =
      targetWs.readyState === WebSocket.OPEN
      && readBufferedAmount() <= lowWaterMark
      && !options?.shouldKeepPaused?.();
    if (isClosingOrClosed || isOpenAndDrained) {
      paused = false;
      stopDrainTimer();
      resumeWsRead(sourceWs);
      options?.onDrain?.();
    }
  };

  const pauseSource = () => {
    if (disposed || paused) return;
    paused = true;
    pauseWsRead(sourceWs);
    if (drainTimer === null) {
      drainTimer = setInterval(checkResume, pollMs);
      drainTimer.unref?.();
    }
  };

  const forward = (data: RawData, isBinary: boolean): boolean => {
    if (disposed || targetWs.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      targetWs.send(data, { binary: isBinary }, () => {
        checkResume();
      });
    } catch {
      return false;
    }
    if (isHighWater()) {
      pauseSource();
    }
    return true;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopDrainTimer();
    if (paused) {
      paused = false;
      resumeWsRead(sourceWs);
    }
  };

  return {
    forward,
    isPaused: () => paused,
    isHighWater,
    checkResume,
    pauseSource,
    dispose,
  };
}

function untrustedQuotaTransport() {
  return new QuotaControlError(
    'QUOTA_SEAL_KEY_UNAVAILABLE',
    '远端密钥写入需要可信 HTTPS 连接。请配置受信任的证书并开启证书校验，或在目标机器本地操作。',
  );
}

function fetchRemoteQuotaSealPublicKey(
  node: { url: string; token: string; insecureTls?: boolean },
  canonicalTargetNodeId: string,
): Promise<{ keyId: string; publicKeyBase64: string }> {
  const sealUrl = buildProxyTargetUrl(node.url, '/api/quota/seal-key');
  // The node token used for the proof travels on this same connection.
  // Only a certificate-verified origin can authenticate the target public key.
  if (sealUrl.protocol !== 'https:' || node.insecureTls) throw untrustedQuotaTransport();

  return new Promise((resolve, reject) => {
    const req = https.request(
      sealUrl,
      {
        method: 'GET',
        timeout: SEAL_KEY_FETCH_TIMEOUT_MS,
        headers: {
          'x-node-token': node.token,
          [QUOTA_TARGET_NODE_HEADER]: canonicalTargetNodeId,
          [QUOTA_PROXY_HOP_HEADER]: '1',
          accept: 'application/json',
        },
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 32 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            reject(
              new QuotaControlError(
                'QUOTA_SEAL_KEY_UNAVAILABLE',
                '无法获取目标节点独占加密公钥，拒绝降级明文传输密钥',
              ),
            );
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
            resolve(
              verifyQuotaSealPublicKeyResponse(parsed, {
                expectedNodeId: canonicalTargetNodeId,
                nodeToken: node.token,
              }),
            );
          } catch (error) {
            reject(
              error instanceof QuotaControlError
                ? error
                : new QuotaControlError(
                    'QUOTA_SEAL_KEY_UNAVAILABLE',
                    '目标节点独占加密公钥校验失败，拒绝降级明文传输密钥',
                  ),
            );
          }
        });
        res.on('error', () => {
          reject(
            new QuotaControlError(
              'QUOTA_SEAL_KEY_UNAVAILABLE',
              '读取目标节点独占加密公钥失败，拒绝降级明文传输密钥',
            ),
          );
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(
        new QuotaControlError(
          'QUOTA_SEAL_KEY_UNAVAILABLE',
          '获取目标节点独占加密公钥超时，拒绝降级明文传输密钥',
        ),
      );
    });
    req.on('error', () => {
      reject(
        new QuotaControlError(
          'QUOTA_SEAL_KEY_UNAVAILABLE',
          '无法连接目标节点获取独占加密公钥，拒绝降级明文传输密钥',
        ),
      );
    });
    req.end();
  });
}

function extractRelativeProxyPath(nodeBaseUrl: string, targetUrl: URL): string {
  const base = new URL(nodeBaseUrl);
  const cleanBasePath = base.pathname.replace(/\/+$/, '');
  return cleanBasePath ? targetUrl.pathname.slice(cleanBasePath.length) : targetUrl.pathname;
}

function readBoundedRequestBody(req: express.Request, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        const err = new Error('Payload too large') as Error & { code?: string };
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Request aborted'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function isSyncOpLike(candidate: unknown): candidate is SyncOpRecord {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const obj = candidate as Record<string, unknown>;
  return typeof obj.originPeerId === 'string'
    && typeof obj.originEpoch === 'string'
    && typeof obj.originSeq === 'number'
    && typeof obj.hlc === 'string'
    && typeof obj.domain === 'string'
    && typeof obj.entityKey === 'string'
    && typeof obj.opType === 'string'
    && typeof obj.payload === 'object'
    && obj.payload !== null;
}

function extractSyncOpsFromJson(parsed: unknown): SyncOpRecord[] {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const obj = parsed as Record<string, unknown>;
  const results: SyncOpRecord[] = [];
  if (isSyncOpLike(obj.syncOp)) {
    results.push(obj.syncOp);
  }
  if (Array.isArray(obj.syncOps)) {
    for (const item of obj.syncOps) {
      if (isSyncOpLike(item)) {
        results.push(item);
      }
    }
  }
  return results;
}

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

export type NodeWsProxyTargetPath = '/shell' | '/editor-sync' | '/file-tree';

export function buildUpstreamNodeWsUrl(
  nodeBaseUrl: string,
  targetPath: NodeWsProxyTargetPath,
  incomingSearch: string,
): string {
  const base = new URL(nodeBaseUrl);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanBasePath = base.pathname.replace(/\/+$/, '');
  const target = new URL(`${cleanBasePath}${targetPath}`, base.origin);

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

export type NodeHttpProxyOptions = {
  timeoutMs?: number;
  getOnSyncOpsReceived?: () => ((ops: SyncOpRecord[]) => void) | null | undefined;
};

/**
 * Streams raw HTTP requests from /api/nodes/:peerId/proxy/* to the target remote node,
 * attaching X-Node-Token server-side and returning 502 JSON when the node is unreachable.
 *
 * For write requests (`POST`/`PUT`/`PATCH`/`DELETE`) returning 2xx JSON containing
 * `syncOp` or `syncOps`, applies them locally BEFORE delivering the HTTP response so the
 * caller observes 0ms local visibility without waiting for `/ws/group-sync`.
 */
export function createNodeHttpProxyRouter(
  service: NodesService,
  options: NodeHttpProxyOptions = {},
): express.Router {
  const router = express.Router({ mergeParams: true });
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_PROXY_TIMEOUT_MS;

  router.use((req, res) => {
    const params = req.params as Record<string, unknown>;
    const nodeId = typeof params.nodeId === 'string' ? params.nodeId : '';
    const storedNode = service.getStoredNodeById(nodeId);
    if (!storedNode) {
      res.status(404).json({
        success: false,
        error: {
          code: 'NODE_NOT_FOUND',
          message: `Remote node "${nodeId}" not found`,
        },
      });
      return;
    }

    // Pin the destination and TLS policy across body buffering and key lookup.
    const node = { ...storedNode };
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

    const relativeTargetPath = extractRelativeProxyPath(node.url, targetUrl);
    const isQuotaRequest = isQuotaApiPath(relativeTargetPath);
    const canonicalTargetNodeId = (node.peerId || node.id).trim();
    const upperMethod = (req.method || 'GET').toUpperCase();

    if (isQuotaRequest) {
      const authReq = req as express.Request & { isNodeAuth?: boolean; isLocalDispatch?: boolean };
      const incomingIsNodeAuth = authReq.isNodeAuth === true;
      const incomingIsLocalDispatch = authReq.isLocalDispatch === true;
      const existingHop = req.headers[QUOTA_PROXY_HOP_HEADER];
      if (
        incomingIsNodeAuth
        || (typeof existingHop === 'string' && existingHop.trim().length > 0)
        || (Array.isArray(existingHop) && existingHop.length > 0)
      ) {
        res.status(403).json({
          ok: false,
          error: {
            code: 'QUOTA_RELAY_FORBIDDEN',
            message: '禁止跨节点多跳中继额度请求',
          },
        });
        return;
      }
      if (incomingIsLocalDispatch && WRITE_HTTP_METHODS.has(upperMethod)) {
        res.status(403).json({
          ok: false,
          error: {
            code: 'QUOTA_RELAY_FORBIDDEN',
            message: '禁止本机 dispatch 令牌经代理执行远端账号池写操作',
          },
        });
        return;
      }
      const rawTargetHeader = req.headers[QUOTA_TARGET_NODE_HEADER];
      const requestedTargetNode = typeof rawTargetHeader === 'string' ? rawTargetHeader.trim() : '';
      if (requestedTargetNode && requestedTargetNode !== canonicalTargetNodeId && requestedTargetNode !== node.id) {
        res.status(409).json({
          ok: false,
          error: {
            code: 'NODE_TARGET_MISMATCH',
            message: '目标节点标识与当前代理节点不一致',
          },
        });
        return;
      }
    }

    const forwardHeaders: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
      forwardHeaders[key] = value;
    }
    forwardHeaders['x-node-token'] = node.token;
    if (isQuotaRequest) {
      forwardHeaders[QUOTA_TARGET_NODE_HEADER] = canonicalTargetNodeId;
      forwardHeaders[QUOTA_PROXY_HOP_HEADER] = '1';
    }

    const shouldSealQuotaSecretBody =
      isQuotaAccountSecretPath(relativeTargetPath)
      && (upperMethod === 'POST' || upperMethod === 'PATCH');

    const dispatchUpstream = (bufferedBody: Buffer | null) => {
      if (bufferedBody !== null) {
        delete forwardHeaders['content-encoding'];
        delete forwardHeaders['Content-Encoding'];
        delete forwardHeaders['content-length'];
        delete forwardHeaders['Content-Length'];
        forwardHeaders['content-type'] = 'application/json; charset=utf-8';
        forwardHeaders['content-length'] = String(bufferedBody.length);
      }

      const isHttps = targetUrl.protocol === 'https:';
      const transport = isHttps ? https : http;
      let settled = false;
      let clientAborted = false;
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
          const statusCode = upstreamRes.statusCode ?? 502;
          const contentType = typeof upstreamRes.headers['content-type'] === 'string'
            ? upstreamRes.headers['content-type'].toLowerCase()
            : '';
          const contentEncoding = typeof upstreamRes.headers['content-encoding'] === 'string'
            ? upstreamRes.headers['content-encoding'].toLowerCase()
            : '';
          const onSyncOpsReceived = options.getOnSyncOpsReceived?.();
          const shouldInspectSyncOps = Boolean(
            onSyncOpsReceived
            && !isQuotaRequest
            && WRITE_HTTP_METHODS.has(upperMethod)
            && statusCode >= 200
            && statusCode < 300
            && contentType.includes('application/json')
            && !contentEncoding,
          );

          if (shouldInspectSyncOps) {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let overflowed = false;

            const onData = (chunk: Buffer) => {
              totalBytes += chunk.length;
              if (!overflowed && totalBytes <= MAX_SYNC_OP_INSPECT_BYTES) {
                chunks.push(chunk);
                return;
              }
              if (!overflowed) {
                // Payload exceeds inspection buffer: switch immediately to streaming passthrough without truncating!
                overflowed = true;
                upstreamRes.removeListener('data', onData);
                upstreamRes.removeListener('end', onEnd);
                if (!res.headersSent) {
                  res.writeHead(statusCode, responseHeaders);
                }
                for (const buffered of chunks) {
                  if (!res.writableEnded) {
                    res.write(buffered);
                  }
                }
                chunks.length = 0;
                if (!res.writableEnded) {
                  res.write(chunk);
                }
                upstreamRes.pipe(res);
              }
            };

            const onEnd = () => {
              if (overflowed) return;
              const fullBody = Buffer.concat(chunks);
              if (fullBody.length > 0) {
                try {
                  const parsed = JSON.parse(fullBody.toString('utf8')) as unknown;
                  const ops = extractSyncOpsFromJson(parsed);
                  if (ops.length > 0) {
                    onSyncOpsReceived?.(ops);
                  }
                } catch {
                  // Non-JSON or unexpected payload; forward verbatim.
                }
              }
              if (!res.headersSent) {
                res.writeHead(statusCode, responseHeaders);
              }
              if (!res.writableEnded) {
                res.end(fullBody);
              }
            };

            upstreamRes.on('data', onData);
            upstreamRes.on('end', onEnd);
            return;
          }

          res.writeHead(statusCode, responseHeaders);
          upstreamRes.pipe(res);
        },
      );

      upstreamReq.on('timeout', () => {
        if (!clientAborted && !service.hasLiveSyncConnection?.(node.id)) {
          service.markNodeStatus?.(node.id, 'offline');
        }
        upstreamReq.destroy(new Error(`Upstream node request timed out (${timeoutMs}ms)`));
        failBadGateway('NODE_TIMEOUT', `远程节点「${node.name || node.id}」请求超时`);
      });

      upstreamReq.on('error', (error) => {
        if (!clientAborted && !service.hasLiveSyncConnection?.(node.id)) {
          service.markNodeStatus?.(node.id, 'offline');
        }
        failBadGateway(
          'NODE_UNREACHABLE',
          `无法连接到远程节点「${node.name || node.id}」: ${error.message || '连接失败'}`,
        );
      });

      req.on('error', () => {
        clientAborted = true;
        upstreamReq.destroy();
        activeUpstreamRes?.destroy();
      });

      req.on('aborted', () => {
        clientAborted = true;
        upstreamReq.destroy();
        activeUpstreamRes?.destroy();
      });

      res.on('close', () => {
        if (!res.writableEnded) {
          clientAborted = true;
          upstreamReq.destroy();
          activeUpstreamRes?.destroy();
        }
      });

      if (bufferedBody !== null) {
        upstreamReq.end(bufferedBody);
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        upstreamReq.end();
      } else {
        req.pipe(upstreamReq);
      }
    };

    if (shouldSealQuotaSecretBody) {
      void readBoundedRequestBody(req, MAX_QUOTA_SECRET_BODY_BYTES)
        .then(async (rawBody) => {
          let parsedObj: Record<string, unknown>;
          try {
            const rawText = rawBody.toString('utf8').trim();
            const parsed = rawText ? (JSON.parse(rawText) as unknown) : {};
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('JSON object required');
            }
            parsedObj = { ...(parsed as Record<string, unknown>) };
          } catch {
            res.status(400).json({
              ok: false,
              error: {
                code: 'QUOTA_INVALID_REQUEST',
                message: '账号请求体必须为合法 JSON 对象',
              },
            });
            return;
          }

          const carriesSecret = parsedObj.encryptedApiKey != null
            || (typeof parsedObj.apiKey === 'string' && parsedObj.apiKey.trim().length > 0);
          if (carriesSecret && (targetUrl.protocol !== 'https:' || node.insecureTls)) {
            throw untrustedQuotaTransport();
          }

          if ('apiKey' in parsedObj && parsedObj.apiKey !== undefined && parsedObj.apiKey !== null) {
            if (typeof parsedObj.apiKey !== 'string') {
              res.status(400).json({
                ok: false,
                error: {
                  code: 'QUOTA_INVALID_REQUEST',
                  message: 'apiKey 必须为字符串类型',
                },
              });
              return;
            }
            const trimmedKey = parsedObj.apiKey.trim();
            delete parsedObj.apiKey;
            if (trimmedKey.length > 0) {
              const targetKey = await fetchRemoteQuotaSealPublicKey(node, canonicalTargetNodeId);
              parsedObj.encryptedApiKey = sealQuotaSecretWithPublicKey(
                trimmedKey,
                targetKey.publicKeyBase64,
                {
                  targetNodeId: canonicalTargetNodeId,
                  method: upperMethod,
                  apiPath: relativeTargetPath,
                  keyId: targetKey.keyId,
                },
              );
            }
          }

          dispatchUpstream(Buffer.from(JSON.stringify(parsedObj), 'utf8'));
        })
        .catch((error: unknown) => {
          if (res.headersSent) return;
          if (error instanceof QuotaControlError) {
            res.status(error.status).json({
              ok: false,
              error: {
                code: error.code,
                message: error.message,
              },
            });
            return;
          }
          if ((error as { code?: string })?.code === 'PAYLOAD_TOO_LARGE') {
            res.status(413).json({
              ok: false,
              error: {
                code: 'QUOTA_INVALID_REQUEST',
                message: '请求体超出限制',
              },
            });
            return;
          }
          res.status(400).json({
            ok: false,
            error: {
              code: 'QUOTA_INVALID_REQUEST',
              message: '读取账号请求体失败',
            },
          });
        });
      return;
    }

    dispatchUpstream(null);
  });

  return router;
}

/**
 * Transparently relays a browser `/ws/nodes/:nodeId/(shell|editor-sync|file-tree)` WebSocket
 * to the corresponding remote node endpoint, attaching `X-Node-Token` server-side, buffering
 * early client frames until upstream opens, and applying bidirectional `bufferedAmount`
 * high/low watermark backpressure so fast producers cannot exhaust proxy memory.
 */
export function handleNodeWsProxyConnection(
  clientWs: WebSocket,
  nodeId: string,
  targetPath: NodeWsProxyTargetPath,
  incomingSearch: string,
  service: NodesService,
  options?: NodeWsProxyConnectionOptions,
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
    upstreamUrl = buildUpstreamNodeWsUrl(node.url, targetPath, incomingSearch);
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

  const maxPendingFrames = Math.max(1, Math.floor(options?.maxPendingFrames ?? MAX_PENDING_WS_FRAMES));
  const maxPendingBytes = Math.max(1024, Math.floor(options?.maxPendingBytes ?? MAX_PENDING_WS_BYTES));
  const pendingClientFrames: Array<{ data: RawData; isBinary: boolean; bytes: number }> = [];
  let pendingClientBytes = 0;
  let closed = false;
  let clientClosed = false;

  const createSocket =
    options?.createUpstreamSocket
    ?? ((url, socketOptions) => new WebSocket(url, socketOptions));

  const upstreamWs = createSocket(upstreamUrl, {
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

  let flushingPendingFrames = false;
  let flushPendingClientFrames = () => {};

  const upstreamToClientRelay = createWsBackpressureRelay(upstreamWs, clientWs, options);
  const clientToUpstreamRelay = createWsBackpressureRelay(clientWs, upstreamWs, {
    ...options,
    shouldKeepPaused: () =>
      flushingPendingFrames
      || pendingClientFrames.length >= maxPendingFrames
      || pendingClientBytes >= maxPendingBytes,
    onDrain: () => {
      flushPendingClientFrames();
    },
  });

  flushPendingClientFrames = () => {
    if (flushingPendingFrames) return;
    flushingPendingFrames = true;
    try {
      while (pendingClientFrames.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        if (clientToUpstreamRelay.isHighWater()) {
          clientToUpstreamRelay.pauseSource();
          return;
        }
        const frame = pendingClientFrames.shift()!;
        pendingClientBytes = Math.max(0, pendingClientBytes - frame.bytes);
        clientToUpstreamRelay.forward(frame.data, frame.isBinary);
        if (clientToUpstreamRelay.isHighWater()) {
          clientToUpstreamRelay.pauseSource();
          return;
        }
      }
    } finally {
      flushingPendingFrames = false;
    }
    if (pendingClientFrames.length === 0 && !clientToUpstreamRelay.isHighWater()) {
      clientToUpstreamRelay.checkResume();
    }
  };

  let stopUpstreamHeartbeat: (() => void) | null = null;
  const disposeRelays = () => {
    stopUpstreamHeartbeat?.();
    stopUpstreamHeartbeat = null;
    upstreamToClientRelay.dispose();
    clientToUpstreamRelay.dispose();
    pendingClientFrames.length = 0;
    pendingClientBytes = 0;
  };

  upstreamWs.on('open', () => {
    service.markNodeStatus?.(node.id, 'online');
    if (typeof upstreamWs.ping === 'function') {
      stopUpstreamHeartbeat = attachWebSocketHeartbeat(upstreamWs, 15_000);
    }
    flushPendingClientFrames();
  });

  upstreamWs.on('message', (data, isBinary) => {
    upstreamToClientRelay.forward(data, isBinary);
  });

  upstreamWs.on('close', (code, reasonBuffer) => {
    disposeRelays();
    if (closed) return;
    closed = true;
    safeClose(clientWs, code, reasonBuffer.toString('utf8'));
  });

  upstreamWs.on('error', (error) => {
    if (!clientClosed && !service.hasLiveSyncConnection?.(node.id)) {
      service.markNodeStatus?.(node.id, 'offline');
    }
    disposeRelays();
    if (closed) return;
    closed = true;
    if (clientWs.readyState === WebSocket.OPEN) {
      try {
        const channelLabel =
          targetPath === '/editor-sync'
            ? '编辑器同步'
            : targetPath === '/file-tree'
              ? '文件监听'
              : '终端';
        clientWs.send(JSON.stringify({
          type: 'error',
          message: `远程节点「${node.name || node.id}」${channelLabel}连接失败：${error.message || '网络不可达'}`,
        }));
      } catch {
        // Ignore send errors on closing socket.
      }
      safeClose(clientWs, 1011, 'Upstream error');
    }
  });

  clientWs.on('message', (data, isBinary) => {
    if (upstreamWs.readyState === WebSocket.OPEN && pendingClientFrames.length === 0) {
      clientToUpstreamRelay.forward(data, isBinary);
    } else if (
      (upstreamWs.readyState === WebSocket.CONNECTING || upstreamWs.readyState === WebSocket.OPEN)
      && pendingClientFrames.length < maxPendingFrames
    ) {
      const bytes = measureRawDataBytes(data);
      if (pendingClientBytes + bytes <= maxPendingBytes) {
        pendingClientFrames.push({ data, isBinary, bytes });
        pendingClientBytes += bytes;
        if (pendingClientFrames.length >= maxPendingFrames || pendingClientBytes >= maxPendingBytes) {
          clientToUpstreamRelay.pauseSource();
        }
      }
    }
  });

  clientWs.on('close', (code, reasonBuffer) => {
    clientClosed = true;
    disposeRelays();
    if (closed) return;
    closed = true;
    safeClose(upstreamWs, code, reasonBuffer.toString('utf8'));
  });

  clientWs.on('error', () => {
    clientClosed = true;
    disposeRelays();
    if (closed) return;
    closed = true;
    upstreamWs.terminate();
  });
}

/** Backwards-compatible wrapper relaying `/ws/nodes/:nodeId/shell` to the remote `/shell` WS endpoint. */
export function handleNodeShellProxyConnection(
  clientWs: WebSocket,
  nodeId: string,
  incomingSearch: string,
  service: NodesService,
): void {
  handleNodeWsProxyConnection(clientWs, nodeId, '/shell', incomingSearch, service);
}

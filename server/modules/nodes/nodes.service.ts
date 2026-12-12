import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { getOrCreateNodeToken } from '@/modules/auth/index.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { AppError } from '@/shared/utils.js';

const RESERVED_LOCAL_NODE_ID = 'local';

export type StoredRemoteNode = {
  /** Permanent peerId (identical to `peerId` in v3.0.0). */
  id: string;
  peerId: string;
  name?: string;
  remoteHostname?: string;
  platform?: string;
  url: string;
  token: string;
  insecureTls: boolean;
  createdAt: string;
  updatedAt: string;
};

export type PublicNodeInfo = {
  /** Permanent peerId (identical to `peerId` in v3.0.0). */
  id: string;
  peerId: string;
  name?: string;
  displayName: string;
  machineName?: string;
  remoteHostname?: string;
  platform?: string;
  url?: string;
  urls?: string[];
  insecureTls?: boolean;
  hasToken?: boolean;
  status: 'online' | 'offline';
  isLocal: boolean;
  hostname?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type SelfPairingInfo = {
  id: string;
  peerId: string;
  machineName: string;
  hostname: string;
  platform: string;
  port: number;
  urls: string[];
  nodeToken: string;
};

export type PeerHandshakeInput = {
  peerId: string;
  name?: string;
  remoteHostname?: string;
  platform?: string;
  urls: string[];
  token: string;
  insecureTls?: boolean;
};

export type PeerHandshakeResult = {
  ok: true;
  node: PublicNodeInfo;
  self: {
    peerId: string;
    machineName: string;
    hostname: string;
    platform: string;
    urls: string[];
  };
};

export type PeerHandshakeSender = (
  target: { url: string; token: string; insecureTls: boolean },
  payload: PeerHandshakeInput,
  timeoutMs: number,
) => Promise<{ ok: boolean; statusCode?: number; error?: string }>;

export type CreateRemoteNodeInput = {
  name?: string;
  url: string;
  token: string;
  insecureTls?: boolean;
};

export type UpdateRemoteNodeInput = {
  name?: string;
  url?: string;
  token?: string;
  insecureTls?: boolean;
};

export type NodeTestInput = {
  url: string;
  token?: string;
  nodeId?: string;
  insecureTls?: boolean;
};

export type NodeStatusChangedEvent = {
  nodeId: string;
  peerId?: string;
  status: 'online' | 'offline';
  previousStatus?: 'online' | 'offline';
};

export type NodeProbeResult = {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  peerId?: string;
  machineName?: string;
  platform?: string;
  urls?: string[];
  error?: string;
};

type NodesFilePayload = {
  selfId?: string;
  localName?: string;
  nodes: StoredRemoteNode[];
};

type NodesServiceOptions = {
  nodesFilePath?: string;
  serverPort?: number;
  serverProtocol?: 'http' | 'https';
  selfId?: string;
  getLocalNodeToken?: () => string;
  getLocalMachineName?: () => string;
  getLocalPlatform?: () => string;
  getLocalLanUrls?: () => string[];
  probeTimeoutMs?: number;
  probeNode?: (target: { url: string; token: string; insecureTls: boolean }, timeoutMs: number) => Promise<NodeProbeResult>;
  sendPeerHandshake?: PeerHandshakeSender;
  hasLiveSyncConnection?: (peerId: string) => boolean;
};

let cachedDefaultMachineName: string | null = null;

function defaultReadMacComputerName(): string | null {
  try {
    const out = execFileSync('scutil', ['--get', 'ComputerName'], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Resolves the human-friendly local machine name:
 * - macOS (`darwin`): prefers `scutil --get ComputerName`, falling back to `os.hostname()` without `.local`.
 * - Windows / Linux: uses `os.hostname()`.
 */
export function getLocalMachineName(options?: {
  platform?: NodeJS.Platform;
  readMacComputerName?: () => string | null;
  hostname?: () => string;
}): string {
  const isDefaultCall = !options;
  if (isDefaultCall && cachedDefaultMachineName) {
    return cachedDefaultMachineName;
  }

  const platform = options?.platform ?? process.platform;
  const readHost = options?.hostname ?? os.hostname;
  const rawHost = (readHost() || '').trim();
  let resolved = '';

  if (platform === 'darwin') {
    const macName = (options?.readMacComputerName ?? defaultReadMacComputerName)()?.trim();
    resolved = macName || rawHost.replace(/\.local$/i, '').trim();
  } else {
    resolved = rawHost;
  }

  const finalName = resolved || '本机';
  if (isDefaultCall) {
    cachedDefaultMachineName = finalName;
  }
  return finalName;
}

function getDefaultNodesFilePath(): string {
  return process.env.FRIDAY_NODES_PATH
    || process.env.CLOUDCLI_NODES_PATH
    || path.join(resolveFridayDataDir(), 'nodes.json');
}

/** Validates and normalizes a remote node base URL; only http: and https: protocols are allowed. */
export function validateNodeUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new AppError('Node URL is required', { code: 'INVALID_NODE_URL', statusCode: 400 });
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError('Invalid node URL format', { code: 'INVALID_NODE_URL', statusCode: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError('Only http:// and https:// node URLs are supported', {
      code: 'INVALID_NODE_URL',
      statusCode: 400,
    });
  }
  if (!parsed.hostname) {
    throw new AppError('Node URL must include a hostname or IP', { code: 'INVALID_NODE_URL', statusCode: 400 });
  }
  if (parsed.username || parsed.password) {
    throw new AppError('Node URL must not include embedded credentials', { code: 'INVALID_NODE_URL', statusCode: 400 });
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    normalizedHost === '169.254.169.254'
    || normalizedHost === '::ffff:169.254.169.254'
    || normalizedHost === '::ffff:a9fe:a9fe'
    || normalizedHost === 'fd00:ec2::254'
    || normalizedHost === 'metadata.google.internal'
  ) {
    throw new AppError('Cloud metadata endpoint is not allowed as a node URL', {
      code: 'INVALID_NODE_URL',
      statusCode: 400,
    });
  }
  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPathname}`;
}

/**
 * Resolves a remote node's display name with strict priority:
 * manual alias (`name`) > cached remote real machine name (`remoteHostname`) > URL host/IP.
 */
export function deriveNodeDisplayName(
  name: string | undefined,
  url: string,
  remoteHostname?: string,
): string {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (trimmedName) return trimmedName;
  const trimmedRemote = typeof remoteHostname === 'string' ? remoteHostname.trim() : '';
  if (trimmedRemote) return trimmedRemote;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const PEER_ID_PATTERN = /^[a-zA-Z0-9._-]{3,64}$/;

export function isValidPeerId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return Boolean(trimmed && trimmed !== RESERVED_LOCAL_NODE_ID && trimmed !== 'hub' && PEER_ID_PATTERN.test(trimmed));
}

function classifyIpv4Priority(address: string): number {
  if (address.startsWith('192.168.')) return 0;
  if (address.startsWith('10.')) return 1;
  if (/^172\.(?:1[6-9]|2\d|3[0-1])\./.test(address)) return 2;
  if (/^100\.(?:6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(address)) return 3;
  return 4;
}

/**
 * Collects reachable non-loopback IPv4 LAN URLs for this server instance, ordered with RFC1918
 * addresses first and optionally prefixed by `FRIDAY_PUBLIC_URL`.
 */
export function collectLocalLanUrls(options?: {
  protocol?: 'http' | 'https';
  port?: number;
  publicUrl?: string;
  networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}): string[] {
  const protocol: 'http' | 'https' = options?.protocol
    ?? (process.env.FRIDAY_PUBLIC_PROTOCOL?.trim().toLowerCase() === 'https' ? 'https' : 'http');
  const port = options?.port ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const rawPublicUrl = options?.publicUrl ?? process.env.FRIDAY_PUBLIC_URL;
  const readInterfaces = options?.networkInterfaces ?? os.networkInterfaces;

  const urls: string[] = [];
  const seen = new Set<string>();
  const pushUrl = (raw: string) => {
    try {
      const normalized = validateNodeUrl(raw);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        urls.push(normalized);
      }
    } catch {
      // Ignore invalid candidate URLs.
    }
  };

  if (typeof rawPublicUrl === 'string' && rawPublicUrl.trim()) {
    pushUrl(rawPublicUrl.trim());
  }

  const ipv4Addresses: string[] = [];
  let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {};
  try {
    interfaces = readInterfaces() ?? {};
  } catch {
    interfaces = {};
  }

  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const family = String(entry.family);
      if (family !== 'IPv4' && family !== '4') continue;
      const address = (entry.address || '').trim();
      if (!address || address === '0.0.0.0' || address.startsWith('127.') || address.startsWith('169.254.')) {
        continue;
      }
      ipv4Addresses.push(address);
    }
  }

  ipv4Addresses.sort((a, b) => classifyIpv4Priority(a) - classifyIpv4Priority(b) || a.localeCompare(b));
  for (const address of ipv4Addresses) {
    pushUrl(`${protocol}://${address}:${port}`);
  }

  return urls;
}

export function sanitizeRemoteNode(node: StoredRemoteNode, status: 'online' | 'offline'): PublicNodeInfo {
  const peerId = node.peerId || node.id;
  return {
    id: peerId,
    peerId,
    ...(node.name ? { name: node.name } : {}),
    ...(node.remoteHostname ? { remoteHostname: node.remoteHostname, machineName: node.remoteHostname } : {}),
    ...(node.platform ? { platform: node.platform } : {}),
    displayName: deriveNodeDisplayName(node.name, node.url, node.remoteHostname),
    url: node.url,
    insecureTls: node.insecureTls,
    hasToken: Boolean(node.token),
    status,
    isLocal: false,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

type JsonGetResult = {
  statusCode: number;
  body: Record<string, unknown> | null;
  error?: string;
};

function requestJsonGet(
  requestUrl: URL,
  token: string,
  insecureTls: boolean,
  timeoutMs: number,
): Promise<JsonGetResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: JsonGetResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const isHttps = requestUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      requestUrl,
      {
        method: 'GET',
        headers: {
          'X-Node-Token': token,
          Accept: 'application/json',
        },
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !insecureTls } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const maxBytes = 64 * 1024;
        let overflowed = false;
        res.on('error', (error) => {
          finish({
            statusCode: 0,
            body: null,
            error: error.message || '读取远程节点响应失败',
          });
        });
        res.on('data', (chunk: Buffer) => {
          if (overflowed) return;
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            overflowed = true;
            res.destroy();
            finish({
              statusCode: res.statusCode ?? 0,
              body: null,
              error: `远程节点响应体积超过上限 (${maxBytes} bytes)`,
            });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (overflowed) return;
          const statusCode = res.statusCode ?? 0;
          let parsed: Record<string, unknown> | null = null;
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            const candidate = JSON.parse(text) as unknown;
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
              parsed = candidate as Record<string, unknown>;
            }
          } catch {
            // Non-JSON responses are allowed to fall through cleanly.
          }
          finish({ statusCode, body: parsed });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`连接超时 (${timeoutMs}ms)`));
    });

    req.on('error', (error) => {
      finish({
        statusCode: 0,
        body: null,
        error: error.message || '无法连接远程节点',
      });
    });

    req.end();
  });
}

function extractRemoteMachineName(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined;
  const machineName = typeof body.machineName === 'string' ? body.machineName.trim() : '';
  if (machineName) return machineName;
  const hostname = typeof body.hostname === 'string' ? body.hostname.trim() : '';
  return hostname || undefined;
}

function extractRemotePlatform(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined;
  const platform = typeof body.platform === 'string' ? body.platform.trim() : '';
  return platform || undefined;
}

function extractRemotePeerId(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined;
  const raw = typeof body.peerId === 'string' ? body.peerId.trim() : '';
  return isValidPeerId(raw) ? raw : undefined;
}

function extractRemoteUrls(body: Record<string, unknown> | null): string[] | undefined {
  if (!body || !Array.isArray(body.urls)) return undefined;
  const valid: string[] = [];
  for (const item of body.urls) {
    if (typeof item !== 'string') continue;
    try {
      const normalized = validateNodeUrl(item);
      if (!valid.includes(normalized)) valid.push(normalized);
    } catch {
      // Skip invalid URLs.
    }
  }
  return valid.length > 0 ? valid : undefined;
}

/** Sends a best-effort reciprocal `POST /api/nodes/peer-handshake` to register this machine on a remote peer. */
export function defaultSendPeerHandshake(
  target: { url: string; token: string; insecureTls: boolean },
  payload: PeerHandshakeInput,
  timeoutMs = 2500,
): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: boolean; statusCode?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const baseUrl = target.url.replace(/\/+$/, '');
    let handshakeUrl: URL;
    try {
      handshakeUrl = new URL(`${baseUrl}/api/nodes/peer-handshake`);
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : 'Invalid node URL' });
      return;
    }

    const bodyText = JSON.stringify(payload);
    const isHttps = handshakeUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      handshakeUrl,
      {
        method: 'POST',
        headers: {
          'X-Node-Token': target.token,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyText),
          Accept: 'application/json',
        },
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !target.insecureTls } : {}),
      },
      (res) => {
        res.resume();
        res.on('error', (err) => {
          finish({ ok: false, error: err.message || 'Peer handshake response error' });
        });
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          finish({
            ok: statusCode >= 200 && statusCode < 300,
            statusCode,
            ...(statusCode >= 200 && statusCode < 300 ? {} : { error: `HTTP ${statusCode}` }),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Peer handshake timed out (${timeoutMs}ms)`));
    });
    req.on('error', (error) => {
      finish({ ok: false, error: error.message || 'Peer handshake failed' });
    });
    req.write(bodyText);
    req.end();
  });
}

/**
 * Probes a remote CloudCLI node via GET /api/nodes/self with X-Node-Token to verify reachability,
 * auth and read `machineName || hostname`. Smoothly falls back to GET /api/auth/user for older nodes.
 */
export async function defaultProbeNode(
  target: { url: string; token: string; insecureTls: boolean },
  timeoutMs = 2500,
): Promise<NodeProbeResult> {
  const startedAt = Date.now();
  const baseUrl = target.url.replace(/\/+$/, '');

  let selfUrl: URL;
  try {
    selfUrl = new URL(`${baseUrl}/api/nodes/self`);
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : 'Invalid node URL',
    };
  }

  const selfRes = await requestJsonGet(selfUrl, target.token, target.insecureTls, timeoutMs);
  if (selfRes.error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: selfRes.error,
    };
  }

  if (selfRes.statusCode >= 200 && selfRes.statusCode < 300) {
    const platform = extractRemotePlatform(selfRes.body);
    const peerId = extractRemotePeerId(selfRes.body);
    const urls = extractRemoteUrls(selfRes.body);
    return {
      ok: true,
      statusCode: selfRes.statusCode,
      latencyMs: Date.now() - startedAt,
      ...(peerId ? { peerId } : {}),
      machineName: extractRemoteMachineName(selfRes.body),
      ...(platform ? { platform } : {}),
      ...(urls ? { urls } : {}),
    };
  }

  if (selfRes.statusCode === 401 || selfRes.statusCode === 403) {
    return {
      ok: false,
      statusCode: selfRes.statusCode,
      latencyMs: Date.now() - startedAt,
      error: `节点配对密钥校验失败 (HTTP ${selfRes.statusCode})`,
    };
  }

  // Smooth fallback for older remote nodes that do not expose /api/nodes/self yet.
  if (selfRes.statusCode === 404) {
    const remainingMs = Math.max(500, timeoutMs - (Date.now() - startedAt));
    const authRes = await requestJsonGet(new URL(`${baseUrl}/api/auth/user`), target.token, target.insecureTls, remainingMs);
    if (authRes.error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: authRes.error,
      };
    }
    if (authRes.statusCode >= 200 && authRes.statusCode < 300) {
      return {
        ok: true,
        statusCode: authRes.statusCode,
        latencyMs: Date.now() - startedAt,
      };
    }
    if (authRes.statusCode === 401 || authRes.statusCode === 403) {
      return {
        ok: false,
        statusCode: authRes.statusCode,
        latencyMs: Date.now() - startedAt,
        error: `节点配对密钥校验失败 (HTTP ${authRes.statusCode})`,
      };
    }
    return {
      ok: false,
      statusCode: authRes.statusCode,
      latencyMs: Date.now() - startedAt,
      error: `节点返回异常状态码 (HTTP ${authRes.statusCode})`,
    };
  }

  return {
    ok: false,
    statusCode: selfRes.statusCode,
    latencyMs: Date.now() - startedAt,
    error: `节点返回异常状态码 (HTTP ${selfRes.statusCode})`,
  };
}

function isValidStoredNode(candidate: unknown): candidate is StoredRemoteNode {
  if (!candidate || typeof candidate !== 'object') return false;
  const record = candidate as Record<string, unknown>;
  return typeof record.id === 'string'
    && record.id.trim().length > 0
    && record.id !== RESERVED_LOCAL_NODE_ID
    && typeof record.url === 'string'
    && typeof record.token === 'string';
}

/** File-backed Hub node registry managing ~/.cloudcli/nodes.json (0600) and live node health probing. */
export function createNodesService(options: NodesServiceOptions = {}) {
  const nodesFilePath = options.nodesFilePath ?? getDefaultNodesFilePath();
  const serverPort = options.serverPort ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const serverProtocol: 'http' | 'https' = options.serverProtocol
    ?? (process.env.FRIDAY_PUBLIC_PROTOCOL?.trim().toLowerCase() === 'https' ? 'https' : 'http');
  const getLocalNodeToken = options.getLocalNodeToken ?? (() => getOrCreateNodeToken());
  const resolveLocalMachineName = options.getLocalMachineName ?? (() => getLocalMachineName());
  const resolveLocalPlatform = options.getLocalPlatform ?? (() => process.platform);
  const resolveLocalLanUrls = options.getLocalLanUrls
    ?? (() => collectLocalLanUrls({ protocol: serverProtocol, port: serverPort }));
  const probeTimeoutMs = options.probeTimeoutMs ?? 2500;
  const probeNode = options.probeNode ?? defaultProbeNode;
  // When unit tests inject a custom probeNode without sendPeerHandshake, avoid making real outbound HTTP requests.
  const sendPeerHandshake: PeerHandshakeSender = options.sendPeerHandshake
    ?? (options.probeNode
      ? async () => ({ ok: false, error: 'Peer handshake disabled for mocked probeNode' })
      : defaultSendPeerHandshake);

  const lastKnownStatus = new Map<string, 'online' | 'offline'>();
  /** Real-time 2-hop reachability table: direct neighbor `peerId` -> Set of remote peerIds it reports as online. */
  const neighborOnlinePeers = new Map<string, Set<string>>();
  const handshakedPeerSignature = new Map<string, { signature: string; attemptedAt: number }>();
  const urlReconcileInFlight = new Set<string>();
  let liveSyncConnectionChecker: ((peerId: string) => boolean) | null = options.hasLiveSyncConnection ?? null;
  let fallbackSelfId: string | null = null;
  let cachedStore: {
    exists: boolean;
    mtimeMs: number;
    size: number;
    ino: number;
    payload: NodesFilePayload;
  } | null = null;

  function cloneStorePayload(payload: NodesFilePayload): NodesFilePayload {
    return {
      ...(payload.selfId ? { selfId: payload.selfId } : {}),
      ...(payload.localName ? { localName: payload.localName } : {}),
      nodes: payload.nodes.map((node) => ({ ...node })),
    };
  }

  function readStore(): NodesFilePayload {
    try {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(nodesFilePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          cachedStore = { exists: false, mtimeMs: 0, size: 0, ino: 0, payload: { nodes: [] } };
          return { nodes: [] };
        }
        throw err;
      }

      if (
        cachedStore
        && cachedStore.exists
        && cachedStore.mtimeMs === stat.mtimeMs
        && cachedStore.size === stat.size
        && cachedStore.ino === stat.ino
      ) {
        return cloneStorePayload(cachedStore.payload);
      }

      const raw = fs.readFileSync(nodesFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<NodesFilePayload>;
      const selfId = isValidPeerId(parsed.selfId) ? parsed.selfId.trim() : undefined;
      const localName = typeof parsed.localName === 'string' && parsed.localName.trim()
        ? parsed.localName.trim()
        : undefined;
      const nodes = Array.isArray(parsed.nodes)
        ? parsed.nodes
          .filter(isValidStoredNode)
          .map((node) => {
            const peerId = (isValidPeerId(node.peerId) ? node.peerId.trim() : node.id.trim());
            return {
              id: peerId,
              peerId,
              ...(typeof node.name === 'string' && node.name.trim() ? { name: node.name.trim() } : {}),
              ...(typeof node.remoteHostname === 'string' && node.remoteHostname.trim()
                ? { remoteHostname: node.remoteHostname.trim() }
                : {}),
              ...(typeof node.platform === 'string' && node.platform.trim()
                ? { platform: node.platform.trim() }
                : {}),
              url: node.url.trim().replace(/\/+$/, ''),
              token: node.token.trim(),
              insecureTls: typeof node.insecureTls === 'boolean' ? node.insecureTls : true,
              createdAt: typeof node.createdAt === 'string' ? node.createdAt : new Date().toISOString(),
              updatedAt: typeof node.updatedAt === 'string' ? node.updatedAt : new Date().toISOString(),
            };
          })
        : [];
      const payload: NodesFilePayload = {
        ...(selfId ? { selfId } : {}),
        ...(localName ? { localName } : {}),
        nodes,
      };
      cachedStore = {
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        ino: stat.ino,
        payload,
      };
      return cloneStorePayload(payload);
    } catch {
      cachedStore = null;
      return { nodes: [] };
    }
  }

  function writeStore(store: NodesFilePayload): void {
    const dir = path.dirname(nodesFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const persistedSelfId = isValidPeerId(store.selfId) ? store.selfId.trim() : fallbackSelfId;
    const payload: NodesFilePayload = {
      ...(persistedSelfId ? { selfId: persistedSelfId } : {}),
      ...(store.localName?.trim() ? { localName: store.localName.trim() } : {}),
      nodes: store.nodes.map((node) => ({ ...node })),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const tmpPath = `${nodesFilePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmpPath, serialized, {
        encoding: 'utf8',
        mode: 0o600,
      });
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(tmpPath, 0o600);
        } catch {
          // Best-effort permission tightening.
        }
      }
      fs.renameSync(tmpPath, nodesFilePath);
      try {
        const stat = fs.statSync(nodesFilePath);
        cachedStore = {
          exists: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          ino: stat.ino,
          payload: cloneStorePayload(payload),
        };
      } catch {
        cachedStore = null;
      }
    } catch (error) {
      cachedStore = null;
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Ignore temp cleanup failure.
      }
      throw error;
    }
  }

  function getSelfId(): string {
    const explicitOpt = options.selfId?.trim();
    if (isValidPeerId(explicitOpt)) {
      return explicitOpt;
    }
    const envOverride = process.env.FRIDAY_SELF_NODE_ID?.trim();
    if (isValidPeerId(envOverride)) {
      return envOverride;
    }
    const store = readStore();
    if (isValidPeerId(store.selfId)) {
      fallbackSelfId = store.selfId.trim();
      return fallbackSelfId;
    }
    if (!fallbackSelfId) {
      fallbackSelfId = `node-${crypto.randomBytes(6).toString('hex')}`;
    }
    try {
      writeStore({
        ...store,
        selfId: fallbackSelfId,
      });
    } catch {
      // Fall back to in-memory selfId if filesystem is temporarily read-only.
    }
    return fallbackSelfId;
  }

  function getLocalLanUrls(): string[] {
    const urls = resolveLocalLanUrls();
    const normalized: string[] = [];
    for (const candidate of urls) {
      try {
        const valid = validateNodeUrl(candidate);
        if (!normalized.includes(valid)) {
          normalized.push(valid);
        }
      } catch {
        // Skip invalid URLs.
      }
    }
    return normalized;
  }

  const changeListeners = new Set<(nodes: StoredRemoteNode[]) => void>();
  const statusListeners = new Set<(event: NodeStatusChangedEvent) => void>();
  const peerHandshakeListeners = new Set<
    (node: StoredRemoteNode, status: 'online' | 'offline') => void
  >();
  const unpairListeners = new Set<(peerId: string) => void>();
  const selfNodeUpdatedListeners = new Set<
    (info: { peerId: string; displayName: string; platform: string }) => void
  >();

  function emitNodesChanged(nodes: StoredRemoteNode[]): void {
    const snapshot = nodes.map((node) => ({ ...node }));
    for (const listener of [...changeListeners]) {
      try {
        listener(snapshot);
      } catch (error) {
        console.warn(
          '[WARN] Nodes change listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  function emitNodeStatusChanged(event: NodeStatusChangedEvent): void {
    for (const listener of [...statusListeners]) {
      try {
        listener(event);
      } catch (error) {
        console.warn(
          '[WARN] Nodes status listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  function emitPeerHandshake(node: StoredRemoteNode, status: 'online' | 'offline'): void {
    const snapshot = { ...node };
    for (const listener of [...peerHandshakeListeners]) {
      try {
        listener(snapshot, status);
      } catch (error) {
        console.warn(
          '[WARN] Nodes peer handshake listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  function emitNodeUnpaired(peerId: string): void {
    for (const listener of [...unpairListeners]) {
      try {
        listener(peerId);
      } catch (error) {
        console.warn(
          '[WARN] Nodes unpair listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  function emitSelfNodeUpdated(info: { peerId: string; displayName: string; platform: string }): void {
    for (const listener of [...selfNodeUpdatedListeners]) {
      try {
        listener(info);
      } catch (error) {
        console.warn(
          '[WARN] Self node updated listener failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  function listStoredRemoteNodes(): StoredRemoteNode[] {
    return readStore().nodes.map((node) => ({ ...node }));
  }

  function listPairedPeerIds(): string[] {
    return readStore().nodes.map((node) => node.peerId || node.id);
  }

  function isLocalPeerId(peerId: string | null | undefined): boolean {
    if (typeof peerId !== 'string') return false;
    return peerId.trim() === getSelfId();
  }

  function setLiveSyncConnectionChecker(checker: ((peerId: string) => boolean) | null): void {
    liveSyncConnectionChecker = checker;
  }

  function hasLiveSyncConnection(nodeId: string): boolean {
    const trimmed = nodeId.trim();
    if (!trimmed || trimmed === getSelfId() || !liveSyncConnectionChecker) return false;
    const matched = readStore().nodes.find((item) => item.id === trimmed || item.peerId === trimmed) ?? null;
    const resolvedPeerId = matched?.peerId || matched?.id || trimmed;
    try {
      return Boolean(liveSyncConnectionChecker(resolvedPeerId));
    } catch {
      return false;
    }
  }

  /**
   * Resolves effective node online/offline status after a single HTTP probe:
   * if the probe timed out/failed but the peer still has a live `/ws/group-sync` WS connection,
   * keep it `'online'` so transient HTTP congestion never triggers false offline greyout.
   */
  function resolveStatusAfterProbe(peerId: string, probeOk: boolean): 'online' | 'offline' {
    if (probeOk) return 'online';
    return hasLiveSyncConnection(peerId) ? 'online' : 'offline';
  }

  function isPeerOnline(peerId: string): boolean {
    const trimmed = peerId.trim();
    if (!trimmed) return false;
    if (trimmed === getSelfId()) return true;
    return lastKnownStatus.get(trimmed) === 'online' || hasLiveSyncConnection(trimmed);
  }

  /** Updates the set of online neighbor peerIds reported by a directly-connected neighbor over `/ws/group-sync`. */
  function updatePeerOnlineNeighbors(reporterPeerId: string, onlineNeighborPeerIds: readonly string[]): boolean {
    const reporter = reporterPeerId.trim();
    const selfId = getSelfId();
    if (!reporter || reporter === selfId) return false;

    const nextSet = new Set<string>();
    for (const raw of onlineNeighborPeerIds) {
      if (typeof raw !== 'string') continue;
      const pid = raw.trim();
      if (!pid || pid === selfId || pid === reporter || !isValidPeerId(pid)) continue;
      nextSet.add(pid);
    }

    const prevSet = neighborOnlinePeers.get(reporter);
    const same = Boolean(
      prevSet
      && prevSet.size === nextSet.size
      && [...nextSet].every((pid) => prevSet.has(pid)),
    );
    if (same) return false;

    if (nextSet.size === 0) {
      neighborOnlinePeers.delete(reporter);
    } else {
      neighborOnlinePeers.set(reporter, nextSet);
    }
    return true;
  }

  function clearPeerOnlineNeighbors(reporterPeerId: string): boolean {
    const reporter = reporterPeerId.trim();
    if (!reporter) return false;
    return neighborOnlinePeers.delete(reporter);
  }

  /** Lists all directly known remote peerIds currently online (1-hop). */
  function listOnlineDirectPeerIds(): string[] {
    const selfId = getSelfId();
    const candidates = new Set<string>();
    for (const node of readStore().nodes) {
      const pid = (node.peerId || node.id || '').trim();
      if (pid && pid !== selfId) candidates.add(pid);
    }
    for (const [pid, status] of lastKnownStatus.entries()) {
      if (status === 'online' && pid && pid !== selfId) {
        candidates.add(pid);
      }
    }
    const online: string[] = [];
    for (const pid of candidates) {
      if (isPeerOnline(pid)) {
        online.push(pid);
      }
    }
    return online.sort();
  }

  /**
   * Returns true if `peerId` is self, directly online (1-hop), OR reported as online by at least
   * one currently-online direct neighbor (2-hop relay, e.g. Win <-> Mac <-> Xiaoxin).
   */
  function isPeerReachable(peerId: string): boolean {
    const trimmed = peerId.trim();
    if (!trimmed) return false;
    if (trimmed === getSelfId()) return true;
    if (isPeerOnline(trimmed)) return true;
    for (const [reporterPeerId, reportedPeers] of neighborOnlinePeers.entries()) {
      if (reportedPeers.has(trimmed) && isPeerOnline(reporterPeerId)) {
        return true;
      }
    }
    return false;
  }

  /** Lists all currently reachable remote peerIds (1-hop direct + active 2-hop via online neighbors). */
  function listReachableRemotePeerIds(): string[] {
    const selfId = getSelfId();
    const reachable = new Set<string>(listOnlineDirectPeerIds());
    for (const [reporterPeerId, reportedPeers] of neighborOnlinePeers.entries()) {
      if (!isPeerOnline(reporterPeerId)) continue;
      for (const pid of reportedPeers) {
        if (pid && pid !== selfId) {
          reachable.add(pid);
        }
      }
    }
    return [...reachable].sort();
  }

  function onNodesChanged(listener: (nodes: StoredRemoteNode[]) => void): () => void {
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
    };
  }

  function onNodeStatusChanged(listener: (event: NodeStatusChangedEvent) => void): () => void {
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  }

  function onPeerHandshake(
    listener: (node: StoredRemoteNode, status: 'online' | 'offline') => void,
  ): () => void {
    peerHandshakeListeners.add(listener);
    return () => {
      peerHandshakeListeners.delete(listener);
    };
  }

  function onNodeUnpaired(listener: (peerId: string) => void): () => void {
    unpairListeners.add(listener);
    return () => {
      unpairListeners.delete(listener);
    };
  }

  function onSelfNodeUpdated(
    listener: (info: { peerId: string; displayName: string; platform: string }) => void,
  ): () => void {
    selfNodeUpdatedListeners.add(listener);
    return () => {
      selfNodeUpdatedListeners.delete(listener);
    };
  }

  /**
   * Updates the in-memory `lastKnownStatus` for a remote peer (strictly keyed by `peerId`)
   * and immediately emits `onNodeStatusChanged` whenever the status transitions.
   */
  function markNodeStatus(nodeId: string, status: 'online' | 'offline'): boolean {
    const trimmed = nodeId.trim();
    if (!trimmed || trimmed === getSelfId()) return false;
    const matched = readStore().nodes.find((item) => item.id === trimmed || item.peerId === trimmed) ?? null;
    const resolvedId = matched?.peerId ?? matched?.id ?? trimmed;
    const previousStatus = lastKnownStatus.get(resolvedId);
    lastKnownStatus.set(resolvedId, status);
    if (status === 'offline') {
      neighborOnlinePeers.delete(resolvedId);
    }
    if (previousStatus === status) {
      return false;
    }
    emitNodeStatusChanged({
      nodeId: resolvedId,
      peerId: resolvedId,
      status,
      ...(previousStatus ? { previousStatus } : {}),
    });
    return true;
  }

  function buildLocalNodeInfo(localName?: string): PublicNodeInfo {
    const selfId = getSelfId();
    const machineName = resolveLocalMachineName();
    const customName = typeof localName === 'string' && localName.trim() ? localName.trim() : undefined;
    return {
      id: selfId,
      peerId: selfId,
      ...(customName ? { name: customName } : {}),
      displayName: customName || machineName,
      machineName,
      platform: resolveLocalPlatform(),
      urls: getLocalLanUrls(),
      status: 'online',
      isLocal: true,
      hostname: os.hostname(),
    };
  }

  function getStoredNodeById(nodeId: string): StoredRemoteNode | null {
    const trimmed = nodeId.trim();
    if (!trimmed || trimmed === getSelfId()) return null;
    return readStore().nodes.find((item) => item.id === trimmed || item.peerId === trimmed) ?? null;
  }

  function getLastKnownStatus(nodeId: string): 'online' | 'offline' | undefined {
    return lastKnownStatus.get(nodeId.trim());
  }

  function getSelfPairingInfo(): SelfPairingInfo {
    const selfId = getSelfId();
    return {
      id: selfId,
      peerId: selfId,
      machineName: resolveLocalMachineName(),
      hostname: os.hostname(),
      platform: resolveLocalPlatform(),
      port: serverPort,
      urls: getLocalLanUrls(),
      nodeToken: getLocalNodeToken(),
    };
  }

  function buildOutboundHandshakePayload(): PeerHandshakeInput {
    const lanUrls = getLocalLanUrls();
    const urls = lanUrls.length > 0 ? lanUrls : [`${serverProtocol}://127.0.0.1:${serverPort}`];
    const store = readStore();
    return {
      peerId: getSelfId(),
      ...(store.localName ? { name: store.localName } : {}),
      remoteHostname: resolveLocalMachineName(),
      platform: resolveLocalPlatform(),
      urls,
      token: getLocalNodeToken(),
      insecureTls: serverProtocol === 'https',
    };
  }

  async function triggerPeerHandshake(
    node: StoredRemoteNode,
    options?: { force?: boolean },
  ): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
    const payload = buildOutboundHandshakePayload();
    const signature = `${node.url}|${payload.urls.join(',')}|${payload.remoteHostname ?? ''}`;
    const prev = handshakedPeerSignature.get(node.id);
    const now = Date.now();
    if (!options?.force && prev && prev.signature === signature && now - prev.attemptedAt < 60_000) {
      return { ok: true };
    }
    handshakedPeerSignature.set(node.id, { signature, attemptedAt: now });
    try {
      const result = await sendPeerHandshake(
        { url: node.url, token: node.token, insecureTls: node.insecureTls },
        payload,
        probeTimeoutMs,
      );
      if (!result.ok) {
        // Allow retry after a shorter backoff if handshake failed (except 404 on legacy peers).
        if (result.statusCode !== 404) {
          handshakedPeerSignature.set(node.id, { signature, attemptedAt: now - 45_000 });
        }
      }
      return result;
    } catch (error) {
      handshakedPeerSignature.set(node.id, { signature, attemptedAt: now - 45_000 });
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function listNodes(): Promise<PublicNodeInfo[]> {
    const store = readStore();

    const metadataPatches = new Map<
      string,
      { url: string; peerId?: string; remoteHostname?: string; platform?: string }
    >();
    const onlinePeersToHandshake: StoredRemoteNode[] = [];
    const probedPairs = await Promise.all(
      store.nodes.map(async (node) => {
        const probe = await probeNode(
          { url: node.url, token: node.token, insecureTls: node.insecureTls },
          probeTimeoutMs,
        );
        const discoveredPeerId = probe.ok && isValidPeerId(probe.peerId) && probe.peerId !== getSelfId()
          ? probe.peerId.trim()
          : undefined;
        const discoveredHostname = probe.ok && probe.machineName?.trim() ? probe.machineName.trim() : undefined;
        const discoveredPlatform = probe.ok && probe.platform?.trim() ? probe.platform.trim() : undefined;
        let effectiveNode = node;
        const patch: { url: string; peerId?: string; remoteHostname?: string; platform?: string } = { url: node.url };
        let changed = false;
        if (discoveredPeerId && discoveredPeerId !== node.peerId) {
          changed = true;
          patch.peerId = discoveredPeerId;
          effectiveNode = { ...effectiveNode, id: discoveredPeerId, peerId: discoveredPeerId };
        }
        const resolvedPeerId = effectiveNode.peerId || effectiveNode.id;
        const status: 'online' | 'offline' = resolveStatusAfterProbe(resolvedPeerId, probe.ok);
        markNodeStatus(resolvedPeerId, status);
        if (discoveredHostname && discoveredHostname !== node.remoteHostname) {
          changed = true;
          patch.remoteHostname = discoveredHostname;
          effectiveNode = { ...effectiveNode, remoteHostname: discoveredHostname };
        }
        if (discoveredPlatform && discoveredPlatform !== node.platform) {
          changed = true;
          patch.platform = discoveredPlatform;
          effectiveNode = { ...effectiveNode, platform: discoveredPlatform };
        }
        if (changed) {
          metadataPatches.set(node.id, patch);
        }
        if (probe.ok) {
          onlinePeersToHandshake.push(effectiveNode);
        }
        return {
          stored: effectiveNode,
          publicInfo: sanitizeRemoteNode(effectiveNode, status),
        };
      }),
    );

    if (metadataPatches.size > 0) {
      try {
        // Re-read the latest store before patching so concurrent createNode/updateNode/deleteNode
        // calls that landed while probes were in flight are never overwritten (lost-update fix).
        const latestStore = readStore();
        let latestChanged = false;
        const mergedNodes = latestStore.nodes.map((current) => {
          const patch = metadataPatches.get(current.id);
          if (!patch || current.url !== patch.url) {
            return current;
          }
          const nextPeerId = patch.peerId ?? current.peerId ?? current.id;
          const nextHostname = patch.remoteHostname ?? current.remoteHostname;
          const nextPlatform = patch.platform ?? current.platform;
          if (
            nextPeerId === current.id
            && nextPeerId === current.peerId
            && nextHostname === current.remoteHostname
            && nextPlatform === current.platform
          ) {
            return current;
          }
          latestChanged = true;
          return {
            ...current,
            id: nextPeerId,
            peerId: nextPeerId,
            ...(nextHostname ? { remoteHostname: nextHostname } : {}),
            ...(nextPlatform ? { platform: nextPlatform } : {}),
          };
        });
        if (latestChanged) {
          writeStore({
            ...latestStore,
            nodes: mergedNodes,
          });
          emitNodesChanged(mergedNodes);
        }
      } catch {
        // Non-fatal: still return freshly probed remote metadata in memory.
      }
    }

    // Best-effort background reciprocal handshake for reachable peers (rate-limited per peer+URL).
    for (const peerNode of onlinePeersToHandshake) {
      void triggerPeerHandshake(peerNode);
    }

    const latestLocalName = readStore().localName;
    const localNode = buildLocalNodeInfo(latestLocalName);
    return [localNode, ...probedPairs.map((item) => item.publicInfo)];
  }

  async function createNode(input: CreateRemoteNodeInput): Promise<PublicNodeInfo> {
    const url = validateNodeUrl(input.url);
    const token = typeof input.token === 'string' ? input.token.trim() : '';
    if (!token) {
      throw new AppError('Node pairing token is required', { code: 'INVALID_NODE_TOKEN', statusCode: 400 });
    }
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined;
    const insecureTls = input.insecureTls === true;
    const now = new Date().toISOString();

    const probe = await probeNode({ url, token, insecureTls }, probeTimeoutMs).catch(
      (): NodeProbeResult => ({ ok: false, latencyMs: 0 }),
    );
    const discoveredPeerId = probe.ok && isValidPeerId(probe.peerId) ? probe.peerId.trim() : undefined;
    if (discoveredPeerId && discoveredPeerId === getSelfId()) {
      throw new AppError('Cannot pair this machine with itself', {
        code: 'SELF_NODE_NOT_ALLOWED',
        statusCode: 400,
      });
    }
    const discoveredHostname = probe.ok && probe.machineName?.trim() ? probe.machineName.trim() : undefined;
    const discoveredPlatform = probe.ok && probe.platform?.trim() ? probe.platform.trim() : undefined;

    const store = readStore();
    const existingIndex = store.nodes.findIndex((item) =>
      (discoveredPeerId && (item.id === discoveredPeerId || item.peerId === discoveredPeerId))
      || item.url === url,
    );

    let saved: StoredRemoteNode;
    let nextNodes: StoredRemoteNode[];
    if (existingIndex >= 0) {
      const existing = store.nodes[existingIndex];
      const nextId = discoveredPeerId ?? existing.id;
      const nextName = name ?? existing.name;
      saved = {
        ...existing,
        id: nextId,
        peerId: nextId,
        ...(nextName ? { name: nextName } : {}),
        ...(discoveredHostname ? { remoteHostname: discoveredHostname } : {}),
        ...(discoveredPlatform ? { platform: discoveredPlatform } : {}),
        url,
        token,
        insecureTls,
        updatedAt: now,
      };
      if (!nextName) {
        delete saved.name;
      }
      nextNodes = store.nodes.map((item, idx) => (idx === existingIndex ? saved : item));
      if (existing.id !== saved.id) {
        lastKnownStatus.delete(existing.id);
      }
    } else {
      const nextId = discoveredPeerId ?? `node-${crypto.randomBytes(6).toString('hex')}`;
      saved = {
        id: nextId,
        peerId: nextId,
        ...(name ? { name } : {}),
        ...(discoveredHostname ? { remoteHostname: discoveredHostname } : {}),
        ...(discoveredPlatform ? { platform: discoveredPlatform } : {}),
        url,
        token,
        insecureTls,
        createdAt: now,
        updatedAt: now,
      };
      nextNodes = [...store.nodes, saved];
    }

    writeStore({ ...store, nodes: nextNodes });
    const status: 'online' | 'offline' = resolveStatusAfterProbe(saved.peerId || saved.id, probe.ok);
    markNodeStatus(saved.id, status);
    emitNodesChanged(nextNodes);

    if (probe.ok) {
      // Reciprocal P2P handshake: register this machine on the paired remote peer (best-effort).
      await triggerPeerHandshake(saved, { force: true });
    }

    return sanitizeRemoteNode(saved, status);
  }

  async function handlePeerHandshake(input: PeerHandshakeInput): Promise<PeerHandshakeResult> {
    const rawPeerId = typeof input.peerId === 'string' ? input.peerId.trim() : '';
    if (!isValidPeerId(rawPeerId)) {
      throw new AppError('Valid peerId is required for peer handshake', {
        code: 'INVALID_PEER_ID',
        statusCode: 400,
      });
    }
    const selfId = getSelfId();
    if (rawPeerId === selfId) {
      throw new AppError('Self peer handshake is not allowed', {
        code: 'SELF_HANDSHAKE_REJECTED',
        statusCode: 400,
      });
    }

    const token = typeof input.token === 'string' ? input.token.trim() : '';
    if (!token) {
      throw new AppError('Peer token is required for peer handshake', {
        code: 'INVALID_NODE_TOKEN',
        statusCode: 400,
      });
    }

    const rawUrls = Array.isArray(input.urls) ? input.urls : [];
    const validUrls: string[] = [];
    for (const candidate of rawUrls) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      try {
        const normalized = validateNodeUrl(candidate);
        if (!validUrls.includes(normalized)) {
          validUrls.push(normalized);
        }
      } catch {
        // Ignore malformed candidate URLs.
      }
    }
    if (validUrls.length === 0) {
      throw new AppError('At least one valid http/https URL is required for peer handshake', {
        code: 'INVALID_NODE_URL',
        statusCode: 400,
      });
    }

    const insecureTls = input.insecureTls !== undefined ? Boolean(input.insecureTls) : true;
    let chosenUrl = validUrls[0];
    let probeOk = false;
    let probedHostname: string | undefined;
    let probedPlatform: string | undefined;

    for (const candidateUrl of validUrls) {
      const probe = await probeNode({ url: candidateUrl, token, insecureTls }, probeTimeoutMs).catch(
        (): NodeProbeResult => ({ ok: false, latencyMs: 0 }),
      );
      if (probe.ok) {
        chosenUrl = candidateUrl;
        probeOk = true;
        probedHostname = probe.machineName?.trim() || undefined;
        probedPlatform = probe.platform?.trim() || undefined;
        break;
      }
    }

    const incomingName = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined;
    const incomingHostname =
      probedHostname
      || (typeof input.remoteHostname === 'string' && input.remoteHostname.trim() ? input.remoteHostname.trim() : undefined)
      || incomingName;
    const incomingPlatform =
      probedPlatform
      || (typeof input.platform === 'string' && input.platform.trim() ? input.platform.trim() : undefined);

    const now = new Date().toISOString();
    const store = readStore();
    const existingIndex = store.nodes.findIndex((item) =>
      item.id === rawPeerId
      || item.peerId === rawPeerId
      || validUrls.includes(item.url),
    );

    let saved: StoredRemoteNode;
    let nextNodes: StoredRemoteNode[];
    let changed = false;

    if (existingIndex >= 0) {
      const existing = store.nodes[existingIndex];
      const nextName = existing.name || incomingName;
      const nextHostname = incomingHostname ?? existing.remoteHostname;
      const nextPlatform = incomingPlatform ?? existing.platform;
      // Never overwrite an already-stored working URL with an unreachable candidate when probe fails.
      const nextUrl = probeOk ? chosenUrl : existing.url;
      const nextInsecureTls = probeOk ? insecureTls : existing.insecureTls;
      saved = {
        ...existing,
        id: rawPeerId,
        peerId: rawPeerId,
        ...(nextName ? { name: nextName } : {}),
        ...(nextHostname ? { remoteHostname: nextHostname } : {}),
        ...(nextPlatform ? { platform: nextPlatform } : {}),
        url: nextUrl,
        token,
        insecureTls: nextInsecureTls,
        updatedAt: now,
      };
      changed =
        existing.id !== saved.id
        || existing.peerId !== saved.peerId
        || existing.url !== saved.url
        || existing.token !== saved.token
        || existing.insecureTls !== saved.insecureTls
        || existing.remoteHostname !== saved.remoteHostname
        || existing.platform !== saved.platform
        || existing.name !== saved.name;
      nextNodes = store.nodes.map((item, idx) => (idx === existingIndex ? saved : item));
      if (existing.id !== saved.id) {
        lastKnownStatus.delete(existing.id);
      }
    } else {
      saved = {
        id: rawPeerId,
        peerId: rawPeerId,
        ...(incomingName ? { name: incomingName } : {}),
        ...(incomingHostname ? { remoteHostname: incomingHostname } : {}),
        ...(incomingPlatform ? { platform: incomingPlatform } : {}),
        url: chosenUrl,
        token,
        insecureTls,
        createdAt: now,
        updatedAt: now,
      };
      nextNodes = [...store.nodes, saved];
      changed = true;
    }

    const status: 'online' | 'offline' = resolveStatusAfterProbe(saved.peerId || saved.id, probeOk);
    markNodeStatus(saved.id, status);
    if (changed) {
      writeStore({ ...store, nodes: nextNodes });
      emitNodesChanged(nextNodes);
    }
    emitPeerHandshake(saved, status);

    return {
      ok: true,
      node: sanitizeRemoteNode(saved, status),
      self: {
        peerId: selfId,
        machineName: resolveLocalMachineName(),
        hostname: os.hostname(),
        platform: resolveLocalPlatform(),
        urls: getLocalLanUrls(),
      },
    };
  }

  async function refreshPairedNodeUrl(
    nodeId: string,
    nextRawUrl: string,
    meta?: { machineName?: string; platform?: string; peerId?: string },
  ): Promise<PublicNodeInfo | null> {
    const nextUrl = validateNodeUrl(nextRawUrl);
    const store = readStore();
    const index = store.nodes.findIndex((item) => item.id === nodeId || item.peerId === nodeId);
    if (index < 0) return null;

    const existing = store.nodes[index];
    const nextHostname = meta?.machineName?.trim() || existing.remoteHostname;
    const nextPlatform = meta?.platform?.trim() || existing.platform;
    const nextPeerId = isValidPeerId(meta?.peerId) ? meta.peerId.trim() : existing.peerId;
    const changed =
      existing.url !== nextUrl
      || existing.remoteHostname !== nextHostname
      || existing.platform !== nextPlatform
      || existing.peerId !== nextPeerId;

    const updated: StoredRemoteNode = {
      ...existing,
      ...(nextPeerId ? { peerId: nextPeerId } : {}),
      ...(nextHostname ? { remoteHostname: nextHostname } : {}),
      ...(nextPlatform ? { platform: nextPlatform } : {}),
      url: nextUrl,
      updatedAt: changed ? new Date().toISOString() : existing.updatedAt,
    };

    markNodeStatus(updated.id, 'online');
    if (changed) {
      const nextNodes = store.nodes.map((item, idx) => (idx === index ? updated : item));
      writeStore({ ...store, nodes: nextNodes });
      emitNodesChanged(nextNodes);
    }

    void triggerPeerHandshake(updated, { force: changed });
    return sanitizeRemoteNode(updated, 'online');
  }

  function normalizeRemoteIpAddress(raw?: string): string | null {
    if (typeof raw !== 'string') return null;
    let clean = raw.trim();
    if (!clean) return null;
    if (clean.startsWith('::ffff:')) {
      clean = clean.slice('::ffff:'.length);
    }
    if (clean.startsWith('[') && clean.endsWith(']')) {
      clean = clean.slice(1, -1);
    }
    const zoneIdx = clean.indexOf('%');
    if (zoneIdx > 0) {
      clean = clean.slice(0, zoneIdx);
    }
    if (!clean || clean === '0.0.0.0' || clean === '::') return null;
    return clean;
  }

  function isLoopbackHost(host: string): boolean {
    const lower = host.toLowerCase();
    return lower === 'localhost' || lower === '::1' || lower.startsWith('127.');
  }

  /**
   * B32: Fast IP-change recovery on inbound/outbound `/ws/group-sync` handshakes.
   * When a paired peer reconnects from a new IP or advertises updated URLs, probes the new
   * candidate(s) (verifying token + peerId) and atomically updates `nodes.json` in seconds
   * instead of waiting 25s-120s for periodic probing.
   */
  async function reconcilePeerUrlsFromSync(
    peerId: string,
    candidateUrls: readonly string[],
    options?: { remoteAddress?: string },
  ): Promise<boolean> {
    const cleanPeerId = peerId.trim();
    if (!cleanPeerId || cleanPeerId === getSelfId()) return false;
    const existing = getStoredNodeById(cleanPeerId);
    if (!existing) return false;
    if (urlReconcileInFlight.has(cleanPeerId)) return false;

    let existingParsed: URL;
    try {
      existingParsed = new URL(existing.url);
    } catch {
      return false;
    }
    const existingHost = existingParsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const remoteIp = normalizeRemoteIpAddress(options?.remoteAddress);
    const remoteIpUsable = Boolean(
      remoteIp && (!isLoopbackHost(remoteIp) || isLoopbackHost(existingHost)),
    );
    const remoteIpDiffers = Boolean(remoteIpUsable && remoteIp!.toLowerCase() !== existingHost);

    const validPeerUrls: string[] = [];
    for (const raw of candidateUrls) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      try {
        const normalized = validateNodeUrl(raw);
        if (!validPeerUrls.includes(normalized)) {
          validPeerUrls.push(normalized);
        }
      } catch {
        // Ignore malformed candidate URLs.
      }
    }

    const advertisedChanged = validPeerUrls.length > 0 && !validPeerUrls.includes(existing.url);
    if (!remoteIpDiffers && !advertisedChanged) {
      return false;
    }

    const probeOrder: string[] = [];
    const pushCandidate = (url: string) => {
      if (url === existing.url || probeOrder.includes(url)) return;
      probeOrder.push(url);
    };

    if (remoteIpDiffers && remoteIp) {
      // 1. Prefer an advertised URL whose hostname matches the live TCP socket remoteAddress.
      for (const candidate of validPeerUrls) {
        try {
          const host = new URL(candidate).hostname.replace(/^\[|\]$/g, '').toLowerCase();
          if (host === remoteIp.toLowerCase()) {
            pushCandidate(candidate);
          }
        } catch {
          // Ignore parse errors.
        }
      }
      // 2. Also synthesize a candidate from the live socket IP + stored protocol/port/pathname.
      const hostSegment = remoteIp.includes(':') ? `[${remoteIp}]` : remoteIp;
      const portSegment = existingParsed.port ? `:${existingParsed.port}` : '';
      const pathSegment = existingParsed.pathname.replace(/\/+$/, '');
      try {
        pushCandidate(validateNodeUrl(`${existingParsed.protocol}//${hostSegment}${portSegment}${pathSegment}`));
      } catch {
        // Ignore invalid synthesized URL.
      }
    }

    for (const candidate of validPeerUrls) {
      pushCandidate(candidate);
    }

    if (probeOrder.length === 0) return false;

    urlReconcileInFlight.add(cleanPeerId);
    try {
      for (const candidateUrl of probeOrder) {
        const probe = await probeNode(
          { url: candidateUrl, token: existing.token, insecureTls: existing.insecureTls },
          probeTimeoutMs,
        ).catch((): NodeProbeResult => ({ ok: false, latencyMs: 0 }));

        if (!probe.ok) continue;
        if (probe.peerId && isValidPeerId(probe.peerId) && probe.peerId.trim() !== cleanPeerId) {
          continue;
        }

        const latestStore = readStore();
        const idx = latestStore.nodes.findIndex(
          (item) => item.id === cleanPeerId || item.peerId === cleanPeerId,
        );
        if (idx < 0) return false;
        const current = latestStore.nodes[idx];
        const nextHostname = probe.machineName?.trim() || current.remoteHostname;
        const nextPlatform = probe.platform?.trim() || current.platform;
        if (
          current.url === candidateUrl
          && current.remoteHostname === nextHostname
          && current.platform === nextPlatform
        ) {
          return false;
        }
        const updated: StoredRemoteNode = {
          ...current,
          url: candidateUrl,
          ...(nextHostname ? { remoteHostname: nextHostname } : {}),
          ...(nextPlatform ? { platform: nextPlatform } : {}),
          updatedAt: new Date().toISOString(),
        };
        const nextNodes = latestStore.nodes.map((item, i) => (i === idx ? updated : item));
        writeStore({ ...latestStore, nodes: nextNodes });
        markNodeStatus(cleanPeerId, 'online');
        emitNodesChanged(nextNodes);
        return true;
      }
      return false;
    } finally {
      urlReconcileInFlight.delete(cleanPeerId);
    }
  }

  async function syncPairedPeersOnBoot(): Promise<void> {
    const stored = listStoredRemoteNodes();
    if (stored.length === 0) return;
    await Promise.allSettled(
      stored.map(async (node) => {
        const probe = await probeNode(
          { url: node.url, token: node.token, insecureTls: node.insecureTls },
          probeTimeoutMs,
        );
        const bootPeerId = node.peerId || node.id;
        markNodeStatus(bootPeerId, resolveStatusAfterProbe(bootPeerId, probe.ok));
        if (!probe.ok) return;

        const discoveredPeerId = isValidPeerId(probe.peerId) && probe.peerId !== getSelfId()
          ? probe.peerId.trim()
          : undefined;
        const discoveredHostname = probe.machineName?.trim() || undefined;
        const discoveredPlatform = probe.platform?.trim() || undefined;

        if (
          (discoveredPeerId && discoveredPeerId !== node.peerId)
          || (discoveredHostname && discoveredHostname !== node.remoteHostname)
          || (discoveredPlatform && discoveredPlatform !== node.platform)
        ) {
          try {
            const latestStore = readStore();
            const merged = latestStore.nodes.map((item) => (
              item.id === node.id
                ? {
                    ...item,
                    ...(discoveredPeerId ? { peerId: discoveredPeerId } : {}),
                    ...(discoveredHostname ? { remoteHostname: discoveredHostname } : {}),
                    ...(discoveredPlatform ? { platform: discoveredPlatform } : {}),
                  }
                : item
            ));
            writeStore({ ...latestStore, nodes: merged });
            emitNodesChanged(merged);
          } catch {
            // Best-effort metadata sync.
          }
        }

        await triggerPeerHandshake(node, { force: true });
      }),
    );
  }

  function updateNode(nodeId: string, patch: UpdateRemoteNodeInput): PublicNodeInfo {
    const store = readStore();
    const selfId = getSelfId();
    if (nodeId === selfId) {
      const nextLocalName = patch.name !== undefined
        ? (patch.name.trim() || undefined)
        : store.localName;
      writeStore({
        ...store,
        ...(nextLocalName ? { localName: nextLocalName } : {}),
        nodes: store.nodes,
      });
      emitNodesChanged(store.nodes);
      const localInfo = buildLocalNodeInfo(nextLocalName);
      emitSelfNodeUpdated({
        peerId: selfId,
        displayName: localInfo.displayName,
        platform: localInfo.platform ?? resolveLocalPlatform(),
      });
      return localInfo;
    }

    const index = store.nodes.findIndex((item) => item.id === nodeId || item.peerId === nodeId);
    if (index === -1) {
      throw new AppError(`Node "${nodeId}" not found`, { code: 'NODE_NOT_FOUND', statusCode: 404 });
    }

    const existing = store.nodes[index];
    const nextUrl = patch.url !== undefined ? validateNodeUrl(patch.url) : existing.url;
    const nextToken = typeof patch.token === 'string' && patch.token.trim()
      ? patch.token.trim()
      : existing.token;
    const nextName = patch.name !== undefined
      ? (patch.name.trim() || undefined)
      : existing.name;
    const nextInsecureTls = patch.insecureTls !== undefined
      ? Boolean(patch.insecureTls)
      : existing.insecureTls;
    const urlChanged = nextUrl !== existing.url;
    const connectionChanged = urlChanged || nextToken !== existing.token || nextInsecureTls !== existing.insecureTls;

    const updated: StoredRemoteNode = {
      ...existing,
      ...(nextName ? { name: nextName } : {}),
      url: nextUrl,
      token: nextToken,
      insecureTls: nextInsecureTls,
      updatedAt: new Date().toISOString(),
    };
    if (!nextName) {
      delete updated.name;
    }
    if (urlChanged) {
      delete updated.remoteHostname;
      delete updated.platform;
    }

    const nextNodes = store.nodes.map((item, idx) => (idx === index ? updated : item));
    writeStore({ ...store, nodes: nextNodes });
    if (connectionChanged) {
      lastKnownStatus.delete(updated.id);
      handshakedPeerSignature.delete(updated.id);
    }
    const status: 'online' | 'offline' = connectionChanged
      ? 'offline'
      : (lastKnownStatus.get(updated.id) ?? 'offline');
    emitNodesChanged(nextNodes);
    return sanitizeRemoteNode(updated, status);
  }

  function deleteNode(nodeId: string): { deleted: true; id: string; peerId: string } {
    const store = readStore();
    const target = store.nodes.find((item) => item.id === nodeId || item.peerId === nodeId);
    if (!target) {
      throw new AppError(`Node "${nodeId}" not found`, { code: 'NODE_NOT_FOUND', statusCode: 404 });
    }
    const targetPeerId = target.peerId || target.id;
    const nextNodes = store.nodes.filter((item) => item.id !== target.id && item.peerId !== targetPeerId);
    writeStore({ ...store, nodes: nextNodes });
    lastKnownStatus.delete(target.id);
    lastKnownStatus.delete(targetPeerId);
    neighborOnlinePeers.delete(target.id);
    neighborOnlinePeers.delete(targetPeerId);
    handshakedPeerSignature.delete(target.id);
    handshakedPeerSignature.delete(targetPeerId);
    emitNodesChanged(nextNodes);
    emitNodeUnpaired(targetPeerId);
    return { deleted: true, id: targetPeerId, peerId: targetPeerId };
  }

  async function testConnection(input: NodeTestInput): Promise<NodeProbeResult> {
    const url = validateNodeUrl(input.url);
    const existing = input.nodeId ? getStoredNodeById(input.nodeId) : null;
    let sameOriginAsExisting = false;
    if (existing) {
      try {
        sameOriginAsExisting = new URL(url).origin === new URL(existing.url).origin;
      } catch {
        sameOriginAsExisting = false;
      }
    }
    const token = typeof input.token === 'string' && input.token.trim()
      ? input.token.trim()
      : (sameOriginAsExisting ? existing!.token : '');
    if (!token) {
      throw new AppError('Node pairing token is required to test connection', {
        code: 'INVALID_NODE_TOKEN',
        statusCode: 400,
      });
    }
    const insecureTls = input.insecureTls !== undefined
      ? Boolean(input.insecureTls)
      : (sameOriginAsExisting ? existing!.insecureTls : false);
    const result = await probeNode({ url, token, insecureTls }, probeTimeoutMs);

    if (existing && sameOriginAsExisting) {
      const existingPeerId = existing.peerId || existing.id;
      markNodeStatus(existingPeerId, resolveStatusAfterProbe(existingPeerId, result.ok));
    }

    if (existing && sameOriginAsExisting && result.ok) {
      const nextPeerId = isValidPeerId(result.peerId) && result.peerId !== getSelfId()
        ? result.peerId.trim()
        : undefined;
      const nextHostname = result.machineName?.trim();
      const nextPlatform = result.platform?.trim();
      const peerIdChanged = Boolean(nextPeerId && nextPeerId !== existing.peerId);
      const hostnameChanged = Boolean(nextHostname && nextHostname !== existing.remoteHostname);
      const platformChanged = Boolean(nextPlatform && nextPlatform !== existing.platform);
      if (peerIdChanged || hostnameChanged || platformChanged) {
        try {
          const store = readStore();
          const mergedNodes = store.nodes.map((item) => (
            item.id === existing.id
              ? {
                  ...item,
                  ...(peerIdChanged && nextPeerId ? { peerId: nextPeerId } : {}),
                  ...(hostnameChanged && nextHostname ? { remoteHostname: nextHostname } : {}),
                  ...(platformChanged && nextPlatform ? { platform: nextPlatform } : {}),
                }
              : item
          ));
          writeStore({
            ...store,
            nodes: mergedNodes,
          });
          emitNodesChanged(mergedNodes);
        } catch {
          // Non-fatal: still return test probe result.
        }
      }
    }

    return result;
  }

  function getSelfDisplayName(): string {
    const store = readStore();
    return store.localName?.trim() || resolveLocalMachineName();
  }

  return {
    getSelfId,
    getSelfDisplayName,
    getNodesFilePath: () => nodesFilePath,
    getLocalPlatform: () => resolveLocalPlatform(),
    isLocalPeerId,
    isPeerOnline,
    isPeerReachable,
    updatePeerOnlineNeighbors,
    clearPeerOnlineNeighbors,
    listOnlineDirectPeerIds,
    listReachableRemotePeerIds,
    listPairedPeerIds,
    getLocalLanUrls,
    getLocalServerProtocol: () => serverProtocol,
    getLocalServerPort: () => serverPort,
    getLastKnownStatus,
    markNodeStatus,
    setLiveSyncConnectionChecker,
    hasLiveSyncConnection,
    listNodes,
    listStoredRemoteNodes,
    onNodesChanged,
    onNodeStatusChanged,
    onPeerHandshake,
    onNodeUnpaired,
    onSelfNodeUpdated,
    getSelfPairingInfo,
    getStoredNodeById,
    createNode,
    updateNode,
    deleteNode,
    testConnection,
    handlePeerHandshake,
    triggerPeerHandshake,
    reconcilePeerUrlsFromSync,
    refreshPairedNodeUrl,
    syncPairedPeersOnBoot,
    probeNode,
  };
}

export type NodesService = ReturnType<typeof createNodesService>;

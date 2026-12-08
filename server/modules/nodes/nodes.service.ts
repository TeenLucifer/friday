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

export const LOCAL_NODE_ID = 'local';

export type StoredRemoteNode = {
  id: string;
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
  id: string;
  name?: string;
  displayName: string;
  machineName?: string;
  remoteHostname?: string;
  platform?: string;
  url?: string;
  insecureTls?: boolean;
  hasToken?: boolean;
  status: 'online' | 'offline';
  isLocal: boolean;
  hostname?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type SelfPairingInfo = {
  id: typeof LOCAL_NODE_ID;
  machineName: string;
  hostname: string;
  platform: string;
  port: number;
  nodeToken: string;
};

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

export type NodeProbeResult = {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  machineName?: string;
  platform?: string;
  error?: string;
};

type NodesFilePayload = {
  localName?: string;
  nodes: StoredRemoteNode[];
};

type NodesServiceOptions = {
  nodesFilePath?: string;
  serverPort?: number;
  getLocalNodeToken?: () => string;
  getLocalMachineName?: () => string;
  getLocalPlatform?: () => string;
  probeTimeoutMs?: number;
  probeNode?: (target: { url: string; token: string; insecureTls: boolean }, timeoutMs: number) => Promise<NodeProbeResult>;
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

export function sanitizeRemoteNode(node: StoredRemoteNode, status: 'online' | 'offline'): PublicNodeInfo {
  return {
    id: node.id,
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
    return {
      ok: true,
      statusCode: selfRes.statusCode,
      latencyMs: Date.now() - startedAt,
      machineName: extractRemoteMachineName(selfRes.body),
      ...(platform ? { platform } : {}),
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
    && record.id !== LOCAL_NODE_ID
    && typeof record.url === 'string'
    && typeof record.token === 'string';
}

/** File-backed Hub node registry managing ~/.cloudcli/nodes.json (0600) and live node health probing. */
export function createNodesService(options: NodesServiceOptions = {}) {
  const nodesFilePath = options.nodesFilePath ?? getDefaultNodesFilePath();
  const serverPort = options.serverPort ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const getLocalNodeToken = options.getLocalNodeToken ?? (() => getOrCreateNodeToken());
  const resolveLocalMachineName = options.getLocalMachineName ?? (() => getLocalMachineName());
  const resolveLocalPlatform = options.getLocalPlatform ?? (() => process.platform);
  const probeTimeoutMs = options.probeTimeoutMs ?? 2500;
  const probeNode = options.probeNode ?? defaultProbeNode;

  const lastKnownStatus = new Map<string, 'online' | 'offline'>();
  let cachedStore: {
    exists: boolean;
    mtimeMs: number;
    size: number;
    ino: number;
    payload: NodesFilePayload;
  } | null = null;

  function cloneStorePayload(payload: NodesFilePayload): NodesFilePayload {
    return {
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
      const localName = typeof parsed.localName === 'string' && parsed.localName.trim()
        ? parsed.localName.trim()
        : undefined;
      const nodes = Array.isArray(parsed.nodes)
        ? parsed.nodes
          .filter(isValidStoredNode)
          .map((node) => ({
            id: node.id.trim(),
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
          }))
        : [];
      const payload: NodesFilePayload = {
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
    const payload: NodesFilePayload = {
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

  const changeListeners = new Set<(nodes: StoredRemoteNode[]) => void>();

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

  function listStoredRemoteNodes(): StoredRemoteNode[] {
    return readStore().nodes.map((node) => ({ ...node }));
  }

  function onNodesChanged(listener: (nodes: StoredRemoteNode[]) => void): () => void {
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
    };
  }

  function buildLocalNodeInfo(localName?: string): PublicNodeInfo {
    const machineName = resolveLocalMachineName();
    const customName = typeof localName === 'string' && localName.trim() ? localName.trim() : undefined;
    return {
      id: LOCAL_NODE_ID,
      ...(customName ? { name: customName } : {}),
      displayName: customName || machineName,
      machineName,
      platform: resolveLocalPlatform(),
      status: 'online',
      isLocal: true,
      hostname: os.hostname(),
    };
  }

  function getStoredNodeById(nodeId: string): StoredRemoteNode | null {
    const trimmed = nodeId.trim();
    if (!trimmed || trimmed === LOCAL_NODE_ID) return null;
    return readStore().nodes.find((item) => item.id === trimmed) ?? null;
  }

  function getSelfPairingInfo(): SelfPairingInfo {
    return {
      id: LOCAL_NODE_ID,
      machineName: resolveLocalMachineName(),
      hostname: os.hostname(),
      platform: resolveLocalPlatform(),
      port: serverPort,
      nodeToken: getLocalNodeToken(),
    };
  }

  async function listNodes(): Promise<PublicNodeInfo[]> {
    const store = readStore();

    const metadataPatches = new Map<string, { url: string; remoteHostname?: string; platform?: string }>();
    const probedPairs = await Promise.all(
      store.nodes.map(async (node) => {
        const probe = await probeNode(
          { url: node.url, token: node.token, insecureTls: node.insecureTls },
          probeTimeoutMs,
        );
        const status: 'online' | 'offline' = probe.ok ? 'online' : 'offline';
        lastKnownStatus.set(node.id, status);
        const discoveredHostname = probe.ok && probe.machineName?.trim() ? probe.machineName.trim() : undefined;
        const discoveredPlatform = probe.ok && probe.platform?.trim() ? probe.platform.trim() : undefined;
        let effectiveNode = node;
        const patch: { url: string; remoteHostname?: string; platform?: string } = { url: node.url };
        let changed = false;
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
          const nextHostname = patch.remoteHostname ?? current.remoteHostname;
          const nextPlatform = patch.platform ?? current.platform;
          if (nextHostname === current.remoteHostname && nextPlatform === current.platform) {
            return current;
          }
          latestChanged = true;
          return {
            ...current,
            ...(nextHostname ? { remoteHostname: nextHostname } : {}),
            ...(nextPlatform ? { platform: nextPlatform } : {}),
          };
        });
        if (latestChanged) {
          writeStore({
            ...latestStore,
            nodes: mergedNodes,
          });
        }
      } catch {
        // Non-fatal: still return freshly probed remote metadata in memory.
      }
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
    const discoveredHostname = probe.ok && probe.machineName?.trim() ? probe.machineName.trim() : undefined;
    const discoveredPlatform = probe.ok && probe.platform?.trim() ? probe.platform.trim() : undefined;

    const store = readStore();
    const created: StoredRemoteNode = {
      id: `node-${crypto.randomBytes(6).toString('hex')}`,
      ...(name ? { name } : {}),
      ...(discoveredHostname ? { remoteHostname: discoveredHostname } : {}),
      ...(discoveredPlatform ? { platform: discoveredPlatform } : {}),
      url,
      token,
      insecureTls,
      createdAt: now,
      updatedAt: now,
    };

    const nextNodes = [...store.nodes, created];
    writeStore({ ...store, nodes: nextNodes });
    const status: 'online' | 'offline' = probe.ok ? 'online' : 'offline';
    lastKnownStatus.set(created.id, status);
    emitNodesChanged(nextNodes);
    return sanitizeRemoteNode(created, status);
  }

  function updateNode(nodeId: string, patch: UpdateRemoteNodeInput): PublicNodeInfo {
    const store = readStore();
    if (nodeId === LOCAL_NODE_ID) {
      const nextLocalName = patch.name !== undefined
        ? (patch.name.trim() || undefined)
        : store.localName;
      writeStore({
        ...(nextLocalName ? { localName: nextLocalName } : {}),
        nodes: store.nodes,
      });
      emitNodesChanged(store.nodes);
      return buildLocalNodeInfo(nextLocalName);
    }

    const index = store.nodes.findIndex((item) => item.id === nodeId);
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
    }
    const status: 'online' | 'offline' = connectionChanged
      ? 'offline'
      : (lastKnownStatus.get(updated.id) ?? 'offline');
    emitNodesChanged(nextNodes);
    return sanitizeRemoteNode(updated, status);
  }

  function deleteNode(nodeId: string): { deleted: true; id: string } {
    const store = readStore();
    const exists = store.nodes.some((item) => item.id === nodeId);
    if (!exists) {
      throw new AppError(`Node "${nodeId}" not found`, { code: 'NODE_NOT_FOUND', statusCode: 404 });
    }
    const nextNodes = store.nodes.filter((item) => item.id !== nodeId);
    writeStore({ ...store, nodes: nextNodes });
    lastKnownStatus.delete(nodeId);
    emitNodesChanged(nextNodes);
    return { deleted: true, id: nodeId };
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
      lastKnownStatus.set(existing.id, result.ok ? 'online' : 'offline');
    }

    if (existing && sameOriginAsExisting && result.ok) {
      const nextHostname = result.machineName?.trim();
      const nextPlatform = result.platform?.trim();
      const hostnameChanged = Boolean(nextHostname && nextHostname !== existing.remoteHostname);
      const platformChanged = Boolean(nextPlatform && nextPlatform !== existing.platform);
      if (hostnameChanged || platformChanged) {
        try {
          const store = readStore();
          writeStore({
            ...store,
            nodes: store.nodes.map((item) => (
              item.id === existing.id
                ? {
                    ...item,
                    ...(hostnameChanged && nextHostname ? { remoteHostname: nextHostname } : {}),
                    ...(platformChanged && nextPlatform ? { platform: nextPlatform } : {}),
                  }
                : item
            )),
          });
        } catch {
          // Non-fatal: still return test probe result.
        }
      }
    }

    return result;
  }

  return {
    listNodes,
    listStoredRemoteNodes,
    onNodesChanged,
    getSelfPairingInfo,
    getStoredNodeById,
    createNode,
    updateNode,
    deleteNode,
    testConnection,
  };
}

export type NodesService = ReturnType<typeof createNodesService>;

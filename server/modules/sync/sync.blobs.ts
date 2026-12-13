import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import type { SyncBlobRecord } from '@shared/sync-contract.js';
import type { SyncRepository } from '@/modules/sync/sync.db.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';

export const MAX_SYNC_BLOB_BYTES = 20 * 1024 * 1024; // 20 MB cap
const DEFAULT_BLOB_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_BLOB_PUSH_TIMEOUT_MS = 15_000;
const DEFAULT_MISSING_BLOB_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 10_000];
const DEFAULT_MAX_ON_DEMAND_HOPS = 3;

export const SYNC_BLOB_HOP_HEADER = 'x-sync-blob-hop';
export const SYNC_BLOB_VISITED_HEADER = 'x-sync-blob-visited';
export const SYNC_BLOB_ORIGIN_HEADER = 'x-sync-blob-origin';

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
};

export type BlobFetchPeer = {
  peerId: string;
  url: string;
  token: string;
  insecureTls: boolean;
};

export type BlobFetchRequestOptions = {
  hop?: number;
  visitedPeerIds?: readonly string[];
  timeoutMs?: number;
};

export type EnsureBlobReadyOptions = {
  peers?: readonly BlobFetchPeer[];
  timeoutMs?: number;
  hop?: number;
  visitedPeerIds?: readonly string[];
  selfPeerId?: string;
  onBlobReady?: (blob: SyncBlobRecord) => void;
};

export type BlobPushRequestOptions = {
  timeoutMs?: number;
  originPeerId?: string;
};

export type SyncBlobStoreOptions = {
  repository: SyncRepository;
  blobsDir?: string;
  retryDelaysMs?: readonly number[];
  maxOnDemandHops?: number;
  getOnlinePeers?: () => BlobFetchPeer[];
  getSelfPeerId?: () => string;
  fetchBlobFromPeer?: (
    peer: BlobFetchPeer,
    sha256: string,
    requestOptions?: BlobFetchRequestOptions,
  ) => Promise<{ buffer: Buffer; mimeType: string } | null>;
  pushBlobToPeer?: (
    peer: BlobFetchPeer,
    blob: { sha256: string; buffer: Buffer; mimeType: string },
    requestOptions?: BlobPushRequestOptions,
  ) => Promise<boolean>;
};

export function isValidSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value.trim());
}

export function inferMimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function defaultFetchBlobFromPeer(
  peer: BlobFetchPeer,
  sha256: string,
  requestOptions?: BlobFetchRequestOptions,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const base = new URL(peer.url);
      const basePath = base.pathname.replace(/\/+$/, '');
      targetUrl = new URL(`${base.origin}${basePath}/api/sync/blobs/${encodeURIComponent(sha256)}`);
    } catch {
      resolve(null);
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;
    const finish = (result: { buffer: Buffer; mimeType: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const headers: Record<string, string> = {
      'X-Node-Token': peer.token,
    };
    if (requestOptions?.hop && requestOptions.hop > 0) {
      headers[SYNC_BLOB_HOP_HEADER] = String(requestOptions.hop);
    }
    if (requestOptions?.visitedPeerIds && requestOptions.visitedPeerIds.length > 0) {
      headers[SYNC_BLOB_VISITED_HEADER] = requestOptions.visitedPeerIds.join(',');
    }

    const req = transport.request(
      targetUrl,
      {
        method: 'GET',
        headers,
        timeout: requestOptions?.timeoutMs ?? DEFAULT_BLOB_FETCH_TIMEOUT_MS,
        ...(isHttps ? { rejectUnauthorized: !peer.insecureTls } : {}),
      },
      (res) => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume();
          finish(null);
          return;
        }
        const mimeType = typeof res.headers['content-type'] === 'string'
          ? res.headers['content-type'].split(';')[0].trim()
          : 'application/octet-stream';
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes <= MAX_SYNC_BLOB_BYTES) {
            chunks.push(chunk);
          } else {
            overflowed = true;
            req.destroy();
          }
        });
        res.on('end', () => {
          if (overflowed) {
            finish(null);
            return;
          }
          finish({ buffer: Buffer.concat(chunks), mimeType });
        });
        res.on('error', () => finish(null));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

function defaultPushBlobToPeer(
  peer: BlobFetchPeer,
  blob: { sha256: string; buffer: Buffer; mimeType: string },
  requestOptions?: BlobPushRequestOptions,
): Promise<boolean> {
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const base = new URL(peer.url);
      const basePath = base.pathname.replace(/\/+$/, '');
      targetUrl = new URL(`${base.origin}${basePath}/api/sync/blobs/${encodeURIComponent(blob.sha256)}`);
    } catch {
      resolve(false);
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const headers: Record<string, string> = {
      'X-Node-Token': peer.token,
      'Content-Type': blob.mimeType || 'application/octet-stream',
      'Content-Length': String(blob.buffer.length),
    };
    if (requestOptions?.originPeerId?.trim()) {
      headers[SYNC_BLOB_ORIGIN_HEADER] = requestOptions.originPeerId.trim();
    }

    const req = transport.request(
      targetUrl,
      {
        method: 'PUT',
        headers,
        timeout: requestOptions?.timeoutMs ?? DEFAULT_BLOB_PUSH_TIMEOUT_MS,
        ...(isHttps ? { rejectUnauthorized: !peer.insecureTls } : {}),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        res.resume();
        res.on('end', () => finish(statusCode >= 200 && statusCode < 300));
        res.on('error', () => finish(false));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
    req.end(blob.buffer);
  });
}

/**
 * Content-addressed SHA-256 attachment blob store and background peer pull queue.
 * Keeps binary payloads out of SQLite while enabling zero-contact A<->C then A<->B image relay.
 */
export function createSyncBlobStore(options: SyncBlobStoreOptions) {
  const { repository } = options;
  const blobsDir = options.blobsDir ?? path.join(resolveFridayDataDir(), 'sync-blobs');
  const fetchBlob = options.fetchBlobFromPeer ?? defaultFetchBlobFromPeer;
  const pushBlob = options.pushBlobToPeer ?? defaultPushBlobToPeer;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_MISSING_BLOB_RETRY_DELAYS_MS;
  const maxOnDemandHops = Math.max(1, options.maxOnDemandHops ?? DEFAULT_MAX_ON_DEMAND_HOPS);

  type InFlightBlobEntry = {
    promise: Promise<SyncBlobRecord | null>;
    targetPeerIds: ReadonlySet<string>;
  };

  const inFlightEntries = new Map<string, InFlightBlobEntry>();
  const inFlightPushes = new Map<string, Promise<boolean>>();
  const retryState = new Map<string, { attempts: number; nextRetryAt: number }>();
  const blobReadyListeners = new Set<(blob: SyncBlobRecord) => void>();

  let peerProvider: (() => BlobFetchPeer[]) | null = options.getOnlinePeers ?? null;
  let selfPeerIdProvider: (() => string) | null = options.getSelfPeerId ?? null;
  let lastKnownPeers: BlobFetchPeer[] = [];
  let lastOnBlobReady: ((blob: SyncBlobRecord) => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  function ensureBlobsDir(): void {
    fs.mkdirSync(blobsDir, { recursive: true });
  }

  function configurePeerSource(config: {
    getOnlinePeers?: () => BlobFetchPeer[];
    getSelfPeerId?: () => string;
    onBlobReady?: (blob: SyncBlobRecord) => void;
  }): void {
    if (config.getOnlinePeers) peerProvider = config.getOnlinePeers;
    if (config.getSelfPeerId) selfPeerIdProvider = config.getSelfPeerId;
    if (config.onBlobReady) lastOnBlobReady = config.onBlobReady;
  }

  function onBlobReady(listener: (blob: SyncBlobRecord) => void): () => void {
    blobReadyListeners.add(listener);
    return () => {
      blobReadyListeners.delete(listener);
    };
  }

  function notifyBlobReady(
    blob: SyncBlobRecord,
    perCallCallback?: (blob: SyncBlobRecord) => void,
    skipPrimaryCallback = false,
  ): void {
    retryState.delete(blob.sha256);
    const primary = skipPrimaryCallback ? perCallCallback : (lastOnBlobReady ?? perCallCallback);
    if (primary) {
      try {
        primary(blob);
      } catch {
        // Non-fatal callback error.
      }
    }
    for (const listener of [...blobReadyListeners]) {
      if (listener === primary) continue;
      try {
        listener(blob);
      } catch {
        // Non-fatal listener error.
      }
    }
  }

  function scheduleNextRetry(): void {
    if (stopped) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    let earliestAt = Number.POSITIVE_INFINITY;
    for (const entry of retryState.values()) {
      if (Number.isFinite(entry.nextRetryAt) && entry.nextRetryAt < earliestAt) {
        earliestAt = entry.nextRetryAt;
      }
    }
    if (!Number.isFinite(earliestAt)) return;
    // Add a small +2ms cushion so libuv timer jitter never wakes pullMissingBlobs 1ms before nextRetryAt.
    const delay = Math.max(20, earliestAt - Date.now() + 2);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (stopped) return;
      const peers = peerProvider?.() ?? lastKnownPeers;
      if (peers.length === 0) return;
      void pullMissingBlobs(peers, lastOnBlobReady ?? undefined).catch(() => undefined);
    }, delay);
    retryTimer.unref?.();
  }

  function resetRetryState(sha256?: string): void {
    if (sha256) {
      retryState.delete(sha256.trim().toLowerCase());
      return;
    }
    retryState.clear();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function stop(): void {
    stopped = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryState.clear();
  }

  function registerLocalFile(filePath: string, mimeType?: string): SyncBlobRecord | null {
    try {
      const resolvedPath = path.resolve(filePath);
      if (!fs.existsSync(resolvedPath)) return null;
      const buf = fs.readFileSync(resolvedPath);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const effectiveMime = mimeType?.trim() || inferMimeFromPath(resolvedPath);
      return repository.upsertBlob({
        sha256,
        localPath: resolvedPath,
        mimeType: effectiveMime,
        sizeBytes: buf.length,
        status: 'ready',
      });
    } catch {
      return null;
    }
  }

  function saveBlobBuffer(buffer: Buffer, mimeType: string, expectedSha256?: string): SyncBlobRecord {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('Blob buffer must not be empty');
    }
    if (buffer.length > MAX_SYNC_BLOB_BYTES) {
      throw new Error(`Blob exceeds maximum allowed size (${MAX_SYNC_BLOB_BYTES} bytes)`);
    }
    const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (expectedSha256 && actualHash !== expectedSha256.toLowerCase()) {
      throw new Error(`Blob SHA-256 mismatch: expected ${expectedSha256}, got ${actualHash}`);
    }
    ensureBlobsDir();
    const effectiveMime = mimeType?.trim() || 'application/octet-stream';
    const ext = EXT_BY_MIME[effectiveMime.toLowerCase()] ?? '.bin';
    const targetPath = path.join(blobsDir, `${actualHash}${ext}`);
    let needsWrite = !fs.existsSync(targetPath);
    if (!needsWrite) {
      try {
        const existingStat = fs.statSync(targetPath);
        if (!existingStat.isFile() || existingStat.size !== buffer.length) {
          needsWrite = true;
        }
      } catch {
        needsWrite = true;
      }
    }
    if (needsWrite) {
      const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, targetPath);
    }
    return repository.upsertBlob({
      sha256: actualHash,
      localPath: targetPath,
      mimeType: effectiveMime,
      sizeBytes: buffer.length,
      status: 'ready',
    });
  }

  function getReadyBlob(sha256: string): SyncBlobRecord | null {
    if (!isValidSha256(sha256)) return null;
    const record = repository.getBlob(sha256.toLowerCase());
    if (!record || record.status !== 'ready' || !record.localPath) {
      return null;
    }
    let validFileSize = 0;
    try {
      const stat = fs.statSync(record.localPath);
      validFileSize = stat.isFile() ? stat.size : 0;
    } catch {
      validFileSize = 0;
    }
    if (validFileSize <= 0 || record.sizeBytes <= 0) {
      repository.upsertBlob({
        sha256: record.sha256,
        localPath: '',
        mimeType: record.mimeType,
        sizeBytes: 0,
        status: 'missing',
      });
      return null;
    }
    return record;
  }

  /**
   * Verifies and ingests a proactively pushed blob (HTTP `PUT /api/sync/blobs/:sha256` or WS `blob_push`).
   * Idempotently preserves valid ready blobs and self-heals `missing` / `size_bytes=0` empty-shell rows.
   */
  function ingestPushedBlob(
    sha256: string,
    buffer: Buffer,
    mimeType?: string,
    options?: { onBlobReady?: (blob: SyncBlobRecord) => void; skipPrimaryCallback?: boolean },
  ): { blob: SyncBlobRecord; alreadyReady: boolean } {
    const cleanHash = sha256.trim().toLowerCase();
    if (!isValidSha256(cleanHash)) {
      throw new Error('Invalid SHA-256 blob digest');
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('Blob buffer must not be empty');
    }
    if (buffer.length > MAX_SYNC_BLOB_BYTES) {
      throw new Error(`Blob exceeds maximum allowed size (${MAX_SYNC_BLOB_BYTES} bytes)`);
    }
    const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (actualHash !== cleanHash) {
      throw new Error(`Blob SHA-256 mismatch: expected ${cleanHash}, got ${actualHash}`);
    }

    const existingReady = getReadyBlob(cleanHash);
    if (existingReady && existingReady.sizeBytes === buffer.length) {
      return { blob: existingReady, alreadyReady: true };
    }

    const existingRow = repository.getBlob(cleanHash);
    const effectiveMime =
      mimeType?.trim() && mimeType.trim().toLowerCase() !== 'application/octet-stream'
        ? mimeType.trim()
        : (existingRow?.mimeType?.trim() || mimeType?.trim() || 'application/octet-stream');
    const saved = saveBlobBuffer(buffer, effectiveMime, cleanHash);
    notifyBlobReady(saved, options?.onBlobReady, Boolean(options?.skipPrimaryCallback));
    return { blob: saved, alreadyReady: false };
  }

  /**
   * Proactively pushes a locally ready blob to a reachable remote peer via `PUT /api/sync/blobs/:sha256`.
   * Deduplicates concurrent pushes to the same `(peerId, sha256)` pair.
   */
  async function pushBlobToPeer(
    peer: BlobFetchPeer,
    sha256: string,
    requestOptions?: BlobPushRequestOptions,
  ): Promise<boolean> {
    const cleanHash = sha256.trim().toLowerCase();
    if (!isValidSha256(cleanHash) || !peer.url?.trim()) return false;
    const ready = getReadyBlob(cleanHash);
    if (!ready) return false;

    const inflightKey = `${peer.peerId.trim() || peer.url}\0${cleanHash}`;
    const existing = inFlightPushes.get(inflightKey);
    if (existing) return existing;

    const task = (async (): Promise<boolean> => {
      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(ready.localPath);
      } catch {
        return false;
      }
      if (buffer.length === 0 || buffer.length > MAX_SYNC_BLOB_BYTES) return false;
      return pushBlob(
        peer,
        {
          sha256: cleanHash,
          buffer,
          mimeType: ready.mimeType || 'application/octet-stream',
        },
        {
          timeoutMs: requestOptions?.timeoutMs,
          originPeerId: requestOptions?.originPeerId ?? selfPeerIdProvider?.(),
        },
      );
    })();

    inFlightPushes.set(inflightKey, task);
    void task.finally(() => {
      if (inFlightPushes.get(inflightKey) === task) {
        inFlightPushes.delete(inflightKey);
      }
    });
    return task;
  }

  /** Proactively pushes a set of locally ready blobs to all supplied remote peers concurrently. */
  async function pushBlobsToPeers(
    sha256s: readonly string[],
    peers: readonly BlobFetchPeer[],
    requestOptions?: BlobPushRequestOptions,
  ): Promise<{ pushed: number; attempted: number }> {
    const cleanHashes = [...new Set(sha256s.map((h) => h.trim().toLowerCase()).filter(isValidSha256))];
    if (cleanHashes.length === 0 || peers.length === 0) {
      return { pushed: 0, attempted: 0 };
    }
    const uniquePeers: BlobFetchPeer[] = [];
    const seenPeers = new Set<string>();
    for (const peer of peers) {
      const key = peer.peerId.trim() || peer.url.trim();
      if (!key || seenPeers.has(key)) continue;
      seenPeers.add(key);
      uniquePeers.push(peer);
    }
    const jobs: Array<Promise<boolean>> = [];
    for (const peer of uniquePeers) {
      for (const sha256 of cleanHashes) {
        jobs.push(pushBlobToPeer(peer, sha256, requestOptions).catch(() => false));
      }
    }
    const results = await Promise.all(jobs);
    return {
      pushed: results.filter(Boolean).length,
      attempted: jobs.length,
    };
  }

  function racePeersForBlob(
    candidatePeers: readonly BlobFetchPeer[],
    cleanHash: string,
    fallbackMime: string,
    fetchOpts: BlobFetchRequestOptions,
  ): Promise<{ blob: SyncBlobRecord; alreadyReady: boolean } | null> {
    return new Promise((resolve) => {
      let settled = false;
      let remaining = candidatePeers.length;
      if (remaining === 0) {
        resolve(null);
        return;
      }
      const finishOne = () => {
        remaining -= 1;
        if (!settled && remaining <= 0) {
          settled = true;
          resolve(null);
        }
      };
      for (const peer of candidatePeers) {
        void fetchBlob(peer, cleanHash, fetchOpts)
          .then((fetched) => {
            if (settled || stopped || !fetched) {
              finishOne();
              return;
            }
            try {
              // Re-check before writing: if a concurrent proactive PUT / WS blob_push already
              // materialized this exact blob, skip redundant DB upsert & duplicate ready notifications.
              const existingReady = getReadyBlob(cleanHash);
              if (existingReady && existingReady.sizeBytes === fetched.buffer.length) {
                if (!settled) {
                  settled = true;
                  resolve({ blob: existingReady, alreadyReady: true });
                  return;
                }
              }
              const saved = saveBlobBuffer(
                fetched.buffer,
                fetched.mimeType || fallbackMime,
                cleanHash,
              );
              if (!settled) {
                settled = true;
                resolve({ blob: saved, alreadyReady: false });
                return;
              }
            } catch {
              // Hash mismatch or write failure — let remaining concurrent peers continue.
            }
            finishOne();
          })
          .catch(() => {
            finishOne();
          });
      }
    });
  }

  function fetchSingleBlob(
    sha256: string,
    mimeHint: string | undefined,
    peers: readonly BlobFetchPeer[],
    requestOptions?: {
      hop?: number;
      visitedPeerIds?: readonly string[];
      selfPeerId?: string;
      timeoutMs?: number;
      onBlobReady?: (blob: SyncBlobRecord) => void;
      bypassInFlightJoin?: boolean;
    },
  ): Promise<SyncBlobRecord | null> {
    const cleanHash = sha256.trim().toLowerCase();
    const ready = getReadyBlob(cleanHash);
    if (ready) return Promise.resolve(ready);

    const selfPeerId = (requestOptions?.selfPeerId ?? selfPeerIdProvider?.() ?? '').trim();
    const visitedSet = new Set<string>(
      (requestOptions?.visitedPeerIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    if (selfPeerId) visitedSet.add(selfPeerId);

    const candidatePeers = peers.filter((peer) => {
      const pid = peer.peerId.trim();
      return Boolean(pid && !visitedSet.has(pid));
    });
    if (candidatePeers.length === 0) {
      return Promise.resolve(null);
    }

    if (!requestOptions?.bypassInFlightJoin) {
      const existing = inFlightEntries.get(cleanHash);
      if (existing) {
        const hasUnvisitedTarget = Array.from(existing.targetPeerIds).some((pid) => !visitedSet.has(pid));
        if (hasUnvisitedTarget) {
          return existing.promise;
        }
      }
    }

    const outgoingVisited = Array.from(visitedSet);
    const outgoingHop = Math.max(1, Math.floor(requestOptions?.hop ?? 1));
    const targetPeerIds = new Set(candidatePeers.map((peer) => peer.peerId.trim()));

    const promise = (async (): Promise<SyncBlobRecord | null> => {
      if (stopped) return null;
      const existingRow = repository.getBlob(cleanHash);
      const fallbackMime = existingRow?.mimeType || mimeHint || 'application/octet-stream';
      if (existingRow && existingRow.status !== 'ready') {
        repository.upsertBlob({
          sha256: cleanHash,
          localPath: '',
          mimeType: fallbackMime,
          sizeBytes: 0,
          status: 'fetching',
        });
      }

      // Race all unvisited candidate peers concurrently so the fastest valid SHA-256 peer wins immediately.
      const downloaded = await racePeersForBlob(candidatePeers, cleanHash, fallbackMime, {
        hop: outgoingHop,
        visitedPeerIds: outgoingVisited,
        ...(requestOptions?.timeoutMs !== undefined ? { timeoutMs: requestOptions.timeoutMs } : {}),
      });

      if (stopped) {
        return downloaded?.blob ?? null;
      }

      if (downloaded) {
        if (!downloaded.alreadyReady) {
          notifyBlobReady(downloaded.blob, requestOptions?.onBlobReady);
        }
        return downloaded.blob;
      }

      const currentRow = repository.getBlob(cleanHash);
      if (currentRow && currentRow.status === 'fetching') {
        repository.upsertBlob({
          sha256: cleanHash,
          localPath: '',
          mimeType: currentRow.mimeType || mimeHint || 'application/octet-stream',
          sizeBytes: 0,
          status: 'missing',
        });
      }
      return null;
    })();

    if (!requestOptions?.bypassInFlightJoin || !inFlightEntries.has(cleanHash)) {
      const entry: InFlightBlobEntry = { promise, targetPeerIds };
      inFlightEntries.set(cleanHash, entry);
      void promise.finally(() => {
        if (inFlightEntries.get(cleanHash) === entry) {
          inFlightEntries.delete(cleanHash);
        }
      });
    }
    return promise;
  }

  /**
   * Ensures a SHA-256 blob is ready on disk, reusing any non-cyclic in-flight download (single-flight)
   * or triggering a concurrent on-demand fetch from unvisited online direct peers when not yet ready locally.
   * Breaks AB-BA distributed cycles in 0ms using `visitedPeerIds ∪ {selfPeerId}` and hop-depth guards.
   */
  async function ensureBlobReady(
    sha256: string,
    ensureOptions?: EnsureBlobReadyOptions,
  ): Promise<SyncBlobRecord | null> {
    if (!isValidSha256(sha256)) return null;
    const cleanHash = sha256.trim().toLowerCase();
    const ready = getReadyBlob(cleanHash);
    if (ready) return ready;

    const timeoutMs = ensureOptions?.timeoutMs;
    const awaitWithOptionalTimeout = async (target: Promise<SyncBlobRecord | null>): Promise<SyncBlobRecord | null> => {
      if (!timeoutMs || timeoutMs <= 0) return target;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          target,
          new Promise<SyncBlobRecord | null>((resolve) => {
            timer = setTimeout(() => resolve(getReadyBlob(cleanHash)), timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const incomingHop = Math.max(0, Math.floor(ensureOptions?.hop ?? 0));
    const rawVisited = (ensureOptions?.visitedPeerIds ?? []).map((id) => id.trim()).filter(Boolean);
    const isRemoteHop = incomingHop > 0 || rawVisited.length > 0;
    const selfPeerId = (ensureOptions?.selfPeerId ?? selfPeerIdProvider?.() ?? '').trim();
    const visitedSet = new Set<string>(rawVisited);
    if (selfPeerId) visitedSet.add(selfPeerId);

    const peers = ensureOptions?.peers ?? peerProvider?.() ?? lastKnownPeers;
    const candidatePeers = peers.filter((peer) => {
      const pid = peer.peerId.trim();
      return Boolean(pid && !visitedSet.has(pid));
    });

    const existingInFlight = inFlightEntries.get(cleanHash);
    if (isRemoteHop) {
      // 0ms AB-BA cycle break: no unvisited upstream peers remain -> never join local in-flight!
      if (candidatePeers.length === 0) {
        return getReadyBlob(cleanHash);
      }
      if (existingInFlight) {
        const hasUnvisitedTarget = Array.from(existingInFlight.targetPeerIds).some((pid) => !visitedSet.has(pid));
        if (hasUnvisitedTarget) {
          return awaitWithOptionalTimeout(existingInFlight.promise);
        }
        if (incomingHop >= maxOnDemandHops) {
          return getReadyBlob(cleanHash);
        }
        const existingRow = repository.getBlob(cleanHash);
        return awaitWithOptionalTimeout(
          fetchSingleBlob(cleanHash, existingRow?.mimeType, candidatePeers, {
            hop: incomingHop + 1,
            visitedPeerIds: rawVisited,
            selfPeerId,
            timeoutMs,
            onBlobReady: ensureOptions?.onBlobReady,
            bypassInFlightJoin: true,
          }),
        );
      }
    } else if (existingInFlight) {
      return awaitWithOptionalTimeout(existingInFlight.promise);
    }

    if (incomingHop >= maxOnDemandHops) {
      return getReadyBlob(cleanHash);
    }
    if (candidatePeers.length === 0) return null;

    const existingRow = repository.getBlob(cleanHash);
    const fetchPromise = fetchSingleBlob(cleanHash, existingRow?.mimeType, candidatePeers, {
      hop: incomingHop + 1,
      visitedPeerIds: rawVisited,
      selfPeerId,
      timeoutMs,
      onBlobReady: ensureOptions?.onBlobReady,
    });
    return awaitWithOptionalTimeout(fetchPromise);
  }

  /**
   * Pulls all due `status='missing'` blobs asynchronously from any connected online peer.
   * Applies bounded exponential backoff (`1s / 3s / 10s`) on temporary misses (e.g. 2-hop race)
   * and notifies `onBlobReady` listeners once downloaded & verified.
   */
  async function pullMissingBlobs(
    peers: readonly BlobFetchPeer[],
    onBlobReadyCallback?: (blob: SyncBlobRecord) => void,
  ): Promise<number> {
    if (peers.length === 0) return 0;
    lastKnownPeers = [...peers];
    if (onBlobReadyCallback) {
      lastOnBlobReady = onBlobReadyCallback;
    }

    const missing = repository.listMissingBlobs(32);
    if (missing.length === 0) return 0;

    let fetchedCount = 0;
    let scheduledAnyRetry = false;
    let hasPendingDeferredRetry = false;
    const now = Date.now();

    for (const item of missing) {
      const state = retryState.get(item.sha256);
      if (state && state.nextRetryAt > now) {
        if (Number.isFinite(state.nextRetryAt)) {
          hasPendingDeferredRetry = true;
        }
        continue;
      }

      const downloaded = await fetchSingleBlob(item.sha256, item.mimeType, peers, {
        hop: 1,
        onBlobReady: onBlobReadyCallback,
      });

      if (downloaded) {
        fetchedCount += 1;
        retryState.delete(item.sha256);
      } else {
        const nextAttempt = (state?.attempts ?? 0) + 1;
        if (nextAttempt <= retryDelaysMs.length) {
          const delayMs = retryDelaysMs[nextAttempt - 1] ?? 10_000;
          retryState.set(item.sha256, {
            attempts: nextAttempt,
            nextRetryAt: Date.now() + delayMs,
          });
          scheduledAnyRetry = true;
        } else {
          retryState.set(item.sha256, {
            attempts: nextAttempt,
            nextRetryAt: Number.POSITIVE_INFINITY,
          });
        }
      }
    }

    if (scheduledAnyRetry || hasPendingDeferredRetry) {
      scheduleNextRetry();
    }
    return fetchedCount;
  }

  return {
    blobsDir,
    registerLocalFile,
    saveBlobBuffer,
    ingestPushedBlob,
    getReadyBlob,
    ensureBlobReady,
    pushBlobToPeer,
    pushBlobsToPeers,
    pullMissingBlobs,
    configurePeerSource,
    onBlobReady,
    resetRetryState,
    stop,
  };
}

export type SyncBlobStore = ReturnType<typeof createSyncBlobStore>;

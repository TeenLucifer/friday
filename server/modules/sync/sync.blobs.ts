import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import type { SyncBlobRecord } from '@shared/sync-contract.js';
import type { SyncRepository } from '@/modules/sync/sync.db.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';

const MAX_SYNC_BLOB_BYTES = 20 * 1024 * 1024; // 20 MB cap
const DEFAULT_BLOB_FETCH_TIMEOUT_MS = 15_000;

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

export type SyncBlobStoreOptions = {
  repository: SyncRepository;
  blobsDir?: string;
  fetchBlobFromPeer?: (
    peer: BlobFetchPeer,
    sha256: string,
  ) => Promise<{ buffer: Buffer; mimeType: string } | null>;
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

    const req = transport.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          'X-Node-Token': peer.token,
        },
        timeout: DEFAULT_BLOB_FETCH_TIMEOUT_MS,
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

/**
 * Content-addressed SHA-256 attachment blob store and background peer pull queue.
 * Keeps binary payloads out of SQLite while enabling zero-contact A<->C then A<->B image relay.
 */
export function createSyncBlobStore(options: SyncBlobStoreOptions) {
  const { repository } = options;
  const blobsDir = options.blobsDir ?? path.join(resolveFridayDataDir(), 'sync-blobs');
  const fetchBlob = options.fetchBlobFromPeer ?? defaultFetchBlobFromPeer;
  const inFlight = new Set<string>();

  function ensureBlobsDir(): void {
    fs.mkdirSync(blobsDir, { recursive: true });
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
    const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (expectedSha256 && actualHash !== expectedSha256.toLowerCase()) {
      throw new Error(`Blob SHA-256 mismatch: expected ${expectedSha256}, got ${actualHash}`);
    }
    ensureBlobsDir();
    const ext = EXT_BY_MIME[mimeType.toLowerCase()] ?? '.bin';
    const targetPath = path.join(blobsDir, `${actualHash}${ext}`);
    if (!fs.existsSync(targetPath)) {
      const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, targetPath);
    }
    return repository.upsertBlob({
      sha256: actualHash,
      localPath: targetPath,
      mimeType,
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
    if (!fs.existsSync(record.localPath)) {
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
   * Pulls all `status='missing'` blobs asynchronously from any connected online peer.
   * Calls `onBlobReady` for each downloaded & verified blob so the sync service can bump
   * `local_change_seq` and emit a `sync_delta` frame to refresh the browser UI.
   */
  async function pullMissingBlobs(
    peers: readonly BlobFetchPeer[],
    onBlobReady?: (blob: SyncBlobRecord) => void,
  ): Promise<number> {
    if (peers.length === 0) return 0;
    const missing = repository.listMissingBlobs(32);
    if (missing.length === 0) return 0;

    let fetchedCount = 0;
    for (const item of missing) {
      if (inFlight.has(item.sha256)) continue;
      inFlight.add(item.sha256);
      try {
        repository.upsertBlob({
          sha256: item.sha256,
          localPath: '',
          mimeType: item.mimeType,
          sizeBytes: 0,
          status: 'fetching',
        });

        let downloaded: SyncBlobRecord | null = null;
        for (const peer of peers) {
          const fetched = await fetchBlob(peer, item.sha256);
          if (!fetched) continue;
          try {
            downloaded = saveBlobBuffer(fetched.buffer, fetched.mimeType || item.mimeType, item.sha256);
            break;
          } catch {
            // Hash mismatch or write failure — try next peer.
          }
        }

        if (downloaded) {
          fetchedCount += 1;
          onBlobReady?.(downloaded);
        } else {
          repository.upsertBlob({
            sha256: item.sha256,
            localPath: '',
            mimeType: item.mimeType,
            sizeBytes: 0,
            status: 'missing',
          });
        }
      } finally {
        inFlight.delete(item.sha256);
      }
    }
    return fetchedCount;
  }

  return {
    blobsDir,
    registerLocalFile,
    saveBlobBuffer,
    getReadyBlob,
    pullMissingBlobs,
  };
}

export type SyncBlobStore = ReturnType<typeof createSyncBlobStore>;

import crypto from 'node:crypto';
import fs from 'node:fs';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import {
  isValidSha256,
  MAX_SYNC_BLOB_BYTES,
  SYNC_BLOB_HOP_HEADER,
  SYNC_BLOB_VISITED_HEADER,
} from '@/modules/sync/sync.blobs.js';
import type { SyncService } from '@/modules/sync/sync.service.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

function readRawBlobBody(request: Request, maxBytes: number): Promise<Buffer> {
  if (Buffer.isBuffer(request.body)) {
    if (request.body.length > maxBytes) {
      return Promise.reject(
        new AppError(`Blob exceeds maximum allowed size (${maxBytes} bytes)`, {
          code: 'BLOB_TOO_LARGE',
          statusCode: 413,
        }),
      );
    }
    return Promise.resolve(request.body);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };

    request.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        request.resume();
        fail(
          new AppError(`Blob exceeds maximum allowed size (${maxBytes} bytes)`, {
            code: 'BLOB_TOO_LARGE',
            statusCode: 413,
          }),
        );
        return;
      }
      chunks.push(buf);
    });
    request.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    request.on('error', (err) => {
      fail(
        new AppError(`Failed to read blob upload body: ${err.message}`, {
          code: 'BLOB_UPLOAD_READ_ERROR',
          statusCode: 400,
        }),
      );
    });
  });
}

/** Express router mounted at `/api/sync` for browser catch-up (`/changes`), watermarks, and SHA-256 blobs. */
export function createSyncRouter(service: SyncService): express.Router {
  const router = express.Router();

  router.get('/changes', asyncHandler(async (request: Request, response: Response) => {
    const rawSince = request.query.sinceSeq;
    const sinceSeq = typeof rawSince === 'string' && rawSince.trim() !== ''
      ? Number.parseInt(rawSince, 10)
      : 0;
    if (!Number.isFinite(sinceSeq) || sinceSeq < 0) {
      throw new AppError('Query parameter "sinceSeq" must be a non-negative integer', {
        code: 'INVALID_SINCE_SEQ',
        statusCode: 400,
      });
    }
    const rawLimit = request.query.limit;
    const limit = typeof rawLimit === 'string' && rawLimit.trim() !== ''
      ? Number.parseInt(rawLimit, 10)
      : undefined;
    const payload = service.getChangesSince(sinceSeq, {
      ...(limit && Number.isFinite(limit) && limit > 0 ? { limit } : {}),
    });
    response.json(payload);
  }));

  router.get('/watermarks', asyncHandler(async (_request: Request, response: Response) => {
    response.json({
      peerId: service.getSelfPeerId(),
      instanceEpoch: service.getInstanceEpoch(),
      localChangeSeq: service.getLocalChangeSeq(),
      watermarks: service.getWatermarks(),
    });
  }));

  router.get('/blobs/:sha256', asyncHandler(async (request: Request, response: Response) => {
    const sha256 = String(request.params.sha256 ?? '').trim().toLowerCase();
    if (!isValidSha256(sha256)) {
      throw new AppError('Invalid SHA-256 blob digest', {
        code: 'INVALID_BLOB_HASH',
        statusCode: 400,
      });
    }
    let blob = service.blobStore.getReadyBlob(sha256);
    if (!blob) {
      const rawHop = request.header(SYNC_BLOB_HOP_HEADER);
      const parsedHop = rawHop ? Number.parseInt(rawHop, 10) : 0;
      const hop = Number.isFinite(parsedHop) && parsedHop >= 0 ? parsedHop : 0;
      const visitedPeerIds = (request.header(SYNC_BLOB_VISITED_HEADER) ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);

      let resolvePushed: ((ready: ReturnType<typeof service.blobStore.getReadyBlob>) => void) | null = null;
      const pushedPromise = new Promise<ReturnType<typeof service.blobStore.getReadyBlob>>((resolve) => {
        resolvePushed = resolve;
      });
      const unsubscribeReady = service.blobStore.onBlobReady?.((readyBlob) => {
        if (readyBlob.sha256 === sha256) {
          resolvePushed?.(readyBlob);
        }
      });

      try {
        // Also ask live `/ws/group-sync` peers to proactively PUT this blob (covers outbound-only NAT peers
        // that cannot accept inbound reverse HTTP GETs from this server).
        const requestedOverWs = hop === 0
          ? service.requestMissingBlobsFromConnectedPeers([sha256], { force: true })
          : false;

        const pullPromise = service.blobStore.ensureBlobReady(sha256, {
          hop,
          visitedPeerIds,
          selfPeerId: service.getSelfPeerId(),
          timeoutMs: 8_000,
          onBlobReady: (readyBlob) => {
            service.recordBlobReadyAndEmit(readyBlob.sha256);
          },
        });

        if (requestedOverWs) {
          // Race WS-triggered proactive PUT concurrently against reverse HTTP pull so a blackholed
          // reverse HTTP GET (e.g. 8s NAT drop) NEVER stalls a 30ms proactive PUT response!
          let settled = false;
          let graceTimer: ReturnType<typeof setTimeout> | null = null;
          blob = await new Promise<ReturnType<typeof service.blobStore.getReadyBlob>>((resolve) => {
            const finish = (result: ReturnType<typeof service.blobStore.getReadyBlob>) => {
              if (settled) return;
              settled = true;
              if (graceTimer) {
                clearTimeout(graceTimer);
                graceTimer = null;
              }
              resolve(result);
            };
            const armGraceTimeout = () => {
              if (settled || graceTimer) return;
              graceTimer = setTimeout(() => finish(service.blobStore.getReadyBlob(sha256)), 2_000);
              graceTimer.unref?.();
            };

            const immediate = service.blobStore.getReadyBlob(sha256);
            if (immediate) {
              finish(immediate);
              return;
            }

            void pushedPromise.then((ready) => {
              if (!settled && ready) finish(ready);
            });
            void pullPromise.then(
              (pulled) => {
                if (settled) return;
                const ready = pulled ?? service.blobStore.getReadyBlob(sha256);
                if (ready) {
                  finish(ready);
                  return;
                }
                armGraceTimeout();
              },
              () => {
                if (settled) return;
                const ready = service.blobStore.getReadyBlob(sha256);
                if (ready) {
                  finish(ready);
                  return;
                }
                armGraceTimeout();
              },
            );
          });
        } else {
          const pulled = await pullPromise;
          blob = pulled ?? service.blobStore.getReadyBlob(sha256);
        }
      } finally {
        unsubscribeReady?.();
      }
    }
    if (!blob) {
      throw new AppError(`Blob "${sha256}" not found`, {
        code: 'BLOB_NOT_FOUND',
        statusCode: 404,
      });
    }
    const stat = fs.statSync(blob.localPath);
    response.status(200);
    response.setHeader('Content-Type', blob.mimeType || 'application/octet-stream');
    response.setHeader('Content-Length', String(stat.size));
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const stream = fs.createReadStream(blob.localPath);
      stream.on('error', () => {
        if (!response.headersSent) {
          response.status(500).json({
            success: false,
            error: { code: 'BLOB_READ_ERROR', message: 'Failed to stream blob' },
          });
        } else {
          response.end();
        }
        done();
      });
      response.on('finish', done);
      response.on('close', () => {
        if (!stream.destroyed) stream.destroy();
        done();
      });
      stream.pipe(response);
    });
  }));

  router.put('/blobs/:sha256', asyncHandler(async (request: Request, response: Response) => {
    const sha256 = String(request.params.sha256 ?? '').trim().toLowerCase();
    if (!isValidSha256(sha256)) {
      throw new AppError('Invalid SHA-256 blob digest', {
        code: 'INVALID_BLOB_HASH',
        statusCode: 400,
      });
    }

    const rawContentLength = request.header('content-length');
    if (rawContentLength) {
      const declaredLength = Number.parseInt(rawContentLength, 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_SYNC_BLOB_BYTES) {
        throw new AppError(`Blob exceeds maximum allowed size (${MAX_SYNC_BLOB_BYTES} bytes)`, {
          code: 'BLOB_TOO_LARGE',
          statusCode: 413,
        });
      }
    }

    const buffer = await readRawBlobBody(request, MAX_SYNC_BLOB_BYTES);
    if (buffer.length === 0) {
      throw new AppError('Blob upload body must not be empty', {
        code: 'EMPTY_BLOB_BODY',
        statusCode: 400,
      });
    }

    const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (actualHash !== sha256) {
      throw new AppError(`Blob SHA-256 mismatch: expected ${sha256}, got ${actualHash}`, {
        code: 'BLOB_HASH_MISMATCH',
        statusCode: 400,
      });
    }

    const rawContentType = request.header('content-type');
    const mimeType = rawContentType ? rawContentType.split(';')[0].trim() || 'application/octet-stream' : 'application/octet-stream';

    const result = service.receivePushedBlob(sha256, buffer, mimeType);
    response.status(result.alreadyReady ? 200 : 201).json({
      ok: true,
      sha256: result.blob.sha256,
      sizeBytes: result.blob.sizeBytes,
      mimeType: result.blob.mimeType,
      alreadyReady: result.alreadyReady,
      localChangeSeq: result.localChangeSeq,
      changedChannels: result.changedChannels,
    });
  }));

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof AppError) {
      response.status(error.statusCode).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
      return;
    }
    next(error);
  });

  return router;
}

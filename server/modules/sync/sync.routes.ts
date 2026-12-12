import fs from 'node:fs';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import {
  isValidSha256,
  SYNC_BLOB_HOP_HEADER,
  SYNC_BLOB_VISITED_HEADER,
} from '@/modules/sync/sync.blobs.js';
import type { SyncService } from '@/modules/sync/sync.service.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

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
      blob = await service.blobStore.ensureBlobReady(sha256, {
        hop,
        visitedPeerIds,
        selfPeerId: service.getSelfPeerId(),
        timeoutMs: 8_000,
        onBlobReady: (readyBlob) => {
          service.repository.recordBlobReady(readyBlob.sha256);
        },
      });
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

import fsSync, { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import express from 'express';
import mime from 'mime-types';
import multer from 'multer';

import {
  createAssetUploadMiddleware,
  createInvalidImageTypeError,
} from '@/modules/assets/upload.middleware.js';
import {
  FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
  verifyFileGrant,
} from '@/modules/assets/services/file-grant.service.js';
import {
  buildStoredAttachmentRecords,
  buildStoredImageRecords,
  ensureImageAssetsDir,
  isAllowedImageMimeType,
  openStoredAttachmentAsset,
} from '@/modules/assets/services/image-assets.service.js';

const router = express.Router();
const IMAGE_UPLOAD_LIMITS = { fileSize: 15 * 1024 * 1024, files: 5 };
const FILE_UPLOAD_LIMITS = { fileSize: 10 * 1024 * 1024, files: 10 };

// Multer writes uploads straight into the global assets folder; the service
// owns the folder location and the response record shape.
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    ensureImageAssetsDir()
      .then((assetsDir) => cb(null, assetsDir))
      .catch((error) => cb(error as Error, ''));
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    cb(null, `${uniqueSuffix}-${sanitizedName}`);
  },
});

function inferAllowedImageMimeFromFilename(originalname: string): string | null {
  const lower = originalname.trim().toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return null;
}

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (isAllowedImageMimeType(file.mimetype)) {
      cb(null, true);
      return;
    }
    const normalizedMime = (file.mimetype || '').trim().toLowerCase();
    const inferredMime =
      !normalizedMime || normalizedMime === 'application/octet-stream'
        ? inferAllowedImageMimeFromFilename(file.originalname || '')
        : null;
    if (inferredMime) {
      file.mimetype = inferredMime;
      cb(null, true);
    } else {
      cb(createInvalidImageTypeError());
    }
  },
  limits: IMAGE_UPLOAD_LIMITS,
});

const attachmentUpload = multer({
  storage,
  limits: FILE_UPLOAD_LIMITS,
});

/**
 * Stores chat image attachments in the assets directory (default `~/.friday/assets`) and
 * returns their absolute paths for use in provider prompts and chat history.
 */
router.post('/images', createAssetUploadMiddleware(upload.array('images', IMAGE_UPLOAD_LIMITS.files), {
  kind: 'images', maxBytes: IMAGE_UPLOAD_LIMITS.fileSize, maxFiles: IMAGE_UPLOAD_LIMITS.files,
}), async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'No image files provided' });
  }

  const hasEmptyFile = files.some((file) => !Number.isFinite(file.size) || file.size <= 0);
  if (hasEmptyFile) {
    await Promise.all(files.map(async (file) => {
      if (typeof file.path === 'string' && file.path) {
        try {
          await fsPromises.unlink(file.path);
        } catch {
          // Ignore cleanup errors if the uploaded file was already removed.
        }
      }
    }));
    return res.status(400).json({
      code: 'UPLOAD_EMPTY_FILE',
      error: 'Image file cannot be empty (0 bytes)',
    });
  }

  res.json({ images: buildStoredImageRecords(files) });
});

/**
 * Stores provider-neutral chat attachments. Files of any MIME type are
 * accepted because providers inspect them as data through their file-reading
 * tools; uploads are capped at 10 files and 10MB per file.
 */
router.post('/files', createAssetUploadMiddleware(attachmentUpload.array('files', FILE_UPLOAD_LIMITS.files), {
  kind: 'files', maxBytes: FILE_UPLOAD_LIMITS.fileSize, maxFiles: FILE_UPLOAD_LIMITS.files,
}), (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'No files provided' });
  }

  res.json({ attachments: buildStoredAttachmentRecords(files) });
});

function readQueryString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

const ACTIVE_DOCUMENT_ATTACHMENT_MIMES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
]);

function streamGrantedFile(
  res: express.Response,
  realPath: string,
  options: { forceDownload: boolean; fallbackFilename?: string },
): void {
  const contentType = mime.lookup(realPath) || 'application/octet-stream';
  const rawName = options.fallbackFilename || path.basename(realPath) || 'file';
  const asciiFallback = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
  const encodedName = encodeURIComponent(rawName);

  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  if (options.forceDownload || ACTIVE_DOCUMENT_ATTACHMENT_MIMES.has(contentType)) {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
    );
  }

  const stream = fsSync.createReadStream(realPath);
  res.on('close', () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  });
  stream.pipe(res);
  stream.on('error', (error) => {
    console.error('Error streaming granted asset:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error reading asset' });
    }
  });
}

/**
 * Serves one short-lived single-file grant issued by `file-grant.service.ts` via `?grantId=<token>`.
 */
router.get('/granted', (req, res) => {
  const grantId = readQueryString(req.query.grantId);
  if (!grantId) {
    return res.status(400).json({ error: 'grantId is required' });
  }
  const expectedPath = readQueryString(req.query.path) ?? undefined;
  const verified = verifyFileGrant(grantId, expectedPath);
  if (!verified.ok) {
    return res.status(403).json({
      error: 'File is outside allowed roots or grant is invalid',
      code: FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
      reason: verified.reason,
    });
  }
  streamGrantedFile(res, verified.realPath, {
    forceDownload: req.query.download === '1' || req.query.download === 'true',
  });
});

/**
 * Serves one stored image asset by filename, or a single granted file when `?grantId=` is supplied.
 * Only files directly inside the global assets folder are reachable without a valid grant.
 */
router.get('/images/:filename', async (req, res) => {
  const grantId = readQueryString(req.query.grantId);
  if (grantId) {
    const expectedPath = readQueryString(req.query.path) ?? undefined;
    const verified = verifyFileGrant(grantId, expectedPath);
    if (!verified.ok) {
      return res.status(403).json({
        error: 'File is outside allowed roots or grant is invalid',
        code: FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
        reason: verified.reason,
      });
    }
    streamGrantedFile(res, verified.realPath, {
      forceDownload: false,
      fallbackFilename: path.basename(verified.realPath),
    });
    return;
  }

  const asset = await openStoredAttachmentAsset(req.params.filename);
  if (asset.status === 'invalid') {
    return res.status(400).json({ error: 'Invalid asset filename' });
  }
  if (asset.status === 'missing') {
    return res.status(404).json({ error: 'Asset not found' });
  }

  res.setHeader('Content-Type', asset.contentType);
  // Stored-XSS hardening: never let the browser sniff a different type, and
  // force SVGs (which can carry scripts when rendered as a document) to
  // download instead of rendering inline. The chat UI is unaffected — it
  // fetches assets as blobs and shows them through <img>, where SVG scripts
  // never execute.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (asset.contentType === 'image/svg+xml') {
    res.setHeader('Content-Disposition', 'attachment');
  }
  res.on('close', () => {
    if (!asset.stream.destroyed) {
      asset.stream.destroy();
    }
  });
  asset.stream.pipe(res);
  asset.stream.on('error', (error) => {
    console.error('Error streaming image asset:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error reading asset' });
    }
  });
});

/**
 * Downloads one stored non-image attachment, or a single granted file when `?grantId=` is supplied.
 * Content-Disposition prevents uploaded HTML or other active formats from rendering in the application.
 */
router.get('/files/:filename', async (req, res) => {
  const grantId = readQueryString(req.query.grantId);
  if (grantId) {
    const expectedPath = readQueryString(req.query.path) ?? undefined;
    const verified = verifyFileGrant(grantId, expectedPath);
    if (!verified.ok) {
      return res.status(403).json({
        error: 'File is outside allowed roots or grant is invalid',
        code: FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
        reason: verified.reason,
      });
    }
    streamGrantedFile(res, verified.realPath, {
      forceDownload: true,
      fallbackFilename: path.basename(verified.realPath),
    });
    return;
  }

  const asset = await openStoredAttachmentAsset(req.params.filename);
  if (asset.status === 'invalid') {
    return res.status(400).json({ error: 'Invalid asset filename' });
  }
  if (asset.status === 'missing') {
    return res.status(404).json({ error: 'Asset not found' });
  }

  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.filename.replace(/["\r\n]/g, '_')}"`);
  res.on('close', () => {
    if (!asset.stream.destroyed) {
      asset.stream.destroy();
    }
  });
  asset.stream.pipe(res);
  asset.stream.on('error', (error) => {
    console.error('Error streaming attachment asset:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error reading asset' });
    }
  });
});

export default router;

import { api, readApiErrorMessage } from '@/shared/api';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  FileReadOnlyDiffInfo,
  LegacyEditorDraft,
  MarkdownHeadingItem,
  ReadOnlyFileKind,
  UnifiedDiffLine,
} from '@/modules/code-editor/types';

export const FILE_OUTSIDE_ALLOWED_ROOTS_CODE = 'FILE_OUTSIDE_ALLOWED_ROOTS';
export const FILE_OUTSIDE_ALLOWED_ROOTS_MESSAGE = '文件位于工作台与项目挂载目录之外，无法直接预览';
export const FILE_OUTSIDE_ALLOWED_ROOTS_DETAIL =
  '如需直接预览，请将该文件所在目录挂载到工作台或当前项目，或通过受控单文件授权链接打开。';
export const FILE_CHANGED_DURING_READ_CODE = 'FILE_CHANGED_DURING_READ';
export const FILE_CHANGED_DURING_READ_MESSAGE = '文件在读取过程中发生变更，已中止以避免脏读，请重新加载。';
export const CORRUPTED_IMAGE_PREVIEW_MESSAGE = '图片文件已损坏或格式不受支持，无法解码预览';

export const MAX_PREVIEW_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_PREVIEW_IMAGE_DIMENSION = 16_384;
export const MAX_PREVIEW_IMAGE_PIXELS = 33_554_432;
export const MAX_PREVIEW_CANVAS_SIDE = 4_096;
export const CANVAS_DOWNSCALE_TRIGGER_PIXELS = 8_388_608;
export const DEFAULT_CHUNKED_READ_SIZE_BYTES = 512 * 1024;
export const MAX_CHUNKED_READ_TOTAL_BYTES = 100 * 1024 * 1024;

export type FileReadErrorKind =
  | 'outside_allowed_roots'
  | 'forbidden'
  | 'not_found'
  | 'corrupted_media'
  | 'image_too_large'
  | 'file_changed'
  | 'unknown';

export type ClassifiedFileReadError = {
  kind: FileReadErrorKind;
  code: string | null;
  message: string;
  detail?: string;
};

export type ImageBinaryFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp';

export type ImageDimensionsInfo = {
  width: number;
  height: number;
  format: ImageBinaryFormat;
};

export type ImagePreviewValidationResult =
  | { ok: true; dimensions: ImageDimensionsInfo | null }
  | {
      ok: false;
      reason: 'file_too_large' | 'dimension_too_large' | 'pixels_too_large';
      message: string;
      detail: string;
      dimensions?: ImageDimensionsInfo;
    };

export type FileReadSnapshotMeta = {
  mtimeMs: number | null;
  lastModified: string | null;
  size: number | null;
  etag: string | null;
  fileRev: string | null;
};

export type FileSnapshotConsistencyResult =
  | { consistent: true }
  | {
      consistent: false;
      reason: 'file_rev_changed' | 'mtime_changed' | 'size_changed' | 'etag_changed';
    };

export type ChunkedReadBytesResult =
  | {
      ok: true;
      bytes: Uint8Array;
      contentType: string;
      snapshot: FileReadSnapshotMeta;
      chunkCount: number;
    }
  | {
      ok: false;
      error: ClassifiedFileReadError;
    };

export type ChunkedReadTextResult =
  | {
      ok: true;
      content: string;
      snapshot: FileReadSnapshotMeta;
      chunkCount: number;
    }
  | {
      ok: false;
      error: ClassifiedFileReadError;
    };

/** Extracts a machine-readable error `code` from either top-level or nested `{ error: { code } }` API JSON. */
export function extractApiErrorCode(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.code === 'string' && record.code.trim()) {
    return record.code.trim();
  }
  if (record.error && typeof record.error === 'object') {
    const nested = (record.error as Record<string, unknown>).code;
    if (typeof nested === 'string' && nested.trim()) {
      return nested.trim();
    }
  }
  return null;
}

/**
 * Classifies HTTP file/media read errors so `403 FILE_OUTSIDE_ALLOWED_ROOTS` is always
 * surfaced with explicit directory-scope guidance rather than lumped under corrupted media.
 */
export function classifyFileReadError(
  status: number,
  payload: unknown,
  options?: { isMedia?: boolean },
): ClassifiedFileReadError {
  const code = extractApiErrorCode(payload);
  if (status === 403 && code === FILE_OUTSIDE_ALLOWED_ROOTS_CODE) {
    return {
      kind: 'outside_allowed_roots',
      code: FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
      message: FILE_OUTSIDE_ALLOWED_ROOTS_MESSAGE,
      detail: FILE_OUTSIDE_ALLOWED_ROOTS_DETAIL,
    };
  }
  if (status === 404) {
    return {
      kind: 'not_found',
      code,
      message: '文件不存在或已被移除',
    };
  }
  if (status === 403) {
    return {
      kind: 'forbidden',
      code,
      message: options?.isMedia ? '无权预览该媒体文件' : '无权读取该文件',
    };
  }
  const fallback = options?.isMedia ? '无法预览该媒体文件' : '读取文件失败';
  return {
    kind: options?.isMedia ? 'corrupted_media' : 'unknown',
    code,
    message: readApiErrorMessage(payload) || fallback,
  };
}

/** Parses FRIDAY's `<mtimeMs>-<size>` revision token. */
export function parseFileRev(fileRev?: string | null): { mtimeMs: number; size: number } | null {
  if (!fileRev || typeof fileRev !== 'string') return null;
  const match = fileRev.trim().match(/^(\d+)-(\d+)$/);
  if (!match) return null;
  const mtimeMs = Number(match[1]);
  const size = Number(match[2]);
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(size) || size < 0) return null;
  return { mtimeMs, size };
}

/** Parses an HTTP `Content-Range: bytes start-end/total` header. */
export function parseContentRange(header?: string | null): { start: number; end: number; total: number } | null {
  if (!header || typeof header !== 'string') return null;
  const match = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total) || end < start || total <= 0) {
    return null;
  }
  return { start, end, total };
}

function readHeaderValue(
  headers: Headers | Record<string, string | null | undefined> | null | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    const value = (headers as Headers).get(name);
    return value !== null && value.trim() ? value.trim() : null;
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

/** Extracts `mtime` / `size` / `ETag` / `fileRev` metadata from HTTP headers and optional body fields. */
export function extractFileSnapshotMeta(
  headers?: Headers | Record<string, string | null | undefined> | null,
  bodyMeta?: {
    fileRev?: string | null;
    mtimeMs?: number | null;
    size?: number | null;
    isPartial?: boolean;
    ignoreContentLength?: boolean;
  },
): FileReadSnapshotMeta {
  const fileRev = bodyMeta?.fileRev?.trim() || readHeaderValue(headers, 'x-file-rev');
  const parsedRev = parseFileRev(fileRev);

  const headerMtimeRaw = readHeaderValue(headers, 'x-file-mtime-ms');
  const headerMtimeMs = headerMtimeRaw !== null && /^\d+$/.test(headerMtimeRaw) ? Number(headerMtimeRaw) : null;
  const lastModified = readHeaderValue(headers, 'last-modified');
  const parsedLastModMs = lastModified ? Date.parse(lastModified) : Number.NaN;

  const mtimeMs =
    typeof bodyMeta?.mtimeMs === 'number' && Number.isFinite(bodyMeta.mtimeMs)
      ? Math.trunc(bodyMeta.mtimeMs)
      : headerMtimeMs !== null && Number.isFinite(headerMtimeMs)
        ? headerMtimeMs
        : parsedRev?.mtimeMs ?? (Number.isFinite(parsedLastModMs) ? parsedLastModMs : null);

  const contentRange = parseContentRange(readHeaderValue(headers, 'content-range'));
  const headerFileSizeRaw = readHeaderValue(headers, 'x-file-size');
  const headerFileSize = headerFileSizeRaw !== null && /^\d+$/.test(headerFileSizeRaw) ? Number(headerFileSizeRaw) : null;
  const contentType = readHeaderValue(headers, 'content-type');
  const contentEncoding = readHeaderValue(headers, 'content-encoding');
  // Never treat JSON envelope or compressed transfer `Content-Length` as raw on-disk file byte size.
  const shouldIgnoreContentLength = Boolean(
    bodyMeta?.isPartial
    || bodyMeta?.ignoreContentLength
    || (contentType && /\bjson\b/i.test(contentType))
    || (contentEncoding && contentEncoding.toLowerCase() !== 'identity'),
  );
  const contentLengthRaw = !shouldIgnoreContentLength ? readHeaderValue(headers, 'content-length') : null;
  const contentLength = contentLengthRaw !== null && /^\d+$/.test(contentLengthRaw) ? Number(contentLengthRaw) : null;

  const size =
    typeof bodyMeta?.size === 'number' && Number.isFinite(bodyMeta.size)
      ? Math.trunc(bodyMeta.size)
      : contentRange?.total
        ?? (headerFileSize !== null && Number.isFinite(headerFileSize) ? headerFileSize : null)
        ?? parsedRev?.size
        ?? (contentLength !== null && Number.isFinite(contentLength) ? contentLength : null);

  const etag = readHeaderValue(headers, 'etag');

  return {
    mtimeMs,
    lastModified,
    size,
    etag,
    fileRev: fileRev ?? null,
  };
}

/** Verifies that `mtime`, `size`, `ETag`, and `fileRev` did not drift between read chunks. */
export function areFileSnapshotsConsistent(
  baseline: FileReadSnapshotMeta,
  current: FileReadSnapshotMeta,
): FileSnapshotConsistencyResult {
  if (baseline.fileRev && current.fileRev && baseline.fileRev !== current.fileRev) {
    return { consistent: false, reason: 'file_rev_changed' };
  }
  if (baseline.size !== null && current.size !== null && baseline.size !== current.size) {
    return { consistent: false, reason: 'size_changed' };
  }
  if (baseline.mtimeMs !== null && current.mtimeMs !== null && baseline.mtimeMs !== current.mtimeMs) {
    return { consistent: false, reason: 'mtime_changed' };
  }
  if (baseline.lastModified && current.lastModified && baseline.lastModified !== current.lastModified) {
    return { consistent: false, reason: 'mtime_changed' };
  }
  if (baseline.etag && current.etag && baseline.etag !== current.etag) {
    return { consistent: false, reason: 'etag_changed' };
  }
  return { consistent: true };
}

/**
 * Reads a full (`200`) or ranged (`206 Partial Content`) binary response while enforcing
 * `mtime`/`size`/`ETag` consistency across every chunk to prevent torn dirty reads.
 */
export async function readChunkedResponseBytesWithGuard(options: {
  initialResponse: Response;
  fetchRangeChunk: (start: number, end: number) => Promise<Response>;
  chunkSizeBytes?: number;
  maxTotalBytes?: number;
  isMedia?: boolean;
}): Promise<ChunkedReadBytesResult> {
  const { initialResponse, fetchRangeChunk, isMedia = true } = options;
  const chunkSize = Math.max(4096, Math.floor(options.chunkSizeBytes ?? DEFAULT_CHUNKED_READ_SIZE_BYTES));
  const maxTotalBytes = Math.max(1024, Math.floor(options.maxTotalBytes ?? MAX_CHUNKED_READ_TOTAL_BYTES));
  const contentType = initialResponse.headers.get('content-type') || 'application/octet-stream';

  if (initialResponse.status !== 206) {
    const snapshot = extractFileSnapshotMeta(initialResponse.headers, { isPartial: false });
    if (snapshot.size !== null && snapshot.size > maxTotalBytes) {
      return {
        ok: false,
        error: {
          kind: 'image_too_large',
          code: 'FILE_TOO_LARGE',
          message: `文件体积超过预览上限（${Math.round(maxTotalBytes / (1024 * 1024))} MB），请下载后查看`,
        },
      };
    }
    const bytes = new Uint8Array(await initialResponse.arrayBuffer());
    const explicitFileSize = readHeaderValue(initialResponse.headers, 'x-file-size');
    const expectedSize =
      explicitFileSize !== null && /^\d+$/.test(explicitFileSize) ? Number(explicitFileSize) : null;
    if (expectedSize !== null && bytes.byteLength !== expectedSize) {
      return {
        ok: false,
        error: {
          kind: 'file_changed',
          code: FILE_CHANGED_DURING_READ_CODE,
          message: FILE_CHANGED_DURING_READ_MESSAGE,
        },
      };
    }
    return {
      ok: true,
      bytes,
      contentType,
      snapshot,
      chunkCount: 1,
    };
  }

  const firstRange = parseContentRange(initialResponse.headers.get('content-range'));
  const baseline = extractFileSnapshotMeta(initialResponse.headers, { isPartial: true });
  const firstBytes = new Uint8Array(await initialResponse.arrayBuffer());

  if (!firstRange) {
    return {
      ok: true,
      bytes: firstBytes,
      contentType,
      snapshot: baseline,
      chunkCount: 1,
    };
  }

  if (firstRange.total > maxTotalBytes) {
    return {
      ok: false,
      error: {
        kind: 'image_too_large',
        code: 'FILE_TOO_LARGE',
        message: `文件体积超过预览上限（${Math.round(maxTotalBytes / (1024 * 1024))} MB），请下载后查看`,
      },
    };
  }

  const expectedFirstLength = firstRange.end - firstRange.start + 1;
  if (firstBytes.byteLength !== expectedFirstLength) {
    return {
      ok: false,
      error: {
        kind: 'file_changed',
        code: FILE_CHANGED_DURING_READ_CODE,
        message: FILE_CHANGED_DURING_READ_MESSAGE,
      },
    };
  }

  const chunks: Uint8Array[] = [firstBytes];
  let receivedBytes = firstBytes.byteLength;
  let nextOffset = firstRange.end + 1;

  while (nextOffset < firstRange.total) {
    const endOffset = Math.min(firstRange.total - 1, nextOffset + chunkSize - 1);
    const chunkRes = await fetchRangeChunk(nextOffset, endOffset);
    if (!chunkRes.ok) {
      const payload = await chunkRes.json().catch(() => null);
      return {
        ok: false,
        error: classifyFileReadError(chunkRes.status, payload, { isMedia }),
      };
    }

    const chunkSnapshot = extractFileSnapshotMeta(chunkRes.headers, { isPartial: chunkRes.status === 206 });
    const consistency = areFileSnapshotsConsistent(baseline, chunkSnapshot);
    if (!consistency.consistent) {
      return {
        ok: false,
        error: {
          kind: 'file_changed',
          code: FILE_CHANGED_DURING_READ_CODE,
          message: FILE_CHANGED_DURING_READ_MESSAGE,
        },
      };
    }

    const chunkRange = parseContentRange(chunkRes.headers.get('content-range'));
    if (chunkRange && (chunkRange.total !== firstRange.total || chunkRange.start !== nextOffset)) {
      return {
        ok: false,
        error: {
          kind: 'file_changed',
          code: FILE_CHANGED_DURING_READ_CODE,
          message: FILE_CHANGED_DURING_READ_MESSAGE,
        },
      };
    }

    const chunkBytes = new Uint8Array(await chunkRes.arrayBuffer());
    if (chunkBytes.byteLength === 0) {
      return {
        ok: false,
        error: {
          kind: 'file_changed',
          code: FILE_CHANGED_DURING_READ_CODE,
          message: FILE_CHANGED_DURING_READ_MESSAGE,
        },
      };
    }
    if (receivedBytes + chunkBytes.byteLength > firstRange.total) {
      return {
        ok: false,
        error: {
          kind: 'file_changed',
          code: FILE_CHANGED_DURING_READ_CODE,
          message: FILE_CHANGED_DURING_READ_MESSAGE,
        },
      };
    }

    chunks.push(chunkBytes);
    receivedBytes += chunkBytes.byteLength;
    nextOffset += chunkBytes.byteLength;
  }

  if (receivedBytes !== firstRange.total) {
    return {
      ok: false,
      error: {
        kind: 'file_changed',
        code: FILE_CHANGED_DURING_READ_CODE,
        message: FILE_CHANGED_DURING_READ_MESSAGE,
      },
    };
  }

  const assembled = new Uint8Array(receivedBytes);
  let cursor = 0;
  for (const part of chunks) {
    assembled.set(part, cursor);
    cursor += part.byteLength;
  }

  return {
    ok: true,
    bytes: assembled,
    contentType,
    snapshot: baseline,
    chunkCount: chunks.length,
  };
}

/**
 * Reads multi-chunk text slices while validating `mtime`/`size`/`fileRev` consistency
 * across every chunk so concurrent writes never stitch stale and fresh slices together.
 */
export async function readChunkedTextWithGuard(options: {
  fetchChunk: (offset: number) => Promise<{
    content: string;
    fileRev?: string | null;
    mtimeMs?: number | null;
    size?: number | null;
    nextOffset?: number | null;
    eof?: boolean;
  }>;
  maxChunks?: number;
}): Promise<ChunkedReadTextResult> {
  const maxChunks = Math.max(1, Math.floor(options.maxChunks ?? 256));
  const parts: string[] = [];
  let offset = 0;
  let baseline: FileReadSnapshotMeta | null = null;

  for (let idx = 0; idx < maxChunks; idx += 1) {
    const chunk = await options.fetchChunk(offset);
    const meta = extractFileSnapshotMeta(null, {
      fileRev: chunk.fileRev,
      mtimeMs: chunk.mtimeMs,
      size: chunk.size,
    });
    if (!baseline) {
      baseline = meta;
    } else {
      const check = areFileSnapshotsConsistent(baseline, meta);
      if (!check.consistent) {
        return {
          ok: false,
          error: {
            kind: 'file_changed',
            code: FILE_CHANGED_DURING_READ_CODE,
            message: FILE_CHANGED_DURING_READ_MESSAGE,
          },
        };
      }
    }

    parts.push(chunk.content);
    if (chunk.eof || chunk.nextOffset == null || chunk.nextOffset <= offset) {
      return {
        ok: true,
        content: parts.join(''),
        snapshot: baseline,
        chunkCount: parts.length,
      };
    }
    offset = chunk.nextOffset;
  }

  return {
    ok: false,
    error: {
      kind: 'file_changed',
      code: FILE_CHANGED_DURING_READ_CODE,
      message: FILE_CHANGED_DURING_READ_MESSAGE,
    },
  };
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0)
    + (bytes[offset + 1]! << 16)
    + (bytes[offset + 2]! << 8)
    + bytes[offset + 3]!
  );
}

function readInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]!
    | (bytes[offset + 1]! << 8)
    | (bytes[offset + 2]! << 16)
    | (bytes[offset + 3]! << 24)
  );
}

/**
 * Inspects raster image dimensions directly from binary headers (PNG, JPEG, GIF, WebP, BMP)
 * BEFORE the browser decodes pixels, preventing decompression bombs from OOMing the tab.
 */
export function inspectImageBinaryDimensions(bytes: Uint8Array): ImageDimensionsInfo | null {
  if (!bytes || bytes.byteLength < 10) return null;

  // PNG: 8-byte signature + 4-byte length + 'IHDR' + uint32BE width + uint32BE height
  if (
    bytes.byteLength >= 24
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
    && bytes[12] === 0x49
    && bytes[13] === 0x48
    && bytes[14] === 0x44
    && bytes[15] === 0x52
  ) {
    const width = readUint32BE(bytes, 16);
    const height = readUint32BE(bytes, 20);
    if (width > 0 && height > 0) {
      return { width, height, format: 'png' };
    }
    return null;
  }

  // GIF87a / GIF89a
  if (
    bytes.byteLength >= 10
    && bytes[0] === 0x47
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61
  ) {
    const width = readUint16LE(bytes, 6);
    const height = readUint16LE(bytes, 8);
    if (width > 0 && height > 0) {
      return { width, height, format: 'gif' };
    }
    return null;
  }

  // BMP ('BM')
  if (bytes.byteLength >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const width = Math.abs(readInt32LE(bytes, 18));
    const height = Math.abs(readInt32LE(bytes, 22));
    if (width > 0 && height > 0) {
      return { width, height, format: 'bmp' };
    }
    return null;
  }

  // WebP ('RIFF....WEBP')
  if (
    bytes.byteLength >= 30
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { width, height, format: 'webp' };
    } else if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = readUint16LE(bytes, 26) & 0x3fff;
      const height = readUint16LE(bytes, 28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, format: 'webp' };
    } else if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const width = 1 + (b0 | ((b1 & 0x3f) << 8));
      const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      if (width > 0 && height > 0) return { width, height, format: 'webp' };
    }
    return null;
  }

  // JPEG (0xFF 0xD8): walk marker segments until Start of Frame (SOF0..SOF15 except DHT/JPG/DAC)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 3 < bytes.byteLength) {
      while (offset < bytes.byteLength && bytes[offset] !== 0xff) {
        offset += 1;
      }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.byteLength) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // Standalone markers
      if (offset + 1 >= bytes.byteLength) break;
      const segLength = readUint16BE(bytes, offset);
      if (segLength < 2 || offset + segLength > bytes.byteLength) break;
      const isSof =
        marker >= 0xc0
        && marker <= 0xcf
        && marker !== 0xc4
        && marker !== 0xc8
        && marker !== 0xcc;
      if (isSof && segLength >= 7) {
        const height = readUint16BE(bytes, offset + 3);
        const width = readUint16BE(bytes, offset + 5);
        if (width > 0 && height > 0) {
          return { width, height, format: 'jpeg' };
        }
        return null;
      }
      offset += segLength;
    }
  }

  return null;
}

/** Validates image file byte size, max side length, and total pixel count prior to browser decode. */
export function validateImagePreviewLimits(
  bytes: Uint8Array,
  options?: {
    byteLength?: number;
    maxBytes?: number;
    maxDimension?: number;
    maxPixels?: number;
  },
): ImagePreviewValidationResult {
  const maxBytes = options?.maxBytes ?? MAX_PREVIEW_IMAGE_BYTES;
  const maxDimension = options?.maxDimension ?? MAX_PREVIEW_IMAGE_DIMENSION;
  const maxPixels = options?.maxPixels ?? MAX_PREVIEW_IMAGE_PIXELS;
  const byteLength = options?.byteLength ?? bytes.byteLength;

  if (byteLength > maxBytes) {
    const sizeMb = (byteLength / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    return {
      ok: false,
      reason: 'file_too_large',
      message: `图片体积过大（${sizeMb} MB），超过预览上限（${limitMb} MB）`,
      detail: '为防止浏览器内存溢出，已阻止在线解码预览，请点击下方按钮下载到本地查看。',
    };
  }

  const dimensions = inspectImageBinaryDimensions(bytes);
  if (!dimensions) {
    return { ok: true, dimensions: null };
  }

  if (dimensions.width > maxDimension || dimensions.height > maxDimension) {
    return {
      ok: false,
      reason: 'dimension_too_large',
      dimensions,
      message: `图片尺寸过大（${dimensions.width} × ${dimensions.height}），超过单边 ${maxDimension} px 上限`,
      detail: '超大尺寸图片可能触发浏览器显存溢出，已停止自动解码，请下载到本地查看。',
    };
  }

  const totalPixels = dimensions.width * dimensions.height;
  if (totalPixels > maxPixels) {
    const megapixels = (totalPixels / 1_000_000).toFixed(1);
    const limitMp = Math.round(maxPixels / 1_000_000);
    return {
      ok: false,
      reason: 'pixels_too_large',
      dimensions,
      message: `图片像素总量过大（${dimensions.width} × ${dimensions.height}，约 ${megapixels} MP），超过 ${limitMp} MP 预览上限`,
      detail: '为避免解码占用过高内存与显存，已停止在线渲染，请下载到本地查看。',
    };
  }

  return { ok: true, dimensions };
}

/** Explicitly releases Canvas backing texture / GPU VRAM by clearing and collapsing dimensions to 0×0. */
export function releaseCanvasGpuMemory(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  try {
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (ctx && canvas.width > 0 && canvas.height > 0 && typeof ctx.clearRect === 'function') {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  } catch {
    // Ignore context errors in headless/jsdom environments.
  }
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Downscales large-but-within-limit raster images onto a bounded temporary Canvas so browser
 * texture memory stays predictable, guaranteeing `releaseCanvasGpuMemory` and bitmap close in `finally`.
 */
export async function createBoundedImagePreviewBlob(
  blob: Blob,
  dimensions: { width: number; height: number; format?: string } | null,
  options?: {
    maxCanvasSide?: number;
    downscaleTriggerPixels?: number;
    createCanvas?: () => HTMLCanvasElement;
  },
): Promise<{ blob: Blob; downscaled: boolean; width: number | null; height: number | null }> {
  const maxCanvasSide = Math.max(256, Math.floor(options?.maxCanvasSide ?? MAX_PREVIEW_CANVAS_SIDE));
  const triggerPixels = Math.max(1, Math.floor(options?.downscaleTriggerPixels ?? CANVAS_DOWNSCALE_TRIGGER_PIXELS));

  if (!dimensions || dimensions.format === 'gif') {
    return { blob, downscaled: false, width: dimensions?.width ?? null, height: dimensions?.height ?? null };
  }

  const totalPixels = dimensions.width * dimensions.height;
  const maxSide = Math.max(dimensions.width, dimensions.height);
  if (totalPixels <= triggerPixels && maxSide <= maxCanvasSide) {
    return { blob, downscaled: false, width: dimensions.width, height: dimensions.height };
  }

  if (typeof document === 'undefined' && !options?.createCanvas) {
    return { blob, downscaled: false, width: dimensions.width, height: dimensions.height };
  }

  const scale = Math.min(1, maxCanvasSide / maxSide, Math.sqrt(triggerPixels / totalPixels));
  const targetWidth = Math.max(1, Math.round(dimensions.width * scale));
  const targetHeight = Math.max(1, Math.round(dimensions.height * scale));

  let canvas: HTMLCanvasElement | null = null;
  let bitmap: ImageBitmap | null = null;

  try {
    canvas = options?.createCanvas ? options.createCanvas() : document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (!ctx || typeof createImageBitmap !== 'function') {
      return { blob, downscaled: false, width: dimensions.width, height: dimensions.height };
    }

    bitmap = await createImageBitmap(blob);
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const outputType = blob.type === 'image/jpeg' || blob.type === 'image/webp' ? blob.type : 'image/png';
    const rendered = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas?.toBlob === 'function') {
        canvas.toBlob((result) => resolve(result), outputType, 0.9);
      } else {
        resolve(null);
      }
    });

    if (rendered && rendered.size > 0) {
      return { blob: rendered, downscaled: true, width: targetWidth, height: targetHeight };
    }
    return { blob, downscaled: false, width: dimensions.width, height: dimensions.height };
  } catch {
    return { blob, downscaled: false, width: dimensions.width, height: dimensions.height };
  } finally {
    try {
      bitmap?.close();
    } catch {
      // Ignore close errors.
    }
    releaseCanvasGpuMemory(canvas);
  }
}

type ProjectSummaryLite = {
  name?: string;
  projectId?: string;
  path?: string;
  fullPath?: string;
};

const nodeProjectsCache = new Map<string, ProjectSummaryLite[]>();

/** Clears the cached node-to-project lookup table (used by unit tests). */
export function clearReadOnlyViewerProjectCache(): void {
  nodeProjectsCache.clear();
}

function normalizePathForMatch(raw?: string | null): string {
  if (!raw) return '';
  const slashed = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-z]:/i.test(slashed) || slashed.startsWith('//')) {
    return slashed.toLowerCase();
  }
  return slashed;
}

export function pathsMatch(a?: string | null, b?: string | null): boolean {
  const normA = normalizePathForMatch(a);
  const normB = normalizePathForMatch(b);
  return Boolean(normA && normB && normA === normB);
}

export function countTextLines(text: string): number {
  if (!text) return 1;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function hasDiffPayload(diffInfo?: FileReadOnlyDiffInfo | null): boolean {
  if (!diffInfo) return false;
  return (
    diffInfo.oldContent !== undefined
    || diffInfo.newContent !== undefined
    || diffInfo.old_string !== undefined
    || diffInfo.new_string !== undefined
  );
}

export function detectReadOnlyFileKind(
  name: string,
  filePath: string,
  diffInfo?: FileReadOnlyDiffInfo | null,
): ReadOnlyFileKind {
  if (hasDiffPayload(diffInfo)) return 'diff';
  const target = (name || filePath || '').trim().split(/[?#]/)[0] ?? '';
  if (/\.(?:md|markdown|mdx)$/i.test(target)) return 'markdown';
  if (/\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i.test(target)) return 'image';
  if (/\.pdf$/i.test(target)) return 'pdf';
  if (/\.(?:mp4|webm|mov|ogv)$/i.test(target)) return 'video';
  if (/\.(?:mp3|wav|ogg|m4a|flac)$/i.test(target)) return 'audio';
  if (
    /\.(?:zip|gz|7z|rar|tar|exe|dll|so|dylib|woff2?|ttf|otf|bin|pt|pth|safetensors|db|sqlite3?|docx?|xlsx?|pptx?)$/i.test(
      target,
    )
  ) {
    return 'binary';
  }
  return 'code';
}

export function isEditableInTerminalKind(kind: ReadOnlyFileKind): boolean {
  return kind === 'markdown' || kind === 'code' || kind === 'diff';
}

export function isHtmlFileName(name: string, filePath?: string): boolean {
  const target = (name || filePath || '').trim().split(/[?#]/)[0] ?? '';
  return /\.html?$/i.test(target);
}

/** Returns true when the target filename or path has a CSV or TSV tabular data extension. */
export function isCsvFileName(name: string, filePath?: string): boolean {
  const target = (name || filePath || '').trim().split(/[?#]/)[0] ?? '';
  return /\.(?:csv|tsv)$/i.test(target);
}

const EXT_TO_HLJS_LANG: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  json: 'json',
  jsonc: 'json',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  ps1: 'powershell',
  sql: 'sql',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  conf: 'ini',
  env: 'bash',
  md: 'markdown',
  markdown: 'markdown',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  mk: 'makefile',
  diff: 'diff',
  patch: 'diff',
};

export function detectHljsLanguage(name: string, filePath?: string): string | null {
  const base = (name || filePath || '').replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
  if (!base) return null;
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot + 1);
  return EXT_TO_HLJS_LANG[ext] ?? null;
}

export function buildBreadcrumbSegments(filePath: string, fallbackName: string): string[] {
  const clean = (filePath || fallbackName).trim().replace(/\\/g, '/');
  if (!clean) return fallbackName ? [fallbackName] : [];
  const rawSegments = clean.split('/').filter(Boolean);
  if (rawSegments.length <= 5) return rawSegments;
  // Compact leading home prefix (e.g. Users/<name>/workbench/... -> workbench/...)
  const workbenchIdx = rawSegments.findIndex((seg) => seg.toLowerCase() === 'workbench');
  if (workbenchIdx > 0 && rawSegments.length - workbenchIdx <= 6) {
    return rawSegments.slice(workbenchIdx);
  }
  return ['…', ...rawSegments.slice(-4)];
}

export function resolveRelativeAssetPath(baseFilePath: string, rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  // External URLs, data URIs, and anchor links do not need local file resolution.
  if (
    /^(?:https?:|data:|blob:|mailto:|tel:|\/\/|#)/i.test(trimmed)
    && !/^(?:[a-z]:[\\/]|file:)/i.test(trimmed)
  ) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return decodeURIComponent(new URL(trimmed).pathname).replace(/^\/([a-z]:)/i, '$1');
    } catch {
      return null;
    }
  }
  if (/^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith('/')) {
    return trimmed;
  }
  const normalizedBase = baseFilePath.replace(/\\/g, '/');
  const slashIdx = normalizedBase.lastIndexOf('/');
  const dirPart = slashIdx >= 0 ? normalizedBase.slice(0, slashIdx + 1) : '/';
  const basePrefix = /^[a-z]:\//i.test(dirPart) ? `file:///${dirPart}` : `file://${dirPart.startsWith('/') ? '' : '/'}${dirPart}`;
  try {
    const resolved = new URL(trimmed.replace(/\\/g, '/'), basePrefix);
    return decodeURIComponent(resolved.pathname).replace(/^\/([a-z]:)/i, '$1');
  } catch {
    return null;
  }
}

export async function resolveProjectIdForNodeFile(
  filePath: string,
  explicitProjectName: string | undefined,
  nodeId: string | undefined,
  selfPeerId: string,
): Promise<string | null> {
  const explicit = explicitProjectName?.trim();
  if (explicit) return explicit;

  const normalizedNode = normalizePeerId(nodeId, selfPeerId);
  let projects = nodeProjectsCache.get(normalizedNode);
  if (!projects) {
    try {
      const response = isRemoteNode(normalizedNode, selfPeerId)
        ? await api.projects(normalizedNode)
        : await api.projects();
      if (!response.ok) return null;
      const data = await response.json().catch(() => null);
      const list = Array.isArray(data)
        ? data
        : data && typeof data === 'object' && Array.isArray((data as { projects?: unknown }).projects)
          ? (data as { projects: ProjectSummaryLite[] }).projects
          : [];
      projects = list as ProjectSummaryLite[];
      if (projects.length > 0) {
        nodeProjectsCache.set(normalizedNode, projects);
      }
    } catch {
      return null;
    }
  }

  const targetNorm = normalizePathForMatch(filePath).toLowerCase();
  let bestId: string | null = null;
  let bestLen = -1;
  for (const proj of projects) {
    const id = proj.projectId?.trim() || proj.name?.trim() || '';
    if (!id) continue;
    const root = normalizePathForMatch(proj.fullPath || proj.path || '').toLowerCase();
    if (root && (targetNorm === root || targetNorm.startsWith(`${root}/`)) && root.length > bestLen) {
      bestId = id;
      bestLen = root.length;
    }
  }
  if (bestId) return bestId;
  const first = projects.find((p) => p.projectId?.trim() || p.name?.trim());
  return first?.projectId?.trim() || first?.name?.trim() || null;
}

/** Extracts ATX headings (h1..h4) with 1-based source line numbers, ignoring fenced code blocks. */
export function extractMarkdownOutline(markdown: string): MarkdownHeadingItem[] {
  const lines = markdown.split(/\r?\n/);
  const items: MarkdownHeadingItem[] = [];
  let activeFence: string | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? '';
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;

    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (!headingMatch) continue;
    const level = headingMatch[1]!.length;
    const text = headingMatch[2]!
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    if (!text) continue;
    items.push({
      id: `md-heading-${idx + 1}`,
      level,
      text,
      line: idx + 1,
    });
  }
  return items;
}

/**
 * Finds the rendered block covering `targetLine`, or the nearest block when `targetLine`
 * falls on a blank separator line between Markdown blocks.
 */
export function findNearestSourceBlock(
  container: HTMLElement | null,
  targetLine: number | null,
): HTMLElement | null {
  if (!container || targetLine === null || targetLine < 1) return null;
  const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-source-line]'));
  if (nodes.length === 0) return null;

  let exactBest: { el: HTMLElement; span: number } | null = null;
  let nearestBest: { el: HTMLElement; distance: number; start: number } | null = null;

  for (const el of nodes) {
    const start = Number.parseInt(el.dataset.sourceLine ?? '', 10);
    if (!Number.isFinite(start) || start < 1) continue;
    const parsedEnd = Number.parseInt(el.dataset.sourceEndLine ?? '', 10);
    const end = Number.isFinite(parsedEnd) && parsedEnd >= start ? parsedEnd : start;

    if (targetLine >= start && targetLine <= end) {
      const span = end - start;
      // Prefer the tightest (most specific) block when nested (e.g. <li> inside <ul>).
      if (!exactBest || span <= exactBest.span) {
        exactBest = { el, span };
      }
      continue;
    }

    const distance = targetLine < start ? start - targetLine : targetLine - end;
    if (
      !nearestBest
      || distance < nearestBest.distance
      || (distance === nearestBest.distance && start < nearestBest.start)
    ) {
      nearestBest = { el, distance, start };
    }
  }

  return exactBest?.el ?? nearestBest?.el ?? null;
}

export type LineDiffResult = {
  lines: UnifiedDiffLine[];
  truncated: boolean;
};

const MAX_MYERS_EDIT_DISTANCE = 1_000;

function splitTextForDiff(text: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (text.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: body.split('\n'),
    hasTrailingNewline,
  };
}

function runBoundedMyersDiff(
  midM: number,
  midN: number,
  equal: (a: number, b: number) => boolean,
  maxD: number,
): Array<{ kind: 'context' | 'add' | 'remove'; a: number | null; b: number | null }> | null {
  if (midM === 0 && midN === 0) return [];
  if (midM === 0) {
    if (midN > maxD) return null;
    return Array.from({ length: midN }, (_, b) => ({ kind: 'add' as const, a: null, b }));
  }
  if (midN === 0) {
    if (midM > maxD) return null;
    return Array.from({ length: midM }, (_, a) => ({ kind: 'remove' as const, a, b: null }));
  }

  const limit = Math.min(midM + midN, maxD);
  const offset = limit + 1;
  const v = new Int32Array(2 * offset + 1);
  v.fill(-1);
  v[offset + 1] = 0;

  // Store only the active slice `[-d..d]` before each step `d` so backtracking stays compact.
  const snapshots: Int32Array[] = [];

  for (let d = 0; d <= limit; d += 1) {
    const snapWidth = 2 * d + 1;
    const snap = new Int32Array(snapWidth);
    for (let k = -d; k <= d; k += 1) {
      snap[k + d] = v[offset + k]!;
    }
    snapshots.push(snap);

    for (let k = -d; k <= d; k += 2) {
      const goDown = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
      let x = goDown ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < midM && y < midN && equal(x, y)) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;

      if (x === midM && y === midN) {
        const reversed: Array<{ kind: 'context' | 'add' | 'remove'; a: number | null; b: number | null }> = [];
        let curX = midM;
        let curY = midN;

        for (let step = d; step > 0; step -= 1) {
          const prevSnap = snapshots[step]!;
          const curK = curX - curY;
          const prevDown =
            curK === -step
            || (curK !== step && prevSnap[curK - 1 + step]! < prevSnap[curK + 1 + step]!);
          const prevK = prevDown ? curK + 1 : curK - 1;
          const prevX = prevSnap[prevK + step]!;
          const prevY = prevX - prevK;

          while (curX > prevX && curY > prevY) {
            curX -= 1;
            curY -= 1;
            reversed.push({ kind: 'context', a: curX, b: curY });
          }
          if (curX === prevX) {
            curY -= 1;
            reversed.push({ kind: 'add', a: null, b: curY });
          } else {
            curX -= 1;
            reversed.push({ kind: 'remove', a: curX, b: null });
          }
        }

        while (curX > 0 && curY > 0) {
          curX -= 1;
          curY -= 1;
          reversed.push({ kind: 'context', a: curX, b: curY });
        }

        reversed.reverse();
        return reversed;
      }
    }
  }

  return null;
}

/**
 * Computes a lightweight read-only unified line diff between old and new text.
 * - Drops only the final line terminator (so `'a\nb\n'` has 2 lines, not 3, while real blank lines
 *   like `'\n'` or `'a\nb\n\n'` are preserved) and preserves trailing-newline-only Git diffs.
 * - Strips identical prefix & suffix first, then runs bounded Myers O((M+N)*D) diff so even
 *   multi-thousand-line files with localized edits stay exact and sub-millisecond.
 * - When the edit distance genuinely exceeds the safe client budget, returns `truncated: true`
 *   with empty `lines` rather than falsely marking unchanged lines as deleted + re-added.
 */
export function computeLineDiffResult(
  oldText: string,
  newText: string,
  maxEditDistance = MAX_MYERS_EDIT_DISTANCE,
): LineDiffResult {
  const oldParsed = splitTextForDiff(oldText);
  const newParsed = splitTextForDiff(newText);
  const oldLines = oldParsed.lines;
  const newLines = newParsed.lines;
  const m = oldLines.length;
  const n = newLines.length;

  const linesEqual = (i: number, j: number): boolean => {
    if (oldLines[i] !== newLines[j]) return false;
    const oldHasNl = i < m - 1 || oldParsed.hasTrailingNewline;
    const newHasNl = j < n - 1 || newParsed.hasTrailingNewline;
    return oldHasNl === newHasNl;
  };

  // 1. Strip identical prefix
  let prefix = 0;
  while (prefix < m && prefix < n && linesEqual(prefix, prefix)) {
    prefix += 1;
  }

  // 2. Strip identical suffix (without overlapping prefix)
  let suffix = 0;
  while (
    suffix < m - prefix
    && suffix < n - prefix
    && linesEqual(m - 1 - suffix, n - 1 - suffix)
  ) {
    suffix += 1;
  }

  const midM = m - prefix - suffix;
  const midN = n - prefix - suffix;

  const midOps = runBoundedMyersDiff(
    midM,
    midN,
    (a, b) => linesEqual(prefix + a, prefix + b),
    maxEditDistance,
  );
  if (midOps === null) {
    return { lines: [], truncated: true };
  }

  const out: UnifiedDiffLine[] = [];
  for (let idx = 0; idx < prefix; idx += 1) {
    out.push({ kind: 'context', oldLine: idx + 1, newLine: idx + 1, text: oldLines[idx]! });
  }
  for (const op of midOps) {
    if (op.kind === 'context') {
      const oi = prefix + op.a!;
      const ni = prefix + op.b!;
      out.push({ kind: 'context', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi]! });
    } else if (op.kind === 'remove') {
      const oi = prefix + op.a!;
      out.push({ kind: 'remove', oldLine: oi + 1, newLine: null, text: oldLines[oi]! });
    } else {
      const ni = prefix + op.b!;
      out.push({ kind: 'add', oldLine: null, newLine: ni + 1, text: newLines[ni]! });
    }
  }
  for (let idx = 0; idx < suffix; idx += 1) {
    const oi = m - suffix + idx;
    const ni = n - suffix + idx;
    out.push({ kind: 'context', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi]! });
  }

  return { lines: out, truncated: false };
}

/** Convenience wrapper returning the computed unified diff lines (empty when over client budget). */
export function computeSimpleLineDiff(oldText: string, newText: string): UnifiedDiffLine[] {
  return computeLineDiffResult(oldText, newText).lines;
}

const LEGACY_DRAFT_KEY_PATTERNS = [
  /^vditor/i,
  /^friday[-_:]?editor[-_:]?draft/i,
  /^code[-_:]?editor[-_:]?draft/i,
];

/** Scans localStorage for leftover drafts written by removed pre-v3.5.0 web editors. */
export function scanLegacyEditorDrafts(): LegacyEditorDraft[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  const drafts: LegacyEditorDraft[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !LEGACY_DRAFT_KEY_PATTERNS.some((pattern) => pattern.test(key))) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw || !raw.trim()) continue;
      drafts.push({
        storageKey: key,
        preview: raw.trim().slice(0, 120),
        content: raw,
      });
    }
  } catch {
    return [];
  }
  return drafts;
}

/** Clears legacy pre-v3.5.0 editor draft keys from localStorage after user confirmation/export. */
export function clearLegacyEditorDrafts(keys: readonly string[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  for (const key of keys) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore storage quota/security errors on cleanup.
    }
  }
}

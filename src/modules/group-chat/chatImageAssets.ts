import { api, authenticatedFetch } from '@/shared/api';
import { normalizePeerId } from '@/shared/nodeRouting';

export const CHAT_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export const CHAT_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
export const CHAT_IMAGE_MAX_COUNT = 5;

const IMAGE_EXT_REGEX = /\.(?:png|jpe?g|webp|gif)$/i;
const CLOUDCLI_ASSET_IMAGE_REGEX = /(?:^|\/)\.(?:friday|cloudcli)\/assets\/([^/]+)$/i;

function inferImageMimeFromFilename(filename: string): string | null {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return null;
}

function normalizeImageFileMime(file: File): File {
  const normalizedType = (file.type || '').trim().toLowerCase();
  if (normalizedType && normalizedType !== 'application/octet-stream') {
    return file;
  }
  const inferred = inferImageMimeFromFilename(file.name);
  if (!inferred) return file;
  return new File([file], file.name, {
    type: inferred,
    lastModified: file.lastModified,
  });
}

const assetBlobUrlCache = new Map<string, Promise<string | null>>();
const artifactBlobUrlCache = new Map<string, Promise<string | null>>();
const syncBlobUrlCache = new Map<string, Promise<string | null>>();

/** Returns true if a file path points to a supported raster image extension. */
export function isImageArtifactPath(filePath: string): boolean {
  return IMAGE_EXT_REGEX.test(filePath.trim());
}

/**
 * Extracts the stored asset filename if the artifact path resides in `~/.friday/assets/`
 * (or legacy `~/.cloudcli/assets/`) and is an image file; returns `null` otherwise.
 */
export function extractCloudCliAssetImageFilename(filePath: string): string | null {
  const normalized = filePath.trim().replace(/\\/g, '/');
  if (!isImageArtifactPath(normalized)) return null;
  const match = CLOUDCLI_ASSET_IMAGE_REGEX.exec(normalized);
  if (!match) return null;
  const filename = match[1]?.trim();
  return filename && !filename.includes('..') ? filename : null;
}

/** Extracts supported image File objects from a ClipboardEvent or DragEvent DataTransfer. */
export function extractImageFilesFromTransfer(transfer: DataTransfer | null | undefined): File[] {
  if (!transfer) return [];
  const fromFiles = Array.from(transfer.files || [])
    .filter((file) => CHAT_IMAGE_MIME_TYPES.has(file.type) || IMAGE_EXT_REGEX.test(file.name))
    .map(normalizeImageFileMime);
  if (fromFiles.length > 0) return fromFiles;

  const fromItems: File[] = [];
  for (const item of Array.from(transfer.items || [])) {
    if (item.kind !== 'file') continue;
    const itemType = (item.type || '').trim().toLowerCase();
    const hasKnownImageMime = CHAT_IMAGE_MIME_TYPES.has(itemType);
    const isUnknownMime = !itemType || itemType === 'application/octet-stream';
    if (!hasKnownImageMime && !isUnknownMime) continue;
    const file = item.getAsFile();
    if (!file) continue;
    const fileType = (file.type || '').trim().toLowerCase();
    if (
      hasKnownImageMime
      || CHAT_IMAGE_MIME_TYPES.has(fileType)
      || IMAGE_EXT_REGEX.test(file.name)
    ) {
      fromItems.push(normalizeImageFileMime(file));
    }
  }
  return fromItems;
}

/** Fetches an authenticated `/api/assets/images/:filename` blob and caches its Object URL in memory. */
export function loadAuthenticatedAssetImageUrl(filename: string): Promise<string | null> {
  const key = filename.trim();
  if (!key) return Promise.resolve(null);
  const existing = assetBlobUrlCache.get(key);
  if (existing) return existing;

  const promise = (async () => {
    try {
      if (typeof api.assets?.image !== 'function') return null;
      const response = await api.assets.image(key);
      if (!response.ok) {
        assetBlobUrlCache.delete(key);
        return null;
      }
      const blob = await response.blob();
      if (typeof URL.createObjectURL !== 'function') return null;
      return URL.createObjectURL(blob);
    } catch {
      assetBlobUrlCache.delete(key);
      return null;
    }
  })();

  assetBlobUrlCache.set(key, promise);
  return promise;
}

/**
 * Fetches an authenticated content-addressed blob (`/api/sync/blobs/<sha256>`) from the local mirror
 * and caches its Object URL. Failed fetches (e.g. blob still syncing) are evicted from cache so a
 * subsequent `sync_delta` with `domains` containing `'blob'` retries cleanly.
 */
export function loadAuthenticatedSyncBlobUrl(
  blobUrlOrSha256: string,
): Promise<string | null> {
  const raw = blobUrlOrSha256.trim();
  if (!raw) return Promise.resolve(null);
  const url = raw.startsWith('/') || /^https?:\/\//i.test(raw)
    ? raw
    : typeof api.sync?.getBlobUrl === 'function'
      ? api.sync.getBlobUrl(raw)
      : `/api/sync/blobs/${encodeURIComponent(raw)}`;

  const existing = syncBlobUrlCache.get(url);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const response = await authenticatedFetch(url);
      if (!response.ok) {
        syncBlobUrlCache.delete(url);
        return null;
      }
      const blob = await response.blob();
      if (typeof URL.createObjectURL !== 'function') return null;
      return URL.createObjectURL(blob);
    } catch {
      syncBlobUrlCache.delete(url);
      return null;
    }
  })();

  syncBlobUrlCache.set(url, promise);
  return promise;
}

/**
 * Fetches an authenticated `/api/group/artifact-image?path=...&nodeId=...` image blob
 * (transparently supporting local Mac and remote Windows workbench artifacts) and caches its Object URL.
 */
export function loadAuthenticatedArtifactImageUrl(
  artifactPath: string,
  nodeId?: string | null,
): Promise<string | null> {
  const cleanPath = artifactPath.trim();
  if (!cleanPath || !isImageArtifactPath(cleanPath)) return Promise.resolve(null);
  const normalizedNode = normalizePeerId(nodeId);
  const cacheKey = `${normalizedNode}::${cleanPath}`;
  const existing = artifactBlobUrlCache.get(cacheKey);
  if (existing) return existing;

  const promise = (async () => {
    try {
      if (typeof api.groupChat?.artifactImage !== 'function') return null;
      const response = await api.groupChat.artifactImage(cleanPath, normalizedNode);
      if (!response.ok) {
        artifactBlobUrlCache.delete(cacheKey);
        return null;
      }
      const blob = await response.blob();
      if (typeof URL.createObjectURL !== 'function') return null;
      return URL.createObjectURL(blob);
    } catch {
      artifactBlobUrlCache.delete(cacheKey);
      return null;
    }
  })();

  artifactBlobUrlCache.set(cacheKey, promise);
  return promise;
}

/**
 * Unified authenticated image loader for chat message `artifacts`:
 * - `~/.friday/assets/<file>` (or legacy `~/.cloudcli/assets/<file>`) user uploads use `/api/assets/images/<file>`;
 * - all other local/remote image artifact paths use `/api/group/artifact-image?path=...&nodeId=...`.
 */
export function loadAuthenticatedChatImageUrl(
  artifactPath: string,
  nodeId?: string | null,
): Promise<string | null> {
  const assetFilename = extractCloudCliAssetImageFilename(artifactPath);
  if (assetFilename) {
    return loadAuthenticatedAssetImageUrl(assetFilename);
  }
  return loadAuthenticatedArtifactImageUrl(artifactPath, nodeId);
}

/** Clears the cached asset, sync-blob, and artifact blob URL maps (used by unit tests between cases). */
export function clearAssetImageUrlCache(): void {
  assetBlobUrlCache.clear();
  artifactBlobUrlCache.clear();
  syncBlobUrlCache.clear();
}

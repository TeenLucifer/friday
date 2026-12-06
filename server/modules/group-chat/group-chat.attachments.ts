import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { LOCAL_NODE_ID, type StoredRemoteNode } from '@/modules/nodes/index.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import type {
  GroupArtifactInput,
  GroupMessageAttachment,
  GroupMessageFileAttachment,
  GroupMessageImageAttachment,
} from '@/shared/types.js';

export const MAX_GROUP_IMAGE_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const REMOTE_IMAGE_FETCH_TIMEOUT_MS = 15_000;
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

export type GroupAttachmentSyncBlob = {
  filename: string;
  name: string;
  dataBase64: string;
};

export type ResolveGroupAttachmentsOptions = {
  items: GroupArtifactInput[];
  defaultNodeId: string;
  workbenchRoot: string;
  homeDir?: string;
  assetsDir?: string;
  taskRepos?: string[];
  getRemoteNodeById?: (nodeId: string) => StoredRemoteNode | null | undefined;
};

/** Returns true when a path ends with a supported chat image extension. */
export function isSupportedGroupImagePath(rawPath: string): boolean {
  return SUPPORTED_IMAGE_EXTENSIONS.has(path.extname(rawPath.trim()).toLowerCase());
}

/** Returns the default global `~/.friday/assets` directory (falling back to `~/.cloudcli/assets`) for a given home directory. */
export function getDefaultGroupAssetsDir(homeDir: string = os.homedir()): string {
  return path.join(resolveFridayDataDir({ homeDir }), 'assets');
}

function normalizeComparePath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeComparePath(candidatePath);
  const normRoot = normalizeComparePath(rootPath);
  const rel = path.relative(normRoot, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function extractDisplayName(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function isWindowsAbsolutePath(rawPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(rawPath);
}

function buildArchivedAssetFilename(originalName: string): string {
  const rawBase = extractDisplayName(originalName) || 'image.png';
  const ext = path.extname(rawBase).toLowerCase();
  const safeExt = SUPPORTED_IMAGE_EXTENSIONS.has(ext) ? ext : '.png';
  const stem = rawBase.slice(0, rawBase.length - ext.length).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+|_+$/g, '') || 'image';
  const trimmedStem = stem.slice(0, 64);
  const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  return `${uniqueSuffix}-${trimmedStem}${safeExt}`;
}

async function writeBufferAtomically(targetPath: string, data: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } catch {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Ignore temp cleanup failures.
    }
    await fs.writeFile(targetPath, data);
  }
}

function writeBufferAtomicallySync(targetPath: string, data: Buffer): void {
  fsSync.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fsSync.writeFileSync(tmpPath, data);
    fsSync.renameSync(tmpPath, targetPath);
  } catch {
    try {
      if (fsSync.existsSync(tmpPath)) fsSync.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failures.
    }
    fsSync.writeFileSync(targetPath, data);
  }
}

function resolveCandidateLocalPath(options: {
  rawPath: string;
  workbenchRoot: string;
  homeDir: string;
  taskRepos?: string[];
}): string {
  const { rawPath, workbenchRoot, homeDir, taskRepos = [] } = options;
  const expanded = expandHomePath(rawPath.trim(), homeDir);
  if (path.isAbsolute(expanded)) {
    return path.resolve(expanded);
  }

  // Try resolving relative paths against each associated repo of the sending task first.
  for (const repo of taskRepos) {
    const repoExpanded = expandHomePath(repo.trim(), homeDir);
    const repoDir = path.isAbsolute(repoExpanded)
      ? path.resolve(repoExpanded)
      : path.resolve(workbenchRoot, repoExpanded);
    const candidate = path.resolve(repoDir, expanded);
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }

  return path.resolve(workbenchRoot, expanded);
}

async function resolveAllowedImageRoots(workbenchRoot: string, homeDir: string, assetsDir: string): Promise<{
  lexicalRoots: string[];
  realRoots: string[];
  realAssetsDir: string;
}> {
  const resolvedAssets = path.resolve(assetsDir);
  const lexicalRoots = [
    path.resolve(workbenchRoot),
    resolvedAssets,
    path.resolve(homeDir, '.gemini', 'antigravity-cli', 'brain'),
  ];
  const realRoots: string[] = [];
  for (const root of lexicalRoots) {
    try {
      realRoots.push(await fs.realpath(root));
    } catch {
      realRoots.push(root);
    }
  }
  let realAssetsDir = resolvedAssets;
  try {
    realAssetsDir = await fs.realpath(resolvedAssets);
  } catch {
    // Directory may not exist yet; resolved path is fine.
  }
  return { lexicalRoots, realRoots, realAssetsDir };
}

function fetchRemoteArtifactBytes(node: StoredRemoteNode, remotePath: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const parsedBase = new URL(node.url);
      const basePath = parsedBase.pathname.replace(/\/+$/, '');
      targetUrl = new URL(
        `${parsedBase.origin}${basePath}/api/group/artifact-image?path=${encodeURIComponent(remotePath)}&nodeId=${LOCAL_NODE_ID}`,
      );
    } catch {
      resolve(null);
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          'X-Node-Token': node.token,
          Accept: 'image/*',
        },
        timeout: REMOTE_IMAGE_FETCH_TIMEOUT_MS,
        ...(isHttps ? { rejectUnauthorized: !node.insecureTls } : {}),
      },
      (res) => {
        if ((res.statusCode ?? 500) !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_GROUP_IMAGE_ATTACHMENT_BYTES) {
            overflowed = true;
            res.destroy();
            resolve(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (!overflowed) {
            resolve(Buffer.concat(chunks));
          }
        });
        res.on('error', () => resolve(null));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function archiveSingleLocalImage(options: {
  rawPath: string;
  explicitName?: string;
  nodeId: string;
  workbenchRoot: string;
  homeDir: string;
  assetsDir: string;
  taskRepos?: string[];
}): Promise<GroupMessageImageAttachment | null> {
  const { rawPath, explicitName, nodeId, workbenchRoot, homeDir, assetsDir, taskRepos } = options;
  const trimmedRaw = rawPath.trim();
  const assetUrlPrefix = '/api/assets/images/';
  const effectiveRawPath = trimmedRaw.startsWith(assetUrlPrefix)
    ? (() => {
        try {
          const decoded = decodeURIComponent(trimmedRaw.slice(assetUrlPrefix.length));
          if (!decoded || decoded.includes('/') || decoded.includes('\\') || decoded.includes('..')) {
            return trimmedRaw;
          }
          return path.join(path.resolve(assetsDir), decoded);
        } catch {
          return trimmedRaw;
        }
      })()
    : trimmedRaw;

  const candidate = resolveCandidateLocalPath({ rawPath: effectiveRawPath, workbenchRoot, homeDir, taskRepos });
  const { lexicalRoots, realRoots, realAssetsDir } = await resolveAllowedImageRoots(workbenchRoot, homeDir, assetsDir);

  if (!lexicalRoots.some((root) => isPathInsideRoot(candidate, root))) {
    return null;
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(candidate);
  } catch {
    return null;
  }

  if (!realRoots.some((root) => isPathInsideRoot(realPath, root))) {
    return null;
  }
  if (!isSupportedGroupImagePath(realPath)) {
    return null;
  }

  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(realPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_GROUP_IMAGE_ATTACHMENT_BYTES) {
    return null;
  }

  const displayName = explicitName?.trim() || extractDisplayName(rawPath) || path.basename(realPath);

  // Already a direct child of `~/.cloudcli/assets/` -> reuse directly without copying!
  if (normalizeComparePath(path.dirname(realPath)) === normalizeComparePath(realAssetsDir)) {
    const filename = path.basename(realPath);
    return {
      kind: 'image',
      filename,
      url: `/api/assets/images/${encodeURIComponent(filename)}`,
      name: displayName,
      nodeId,
      originalPath: realPath,
    };
  }

  // Copy atomically into `~/.cloudcli/assets/<timestamp>-<rand>-<safeName>` so the image stays permanently readable.
  const bytes = await fs.readFile(realPath);
  const archivedFilename = buildArchivedAssetFilename(displayName);
  const archivedTargetPath = path.join(path.resolve(assetsDir), archivedFilename);
  await writeBufferAtomically(archivedTargetPath, bytes);

  return {
    kind: 'image',
    filename: archivedFilename,
    url: `/api/assets/images/${encodeURIComponent(archivedFilename)}`,
    name: displayName,
    nodeId,
    originalPath: realPath,
  };
}

/**
 * Resolves flexible `artifacts` / `attachments` inputs (`string | { path, nodeId?, name? }`)
 * into both structured `GroupMessageAttachment[]` and legacy `artifacts: string[]`:
 * - Supported local images inside whitelisted directories are archived into `~/.cloudcli/assets/`
 *   (or reused directly if already stored there) with permanent `/api/assets/images/<filename>` URLs.
 * - Explicit remote images (`{ nodeId: 'node-...', path }`) are fetched once via `X-Node-Token`
 *   and archived into Hub's `~/.cloudcli/assets/`.
 * - Non-image code/doc files are normalized against task repos / `workbenchRoot` with an explicit `nodeId`.
 */
export async function resolveGroupMessageAttachments(
  options: ResolveGroupAttachmentsOptions,
): Promise<{
  attachments: GroupMessageAttachment[];
  legacyArtifacts: string[];
}> {
  const { items, defaultNodeId, workbenchRoot, taskRepos, getRemoteNodeById } = options;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const assetsDir = path.resolve(options.assetsDir ?? getDefaultGroupAssetsDir(homeDir));

  const attachments: GroupMessageAttachment[] = [];
  const legacyArtifacts: string[] = [];
  const seenAttachmentKeys = new Set<string>();
  const seenLegacyKeys = new Set<string>();

  for (const item of items) {
    const rawPath = typeof item === 'string' ? item.trim() : item?.path?.trim() || '';
    if (!rawPath) continue;

    const explicitNodeId = typeof item === 'string' ? undefined : item.nodeId?.trim() || undefined;
    const explicitName = typeof item === 'string' ? undefined : item.name?.trim() || undefined;
    const targetNodeId = explicitNodeId || defaultNodeId;
    const isRemoteTarget = Boolean(explicitNodeId && explicitNodeId !== LOCAL_NODE_ID && explicitNodeId !== defaultNodeId);

    const legacyKey = rawPath.toLowerCase();
    if (!seenLegacyKeys.has(legacyKey)) {
      seenLegacyKeys.add(legacyKey);
      legacyArtifacts.push(rawPath);
    }

    let resolved: GroupMessageAttachment | null = null;

    if (isSupportedGroupImagePath(rawPath)) {
      if (isRemoteTarget && explicitNodeId && getRemoteNodeById) {
        const remoteNode = getRemoteNodeById(explicitNodeId);
        if (remoteNode) {
          const remoteBytes = await fetchRemoteArtifactBytes(remoteNode, rawPath);
          if (remoteBytes && remoteBytes.length > 0) {
            const displayName = explicitName || extractDisplayName(rawPath) || 'image.png';
            const archivedFilename = buildArchivedAssetFilename(displayName);
            const archivedTargetPath = path.join(assetsDir, archivedFilename);
            await writeBufferAtomically(archivedTargetPath, remoteBytes);
            resolved = {
              kind: 'image',
              filename: archivedFilename,
              url: `/api/assets/images/${encodeURIComponent(archivedFilename)}`,
              name: displayName,
              nodeId: explicitNodeId,
              originalPath: rawPath,
            };
          }
        }
      } else if (!isRemoteTarget) {
        resolved = await archiveSingleLocalImage({
          rawPath,
          explicitName,
          nodeId: targetNodeId,
          workbenchRoot,
          homeDir,
          assetsDir,
          taskRepos,
        });
      }
    }

    if (!resolved) {
      let normalizedFilePath = rawPath;
      if (!isRemoteTarget && !(process.platform !== 'win32' && isWindowsAbsolutePath(rawPath))) {
        normalizedFilePath = resolveCandidateLocalPath({
          rawPath,
          workbenchRoot,
          homeDir,
          taskRepos,
        });
      }
      const fileAttachment: GroupMessageFileAttachment = {
        kind: 'file',
        nodeId: targetNodeId,
        path: normalizedFilePath,
        name: explicitName || extractDisplayName(normalizedFilePath) || rawPath,
      };
      resolved = fileAttachment;
    }

    const dedupeKey = resolved.kind === 'image'
      ? `image:${resolved.filename}`
      : `file:${resolved.nodeId}:${resolved.path.toLowerCase()}`;
    if (!seenAttachmentKeys.has(dedupeKey)) {
      seenAttachmentKeys.add(dedupeKey);
      attachments.push(resolved);
    }
  }

  return { attachments, legacyArtifacts };
}

/**
 * Reads local image attachment bytes from `~/.cloudcli/assets/` for upstream `/ws/group-sync`
 * replication from a remote Node (e.g. Windows) to Hub (Mac).
 */
export function readAttachmentBlobsForSync(
  attachments: GroupMessageAttachment[] | undefined,
  assetsDir: string = getDefaultGroupAssetsDir(),
): GroupAttachmentSyncBlob[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const resolvedAssetsDir = path.resolve(assetsDir);
  const blobs: GroupAttachmentSyncBlob[] = [];
  const seen = new Set<string>();

  for (const att of attachments) {
    if (att.kind !== 'image') continue;
    const filename = att.filename.trim();
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || seen.has(filename)) {
      continue;
    }
    const candidate = path.resolve(resolvedAssetsDir, filename);
    if (!isPathInsideRoot(candidate, resolvedAssetsDir)) continue;
    try {
      const stat = fsSync.statSync(candidate);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_GROUP_IMAGE_ATTACHMENT_BYTES) continue;
      const bytes = fsSync.readFileSync(candidate);
      blobs.push({
        filename,
        name: att.name || filename,
        dataBase64: bytes.toString('base64'),
      });
      seen.add(filename);
    } catch {
      // Skip missing/unreadable local asset files gracefully.
    }
  }

  return blobs;
}

/**
 * Persists upstream image blobs received over `/ws/group-sync` into Hub's local `~/.cloudcli/assets/`
 * synchronously and rewrites attachment metadata (`filename`, `url`, `nodeId`) to point to Hub's permanent store.
 */
export function ingestSyncedAttachmentsToHubAssets(options: {
  attachments: GroupMessageAttachment[] | undefined;
  attachmentBlobs: GroupAttachmentSyncBlob[] | undefined;
  sourceNodeId: string;
  assetsDir?: string;
}): GroupMessageAttachment[] {
  const { attachments, attachmentBlobs, sourceNodeId } = options;
  if (!Array.isArray(attachments) || attachments.length === 0) return [];

  const resolvedAssetsDir = path.resolve(options.assetsDir ?? getDefaultGroupAssetsDir());
  const blobByFilename = new Map<string, GroupAttachmentSyncBlob>();
  for (const blob of attachmentBlobs ?? []) {
    if (blob.filename?.trim() && blob.dataBase64) {
      blobByFilename.set(blob.filename.trim(), blob);
    }
  }

  const result: GroupMessageAttachment[] = [];
  for (const att of attachments) {
    if (att.kind === 'file') {
      result.push({
        ...att,
        nodeId: att.nodeId === LOCAL_NODE_ID ? sourceNodeId : att.nodeId,
      });
      continue;
    }

    const blob = blobByFilename.get(att.filename);
    if (blob) {
      try {
        const bytes = Buffer.from(blob.dataBase64, 'base64');
        if (bytes.length > 0 && bytes.length <= MAX_GROUP_IMAGE_ATTACHMENT_BYTES) {
          const safeOriginal = path.basename(att.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
          const safeExt = path.extname(safeOriginal).toLowerCase();
          const targetFilename =
            safeOriginal
            && !safeOriginal.includes('..')
            && SUPPORTED_IMAGE_EXTENSIONS.has(safeExt)
              ? safeOriginal
              : buildArchivedAssetFilename(att.name || 'image.png');
          const targetPath = path.join(resolvedAssetsDir, targetFilename);
          if (!fsSync.existsSync(targetPath)) {
            writeBufferAtomicallySync(targetPath, bytes);
          }
          result.push({
            kind: 'image',
            filename: targetFilename,
            url: `/api/assets/images/${encodeURIComponent(targetFilename)}`,
            name: att.name || targetFilename,
            nodeId: att.nodeId && att.nodeId !== LOCAL_NODE_ID ? att.nodeId : sourceNodeId,
            ...(att.originalPath ? { originalPath: att.originalPath } : {}),
          });
          continue;
        }
      } catch {
        // Fall through to preserve attachment metadata if blob decode fails.
      }
    }

    result.push({
      ...att,
      nodeId: att.nodeId && att.nodeId !== LOCAL_NODE_ID ? att.nodeId : sourceNodeId,
    });
  }

  return result;
}

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { getFileTreeDynamicAllowedRoots } from '@/modules/file-tree/index.js';
import type { StoredRemoteNode } from '@/modules/nodes/index.js';
import { isFilesystemOrBroadRoot, isSensitiveFridayOrSystemPath } from '@/shared/cli-paths.js';
import { listFridayAssetDirectories, resolveFridayDataDir } from '@/shared/data-dir.js';
import { expandHomePath, isPathInsideRoot } from '@/shared/fs-utils.js';
import type {
  GroupArtifactInput,
  GroupMessageAttachment,
  GroupMessageFileAttachment,
  GroupMessageImageAttachment,
} from '@/shared/types.js';

export const MAX_GROUP_IMAGE_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const REMOTE_IMAGE_FETCH_TIMEOUT_MS = 15_000;
export const GROUP_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const SUPPORTED_IMAGE_EXTENSIONS = new Set(Object.keys(GROUP_IMAGE_MIME_BY_EXT));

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
  /** Optional explicit mounted project roots (in addition to live file-tree dynamic mounted roots). */
  extraAllowedRoots?: readonly string[];
  getRemoteNodeById?: (nodeId: string) => StoredRemoteNode | null | undefined;
};

/** Returns true when a path ends with a supported chat image extension. */
export function isSupportedGroupImagePath(rawPath: string): boolean {
  return SUPPORTED_IMAGE_EXTENSIONS.has(path.extname(rawPath.trim()).toLowerCase());
}

/** Returns the default global `~/.friday/assets` directory (or `<FRIDAY_DATA_DIR>/assets`) for a given home directory. */
export function getDefaultGroupAssetsDir(homeDir: string = os.homedir()): string {
  return path.join(resolveFridayDataDir({ homeDir }), 'assets');
}

function normalizeComparePath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

async function resolveAllowedImageRoots(options: {
  workbenchRoot: string;
  homeDir: string;
  assetsDir: string;
  taskRepos?: readonly string[];
  extraAllowedRoots?: readonly string[];
}): Promise<{
  lexicalRoots: string[];
  realRoots: string[];
  realAssetsDir: string;
  fridayDataDir: string;
  safeAssetRoots: string[];
}> {
  const { workbenchRoot, homeDir, assetsDir, taskRepos = [], extraAllowedRoots = [] } = options;
  const resolvedWorkbench = path.resolve(workbenchRoot);
  const resolvedAssets = path.resolve(assetsDir);
  const fridayDataDir = path.resolve(resolveFridayDataDir({ homeDir }));
  const safeAssetRoots = [
    resolvedAssets,
    ...listFridayAssetDirectories({ homeDir }),
  ];

  // In fresh `~/.friday` mode (`workbenchRoot === fridayDataDir`), never allow the raw
  // data directory root itself — only `tasks/` and `agents/` are readable workspace roots.
  const isFreshDataDirRoot =
    normalizeComparePath(resolvedWorkbench) === normalizeComparePath(fridayDataDir);
  const workspaceBaseRoots = isFreshDataDirRoot
    ? [path.join(fridayDataDir, 'tasks'), path.join(fridayDataDir, 'agents')]
    : [resolvedWorkbench];

  const dynamicMountedRoots = (() => {
    try {
      return Array.from(getFileTreeDynamicAllowedRoots());
    } catch {
      return [];
    }
  })();

  const resolvedTaskRepoRoots = taskRepos
    .map((repo) => repo.trim())
    .filter(Boolean)
    .map((repo) => {
      const expanded = expandHomePath(repo, homeDir);
      return path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(resolvedWorkbench, expanded);
    });

  const externalMountedCandidates = [
    ...dynamicMountedRoots,
    ...extraAllowedRoots,
    ...resolvedTaskRepoRoots,
  ]
    .map((root) => root.trim())
    .filter(Boolean)
    .map((root) => path.resolve(expandHomePath(root, homeDir)))
    .filter((root) => !isFilesystemOrBroadRoot(root, { homeDir }));

  const externalCandidateKeys = new Set(
    externalMountedCandidates.map((root) => normalizeComparePath(root)),
  );

  const candidateRoots = [
    ...workspaceBaseRoots,
    ...safeAssetRoots,
    path.resolve(homeDir, '.gemini', 'antigravity-cli', 'brain'),
    ...externalMountedCandidates,
  ];

  const safeAssetRootKeys = new Set(
    safeAssetRoots.map((root) => normalizeComparePath(root)),
  );
  const fridayDataDirKey = normalizeComparePath(fridayDataDir);

  const lexicalRoots: string[] = [];
  const seenRoots = new Set<string>();
  const realRoots: string[] = [];
  const seenRealRoots = new Set<string>();
  const acceptedSafeAssetRoots: string[] = [];

  for (const root of candidateRoots) {
    const resolvedRoot = path.resolve(root);
    const lexicalKey = normalizeComparePath(resolvedRoot);
    if (seenRoots.has(lexicalKey)) continue;

    // Trusted asset roots (`~/.friday/assets`, `~/.cloudcli/assets`, custom `assetsDir`) are
    // rejected when passed directly to `isSensitiveFridayOrSystemPath` because
    // `isAllowedFridayDataSubpath` checks `allowEqual: false` on asset roots. Validate the root
    // via a synthetic child probe so the trusted asset directory stays whitelisted while every
    // actual file still undergoes strict per-file checks in `archiveSingleLocalImage`.
    const isTrustedAssetRoot =
      safeAssetRootKeys.has(lexicalKey)
      && lexicalKey !== fridayDataDirKey
      && !isFilesystemOrBroadRoot(resolvedRoot, { homeDir });
    const lexicalCheckPath = isTrustedAssetRoot
      ? path.join(resolvedRoot, 'image.png')
      : resolvedRoot;

    // Never elevate sensitive system or internal FRIDAY data roots into the image allowlist.
    if (
      isSensitiveFridayOrSystemPath(lexicalCheckPath, {
        homeDir,
        fridayDataDir,
        safeAssetRoots,
        allowFridayDocs: true,
        allowAssets: true,
      })
    ) {
      continue;
    }

    let resolvedRealRoot = resolvedRoot;
    let isAssetRootSymlink = false;
    try {
      if (isTrustedAssetRoot) {
        const lstat = await fs.lstat(resolvedRoot);
        isAssetRootSymlink = lstat.isSymbolicLink();
      }
      resolvedRealRoot = await fs.realpath(resolvedRoot);
    } catch {
      // Directory may not exist yet; keep lexical path.
    }
    const realKey = normalizeComparePath(resolvedRealRoot);
    if (
      (externalCandidateKeys.has(lexicalKey) || isTrustedAssetRoot)
      && (isFilesystemOrBroadRoot(resolvedRealRoot, { homeDir }) || realKey === fridayDataDirKey)
    ) {
      continue;
    }
    const realCheckPath = isTrustedAssetRoot
      ? path.join(resolvedRealRoot, 'image.png')
      : resolvedRealRoot;
    if (
      isSensitiveFridayOrSystemPath(realCheckPath, {
        homeDir,
        fridayDataDir,
        safeAssetRoots: isAssetRootSymlink ? [] : safeAssetRoots,
        allowFridayDocs: true,
        allowAssets: true,
      })
    ) {
      continue;
    }

    seenRoots.add(lexicalKey);
    lexicalRoots.push(resolvedRoot);
    if (!seenRealRoots.has(realKey)) {
      seenRealRoots.add(realKey);
      realRoots.push(resolvedRealRoot);
    }
    if (isTrustedAssetRoot) {
      acceptedSafeAssetRoots.push(resolvedRoot, resolvedRealRoot);
    }
  }

  let realAssetsDir = resolvedAssets;
  try {
    realAssetsDir = await fs.realpath(resolvedAssets);
  } catch {
    // Directory may not exist yet; resolved path is fine.
  }

  const canonicalSafeAssetRoots = Array.from(new Set(acceptedSafeAssetRoots));
  return {
    lexicalRoots,
    realRoots,
    realAssetsDir,
    fridayDataDir,
    safeAssetRoots: canonicalSafeAssetRoots,
  };
}

function fetchRemoteArtifactBytes(node: StoredRemoteNode, remotePath: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const parsedBase = new URL(node.url);
      const basePath = parsedBase.pathname.replace(/\/+$/, '');
      targetUrl = new URL(
        `${parsedBase.origin}${basePath}/api/group/artifact-image?path=${encodeURIComponent(remotePath)}&nodeId=${encodeURIComponent(node.peerId || node.id)}`,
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
  extraAllowedRoots?: readonly string[];
}): Promise<GroupMessageImageAttachment | null> {
  const { rawPath, explicitName, nodeId, workbenchRoot, homeDir, assetsDir, taskRepos, extraAllowedRoots } = options;
  const trimmedRaw = rawPath.trim();
  if (!trimmedRaw || trimmedRaw.includes('\0')) {
    return null;
  }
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
  const {
    lexicalRoots,
    realRoots,
    realAssetsDir,
    fridayDataDir,
    safeAssetRoots,
  } = await resolveAllowedImageRoots({
    workbenchRoot,
    homeDir,
    assetsDir,
    taskRepos,
    extraAllowedRoots,
  });

  if (
    isSensitiveFridayOrSystemPath(candidate, {
      homeDir,
      fridayDataDir,
      safeAssetRoots,
      allowFridayDocs: true,
      allowAssets: true,
    })
  ) {
    return null;
  }

  const allAllowedLexicalOrRealRoots = Array.from(new Set([...lexicalRoots, ...realRoots]));
  if (!allAllowedLexicalOrRealRoots.some((root) => isPathInsideRoot(candidate, root))) {
    return null;
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(candidate);
  } catch {
    return null;
  }

  if (
    isSensitiveFridayOrSystemPath(realPath, {
      homeDir,
      fridayDataDir,
      safeAssetRoots,
      allowFridayDocs: true,
      allowAssets: true,
    })
  ) {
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

  // Already a direct child of `~/.friday/assets/` -> reuse directly without copying!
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

  // Copy atomically into `~/.friday/assets/<timestamp>-<rand>-<safeName>` so the image stays permanently readable.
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
 * - Supported local images inside whitelisted directories are archived into `~/.friday/assets/`
 *   (or reused directly if already stored there) with permanent `/api/assets/images/<filename>` URLs.
 * - Explicit remote images (`{ nodeId: 'node-...', path }`) are fetched once via `X-Node-Token`
 *   and archived into Hub's `~/.friday/assets/`.
 * - Non-image code/doc files are normalized against task repos / `workbenchRoot` with an explicit `nodeId`.
 */
export async function resolveGroupMessageAttachments(
  options: ResolveGroupAttachmentsOptions,
): Promise<{
  attachments: GroupMessageAttachment[];
  legacyArtifacts: string[];
}> {
  const { items, defaultNodeId, workbenchRoot, taskRepos, extraAllowedRoots, getRemoteNodeById } = options;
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
    const isRemoteTarget = Boolean(explicitNodeId && explicitNodeId !== defaultNodeId);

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
          extraAllowedRoots,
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
 * Asynchronously reads local image attachment bytes from `~/.friday/assets/`
 * for bidirectional `/ws/group-sync` replication (both upstream Node -> Hub and downstream Hub -> Node).
 */
export async function readAttachmentBlobsForSync(
  attachments: GroupMessageAttachment[] | undefined,
  assetsDir: string = getDefaultGroupAssetsDir(),
): Promise<GroupAttachmentSyncBlob[]> {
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
      const stat = await fs.stat(candidate);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_GROUP_IMAGE_ATTACHMENT_BYTES) continue;
      const bytes = await fs.readFile(candidate);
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

export type IngestSyncedAttachmentsOptions = {
  attachments: GroupMessageAttachment[] | undefined;
  artifacts?: string[] | undefined;
  attachmentBlobs: GroupAttachmentSyncBlob[] | undefined;
  sourceNodeId: string;
  assetsDir?: string;
  /** True when `attachments[].nodeId` has already been rewritten into this receiver's local perspective. */
  attachmentsNormalizedToLocal?: boolean;
};

export type IngestSyncedAttachmentsResult = {
  attachments: GroupMessageAttachment[];
  artifacts: string[];
};

type LocalSyncedImageRewriteEntry = {
  targetPath: string;
  sourceFilename: string;
  targetFilename: string;
  sourceUrl: string;
  targetUrl: string;
  name: string;
  originalPath?: string;
};

function normalizeSlashLower(raw: string): string {
  return raw.trim().replace(/\\/g, '/').toLowerCase();
}

function safeDecodeUriLower(raw: string): string {
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function findMatchingLocalImageIndex(
  rawArtifact: string,
  localImages: LocalSyncedImageRewriteEntry[],
  matchedIndices: Set<number>,
): number {
  const norm = normalizeSlashLower(rawArtifact);
  if (!norm) return -1;
  const normDecoded = safeDecodeUriLower(norm);
  const normNoLeading = norm.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');

  const searchOrder = [
    ...localImages.map((entry, idx) => ({ entry, idx })).filter(({ idx }) => !matchedIndices.has(idx)),
    ...localImages.map((entry, idx) => ({ entry, idx })).filter(({ idx }) => matchedIndices.has(idx)),
  ];

  // Pass 1: exact match against targetPath, originalPath, URL, or filename.
  for (const { entry, idx } of searchOrder) {
    const targetNorm = normalizeSlashLower(entry.targetPath);
    const origNorm = entry.originalPath ? normalizeSlashLower(entry.originalPath) : '';
    const srcUrlNorm = normalizeSlashLower(entry.sourceUrl);
    const tgtUrlNorm = normalizeSlashLower(entry.targetUrl);
    const srcFileLower = entry.sourceFilename.toLowerCase();
    const tgtFileLower = entry.targetFilename.toLowerCase();
    if (
      norm === targetNorm
      || (origNorm && norm === origNorm)
      || norm === srcUrlNorm
      || normDecoded === safeDecodeUriLower(srcUrlNorm)
      || norm === tgtUrlNorm
      || normDecoded === safeDecodeUriLower(tgtUrlNorm)
      || (srcFileLower && norm === srcFileLower)
      || norm === tgtFileLower
    ) {
      return idx;
    }
  }

  // Pass 2: path suffix match (relative path against sender's originalPath, or path ending with archived filename).
  for (const { entry, idx } of searchOrder) {
    const origNorm = entry.originalPath ? normalizeSlashLower(entry.originalPath) : '';
    const srcFileLower = entry.sourceFilename.toLowerCase();
    const tgtFileLower = entry.targetFilename.toLowerCase();
    if (
      (origNorm && normNoLeading && origNorm.endsWith(`/${normNoLeading}`))
      || (srcFileLower && (norm.endsWith(`/${srcFileLower}`) || normDecoded.endsWith(`/${srcFileLower}`)))
      || norm.endsWith(`/${tgtFileLower}`)
      || normDecoded.endsWith(`/${tgtFileLower}`)
    ) {
      return idx;
    }
  }

  // Pass 3: basename fallback for supported image paths only (prefer strictly unmatched entries).
  if (isSupportedGroupImagePath(rawArtifact)) {
    const rawBase = extractDisplayName(rawArtifact).toLowerCase();
    if (rawBase) {
      for (const { entry, idx } of searchOrder) {
        if (matchedIndices.has(idx)) continue;
        if (
          entry.name.toLowerCase() === rawBase
          || entry.sourceFilename.toLowerCase() === rawBase
          || entry.targetFilename.toLowerCase() === rawBase
        ) {
          return idx;
        }
      }
    }
  }

  return -1;
}

function rewriteSyncedImageArtifacts(
  incomingArtifacts: string[],
  localImages: LocalSyncedImageRewriteEntry[],
): string[] {
  if (localImages.length === 0) return incomingArtifacts;

  const rewritten: string[] = [];
  const seenKeys = new Set<string>();
  const matchedIndices = new Set<number>();

  const pushUnique = (value: string) => {
    const key = normalizeSlashLower(value);
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    rewritten.push(value);
  };

  for (const rawArtifact of incomingArtifacts) {
    const matchedIdx = findMatchingLocalImageIndex(rawArtifact, localImages, matchedIndices);
    if (matchedIdx >= 0) {
      matchedIndices.add(matchedIdx);
      pushUnique(localImages[matchedIdx].targetPath);
    } else {
      pushUnique(rawArtifact);
    }
  }

  // Ensure every locally persisted image attachment is reachable via `artifacts` even if sender omitted it.
  for (const entry of localImages) {
    pushUnique(entry.targetPath);
  }

  return rewritten;
}

/**
 * Persists synced image blobs received over `/ws/group-sync` (both upstream Node -> Hub
 * and downstream Hub -> Node) into the receiver's local `~/.friday/assets/`
 * synchronously & idempotently, normalizes attachment metadata (`filename`, `url`, `nodeId`),
 * and rewrites `artifacts` image paths to the receiver's local absolute paths while preserving
 * non-image file artifacts untouched.
 */
export function ingestSyncedAttachmentsToLocalAssets(
  options: IngestSyncedAttachmentsOptions,
): IngestSyncedAttachmentsResult {
  const { attachments, attachmentBlobs, sourceNodeId, attachmentsNormalizedToLocal = false } = options;
  const incomingArtifacts = Array.isArray(options.artifacts)
    ? options.artifacts.map((item) => item.trim()).filter(Boolean)
    : [];
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { attachments: [], artifacts: incomingArtifacts };
  }

  const resolvedAssetsDir = path.resolve(options.assetsDir ?? getDefaultGroupAssetsDir());
  const blobByFilename = new Map<string, GroupAttachmentSyncBlob>();
  for (const blob of attachmentBlobs ?? []) {
    if (blob.filename?.trim() && blob.dataBase64) {
      blobByFilename.set(blob.filename.trim(), blob);
    }
  }

  const result: GroupMessageAttachment[] = [];
  const localImages: LocalSyncedImageRewriteEntry[] = [];

  for (const att of attachments) {
    if (att.kind === 'file') {
      const nextNodeId = att.nodeId?.trim() || sourceNodeId;
      result.push({
        ...att,
        nodeId: nextNodeId,
      });
      continue;
    }

    const rawFilename = att.filename.trim();
    const hasPathSeparatorOrTraversal =
      rawFilename.includes('/') || rawFilename.includes('\\') || rawFilename.includes('..');
    const safeOriginal = !hasPathSeparatorOrTraversal && rawFilename
      ? path.basename(rawFilename).replace(/[^a-zA-Z0-9._-]/g, '_')
      : '';
    const safeExt = path.extname(safeOriginal).toLowerCase();
    const isSafeOriginal = Boolean(
      safeOriginal
      && !safeOriginal.includes('..')
      && SUPPORTED_IMAGE_EXTENSIONS.has(safeExt),
    );
    const normalizedNodeId = att.nodeId?.trim() || sourceNodeId;

    const blob = blobByFilename.get(rawFilename) ?? blobByFilename.get(att.filename);
    if (blob) {
      try {
        const bytes = Buffer.from(blob.dataBase64, 'base64');
        if (bytes.length > 0 && bytes.length <= MAX_GROUP_IMAGE_ATTACHMENT_BYTES) {
          const targetFilename = isSafeOriginal
            ? safeOriginal
            : buildArchivedAssetFilename(att.name || 'image.png');
          const targetPath = path.resolve(resolvedAssetsDir, targetFilename);
          if (isPathInsideRoot(targetPath, resolvedAssetsDir)) {
            if (!fsSync.existsSync(targetPath)) {
              writeBufferAtomicallySync(targetPath, bytes);
            }
            const targetUrl = `/api/assets/images/${encodeURIComponent(targetFilename)}`;
            result.push({
              kind: 'image',
              filename: targetFilename,
              url: targetUrl,
              name: att.name || targetFilename,
              nodeId: normalizedNodeId,
              ...(att.originalPath ? { originalPath: att.originalPath } : {}),
            });
            localImages.push({
              targetPath,
              sourceFilename: rawFilename,
              targetFilename,
              sourceUrl: att.url,
              targetUrl,
              name: att.name || targetFilename,
              originalPath: att.originalPath,
            });
            continue;
          }
        }
      } catch {
        // Fall through to preserve attachment metadata if blob decode fails.
      }
    }

    // Idempotent reuse: if target image is already present locally in assetsDir even without a blob, still rewrite artifacts locally.
    if (isSafeOriginal) {
      const existingPath = path.resolve(resolvedAssetsDir, safeOriginal);
      try {
        if (isPathInsideRoot(existingPath, resolvedAssetsDir) && fsSync.statSync(existingPath).isFile()) {
          const targetUrl = `/api/assets/images/${encodeURIComponent(safeOriginal)}`;
          result.push({
            kind: 'image',
            filename: safeOriginal,
            url: targetUrl,
            name: att.name || safeOriginal,
            nodeId: normalizedNodeId,
            ...(att.originalPath ? { originalPath: att.originalPath } : {}),
          });
          localImages.push({
            targetPath: existingPath,
            sourceFilename: rawFilename,
            targetFilename: safeOriginal,
            sourceUrl: att.url,
            targetUrl,
            name: att.name || safeOriginal,
            originalPath: att.originalPath,
          });
          continue;
        }
      } catch {
        // File does not exist locally yet; fall through to preserve original metadata.
      }
    }

    result.push({
      ...att,
      nodeId: normalizedNodeId,
    });
  }

  return {
    attachments: result,
    artifacts: rewriteSyncedImageArtifacts(incomingArtifacts, localImages),
  };
}

/**
 * Backward-compatible alias that persists synced image blobs received over `/ws/group-sync`
 * into the local assets directory and returns the normalized attachment metadata list.
 */
export function ingestSyncedAttachmentsToHubAssets(options: {
  attachments: GroupMessageAttachment[] | undefined;
  attachmentBlobs: GroupAttachmentSyncBlob[] | undefined;
  sourceNodeId: string;
  assetsDir?: string;
}): GroupMessageAttachment[] {
  return ingestSyncedAttachmentsToLocalAssets(options).attachments;
}

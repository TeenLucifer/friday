import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isSensitiveFridayOrSystemPath,
  listAllowedWorkspaceDocRoots,
  resolveAgyDataDir,
  resolveWorkbenchLayout,
} from '@/shared/cli-paths.js';
import {
  listFridayAssetDirectories,
  resolveFridayDataDir,
} from '@/shared/data-dir.js';
import {
  expandHomePath,
  hasParentTraversalSegment,
  isPathInsideRoot,
} from '@/shared/fs-utils.js';

export const SAFE_SYNC_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export type EditorSyncPathValidation =
  | { valid: true; resolvedPath: string }
  | { valid: false; code: 'INVALID_FILE_PATH' | 'PATH_OUTSIDE_ROOT'; error: string };

export type EditorSyncPathPolicyOptions = {
  workbenchRoot?: string;
  /** Explicit legacy workbench flag (auto-derived from `workbenchRoot` vs `fridayDataDir` when omitted). */
  isLegacyWorkbench?: boolean;
  /** Override active FRIDAY data directory (for isolated unit tests). */
  fridayDataDir?: string;
  extraAllowedRoots?: string[];
  /** Dynamic callback returning active mounted project folder roots on every path validation. */
  getExtraAllowedRoots?: () => readonly string[];
  homeDir?: string;
  platform?: NodeJS.Platform;
};

export function sanitizeSyncSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_SYNC_SESSION_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function buildEditorIpcAddress(
  syncSessionId: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return `\\\\.\\pipe\\friday-nvim-${syncSessionId}`;
  }
  return path.posix.join('/tmp', `friday-nvim-${syncSessionId}.sock`);
}

function normalizeForComparison(candidate: string): string {
  const resolved = path.resolve(candidate);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function resolveCanonicalPath(lexicalPath: string): Promise<string> {
  try {
    return await fsPromises.realpath(lexicalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      const parent = path.dirname(lexicalPath);
      try {
        const canonicalParent = await fsPromises.realpath(parent);
        return path.join(canonicalParent, path.basename(lexicalPath));
      } catch {
        return lexicalPath;
      }
    }
    return lexicalPath;
  }
}

type AllowedRootPair = {
  logicalRoot: string;
  canonicalRoot: string;
};

async function buildAllowedRootPairs(rawRoots: readonly string[]): Promise<AllowedRootPair[]> {
  const pairs: AllowedRootPair[] = [];
  const seen = new Set<string>();
  for (const rawRoot of rawRoots) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    const logicalRoot = path.resolve(trimmed);
    let canonicalRoot = logicalRoot;
    try {
      canonicalRoot = await fsPromises.realpath(logicalRoot);
    } catch {
      // Optional/missing root stays as lexical path.
    }
    const key = `${normalizeForComparison(logicalRoot)}::${normalizeForComparison(canonicalRoot)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ logicalRoot, canonicalRoot });
  }
  return pairs;
}

function mapCanonicalPathToLogicalRoot(
  canonicalPath: string,
  rootPairs: readonly AllowedRootPair[],
): string {
  for (const { logicalRoot, canonicalRoot } of rootPairs) {
    if (!isPathInsideRoot(canonicalPath, canonicalRoot)) continue;
    if (normalizeForComparison(logicalRoot) === normalizeForComparison(canonicalRoot)) {
      return canonicalPath;
    }
    const relative = path.relative(canonicalRoot, canonicalPath);
    return relative ? path.join(logicalRoot, relative) : logicalRoot;
  }
  return canonicalPath;
}

async function expandCanonicalRoots(rawRoots: readonly string[]): Promise<string[]> {
  const expanded = new Set<string>();
  for (const pair of await buildAllowedRootPairs(rawRoots)) {
    expanded.add(pair.logicalRoot);
    expanded.add(pair.canonicalRoot);
  }
  return Array.from(expanded);
}

function isSensitivePath(
  candidate: string,
  safeAssetRoots: readonly string[],
  homeDir: string,
  fridayDataDir: string,
  platform: NodeJS.Platform,
): boolean {
  return isSensitiveFridayOrSystemPath(candidate, {
    homeDir,
    fridayDataDir,
    safeAssetRoots,
    allowFridayDocs: true,
    allowAssets: true,
    platform,
  });
}

/**
 * Validates that an editor-sync file path (inbound `prepare`/`jump` or outbound Neovim `BufEnter`/
 * `CursorMoved`/`BufWritePost`) stays strictly within this node's allowed file-tree roots and never
 * touches sensitive system or credential directories.
 */
export async function validateEditorSyncPath(
  rawFilePath: unknown,
  options: EditorSyncPathPolicyOptions = {},
): Promise<EditorSyncPathValidation> {
  if (typeof rawFilePath !== 'string') {
    return { valid: false, code: 'INVALID_FILE_PATH', error: 'File path is required' };
  }
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { valid: false, code: 'INVALID_FILE_PATH', error: 'Invalid file path' };
  }
  if (hasParentTraversalSegment(trimmed)) {
    return { valid: false, code: 'PATH_OUTSIDE_ROOT', error: 'Path traversal is not allowed' };
  }

  const platform = options.platform ?? process.platform;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const fridayDataDir = path.resolve(
    options.fridayDataDir ?? resolveFridayDataDir({ homeDir }),
  );
  const layout = options.workbenchRoot
    ? (() => {
        const resolvedRoot = path.resolve(options.workbenchRoot);
        const isLegacyWorkbench =
          options.isLegacyWorkbench
          ?? (normalizeForComparison(resolvedRoot) !== normalizeForComparison(fridayDataDir));
        return {
          workbenchRoot: resolvedRoot,
          tasksRoot: path.join(resolvedRoot, 'tasks'),
          agentsRoot: path.join(resolvedRoot, 'agents'),
          isLegacyWorkbench,
        };
      })()
    : resolveWorkbenchLayout({ homeDir, platform });

  const expanded = expandHomePath(trimmed, homeDir);
  if (!path.isAbsolute(expanded)) {
    return { valid: false, code: 'INVALID_FILE_PATH', error: 'File path must be absolute' };
  }

  const lexicalPath = path.resolve(expanded);
  const canonicalPath = await resolveCanonicalPath(lexicalPath);
  const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories());

  if (
    isSensitivePath(lexicalPath, safeAssetRoots, homeDir, fridayDataDir, platform)
    || isSensitivePath(canonicalPath, safeAssetRoots, homeDir, fridayDataDir, platform)
  ) {
    return { valid: false, code: 'PATH_OUTSIDE_ROOT', error: 'Access to sensitive path is forbidden' };
  }

  const dynamicExtraRoots = (() => {
    try {
      return Array.from(options.getExtraAllowedRoots?.() ?? []);
    } catch {
      return [];
    }
  })();

  const allowedRootPairs = await buildAllowedRootPairs([
    ...listAllowedWorkspaceDocRoots(layout),
    ...safeAssetRoots,
    path.join(resolveAgyDataDir({ homeDir }), 'brain'),
    ...(options.extraAllowedRoots ?? []),
    ...dynamicExtraRoots,
  ]);

  const isInsideAllowedRoot = allowedRootPairs.some(
    ({ logicalRoot, canonicalRoot }) =>
      isPathInsideRoot(canonicalPath, canonicalRoot) || isPathInsideRoot(canonicalPath, logicalRoot),
  );
  if (isInsideAllowedRoot) {
    return {
      valid: true,
      resolvedPath: mapCanonicalPathToLogicalRoot(canonicalPath, allowedRootPairs),
    };
  }

  return {
    valid: false,
    code: 'PATH_OUTSIDE_ROOT',
    error: 'Path is outside allowed node roots',
  };
}

/**
 * Computes a lightweight, deterministic on-disk file revision (`<mtimeMs>-<size>`) so the preview
 * can verify whether an undo (`BufModifiedSet -> modified: false`) matches the currently rendered
 * saved snapshot.
 */
export async function computeFileRev(filePath: string): Promise<string | null> {
  try {
    const stat = await fsPromises.stat(filePath);
    if (!stat.isFile()) return null;
    return `${Math.trunc(stat.mtimeMs)}-${stat.size}`;
  } catch {
    return null;
  }
}

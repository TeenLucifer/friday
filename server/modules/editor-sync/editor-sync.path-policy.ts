import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAgyDataDir, resolveWorkbenchRoot } from '@/shared/cli-paths.js';
import {
  FRIDAY_DATA_DIR_NAME,
  LEGACY_CLOUDCLI_DATA_DIR_NAME,
  listFridayAssetDirectories,
  resolveFridayDataDir,
} from '@/shared/data-dir.js';
import {
  WORKSPACES_ROOT,
  validateWorkspacePath,
} from '@/shared/utils.js';

export const SAFE_SYNC_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

const SENSITIVE_HOME_SUBDIRS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.npmrc',
  '.netrc',
  '.git-credentials',
];

const SENSITIVE_SYSTEM_ROOTS = ['/etc', '/proc', '/sys', '/dev', '/private/etc'];

export type EditorSyncPathValidation =
  | { valid: true; resolvedPath: string }
  | { valid: false; code: 'INVALID_FILE_PATH' | 'PATH_OUTSIDE_ROOT'; error: string };

export type EditorSyncPathPolicyOptions = {
  workbenchRoot?: string;
  extraAllowedRoots?: string[];
  homeDir?: string;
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

function hasParentTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((segment) => segment === '..');
}

function expandHomePath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function normalizeForComparison(candidate: string): string {
  const resolved = path.resolve(candidate);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const root = normalizeForComparison(rootPath);
  const candidate = normalizeForComparison(candidatePath);
  if (candidate === root) return true;
  const separator = root.endsWith(path.sep) ? '' : path.sep;
  return candidate.startsWith(`${root}${separator}`);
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
    if (!isPathInsideRoot(canonicalRoot, canonicalPath)) continue;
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

function isSensitivePath(candidate: string, safeAssetRoots: readonly string[], homeDir: string): boolean {
  if (safeAssetRoots.some((root) => isPathInsideRoot(root, candidate))) {
    return false;
  }
  for (const root of SENSITIVE_SYSTEM_ROOTS) {
    if (isPathInsideRoot(root, candidate)) {
      return true;
    }
  }
  for (const sub of SENSITIVE_HOME_SUBDIRS) {
    if (isPathInsideRoot(path.join(homeDir, sub), candidate)) {
      return true;
    }
  }
  const fridayDataDirs = [
    resolveFridayDataDir({ homeDir }),
    path.join(homeDir, FRIDAY_DATA_DIR_NAME),
    path.join(homeDir, LEGACY_CLOUDCLI_DATA_DIR_NAME),
  ];
  for (const dataDir of fridayDataDirs) {
    if (isPathInsideRoot(dataDir, candidate)) {
      return true;
    }
  }
  return false;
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

  const homeDir = options.homeDir ?? os.homedir();
  const workbenchRoot = options.workbenchRoot ?? resolveWorkbenchRoot({ homeDir });
  const expanded = expandHomePath(trimmed, homeDir);
  if (!path.isAbsolute(expanded)) {
    return { valid: false, code: 'INVALID_FILE_PATH', error: 'File path must be absolute' };
  }

  const lexicalPath = path.resolve(expanded);
  const canonicalPath = await resolveCanonicalPath(lexicalPath);
  const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories());

  if (
    isSensitivePath(lexicalPath, safeAssetRoots, homeDir)
    || isSensitivePath(canonicalPath, safeAssetRoots, homeDir)
  ) {
    return { valid: false, code: 'PATH_OUTSIDE_ROOT', error: 'Access to sensitive path is forbidden' };
  }

  const workspaceValidation = await validateWorkspacePath(canonicalPath);
  if (!workspaceValidation.valid) {
    return {
      valid: false,
      code: 'PATH_OUTSIDE_ROOT',
      error: workspaceValidation.error ?? 'Path is outside allowed workspace directories',
    };
  }

  const allowedRootPairs = await buildAllowedRootPairs([
    workbenchRoot,
    WORKSPACES_ROOT,
    ...safeAssetRoots,
    path.join(resolveAgyDataDir({ homeDir }), 'brain'),
    ...(options.extraAllowedRoots ?? []),
  ]);

  const isInsideAllowedRoot = allowedRootPairs.some(
    ({ logicalRoot, canonicalRoot }) =>
      isPathInsideRoot(canonicalRoot, canonicalPath) || isPathInsideRoot(logicalRoot, canonicalPath),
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

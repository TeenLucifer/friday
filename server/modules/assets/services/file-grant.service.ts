import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isSensitiveFridayOrSystemPath, isSensitiveFridaySecretFilename } from '@/shared/cli-paths.js';
import { listFridayAssetDirectories, resolveFridayDataDir } from '@/shared/data-dir.js';
import { expandHomePath, hasParentTraversalSegment } from '@/shared/fs-utils.js';

export const DEFAULT_FILE_GRANT_TTL_MS = 10 * 60 * 1000;
export const MAX_FILE_GRANT_TTL_MS = 60 * 60 * 1000;
const MAX_ACTIVE_FILE_GRANTS = 1024;
const CLEANUP_INTERVAL_MS = 60 * 1000;

export const FILE_OUTSIDE_ALLOWED_ROOTS_CODE = 'FILE_OUTSIDE_ALLOWED_ROOTS';

export type IssueFileGrantOptions = {
  ttlMs?: number;
  nodeId?: string;
  /** Optional overrides primarily for isolated unit tests. */
  homeDir?: string;
  fridayDataDir?: string;
  now?: () => number;
};

export type IssuedFileGrant = {
  grantId: string;
  expiresAt: number;
};

export type VerifyFileGrantOptions = {
  homeDir?: string;
  fridayDataDir?: string;
  now?: () => number;
};

export type VerifyFileGrantResult =
  | { ok: true; realPath: string; nodeId?: string }
  | { ok: false; reason: string };

type StoredFileGrant = {
  grantId: string;
  realPath: string;
  nodeId?: string;
  expiresAt: number;
  homeDir: string;
  fridayDataDir: string;
};

const activeGrants = new Map<string, StoredFileGrant>();
let cleanupTimer: ReturnType<typeof setInterval> | null = null;

function normalizeComparePath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(rootPath: string, targetPath: string): boolean {
  const isWin32 = process.platform === 'win32';
  const pathImpl = isWin32 ? path.win32 : path.posix;
  const resolvedRoot = pathImpl.resolve(rootPath);
  const resolvedTarget = pathImpl.resolve(targetPath);
  const cmpRoot = isWin32 ? resolvedRoot.toLowerCase() : resolvedRoot;
  const cmpTarget = isWin32 ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = pathImpl.relative(cmpRoot, cmpTarget);
  return rel === '' || (!rel.startsWith('..') && !pathImpl.isAbsolute(rel));
}

function isForbiddenGrantTarget(
  candidatePath: string,
  options: { homeDir: string; fridayDataDir: string },
): boolean {
  const resolved = path.resolve(candidatePath);
  const baseName = path.basename(resolved).toLowerCase();

  // Never grant encrypted vault files or key material anywhere on disk.
  if (
    baseName.endsWith('.vault')
    || baseName === 'id_rsa'
    || baseName === 'id_ed25519'
    || baseName === 'id_ecdsa'
    || baseName === 'id_dsa'
  ) {
    return true;
  }

  const safeAssetRoots = listFridayAssetDirectories({ homeDir: options.homeDir });
  if (
    isSensitiveFridayOrSystemPath(resolved, {
      homeDir: options.homeDir,
      fridayDataDir: options.fridayDataDir,
      safeAssetRoots,
      allowFridayDocs: true,
      allowAssets: true,
    })
  ) {
    return true;
  }

  // Extra defense-in-depth for custom FRIDAY_DATA_DIR outside `~/.friday`:
  // only `tasks/`, `agents/`, and `assets/` subtrees inside `fridayDataDir` may ever be granted.
  const canonicalDataDirs = [path.resolve(options.fridayDataDir)];
  try {
    const realDataDir = fs.realpathSync(options.fridayDataDir);
    if (!canonicalDataDirs.includes(realDataDir)) {
      canonicalDataDirs.push(realDataDir);
    }
  } catch {
    // Ignore when dataDir does not exist yet.
  }

  for (const dataDir of canonicalDataDirs) {
    if (!isInsideRoot(dataDir, resolved)) continue;
    const allowedSubs = [
      path.join(dataDir, 'tasks'),
      path.join(dataDir, 'agents'),
      path.join(dataDir, 'assets'),
    ];
    const inAllowedSub = allowedSubs.some((sub) => isInsideRoot(sub, resolved) && normalizeComparePath(sub) !== normalizeComparePath(resolved));
    if (!inAllowedSub || isSensitiveFridaySecretFilename(baseName, { strictTokenMatch: true })) {
      return true;
    }
  }

  return false;
}

function pruneExpiredGrants(nowMs: number): void {
  for (const [grantId, entry] of activeGrants.entries()) {
    if (nowMs >= entry.expiresAt) {
      activeGrants.delete(grantId);
    }
  }
  if (activeGrants.size === 0 && cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

function ensureCleanupTimer(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    pruneExpiredGrants(Date.now());
  }, CLEANUP_INTERVAL_MS);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }
}

function resolveGrantSecurityPaths(opts?: { homeDir?: string; fridayDataDir?: string }) {
  const homeDir = path.resolve(opts?.homeDir ?? os.homedir());
  const fridayDataDir = path.resolve(
    opts?.fridayDataDir ?? resolveFridayDataDir({ homeDir }),
  );
  return { homeDir, fridayDataDir };
}

/**
 * Issues a short-lived, single-file read grant bound to the canonical `realpath` of one
 * existing regular file. Strictly refuses directories, special devices, traversal paths,
 * system/credential directories, and internal `.friday` DB/token/vault/account paths.
 */
export function issueFileGrant(
  absPath: string,
  opts?: IssueFileGrantOptions,
): IssuedFileGrant {
  if (typeof absPath !== 'string' || !absPath.trim() || absPath.includes('\0')) {
    throw new Error('INVALID_GRANT_PATH');
  }
  if (hasParentTraversalSegment(absPath)) {
    throw new Error('FORBIDDEN_GRANT_PATH');
  }

  const sec = resolveGrantSecurityPaths(opts);
  const expanded = expandHomePath(absPath.trim(), sec.homeDir);
  if (!path.isAbsolute(expanded)) {
    throw new Error('INVALID_GRANT_PATH');
  }

  const lexicalPath = path.resolve(expanded);
  if (isForbiddenGrantTarget(lexicalPath, sec)) {
    throw new Error('FORBIDDEN_GRANT_PATH');
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(lexicalPath);
  } catch {
    throw new Error('FILE_NOT_FOUND');
  }

  if (isForbiddenGrantTarget(realPath, sec)) {
    throw new Error('FORBIDDEN_GRANT_PATH');
  }

  let stats: fs.Stats;
  try {
    stats = fs.statSync(realPath);
  } catch {
    throw new Error('FILE_NOT_FOUND');
  }

  // Only regular files are grantable (rejects directories, FIFOs, sockets, block/char devices).
  if (!stats.isFile()) {
    throw new Error('NOT_A_REGULAR_FILE');
  }

  const nowMs = opts?.now ? opts.now() : Date.now();
  pruneExpiredGrants(nowMs);

  const rawTtl = opts?.ttlMs;
  const ttlMs =
    typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl > 0
      ? Math.min(Math.trunc(rawTtl), MAX_FILE_GRANT_TTL_MS)
      : DEFAULT_FILE_GRANT_TTL_MS;

  if (activeGrants.size >= MAX_ACTIVE_FILE_GRANTS) {
    const oldestKey = activeGrants.keys().next().value;
    if (oldestKey !== undefined) {
      activeGrants.delete(oldestKey);
    }
  }

  const grantId = crypto.randomBytes(24).toString('base64url');
  const expiresAt = nowMs + ttlMs;
  const nodeId = opts?.nodeId?.trim() || undefined;

  activeGrants.set(grantId, {
    grantId,
    realPath,
    ...(nodeId ? { nodeId } : {}),
    expiresAt,
    homeDir: sec.homeDir,
    fridayDataDir: sec.fridayDataDir,
  });
  ensureCleanupTimer();

  return { grantId, expiresAt };
}

/**
 * Verifies a short-lived single-file read grant. Re-checks TTL, optional `expectedAbsPath`
 * canonical equality, target regular-file status, and forbidden-path policy to defeat TOCTOU swaps.
 */
export function verifyFileGrant(
  grantId: string,
  expectedAbsPath?: string,
  opts?: VerifyFileGrantOptions,
): VerifyFileGrantResult {
  const cleanId = typeof grantId === 'string' ? grantId.trim() : '';
  if (!cleanId) {
    return { ok: false, reason: 'INVALID_GRANT_ID' };
  }

  const nowMs = opts?.now ? opts.now() : Date.now();
  const record = activeGrants.get(cleanId);
  if (!record) {
    return { ok: false, reason: 'GRANT_NOT_FOUND' };
  }

  if (nowMs >= record.expiresAt) {
    activeGrants.delete(cleanId);
    pruneExpiredGrants(nowMs);
    return { ok: false, reason: 'GRANT_EXPIRED' };
  }

  const sec = {
    homeDir: opts?.homeDir ? path.resolve(opts.homeDir) : record.homeDir,
    fridayDataDir: opts?.fridayDataDir ? path.resolve(opts.fridayDataDir) : record.fridayDataDir,
  };

  if (expectedAbsPath !== undefined) {
    if (typeof expectedAbsPath !== 'string' || !expectedAbsPath.trim() || expectedAbsPath.includes('\0')) {
      return { ok: false, reason: 'PATH_MISMATCH' };
    }
    if (hasParentTraversalSegment(expectedAbsPath)) {
      return { ok: false, reason: 'PATH_MISMATCH' };
    }
    const expandedExpected = expandHomePath(expectedAbsPath.trim(), sec.homeDir);
    if (!path.isAbsolute(expandedExpected)) {
      return { ok: false, reason: 'PATH_MISMATCH' };
    }
    let expectedReal: string;
    try {
      expectedReal = fs.realpathSync(path.resolve(expandedExpected));
    } catch {
      return { ok: false, reason: 'PATH_MISMATCH' };
    }
    if (normalizeComparePath(expectedReal) !== normalizeComparePath(record.realPath)) {
      return { ok: false, reason: 'PATH_MISMATCH' };
    }
  }

  let currentReal: string;
  let stats: fs.Stats;
  try {
    currentReal = fs.realpathSync(record.realPath);
    stats = fs.statSync(currentReal);
  } catch {
    activeGrants.delete(cleanId);
    return { ok: false, reason: 'FILE_NOT_FOUND' };
  }

  if (normalizeComparePath(currentReal) !== normalizeComparePath(record.realPath)) {
    activeGrants.delete(cleanId);
    return { ok: false, reason: 'TARGET_CHANGED' };
  }

  if (!stats.isFile()) {
    activeGrants.delete(cleanId);
    return { ok: false, reason: 'NOT_A_REGULAR_FILE' };
  }

  if (isForbiddenGrantTarget(currentReal, sec)) {
    activeGrants.delete(cleanId);
    return { ok: false, reason: 'FORBIDDEN_GRANT_PATH' };
  }

  return {
    ok: true,
    realPath: currentReal,
    ...(record.nodeId ? { nodeId: record.nodeId } : {}),
  };
}

/** Revokes one active file grant immediately. */
export function revokeFileGrant(grantId: string): boolean {
  const deleted = activeGrants.delete(grantId.trim());
  if (activeGrants.size === 0 && cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  return deleted;
}

/** Clears all in-memory grants and stops the background timer (for deterministic tests). */
export function clearFileGrantsForTests(): void {
  activeGrants.clear();
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import DatabaseConstructor, { type Database } from 'better-sqlite3';

import { tableExists } from '@/modules/database/sqlite-helpers.js';
import {
  FRIDAY_DATA_DIR_NAME,
  LEGACY_CLOUDCLI_DATA_DIR_NAME,
} from '@/shared/data-dir.js';
import { isNonEmptyFile } from '@/shared/fs-utils.js';

export const MIGRATION_MANIFEST_FILENAME = 'migration-manifest.json';

export type MigrateDataHomeErrorCode =
  | 'SAME_SOURCE_AND_TARGET'
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_DB_NOT_FOUND'
  | 'SOURCE_DB_EMPTY'
  | 'SOURCE_CONFLICT'
  | 'SOURCE_SERVER_RUNNING'
  | 'TARGET_CONFLICT'
  | 'DB_INTEGRITY_FAILED'
  | 'DB_REWRITE_FAILED'
  | 'DB_ROW_COUNT_MISMATCH'
  | 'FILE_VERIFICATION_FAILED'
  | 'MANIFEST_NOT_FOUND'
  | 'INVALID_MANIFEST'
  | 'INVALID_OPTIONS'
  | 'TARGET_SERVER_RUNNING'
  | 'SOURCE_MISSING_FOR_ROLLBACK';

export class MigrateDataHomeError extends Error {
  readonly code: MigrateDataHomeErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: MigrateDataHomeErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MigrateDataHomeError';
    this.code = code;
    this.details = details;
  }
}

export type MigrateDataHomeOptions = {
  /** Legacy data directory to migrate from (defaults to `<home>/.cloudcli`). */
  sourceDir?: string;
  /**
   * Optional explicit source SQLite database path (for hosts such as Windows where
   * `auth.db` lived outside `.cloudcli`, e.g. `D:\software\ClaudeCodeUI\data\auth.db`).
   * Defaults to `<sourceDir>/auth.db`.
   */
  sourceDbPath?: string;
  /** Target FRIDAY data directory (defaults to `<home>/.friday`). */
  targetDir?: string;
  /** Override home directory used for default paths (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Inspect conflicts, counts, and planned rewrites without touching disk. */
  dryRun?: boolean;
  /** Override live-PID probe (for deterministic unit testing). */
  isPidAlive?: (pid: number) => boolean;
};

export type MigratedTableCounts = {
  users: number;
  group_channels: number;
  group_messages: number;
  workbench_agents: number;
  workbench_tasks: number;
  sync_blobs: number;
  sync_ops: number;
  workbench_task_artifacts: number;
};

export type MigratedPathRewrites = {
  syncBlobs: number;
  groupMessageArtifacts: number;
  groupMessageAttachments: number;
  syncOpsPayloads: number;
  taskArtifacts: number;
};

export type MigrateDataHomeReport = {
  dryRun: boolean;
  migratedAt: string;
  sourceDir: string;
  sourceDbPath: string;
  targetDir: string;
  targetDbPath: string;
  manifestPath: string;
  copiedFiles: string[];
  copiedDirectories: Record<string, { fileCount: number; totalBytes: number }>;
  skippedEntries: string[];
  checksums: Record<string, string>;
  tableCounts: MigratedTableCounts;
  rewrittenRows: MigratedPathRewrites;
  warnings: string[];
  rollbackCommand: string;
};

export type RollbackDataHomeOptions = {
  /** Target `.friday` directory (or path to its `migration-manifest.json`). */
  targetDir?: string;
  manifestPath?: string;
  homeDir?: string;
  isPidAlive?: (pid: number) => boolean;
};

export type RollbackDataHomeReport = {
  rolledBackAt: string;
  targetDir: string;
  archivedTargetDir: string;
  sourceDir: string;
  sourceDbPath: string;
};

const CORE_SINGLE_FILES = [
  'nodes.json',
  'node-token',
  'local-dispatch-token',
  'desktop.json',
] as const;

const CORE_DIRECTORIES = [
  'assets',
  'sync-blobs',
  'mcp-actor-configs',
  'extensions',
  'logs',
] as const;

const SECRET_FILE_NAMES = new Set([
  'auth.db',
  'nodes.json',
  'node-token',
  'local-dispatch-token',
]);

const SENSITIVE_DIR_NAMES = new Set([
  'mcp-actor-configs',
]);

const SKIPPED_TOP_LEVEL_PATTERNS = [
  /^local-server\.json$/i,
  /^auth\.db(?:-wal|-shm)?$/i,
  /^auth(?:\.db)?[-.]?(?:bak|pre-).*$/i,
  /^backups$/i,
];

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function applyPosixModeBestEffort(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    if (fs.existsSync(targetPath)) {
      fs.chmodSync(targetPath, mode);
    }
  } catch {
    // Ignore filesystems without POSIX chmod support.
  }
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function areDatabaseFilesIdentical(pathA: string, pathB: string): boolean {
  if (fs.statSync(pathA).size !== fs.statSync(pathB).size) return false;
  if (sha256File(pathA) !== sha256File(pathB)) return false;
  const walA = `${pathA}-wal`;
  const walB = `${pathB}-wal`;
  const hasWalA = isNonEmptyFile(walA);
  const hasWalB = isNonEmptyFile(walB);
  if (hasWalA !== hasWalB) return false;
  if (hasWalA && hasWalB) {
    if (fs.statSync(walA).size !== fs.statSync(walB).size) return false;
    if (sha256File(walA) !== sha256File(walB)) return false;
  }
  return true;
}

function checkNoLiveServerInDir(
  dirPath: string,
  errorCode: 'SOURCE_SERVER_RUNNING' | 'TARGET_SERVER_RUNNING',
  isPidAlive: (pid: number) => boolean,
): void {
  const markerPath = path.join(dirPath, 'local-server.json');
  if (!fs.existsSync(markerPath)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      pid?: unknown;
      port?: unknown;
    };
    const pid = typeof parsed.pid === 'number' ? parsed.pid : Number.NaN;
    if (Number.isInteger(pid) && isPidAlive(pid)) {
      throw new MigrateDataHomeError(
        errorCode,
        `Detected a running FRIDAY server (pid=${pid}, port=${String(parsed.port ?? 'unknown')}) using ${dirPath}. Stop the server before running offline migration or rollback.`,
        { dirPath, pid, port: parsed.port ?? null },
      );
    }
  } catch (error) {
    if (error instanceof MigrateDataHomeError) throw error;
    // Ignore malformed marker JSON.
  }
}

function listDirectoryStats(rootDir: string): { fileCount: number; totalBytes: number } {
  if (!fs.existsSync(rootDir)) return { fileCount: 0, totalBytes: 0 };
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(full).size;
      }
    }
  };
  walk(rootDir);
  return { fileCount, totalBytes };
}

type PlannedDirFile = {
  src: string;
  relPath: string;
  size: number;
  sha256?: string;
};

function copyPlannedDirectoryFiles(
  dstDir: string,
  files: readonly PlannedDirFile[],
): { fileCount: number; totalBytes: number } {
  fs.mkdirSync(dstDir, { recursive: true });
  let fileCount = 0;
  let totalBytes = 0;
  for (const file of files) {
    const dstPath = path.join(dstDir, file.relPath);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.copyFileSync(file.src, dstPath);
    fileCount += 1;
    totalBytes += fs.statSync(dstPath).size;
  }
  return { fileCount, totalBytes };
}

/**
 * Rewrites a stored file path from legacy data directories (`sourceDir`, `sourceDbDir`, or
 * `~/.cloudcli/assets/...` / cross-node `.../.cloudcli/assets/<file>`) into the unified
 * `.friday` layout while preserving the path's original slash convention when applicable.
 */
export function rewriteLegacyDataPath(
  rawValue: string,
  context: {
    sourceDirs: readonly string[];
    targetDir: string;
    forceNativeSeparators?: boolean;
  },
): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return rawValue;

  const targetPosix = path.resolve(context.targetDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const targetNative = path.resolve(context.targetDir);
  const usesBackslash = !context.forceNativeSeparators && trimmed.includes('\\') && !trimmed.includes('/');
  const normalizedInput = trimmed.replace(/\\/g, '/');

  // 1. Exact prefix rewrite for configured source directories (supports both POSIX & Windows paths).
  for (const srcDir of context.sourceDirs) {
    const srcPosix = path.resolve(srcDir).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!srcPosix) continue;
    const isWindowsDrive = /^[a-z]:\//i.test(srcPosix);
    const cmpInput = isWindowsDrive ? normalizedInput.toLowerCase() : normalizedInput;
    const cmpPrefix = isWindowsDrive ? srcPosix.toLowerCase() : srcPosix;
    if (cmpInput === cmpPrefix || cmpInput.startsWith(`${cmpPrefix}/`)) {
      const suffix = normalizedInput.slice(srcPosix.length);
      if (context.forceNativeSeparators) {
        const relSegments = suffix.replace(/^\/+/, '').split('/').filter(Boolean);
        return relSegments.length > 0 ? path.join(targetNative, ...relSegments) : targetNative;
      }
      const rewrittenPosix = `${targetPosix}${suffix}`;
      return usesBackslash ? rewrittenPosix.replace(/\//g, '\\') : rewrittenPosix;
    }
  }

  // 2. Home-shorthand `~/.cloudcli/assets/<file>` or `~\.cloudcli\assets\<file>`.
  if (/^~[\\/]\.cloudcli[\\/]assets[\\/][^\\/]+$/i.test(trimmed)) {
    const replaced = trimmed.replace(/\.cloudcli/i, FRIDAY_DATA_DIR_NAME);
    return replaced;
  }

  // 3. Historical cross-node synced attachment path ending in `/.cloudcli/assets/<file>`.
  const crossNodeMatch = /^(.*[\\/])\.cloudcli([\\/]assets[\\/][^\\/]+)$/i.exec(trimmed);
  if (crossNodeMatch) {
    return `${crossNodeMatch[1]}${FRIDAY_DATA_DIR_NAME}${crossNodeMatch[2]}`;
  }

  return rawValue;
}

function countTableRows(db: Database, tableName: string): number {
  if (!tableExists(db, tableName)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS count FROM "${tableName}"`).get() as { count?: number } | undefined;
  return Number(row?.count ?? 0);
}

function collectTableCounts(db: Database): MigratedTableCounts {
  return {
    users: countTableRows(db, 'users'),
    group_channels: countTableRows(db, 'group_channels'),
    group_messages: countTableRows(db, 'group_messages'),
    workbench_agents: countTableRows(db, 'workbench_agents'),
    workbench_tasks: countTableRows(db, 'workbench_tasks'),
    sync_blobs: countTableRows(db, 'sync_blobs'),
    sync_ops: countTableRows(db, 'sync_ops'),
    workbench_task_artifacts: countTableRows(db, 'workbench_task_artifacts'),
  };
}

function rewriteAttachmentsArray(
  rawList: unknown,
  context: { sourceDirs: readonly string[]; targetDir: string },
): { changed: boolean; next: unknown } {
  if (!Array.isArray(rawList)) return { changed: false, next: rawList };
  let changed = false;
  const next = rawList.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const obj = item as Record<string, unknown>;
    let itemChanged = false;
    const updated: Record<string, unknown> = { ...obj };
    for (const field of ['originalPath', 'localPath', 'path'] as const) {
      if (typeof obj[field] === 'string' && obj[field].trim()) {
        const rewritten = rewriteLegacyDataPath(obj[field], context);
        if (rewritten !== obj[field]) {
          updated[field] = rewritten;
          itemChanged = true;
        }
      }
    }
    if (itemChanged) {
      changed = true;
      return updated;
    }
    return item;
  });
  return { changed, next };
}

function rewriteStringArray(
  rawList: unknown,
  context: { sourceDirs: readonly string[]; targetDir: string },
): { changed: boolean; next: unknown } {
  if (!Array.isArray(rawList)) return { changed: false, next: rawList };
  let changed = false;
  const next = rawList.map((item) => {
    if (typeof item !== 'string') return item;
    const rewritten = rewriteLegacyDataPath(item, context);
    if (rewritten !== item) {
      changed = true;
      return rewritten;
    }
    return item;
  });
  return { changed, next };
}

function copySqliteBundle(srcDbPath: string, dstDbPath: string): void {
  fs.copyFileSync(srcDbPath, dstDbPath);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${srcDbPath}${suffix}`;
    if (fs.existsSync(sidecar) && fs.statSync(sidecar).isFile()) {
      fs.copyFileSync(sidecar, `${dstDbPath}${suffix}`);
    }
  }
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function assertSingleRowChanged(
  changes: number,
  tableLabel: string,
  rowId: string | number,
): void {
  if (changes !== 1) {
    throw new MigrateDataHomeError(
      'DB_REWRITE_FAILED',
      `Database path rewrite on ${tableLabel} (${String(rowId)}) updated ${changes} row(s), expected 1. Aborting migration.`,
      { table: tableLabel, rowId, changes },
    );
  }
}

function processDatabasePathRewrites(
  db: Database,
  context: {
    sourceDirs: readonly string[];
    targetDir: string;
    applyWrites: boolean;
  },
): { rewrites: MigratedPathRewrites; warnings: string[] } {
  const rewrites: MigratedPathRewrites = {
    syncBlobs: 0,
    groupMessageArtifacts: 0,
    groupMessageAttachments: 0,
    syncOpsPayloads: 0,
    taskArtifacts: 0,
  };
  const warnings: string[] = [];

  const runWork = () => {
    if (tableExists(db, 'sync_blobs')) {
      const rows = db
        .prepare('SELECT sha256, local_path, status FROM sync_blobs')
        .all() as Array<{ sha256: string; local_path: string; status: string }>;
      const updateBlob = context.applyWrites
        ? db.prepare('UPDATE sync_blobs SET local_path = ? WHERE sha256 = ?')
        : null;
      for (const row of rows) {
        if (!row.local_path) continue;
        const rewritten = rewriteLegacyDataPath(row.local_path, {
          sourceDirs: context.sourceDirs,
          targetDir: context.targetDir,
          forceNativeSeparators: true,
        });
        if (rewritten !== row.local_path) {
          if (updateBlob) {
            const info = updateBlob.run(rewritten, row.sha256);
            assertSingleRowChanged(info.changes, 'sync_blobs.local_path', row.sha256);
          }
          rewrites.syncBlobs += 1;
        }
        if (context.applyWrites && row.status === 'ready') {
          const effectivePath = rewritten || row.local_path;
          if (!fs.existsSync(effectivePath)) {
            warnings.push(`sync_blobs ready entry ${row.sha256.slice(0, 12)} missing file on disk: ${effectivePath}`);
          }
        }
      }
    }

    if (tableExists(db, 'group_messages')) {
      const rows = db
        .prepare('SELECT id, artifacts_json, attachments_json FROM group_messages')
        .all() as Array<{ id: number; artifacts_json: string; attachments_json: string }>;
      const updateArtifacts = context.applyWrites
        ? db.prepare('UPDATE group_messages SET artifacts_json = ? WHERE id = ?')
        : null;
      const updateAttachments = context.applyWrites
        ? db.prepare('UPDATE group_messages SET attachments_json = ? WHERE id = ?')
        : null;
      for (const row of rows) {
        if (row.artifacts_json && row.artifacts_json !== '[]') {
          const parsed = tryParseJson(row.artifacts_json);
          if (parsed.ok) {
            const result = rewriteStringArray(parsed.value, context);
            if (result.changed) {
              if (updateArtifacts) {
                const info = updateArtifacts.run(JSON.stringify(result.next), row.id);
                assertSingleRowChanged(info.changes, 'group_messages.artifacts_json', row.id);
              }
              rewrites.groupMessageArtifacts += 1;
            }
          }
        }
        if (row.attachments_json && row.attachments_json !== '[]') {
          const parsed = tryParseJson(row.attachments_json);
          if (parsed.ok) {
            const result = rewriteAttachmentsArray(parsed.value, context);
            if (result.changed) {
              if (updateAttachments) {
                const info = updateAttachments.run(JSON.stringify(result.next), row.id);
                assertSingleRowChanged(info.changes, 'group_messages.attachments_json', row.id);
              }
              rewrites.groupMessageAttachments += 1;
            }
          }
        }
      }
    }

    if (tableExists(db, 'sync_ops')) {
      const rows = db
        .prepare("SELECT origin_peer_id, origin_epoch, origin_seq, payload_json FROM sync_ops WHERE domain = 'message'")
        .all() as Array<{
          origin_peer_id: string;
          origin_epoch: string;
          origin_seq: number;
          payload_json: string;
        }>;
      const updateOp = context.applyWrites
        ? db.prepare(
            'UPDATE sync_ops SET payload_json = ? WHERE origin_peer_id = ? AND origin_epoch = ? AND origin_seq = ?',
          )
        : null;
      for (const row of rows) {
        if (!row.payload_json) continue;
        const parsedRes = tryParseJson(row.payload_json);
        if (!parsedRes.ok || !parsedRes.value || typeof parsedRes.value !== 'object' || Array.isArray(parsedRes.value)) {
          continue;
        }
        const parsed = parsedRes.value as Record<string, unknown>;
        const artRes = rewriteStringArray(parsed.artifacts, context);
        const attRes = rewriteAttachmentsArray(parsed.attachments, context);
        if (artRes.changed || attRes.changed) {
          const nextPayload = {
            ...parsed,
            ...(artRes.changed ? { artifacts: artRes.next } : {}),
            ...(attRes.changed ? { attachments: attRes.next } : {}),
          };
          if (updateOp) {
            const info = updateOp.run(
              JSON.stringify(nextPayload),
              row.origin_peer_id,
              row.origin_epoch,
              row.origin_seq,
            );
            assertSingleRowChanged(
              info.changes,
              'sync_ops.payload_json',
              `${row.origin_peer_id}:${row.origin_epoch}:${row.origin_seq}`,
            );
          }
          rewrites.syncOpsPayloads += 1;
        }
      }
    }

    if (tableExists(db, 'workbench_task_artifacts')) {
      const rows = db
        .prepare('SELECT id, path FROM workbench_task_artifacts')
        .all() as Array<{ id: number; path: string }>;
      const updateArtifact = context.applyWrites
        ? db.prepare('UPDATE workbench_task_artifacts SET path = ? WHERE id = ?')
        : null;
      for (const row of rows) {
        if (!row.path) continue;
        const rewritten = rewriteLegacyDataPath(row.path, context);
        if (rewritten !== row.path) {
          if (updateArtifact) {
            const info = updateArtifact.run(rewritten, row.id);
            assertSingleRowChanged(info.changes, 'workbench_task_artifacts.path', row.id);
          }
          rewrites.taskArtifacts += 1;
        }
      }
    }
  };

  if (context.applyWrites) {
    const txn = db.transaction(runWork);
    txn.immediate();
  } else {
    runWork();
  }

  return { rewrites, warnings };
}

function validateTargetConflict(targetDir: string): void {
  if (!fs.existsSync(targetDir)) return;
  const stat = fs.lstatSync(targetDir);
  if (!stat.isDirectory()) {
    throw new MigrateDataHomeError(
      'TARGET_CONFLICT',
      `Target path ${targetDir} already exists and is not a directory. Refusing to overwrite.`,
      { targetDir },
    );
  }
  const existingEntries = fs.readdirSync(targetDir);
  if (existingEntries.length > 0) {
    const preview = existingEntries.slice(0, 10).join(', ');
    throw new MigrateDataHomeError(
      'TARGET_CONFLICT',
      `Target directory ${targetDir} already exists and is non-empty (${existingEntries.length} entries: ${preview}). Refusing to overwrite or merge into an existing data directory.`,
      { targetDir, existingEntries: existingEntries.slice(0, 20) },
    );
  }
}

/**
 * One-shot offline migration from legacy `.cloudcli` (and optional separate `DATABASE_PATH` such as
 * Windows `D:\software\ClaudeCodeUI\data\auth.db`) to unified `~/.friday`.
 *
 * Guarantees:
 * - Refuses conflicts if target exists and is non-empty, or if a live server is running on source.
 * - Never mutates or deletes `sourceDir` / `sourceDbPath` (kept intact for deterministic rollback).
 * - Stages into a sibling directory on the same filesystem, verifies SQLite integrity + table row
 *   parity + SHA-256 checksums, rewrites legacy DB paths, and atomically promotes to `targetDir`.
 */
export function migrateFridayDataHome(options: MigrateDataHomeOptions = {}): MigrateDataHomeReport {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const sourceDir = path.resolve(options.sourceDir ?? path.join(homeDir, LEGACY_CLOUDCLI_DATA_DIR_NAME));
  const sourceDbPath = path.resolve(options.sourceDbPath ?? path.join(sourceDir, 'auth.db'));
  const sourceDbDir = path.dirname(sourceDbPath);
  const targetDir = path.resolve(options.targetDir ?? path.join(homeDir, FRIDAY_DATA_DIR_NAME));
  const targetDbPath = path.join(targetDir, 'auth.db');
  const dryRun = Boolean(options.dryRun);
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  if (normalizeForCompare(sourceDir) === normalizeForCompare(targetDir)) {
    throw new MigrateDataHomeError(
      'SAME_SOURCE_AND_TARGET',
      `Source directory and target directory are identical: ${sourceDir}`,
      { sourceDir, targetDir },
    );
  }

  const sourceDirExists = fs.existsSync(sourceDir) && fs.statSync(sourceDir).isDirectory();
  if (!sourceDirExists && !fs.existsSync(sourceDbPath)) {
    throw new MigrateDataHomeError(
      'SOURCE_NOT_FOUND',
      `Legacy source directory (${sourceDir}) and database (${sourceDbPath}) do not exist.`,
      { sourceDir, sourceDbPath },
    );
  }

  const sourceDbStat = fs.existsSync(sourceDbPath) ? fs.statSync(sourceDbPath) : null;
  if (!sourceDbStat || !sourceDbStat.isFile()) {
    throw new MigrateDataHomeError(
      'SOURCE_DB_NOT_FOUND',
      `Source SQLite database not found at ${sourceDbPath}.`,
      { sourceDir, sourceDbPath },
    );
  }
  if (sourceDbStat.size === 0) {
    throw new MigrateDataHomeError(
      'SOURCE_DB_EMPTY',
      `Source SQLite database at ${sourceDbPath} is 0 bytes (empty placeholder). Refusing to migrate an empty database.`,
      { sourceDir, sourceDbPath },
    );
  }

  // When `--from-db` points outside `sourceDir`, refuse if `sourceDir/auth.db` ALSO contains a
  // non-empty differing database (allow a 0-byte placeholder or byte-identical copy).
  const defaultSourceDirDb = path.join(sourceDir, 'auth.db');
  if (
    sourceDirExists
    && normalizeForCompare(sourceDbPath) !== normalizeForCompare(defaultSourceDirDb)
    && (isNonEmptyFile(defaultSourceDirDb) || isNonEmptyFile(`${defaultSourceDirDb}-wal`))
  ) {
    const identical =
      isNonEmptyFile(defaultSourceDirDb) && areDatabaseFilesIdentical(sourceDbPath, defaultSourceDirDb);
    if (!identical) {
      throw new MigrateDataHomeError(
        'SOURCE_CONFLICT',
        `Detected two non-empty, differing SQLite databases: ${sourceDbPath} and ${defaultSourceDirDb}. Refusing to guess which database is authoritative; remove or archive the unused database before migrating.`,
        { sourceDbPath, conflictingDbPath: defaultSourceDirDb },
      );
    }
  }

  if (sourceDirExists) {
    checkNoLiveServerInDir(sourceDir, 'SOURCE_SERVER_RUNNING', isPidAlive);
  }
  if (normalizeForCompare(sourceDbDir) !== normalizeForCompare(sourceDir) && fs.existsSync(sourceDbDir)) {
    checkNoLiveServerInDir(sourceDbDir, 'SOURCE_SERVER_RUNNING', isPidAlive);
  }

  validateTargetConflict(targetDir);

  const sourceDirsForRewrite = Array.from(
    new Set([sourceDir, sourceDbDir].map((d) => path.resolve(d))),
  );

  // Plan file & directory copies without mutating source (shared by both dry-run and live mode so
  // multi-source content conflicts are rejected consistently in both modes).
  const plannedFilesMap = new Map<string, { src: string; relName: string; sha256: string }>();
  const skippedEntries: string[] = [];
  const copiedDirectories: Record<string, { fileCount: number; totalBytes: number }> = {};

  const collectSingleFile = (dir: string, filename: string, targetName = filename) => {
    const candidate = path.join(dir, filename);
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return;
    const candidateHash = sha256File(candidate);
    const existing = plannedFilesMap.get(targetName);
    if (existing) {
      if (existing.sha256 !== candidateHash) {
        throw new MigrateDataHomeError(
          'SOURCE_CONFLICT',
          `Conflicting content for ${targetName} across source directories: ${existing.src} vs ${candidate}.`,
          { relName: targetName, firstPath: existing.src, secondPath: candidate },
        );
      }
      return;
    }
    plannedFilesMap.set(targetName, { src: candidate, relName: targetName, sha256: candidateHash });
  };

  const searchDirs = sourceDirExists
    ? (normalizeForCompare(sourceDbDir) !== normalizeForCompare(sourceDir)
        ? [sourceDir, sourceDbDir]
        : [sourceDir])
    : [sourceDbDir];

  for (const dir of searchDirs) {
    for (const fileName of CORE_SINGLE_FILES) {
      collectSingleFile(dir, fileName);
    }
  }
  // If desktop.json was not present but legacy config.json exists, migrate it as desktop.json.
  if (!plannedFilesMap.has('desktop.json')) {
    for (const dir of searchDirs) {
      collectSingleFile(dir, 'config.json', 'desktop.json');
    }
  }
  // Also include claude-shell-theme-*.json and record skipped backup/ephemeral files from sourceDir.
  if (sourceDirExists) {
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      if (entry.isFile() && /^claude-shell-theme-.*\.json$/i.test(entry.name)) {
        collectSingleFile(sourceDir, entry.name);
        continue;
      }
      if (SKIPPED_TOP_LEVEL_PATTERNS.some((re) => re.test(entry.name))) {
        skippedEntries.push(entry.name);
      }
    }
  }

  const plannedFiles = Array.from(plannedFilesMap.values());

  // Plan core directories and detect any same-path differing-content collisions across searchDirs.
  const plannedDirFiles = new Map<string, PlannedDirFile[]>();
  for (const dirName of CORE_DIRECTORIES) {
    const seen = new Map<string, PlannedDirFile>();
    const walk = (rootDir: string, currentDir: string) => {
      for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(rootDir, full);
        } else if (entry.isFile()) {
          const relPath = path.relative(rootDir, full);
          const normalizedRel = relPath.replace(/\\/g, '/');
          const key = process.platform === 'win32' ? normalizedRel.toLowerCase() : normalizedRel;
          const size = fs.statSync(full).size;
          const existing = seen.get(key);
          if (existing) {
            if (existing.size !== size) {
              throw new MigrateDataHomeError(
                'SOURCE_CONFLICT',
                `Conflicting file content for ${dirName}/${normalizedRel} across source directories: ${existing.src} (${existing.size} bytes) vs ${full} (${size} bytes).`,
                { dirName, relPath: normalizedRel, firstPath: existing.src, secondPath: full },
              );
            }
            const existingHash = existing.sha256 ?? sha256File(existing.src);
            existing.sha256 = existingHash;
            const currentHash = sha256File(full);
            if (existingHash !== currentHash) {
              throw new MigrateDataHomeError(
                'SOURCE_CONFLICT',
                `Conflicting file content for ${dirName}/${normalizedRel} across source directories: ${existing.src} vs ${full}.`,
                { dirName, relPath: normalizedRel, firstPath: existing.src, secondPath: full },
              );
            }
            continue;
          }
          seen.set(key, { src: full, relPath, size });
        }
      }
    };

    for (const dir of searchDirs) {
      const srcSubDir = path.join(dir, dirName);
      if (!fs.existsSync(srcSubDir) || !fs.statSync(srcSubDir).isDirectory()) continue;
      walk(srcSubDir, srcSubDir);
    }
    const files = Array.from(seen.values());
    if (files.length > 0) {
      plannedDirFiles.set(dirName, files);
    }
  }

  const warnings: string[] = [];
  const migratedAt = new Date().toISOString();
  const rollbackCommand = `node scripts/migrate-friday-data.mjs --rollback "${targetDir}"`;

  if (dryRun) {
    // Inspect a private temporary copy of the SQLite bundle so SQLite WAL mode NEVER creates or
    // mutates `-shm` / `-wal` sidecar files in `sourceDir` during dry-run.
    const dryTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-migrate-dryrun-'));
    let drySourceCounts: MigratedTableCounts;
    let dryRunRewrites: MigratedPathRewrites;
    try {
      const tempDbPath = path.join(dryTmpDir, 'auth.db');
      copySqliteBundle(sourceDbPath, tempDbPath);
      const previewDb = new DatabaseConstructor(tempDbPath);
      try {
        const integrity = previewDb.pragma('integrity_check', { simple: true });
        if (integrity !== 'ok') {
          throw new MigrateDataHomeError(
            'DB_INTEGRITY_FAILED',
            `Source database copy failed dry-run integrity_check: ${String(integrity)}`,
          );
        }
        drySourceCounts = collectTableCounts(previewDb);
        const preview = processDatabasePathRewrites(previewDb, {
          sourceDirs: sourceDirsForRewrite,
          targetDir,
          applyWrites: false,
        });
        dryRunRewrites = preview.rewrites;
        warnings.push(...preview.warnings);
      } finally {
        previewDb.close();
      }
    } finally {
      fs.rmSync(dryTmpDir, { recursive: true, force: true });
    }

    const checksums: Record<string, string> = {};
    for (const item of plannedFiles) {
      checksums[item.relName] = item.sha256;
    }
    for (const [dirName, files] of plannedDirFiles.entries()) {
      copiedDirectories[dirName] = {
        fileCount: files.length,
        totalBytes: files.reduce((sum, f) => sum + f.size, 0),
      };
    }
    return {
      dryRun: true,
      migratedAt,
      sourceDir,
      sourceDbPath,
      targetDir,
      targetDbPath,
      manifestPath: path.join(targetDir, MIGRATION_MANIFEST_FILENAME),
      copiedFiles: ['auth.db', ...plannedFiles.map((f) => f.relName)],
      copiedDirectories,
      skippedEntries,
      checksums,
      tableCounts: drySourceCounts,
      rewrittenRows: dryRunRewrites,
      warnings,
      rollbackCommand,
    };
  }

  // Stage into a sibling directory on the same filesystem for atomic promote.
  const targetParent = path.dirname(targetDir);
  fs.mkdirSync(targetParent, { recursive: true });
  const stagingDir = path.join(
    targetParent,
    `.${path.basename(targetDir)}.migrating-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

  try {
    const checksums: Record<string, string> = {};
    const copiedFiles: string[] = ['auth.db'];

    // 1. Copy SQLite DB (+ WAL/SHM if present) into stagingDir/auth.db without ever opening source with SQLite.
    const stagedDbPath = path.join(stagingDir, 'auth.db');
    copySqliteBundle(sourceDbPath, stagedDbPath);

    // 2. Copy core single files and verify byte-exact SHA-256 checksums.
    for (const item of plannedFiles) {
      const dst = path.join(stagingDir, item.relName);
      fs.copyFileSync(item.src, dst);
      const srcHash = sha256File(item.src);
      const dstHash = sha256File(dst);
      if (srcHash !== dstHash) {
        throw new MigrateDataHomeError(
          'FILE_VERIFICATION_FAILED',
          `Checksum mismatch after copying ${item.relName} into staging.`,
          { file: item.relName, srcHash, dstHash },
        );
      }
      checksums[item.relName] = dstHash;
      copiedFiles.push(item.relName);
    }

    // 3. Copy core directories (assets, sync-blobs, mcp-actor-configs, extensions, logs).
    for (const [dirName, files] of plannedDirFiles.entries()) {
      const copied = copyPlannedDirectoryFiles(path.join(stagingDir, dirName), files);
      const verified = listDirectoryStats(path.join(stagingDir, dirName));
      if (verified.fileCount !== copied.fileCount || verified.totalBytes !== copied.totalBytes) {
        throw new MigrateDataHomeError(
          'FILE_VERIFICATION_FAILED',
          `Directory copy verification failed for ${dirName}.`,
          { dirName, expected: copied, verified },
        );
      }
      copiedDirectories[dirName] = verified;
    }

    // 4. Open staged DB, verify integrity, fold WAL, record pre-rewrite counts, rewrite paths, verify row parity.
    let rewrittenRows: MigratedPathRewrites;
    let stagedCounts: MigratedTableCounts;
    const stagedDb = new DatabaseConstructor(stagedDbPath);
    try {
      const preIntegrity = stagedDb.pragma('integrity_check', { simple: true });
      if (preIntegrity !== 'ok') {
        throw new MigrateDataHomeError(
          'DB_INTEGRITY_FAILED',
          `Staged database failed pre-rewrite integrity_check: ${String(preIntegrity)}`,
        );
      }
      stagedDb.pragma('wal_checkpoint(TRUNCATE)');
      const sourceCounts = collectTableCounts(stagedDb);

      // During staging, verify ready sync_blobs against stagingDir while writing final targetDir paths.
      const dbResult = processDatabasePathRewrites(stagedDb, {
        sourceDirs: sourceDirsForRewrite,
        targetDir,
        applyWrites: true,
      });
      rewrittenRows = dbResult.rewrites;
      // Re-check ready sync_blobs against stagingDir so we don't emit false warnings before rename.
      if (tableExists(stagedDb, 'sync_blobs')) {
        const blobRows = stagedDb
          .prepare("SELECT sha256, local_path FROM sync_blobs WHERE status = 'ready'")
          .all() as Array<{ sha256: string; local_path: string }>;
        for (const blob of blobRows) {
          if (!blob.local_path) continue;
          const stagedCheckPath = rewriteLegacyDataPath(blob.local_path, {
            sourceDirs: [targetDir],
            targetDir: stagingDir,
            forceNativeSeparators: true,
          });
          if (!fs.existsSync(stagedCheckPath)) {
            warnings.push(`sync_blobs ready entry ${blob.sha256.slice(0, 12)} missing file on disk: ${blob.local_path}`);
          }
        }
      }

      const postIntegrity = stagedDb.pragma('integrity_check', { simple: true });
      if (postIntegrity !== 'ok') {
        throw new MigrateDataHomeError(
          'DB_INTEGRITY_FAILED',
          `Staged database failed post-rewrite integrity_check: ${String(postIntegrity)}`,
        );
      }
      stagedCounts = collectTableCounts(stagedDb);
      for (const [table, expectedCount] of Object.entries(sourceCounts)) {
        const actualCount = stagedCounts[table as keyof MigratedTableCounts];
        if (actualCount !== expectedCount) {
          throw new MigrateDataHomeError(
            'DB_ROW_COUNT_MISMATCH',
            `Row count mismatch on table ${table}: source=${expectedCount}, staged=${actualCount}`,
            { table, expectedCount, actualCount },
          );
        }
      }
      stagedDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      stagedDb.close();
    }

    checksums['auth.db'] = sha256File(stagedDbPath);

    // 5. Harden POSIX permissions on staged directory & secrets.
    applyPosixModeBestEffort(stagingDir, 0o700);
    for (const secretFile of SECRET_FILE_NAMES) {
      applyPosixModeBestEffort(path.join(stagingDir, secretFile), 0o600);
    }
    for (const sensitiveDir of SENSITIVE_DIR_NAMES) {
      applyPosixModeBestEffort(path.join(stagingDir, sensitiveDir), 0o700);
    }

    const report: MigrateDataHomeReport = {
      dryRun: false,
      migratedAt,
      sourceDir,
      sourceDbPath,
      targetDir,
      targetDbPath,
      manifestPath: path.join(targetDir, MIGRATION_MANIFEST_FILENAME),
      copiedFiles,
      copiedDirectories,
      skippedEntries,
      checksums,
      tableCounts: stagedCounts,
      rewrittenRows,
      warnings,
      rollbackCommand,
    };

    fs.writeFileSync(
      path.join(stagingDir, MIGRATION_MANIFEST_FILENAME),
      `${JSON.stringify(report, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    // 6. Atomic promote staging -> targetDir (remove empty targetDir placeholder if present).
    if (fs.existsSync(targetDir)) {
      const remaining = fs.readdirSync(targetDir);
      if (remaining.length > 0) {
        throw new MigrateDataHomeError(
          'TARGET_CONFLICT',
          `Target directory ${targetDir} became non-empty during staging; aborting promote.`,
          { targetDir, existingEntries: remaining },
        );
      }
      fs.rmdirSync(targetDir);
    }
    fs.renameSync(stagingDir, targetDir);

    return report;
  } catch (error) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of staging directory.
    }
    throw error;
  }
}

/**
 * Deterministic rollback for a completed `migrateFridayDataHome` run:
 * - Verifies `migration-manifest.json` exists in `targetDir`,
 * - Verifies no live FRIDAY server is running against `targetDir`,
 * - Verifies the untouched original `sourceDbPath` still exists on disk,
 * - Moves `targetDir` aside to `<targetDir>.rolled-back-<ts>` (never deletes user data).
 */
export function rollbackFridayDataHomeMigration(
  options: RollbackDataHomeOptions = {},
): RollbackDataHomeReport {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const resolvedInput = options.manifestPath
    ? path.resolve(options.manifestPath)
    : path.resolve(options.targetDir ?? path.join(homeDir, FRIDAY_DATA_DIR_NAME));
  const inputExists = fs.existsSync(resolvedInput);
  const inputIsFile = inputExists && fs.statSync(resolvedInput).isFile();

  if (inputIsFile && path.basename(resolvedInput) !== MIGRATION_MANIFEST_FILENAME) {
    throw new MigrateDataHomeError(
      'INVALID_MANIFEST',
      `Refusing to roll back from ${resolvedInput}: expected a migrated directory or ${MIGRATION_MANIFEST_FILENAME}.`,
      { input: resolvedInput },
    );
  }

  const manifestPath = inputIsFile
    ? resolvedInput
    : path.join(resolvedInput, MIGRATION_MANIFEST_FILENAME);
  const targetDir = path.dirname(manifestPath);
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    throw new MigrateDataHomeError(
      'MANIFEST_NOT_FOUND',
      `Migration manifest not found at ${manifestPath}; refusing to roll back an unmanaged directory.`,
      { manifestPath, targetDir },
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new MigrateDataHomeError(
      'INVALID_MANIFEST',
      `Migration manifest at ${manifestPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { manifestPath, targetDir },
    );
  }

  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new MigrateDataHomeError(
      'INVALID_MANIFEST',
      `Migration manifest at ${manifestPath} must be a JSON object.`,
      { manifestPath, targetDir },
    );
  }

  const manifest = parsedRaw as Partial<MigrateDataHomeReport>;
  const nonEmptyString = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;
  const authDbChecksum =
    manifest.checksums && typeof manifest.checksums === 'object' && !Array.isArray(manifest.checksums)
      ? (manifest.checksums as Record<string, unknown>)['auth.db']
      : undefined;

  if (
    manifest.dryRun !== false
    || !nonEmptyString(manifest.migratedAt)
    || !nonEmptyString(manifest.sourceDir)
    || !nonEmptyString(manifest.sourceDbPath)
    || !nonEmptyString(manifest.targetDir)
    || !nonEmptyString(manifest.targetDbPath)
    || !nonEmptyString(manifest.manifestPath)
    || !nonEmptyString(authDbChecksum)
  ) {
    throw new MigrateDataHomeError(
      'INVALID_MANIFEST',
      `Migration manifest at ${manifestPath} is missing required fields (dryRun=false, migratedAt, sourceDir, sourceDbPath, targetDir, targetDbPath, manifestPath, checksums['auth.db']). Refusing to roll back.`,
      { manifestPath, targetDir },
    );
  }

  const expectedTargetDbPath = path.join(targetDir, 'auth.db');
  if (
    normalizeForCompare(manifest.targetDir) !== normalizeForCompare(targetDir)
    || normalizeForCompare(manifest.manifestPath) !== normalizeForCompare(manifestPath)
    || normalizeForCompare(manifest.targetDbPath) !== normalizeForCompare(expectedTargetDbPath)
  ) {
    throw new MigrateDataHomeError(
      'INVALID_MANIFEST',
      `Migration manifest path mismatch at ${manifestPath}: manifest targetDir/targetDbPath does not match ${targetDir}. Refusing to roll back.`,
      {
        manifestPath,
        targetDir,
        manifestTargetDir: manifest.targetDir,
        manifestTargetDbPath: manifest.targetDbPath,
      },
    );
  }

  const sourceDir = path.resolve(manifest.sourceDir);
  const sourceDbPath = path.resolve(manifest.sourceDbPath);
  if (normalizeForCompare(sourceDir) === normalizeForCompare(targetDir)) {
    throw new MigrateDataHomeError(
      'INVALID_MANIFEST',
      `Migration manifest at ${manifestPath} has identical sourceDir and targetDir (${targetDir}). Refusing to roll back.`,
      { manifestPath, sourceDir, targetDir },
    );
  }

  if (!isNonEmptyFile(expectedTargetDbPath)) {
    throw new MigrateDataHomeError(
      'INVALID_MANIFEST',
      `Migrated target database is missing or empty at ${expectedTargetDbPath}; refusing to roll back an incomplete directory.`,
      { manifestPath, targetDir, targetDbPath: expectedTargetDbPath },
    );
  }

  checkNoLiveServerInDir(targetDir, 'TARGET_SERVER_RUNNING', isPidAlive);

  if (!isNonEmptyFile(sourceDbPath)) {
    throw new MigrateDataHomeError(
      'SOURCE_MISSING_FOR_ROLLBACK',
      `Cannot roll back ${targetDir} because original source database is missing or empty at ${sourceDbPath}.`,
      { targetDir, sourceDir, sourceDbPath },
    );
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archivedTargetDir = `${targetDir}.rolled-back-${stamp}`;
  fs.renameSync(targetDir, archivedTargetDir);

  return {
    rolledBackAt: new Date().toISOString(),
    targetDir,
    archivedTargetDir,
    sourceDir,
    sourceDbPath,
  };
}

export function runMigrateDataHomeCli(argv: readonly string[] = process.argv.slice(2)): void {
  let sourceDir: string | undefined;
  let sourceDbPath: string | undefined;
  let targetDir: string | undefined;
  let dryRun = false;
  let rollbackTarget: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from' && argv[i + 1]) {
      sourceDir = argv[i + 1];
      i += 1;
    } else if (arg === '--from-db' && argv[i + 1]) {
      sourceDbPath = argv[i + 1];
      i += 1;
    } else if (arg === '--to' && argv[i + 1]) {
      targetDir = argv[i + 1];
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--rollback') {
      rollbackTarget = argv[i + 1] && !argv[i + 1].startsWith('--')
        ? argv[++i]
        : path.join(os.homedir(), FRIDAY_DATA_DIR_NAME);
    } else if (arg === '--help' || arg === '-h') {
      console.log(`FRIDAY One-Shot Data Home Migration Tool

Usage:
  node scripts/migrate-friday-data.mjs [options]

Options:
  --from <dir>       Legacy data directory (default: ~/.cloudcli)
  --from-db <file>   Explicit legacy SQLite auth.db path (default: <from>/auth.db; use on Windows when DB lived outside .cloudcli)
  --to <dir>         Target FRIDAY data directory (default: ~/.friday)
  --dry-run          Validate preconditions, conflicts, counts, and planned DB rewrites without writing to disk
  --rollback [dir]   Roll back a migrated target directory (archives target aside and verifies untouched source)
`);
      return;
    }
  }

  if (rollbackTarget) {
    if (dryRun) {
      throw new MigrateDataHomeError(
        'INVALID_OPTIONS',
        '--dry-run cannot be combined with --rollback. Remove --dry-run to execute rollback.',
        { rollbackTarget, dryRun },
      );
    }
    const result = rollbackFridayDataHomeMigration({ targetDir: rollbackTarget });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const report = migrateFridayDataHome({
    sourceDir,
    sourceDbPath,
    targetDir,
    dryRun,
  });
  console.log(JSON.stringify(report, null, 2));
}

function runCliIfDirect(): void {
  const entry = process.argv[1];
  if (!entry) return;
  const entryHref = pathToFileURL(path.resolve(entry)).href;
  if (import.meta.url !== entryHref) return;
  try {
    runMigrateDataHomeCli(process.argv.slice(2));
  } catch (error) {
    if (error instanceof MigrateDataHomeError) {
      console.error(`[ERROR] (${error.code}) ${error.message}`);
    } else {
      console.error('[ERROR]', error instanceof Error ? error.message : String(error));
    }
    process.exit(1);
  }
}

runCliIfDirect();

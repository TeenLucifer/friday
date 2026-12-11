/**
 * Database connection management.
 *
 * Owns the single SQLite connection used across all repositories.
 * Handles path resolution, directory creation, legacy database migration,
 * and eager app_config bootstrap so the auth middleware can read the
 * JWT secret before the full schema is applied.
 *
 * Consumers should never create their own Database instance — they use
 * `getConnection()` to obtain the shared singleton.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import Database from 'better-sqlite3';

import { APP_CONFIG_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';
import {
  isRealUserDatabasePath,
  isTestEnvironment,
  resolveIsolatedTestDatabasePath,
} from '@/shared/data-dir.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/**
 * Resolves the database file path from environment or falls back
 * to the legacy location inside the server/database/ folder.
 *
 * Priority:
 *   1. DATABASE_PATH environment variable (set by cli.js or load-env-vars.js)
 *   2. Legacy path: server/database/auth.db
 */
function resolveDatabasePath(): string {
  const explicit = process.env.DATABASE_PATH?.trim();
  if (isTestEnvironment()) {
    // Hard guardrail: tests MUST NEVER open the user's real ~/.cloudcli/auth.db, ~/.friday/auth.db,
    // or the legacy server/database/auth.db file.
    if (explicit && !isRealUserDatabasePath(explicit)) {
      return explicit;
    }
    return resolveIsolatedTestDatabasePath();
  }
  // process.env.DATABASE_PATH is set by load-env.ts to either the .env value or the user-level default.
  return explicit || resolveLegacyDatabasePath();
}

/**
 * Resolves the legacy database path (always inside server/database/).
 * Used for the one-time migration to the new external location.
 */
function resolveLegacyDatabasePath(): string {
  const serverDir = path.resolve(__dirname, '..', '..', '..');
  return path.join(serverDir, 'database', 'auth.db');
}

// ---------------------------------------------------------------------------
// Directory & migration helpers
// ---------------------------------------------------------------------------

function isSharedSystemDirectory(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  if (resolved === root) return true;
  const home = path.resolve(os.homedir());
  const tmp = path.resolve(os.tmpdir());
  if (resolved === home || resolved === tmp || resolved === '/tmp' || resolved === '/private/tmp') {
    return true;
  }
  return false;
}

function applyPosixModeBestEffort(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    if (fs.existsSync(targetPath)) {
      fs.chmodSync(targetPath, mode);
    }
  } catch {
    // Best-effort hardening: never fail startup on filesystems without POSIX chmod support.
  }
}

function ensureDatabaseDirectory(dbPath: string): void {
  if (dbPath === ':memory:') return;
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    console.log('Created database directory:', dir);
  }
  if (!isSharedSystemDirectory(dir)) {
    applyPosixModeBestEffort(dir, 0o700);
  }
}

/**
 * If the database was moved to an external location (e.g. ~/.cloudcli/)
 * but the user still has a legacy auth.db inside the install directory,
 * copy it to the new location as a one-time migration.
 */
function migrateLegacyDatabase(targetPath: string): void {
  if (isTestEnvironment()) return;
  const legacyPath = resolveLegacyDatabasePath();

  if (targetPath === legacyPath) return;
  if (fs.existsSync(targetPath)) return;
  if (!fs.existsSync(legacyPath)) return;

  try {
    fs.copyFileSync(legacyPath, targetPath);
    console.log('Migrated legacy database', { from: legacyPath, to: targetPath });


    // copy the write-ahead log and shared memory files (auth.db-wal, auth.db-shm) if they exist, to preserve any uncommitted transactions
    for (const suffix of ['-wal', '-shm']) {
      const src = legacyPath + suffix;
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, targetPath + suffix);
      }
    }
  } catch (err: any) {
    console.error('Could not migrate legacy database', { error: err.message });
  }
}


// ---------------------------------------------------------------------------
// Local permanent peerId registry (v3.0.0 — zero `'local'` placeholder)
// ---------------------------------------------------------------------------

let defaultLocalPeerId = 'node-self';

/** Sets the process-wide default permanent peerId used by local SQLite repositories. */
export function setDefaultLocalPeerId(peerId: string): void {
  const clean = peerId.trim();
  if (clean && clean !== 'local' && clean !== 'hub') {
    defaultLocalPeerId = clean;
  }
}

/** Returns the current process-wide default permanent peerId (configured on startup from `nodesService.getSelfId()`). */
export function getDefaultLocalPeerId(): string {
  return defaultLocalPeerId;
}

// ---------------------------------------------------------------------------
// Singleton connection
// ---------------------------------------------------------------------------

let instance: Database.Database | null = null;

/**
 * Returns the shared database connection, creating it on first call.
 *
 * The first invocation:
 *   1. Resolves the target database path
 *   2. Ensures the parent directory exists
 *   3. Migrates from the legacy install-directory path if needed
 *   4. Opens the SQLite connection
 *   5. Eagerly creates the app_config table (auth reads JWT secret at import time)
 *   6. Logs the database location
 */
export function getConnection(): Database.Database {
  if (instance) return instance;

  const dbPath = resolveDatabasePath();

  ensureDatabaseDirectory(dbPath);
  migrateLegacyDatabase(dbPath);

  instance = new Database(dbPath);

  // Enforce WAL concurrency, busy timeout, and foreign key integrity on every connection
  // (including reconnects after closeConnection()).
  instance.pragma('journal_mode = WAL');
  instance.pragma('busy_timeout = 5000');
  instance.pragma('foreign_keys = ON');

  // app_config must exist immediately — the auth middleware reads
  // the JWT secret at module-load time, before initializeDatabase() runs.
  instance.exec(APP_CONFIG_TABLE_SCHEMA_SQL);

  if (dbPath !== ':memory:') {
    applyPosixModeBestEffort(dbPath, 0o600);
    applyPosixModeBestEffort(`${dbPath}-wal`, 0o600);
    applyPosixModeBestEffort(`${dbPath}-shm`, 0o600);
  }

  return instance;
}

/**
 * Returns the resolved database file path without opening a connection.
 * Useful for diagnostics and CLI status commands.
 */
export function getDatabasePath(): string {
  return resolveDatabasePath();
}

/**
 * Closes the database connection and clears the singleton.
 * Primarily used for graceful shutdown or testing.
 */
export function closeConnection(): void {
  if (instance) {
    instance.close();
    instance = null;
    console.log('Database connection closed');
  }
}

/**
 * Database connection management.
 *
 * Owns the single SQLite connection used across all repositories.
 * Handles path resolution, unmigrated-legacy startup guardrails, directory creation,
 * and eager app_config bootstrap so the auth middleware can read the
 * JWT secret before the full schema is applied.
 *
 * Consumers should never create their own Database instance — they use
 * `getConnection()` to obtain the shared singleton.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';

import { APP_CONFIG_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';
import {
  assertNoUnmigratedLegacyDataDir,
  resolveFridayDatabasePath,
} from '@/shared/data-dir.js';

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/**
 * Resolves the active SQLite database file path strictly via `resolveFridayDatabasePath()`:
 * - Test runs: isolated temp DB (or explicit non-production `DATABASE_PATH` / `FRIDAY_DATA_DIR`).
 * - Normal runtime: explicit `DATABASE_PATH`, otherwise `<FRIDAY_DATA_DIR>/auth.db` (default `~/.friday/auth.db`).
 * Zero fallback to legacy `~/.cloudcli` or `server/database/auth.db`.
 */
function resolveDatabasePath(): string {
  return resolveFridayDatabasePath();
}

// ---------------------------------------------------------------------------
// Directory helpers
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
 *   1. Enforces the unmigrated-legacy startup guardrail
 *   2. Resolves the target database path (`~/.friday/auth.db` or explicit override)
 *   3. Ensures the parent directory exists
 *   4. Opens the SQLite connection
 *   5. Eagerly creates the app_config table (auth reads JWT secret at import time)
 */
export function getConnection(): Database.Database {
  if (instance) return instance;

  assertNoUnmigratedLegacyDataDir();
  const dbPath = resolveDatabasePath();

  ensureDatabaseDirectory(dbPath);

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

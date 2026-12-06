import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import { normalizeSessionName } from '@/shared/utils.js';

type AgySummaryRow = {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  workspace_uris: string | null;
  status: string | null;
  last_modified_time: string | null;
  last_user_input_time: string | null;
};

const DEFAULT_UNTITLED_AGY_SESSION = 'Untitled AGY Session';
const AGY_SUMMARY_DB_FILENAME = 'conversation_summaries.db';

/** Returns the local Antigravity CLI data directory (~/.gemini/antigravity-cli). */
export function getAgyDataDir(): string {
  return process.env.ANTIGRAVITY_CLI_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

/** Returns the path to AGY's SQLite conversation summaries database. */
export function getAgySummariesDbPath(): string {
  return path.join(getAgyDataDir(), AGY_SUMMARY_DB_FILENAME);
}

/** Parses an AGY workspace URI array JSON string into the primary local filesystem directory path. */
export function parseAgyWorkspacePath(workspaceUrisJson: string | null | undefined): string | null {
  if (!workspaceUrisJson) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(workspaceUrisJson);
  } catch {
    return null;
  }

  if (!Array.isArray(parsed)) {
    return null;
  }

  for (const entry of parsed) {
    if (typeof entry !== 'string' || !entry.trim()) {
      continue;
    }

    const trimmed = entry.trim();
    if (trimmed.startsWith('file://')) {
      try {
        return fileURLToPath(trimmed);
      } catch {
        // Fallback for non-standard Windows file:///D:/... strings on non-Windows test hosts.
        const stripped = decodeURIComponent(trimmed.replace(/^file:\/\//i, '')).replace(/^\/([a-z]:)/i, '$1');
        if (stripped) {
          return stripped;
        }
      }
    } else if (path.isAbsolute(trimmed)) {
      return trimmed;
    }
  }

  return null;
}

/** Parses AGY's SQLite timestamp string (e.g. "2026-12-01 12:58:28.0482246+00:00") into an ISO UTC string. */
export function parseAgyTimestamp(raw: string | null | undefined): string | undefined {
  if (!raw || !raw.trim()) {
    return undefined;
  }

  const normalized = raw.trim().replace(' ', 'T');
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }
  return parsed.toISOString();
}

export type AgyTranscriptTailEntry = {
  stepIndex: number | null;
  source: string | null;
  type: string | null;
  status: string | null;
  createdAt: string | null;
  textPreview: string | null;
};

export type AgyConversationStatusSummary = {
  conversationId: string;
  title: string | null;
  preview: string | null;
  status: 'running' | 'idle' | 'unknown';
  rawStatus: string | null;
  lastModifiedAt: string | null;
  lastUserInputAt: string | null;
  lastTranscriptEntry: AgyTranscriptTailEntry | null;
};

const MAX_TRANSCRIPT_TAIL_BYTES = 32 * 1024;
const MAX_TRANSCRIPT_PREVIEW_CHARS = 800;

function readAgyTranscriptTail(
  conversationId: string,
  dataDir = getAgyDataDir(),
): AgyTranscriptTailEntry | null {
  if (!/^[0-9a-f-]+$/i.test(conversationId)) {
    return null;
  }

  const transcriptPath = path.join(
    dataDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!fsSync.existsSync(transcriptPath)) {
    return null;
  }

  let fd: number | null = null;
  try {
    const stats = fsSync.statSync(transcriptPath);
    if (!stats.isFile() || stats.size <= 0) {
      return null;
    }
    const readBytes = Math.min(stats.size, MAX_TRANSCRIPT_TAIL_BYTES);
    const offset = Math.max(0, stats.size - readBytes);
    const buf = Buffer.allocUnsafe(readBytes);
    fd = fsSync.openSync(transcriptPath, 'r');
    const bytesRead = fsSync.readSync(fd, buf, 0, readBytes, offset);
    if (bytesRead <= 0) {
      return null;
    }

    const raw = buf.subarray(0, bytesRead).toString('utf8');
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    // Drop the first line if we started reading mid-file so JSON.parse stays aligned.
    const candidates = offset > 0 && lines.length > 1 ? lines.slice(1) : lines;

    let latestAny: AgyTranscriptTailEntry | null = null;
    let latestReply: AgyTranscriptTailEntry | null = null;

    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(candidates[index]) as Record<string, unknown>;
      } catch {
        continue;
      }

      const contentText = typeof parsed.content === 'string'
        ? parsed.content.trim()
        : typeof parsed.response === 'string'
          ? parsed.response.trim()
          : '';
      const entry: AgyTranscriptTailEntry = {
        stepIndex: typeof parsed.step_index === 'number' ? parsed.step_index : null,
        source: typeof parsed.source === 'string' ? parsed.source : null,
        type: typeof parsed.type === 'string' ? parsed.type : null,
        status: typeof parsed.status === 'string' ? parsed.status : null,
        createdAt: typeof parsed.created_at === 'string' ? parsed.created_at : null,
        textPreview: contentText ? contentText.slice(0, MAX_TRANSCRIPT_PREVIEW_CHARS) : null,
      };

      if (!latestAny) {
        latestAny = entry;
      }
      if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE' && entry.textPreview) {
        latestReply = entry;
        break;
      }
    }

    return latestReply ?? latestAny;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Reads an AGY conversation's live status from conversation_summaries.db and latest transcript tail. */
export function readAgyConversationSummary(
  conversationId: string,
  options?: { dbPath?: string; dataDir?: string },
): AgyConversationStatusSummary | null {
  const normalizedId = conversationId.trim();
  if (!normalizedId) {
    return null;
  }

  const dbPath = options?.dbPath ?? getAgySummariesDbPath();
  const dataDir = options?.dataDir ?? getAgyDataDir();
  const lastTranscriptEntry = readAgyTranscriptTail(normalizedId, dataDir);

  let row: AgySummaryRow | undefined;
  if (fsSync.existsSync(dbPath)) {
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      row = db.prepare(`
        SELECT conversation_id, title, preview, workspace_uris, status, last_modified_time, last_user_input_time
        FROM conversation_summaries
        WHERE conversation_id = ?
        LIMIT 1
      `).get(normalizedId) as AgySummaryRow | undefined;
    } catch {
      row = undefined;
    } finally {
      db?.close();
    }
  }

  if (!row && !lastTranscriptEntry) {
    return null;
  }

  const rawStatus = row?.status ?? null;
  const status: AgyConversationStatusSummary['status'] =
    rawStatus === 'CASCADE_RUN_STATUS_RUNNING'
      ? 'running'
      : rawStatus === 'CASCADE_RUN_STATUS_IDLE'
        ? 'idle'
        : 'unknown';

  return {
    conversationId: row?.conversation_id ?? normalizedId,
    title: row?.title?.trim() || null,
    preview: row?.preview?.trim() || lastTranscriptEntry?.textPreview || null,
    status,
    rawStatus,
    lastModifiedAt: parseAgyTimestamp(row?.last_modified_time) ?? lastTranscriptEntry?.createdAt ?? null,
    lastUserInputAt: parseAgyTimestamp(row?.last_user_input_time) ?? null,
    lastTranscriptEntry,
  };
}

/** Reads AGY conversations currently marked as running in conversation_summaries.db. */
export function listBusyAgySessions(dbPath = getAgySummariesDbPath()): Array<{
  sessionId: string;
  provider: 'agy';
  startedAt: number;
}> {
  if (!fsSync.existsSync(dbPath)) {
    return [];
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db.prepare(`
      SELECT conversation_id, last_modified_time
      FROM conversation_summaries
      WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
        AND COALESCE(nesting_depth, 0) = 0
        AND COALESCE(killed, 0) = 0
        AND status = 'CASCADE_RUN_STATUS_RUNNING'
    `).all() as Array<{ conversation_id: string; last_modified_time: string | null }>;

    const now = Date.now();
    return rows.map((row) => {
      const iso = parseAgyTimestamp(row.last_modified_time);
      const startedAt = iso ? Date.parse(iso) : now;
      return {
        sessionId: row.conversation_id,
        provider: 'agy' as const,
        startedAt: Number.isFinite(startedAt) ? startedAt : now,
      };
    });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/**
 * Session indexer for Antigravity CLI's SQLite conversation_summaries.db.
 */
export class AgySessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'agy' as const;
  private initialBackfillDone = false;

  constructor(private readonly dbPathProvider: () => string = getAgySummariesDbPath) {}

  async synchronize(since?: Date): Promise<number> {
    // Backfill all existing AGY rows once on startup so conversations created before AGY support was added are indexed.
    const effectiveSince = this.initialBackfillDone ? since : undefined;
    const result = this.synchronizeRows(effectiveSince);
    this.initialBackfillDone = true;
    return result.processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    const base = path.basename(filePath);
    if (base !== AGY_SUMMARY_DB_FILENAME && base !== `${AGY_SUMMARY_DB_FILENAME}-wal`) {
      return null;
    }

    return this.synchronizeRows(undefined, 20).firstSessionId;
  }

  private synchronizeRows(since?: Date, limit?: number): { processed: number; firstSessionId: string | null } {
    const dbPath = this.dbPathProvider();
    if (!fsSync.existsSync(dbPath)) {
      return { processed: 0, firstSessionId: null };
    }

    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const limitClause = limit ? 'LIMIT ?' : '';
      const statement = db.prepare(`
        SELECT conversation_id, title, preview, workspace_uris, status, last_modified_time, last_user_input_time
        FROM conversation_summaries
        WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
          AND COALESCE(nesting_depth, 0) = 0
          AND COALESCE(killed, 0) = 0
        ORDER BY last_modified_time DESC
        ${limitClause}
      `);
      const rows = (limit ? statement.all(limit) : statement.all()) as AgySummaryRow[];

      const sinceMs = since ? since.getTime() : null;
      let processed = 0;
      let firstSessionId: string | null = null;

      for (const row of rows) {
        const updatedAt = parseAgyTimestamp(row.last_modified_time);
        if (sinceMs !== null && updatedAt && Date.parse(updatedAt) < sinceMs) {
          continue;
        }

        const projectPath = parseAgyWorkspacePath(row.workspace_uris);
        if (!projectPath) {
          continue;
        }

        const rawTitle = (row.title && row.title.trim()) || (row.preview && row.preview.trim()) || '';
        const sessionName = normalizeSessionName(rawTitle || undefined, DEFAULT_UNTITLED_AGY_SESSION);
        const createdAt = parseAgyTimestamp(row.last_user_input_time) ?? updatedAt;

        const existing = sessionsDb.getSessionByProviderSessionId(row.conversation_id)
          ?? sessionsDb.getSessionById(row.conversation_id);
        if (
          existing
          && (!existing.custom_name || existing.custom_name === DEFAULT_UNTITLED_AGY_SESSION)
          && sessionName !== DEFAULT_UNTITLED_AGY_SESSION
        ) {
          sessionsDb.updateSessionCustomName(existing.session_id, sessionName);
        }

        const storedId = sessionsDb.createSession(
          row.conversation_id,
          this.provider,
          projectPath,
          sessionName,
          createdAt,
          updatedAt,
          null,
        );

        if (!firstSessionId) {
          firstSessionId = storedId;
        }
        processed += 1;
      }

      return { processed, firstSessionId };
    } finally {
      db?.close();
    }
  }
}

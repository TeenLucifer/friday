import crypto from 'node:crypto';
import fs, { type Dirent, type Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import {
  listAllClaudeConfigDirs,
  listAllCodexHomeDirs,
  resolveAgyDataDir,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
} from '@/shared/cli-paths.js';

export type SupportedTokenCollectorProvider = 'agy' | 'claude' | 'codex' | 'opencode' | 'pi' | 'gemini';

export type CollectSessionNonCachedTokensInput = {
  provider: string | null | undefined;
  sessionId: string | null | undefined;
};

export type AgentTokenCollectorDependencies = {
  getHomeDirectory?: () => string;
  env?: NodeJS.ProcessEnv;
  statFile?: (filePath: string) => Promise<Pick<Stats, 'mtimeMs' | 'size'>>;
  readDirectory?: (directoryPath: string) => Promise<Dirent[]>;
  readTextFile?: (filePath: string) => Promise<string>;
  readTextFileTail?: (filePath: string, maxBytes: number) => Promise<{ content: string; isComplete: boolean }>;
};

type CachedFileTokens = {
  mtimeMs: number;
  size: number;
  tokens: number;
};

const MAX_CACHE_ENTRIES = 1000;
const CODEX_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_CLAUDE_SEARCH_DEPTH = 4;
const MAX_CODEX_SEARCH_DEPTH = 5;
const MAX_OPENCODE_SEARCH_DEPTH = 4;
const MAX_PI_SEARCH_DEPTH = 4;
const MAX_GEMINI_SEARCH_DEPTH = 5;
const MAX_SESSION_DISCOVERY_JSON_BYTES = 2 * 1024 * 1024;

function normalizeDirectoryKey(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed) return '';
  let resolved = path.resolve(trimmed);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Directory may not exist or may be a virtual test path.
  }
  const stripped = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin'
    ? stripped.toLowerCase()
    : stripped;
}

function resolveOpenCodeDataDirs(homeDir: string, env?: NodeJS.ProcessEnv): string[] {
  const xdgDataHome = env?.XDG_DATA_HOME?.trim()
    ? path.resolve(env.XDG_DATA_HOME.trim())
    : path.join(homeDir, '.local', 'share');
  return [
    path.join(xdgDataHome, 'opencode'),
    ...(env?.LOCALAPPDATA?.trim() ? [path.join(env.LOCALAPPDATA.trim(), 'opencode')] : []),
  ];
}

function resolveGeminiTmpDirs(homeDir: string, env?: NodeJS.ProcessEnv): string[] {
  const explicitGeminiHome = env?.GEMINI_CLI_HOME?.trim()
    ? path.resolve(env.GEMINI_CLI_HOME.trim())
    : '';
  return explicitGeminiHome
    ? [path.join(explicitGeminiHome, 'tmp'), path.join(explicitGeminiHome, '.gemini', 'tmp')]
    : [path.join(homeDir, '.gemini', 'tmp')];
}

function getSqliteTableColumns(db: Database.Database, tableName: string): Set<string> | null {
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName);
    if (!exists) return null;
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
    return new Set(rows.map((r) => (typeof r.name === 'string' ? r.name : '')).filter(Boolean));
  } catch {
    return null;
  }
}

/**
 * Reads non-cached tokens for a single session from OpenCode's modern SQLite database
 * (`~/.local/share/opencode/opencode.db`) in strict read-only mode.
 */
function readOpenCodeDbSessionTokensSync(
  dbPath: string,
  sessionId: string,
): { found: boolean; tokens: number } | null {
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const messageCols = getSqliteTableColumns(db, 'message');
    const sessionCols = getSqliteTableColumns(db, 'session');

    if (messageCols?.has('session_id') && messageCols.has('data')) {
      const rows = db
        .prepare('SELECT data FROM message WHERE session_id = ?')
        .all(sessionId) as Array<{ data?: unknown }>;
      if (rows.length > 0) {
        let sum = 0;
        for (const row of rows) {
          if (typeof row.data === 'string' && row.data.trim()) {
            sum += parseOpenCodeTranscriptNonCachedTokens(row.data);
          }
        }
        return { found: true, tokens: sum };
      }
    }

    if (sessionCols?.has('id')) {
      const sessionExists = db
        .prepare('SELECT 1 FROM session WHERE id = ? LIMIT 1')
        .get(sessionId);
      if (sessionExists) {
        return { found: true, tokens: 0 };
      }
    }
    return { found: false, tokens: 0 };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore SQLite close errors.
    }
  }
}

export type SessionDiscoveryOptions = {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  excludeSessionIds?: ReadonlySet<string>;
  /** For a fresh managed Codex launch require one new, attributable rollout. */
  acceptFreshCodexSession?: (id: string) => boolean;
};

function normalizeEpochMs(raw: unknown): number | null {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? num * 1000 : num;
}

/**
 * Discovers the most recently created/updated OpenCode session matching `cwd` since `sinceMs`.
 * Checks modern `opencode.db` SQLite first, then falls back to legacy `storage/session/` JSON files.
 */
export function findRecentOpenCodeSessionForCwd(
  cwd: string,
  sinceMs: number,
  options?: SessionDiscoveryOptions,
): string | null {
  const targetCwdKey = normalizeDirectoryKey(cwd);
  if (!targetCwdKey) return null;

  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const exclude = options?.excludeSessionIds;
  const cutoffMs = sinceMs - 2000;
  const dataDirs = resolveOpenCodeDataDirs(homeDir, env);

  // 1. Modern OpenCode SQLite (`opencode.db`)
  for (const dataDir of dataDirs) {
    const dbPath = path.join(dataDir, 'opencode.db');
    if (!fs.existsSync(dbPath)) continue;
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const cols = getSqliteTableColumns(db, 'session');
      if (!cols?.has('id') || !cols.has('directory')) continue;
      const hasUpdated = cols.has('time_updated');
      const hasCreated = cols.has('time_created');
      const orderExpr =
        hasUpdated && hasCreated
          ? 'COALESCE(time_updated, time_created) DESC'
          : hasUpdated
            ? 'time_updated DESC'
            : hasCreated
              ? 'time_created DESC'
              : 'rowid DESC';
      const selectCols = [
        'id',
        'directory',
        ...(hasCreated ? ['time_created'] : []),
        ...(hasUpdated ? ['time_updated'] : []),
      ].join(', ');
      const rows = db
        .prepare(`SELECT ${selectCols} FROM session ORDER BY ${orderExpr} LIMIT 64`)
        .all() as Array<{
          id?: unknown;
          directory?: unknown;
          time_created?: unknown;
          time_updated?: unknown;
        }>;
      for (const row of rows) {
        const id = normalizeSafeSessionId(typeof row.id === 'string' ? row.id : '');
        if (!id || exclude?.has(id)) continue;
        const ts = normalizeEpochMs(row.time_updated) ?? normalizeEpochMs(row.time_created);
        if (ts !== null && ts < cutoffMs) continue;
        const dir = typeof row.directory === 'string' ? normalizeDirectoryKey(row.directory) : '';
        if (dir && dir === targetCwdKey) {
          return id;
        }
      }
    } catch {
      // Ignore unreadable or busy DB and fall back to storage/.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  // 2. Legacy JSON storage (`storage/session/**/*.json`)
  const candidates: Array<{ id: string; mtimeMs: number }> = [];
  const scanLegacyDir = (dirPath: string, depth: number): void => {
    if (depth > 2) return;
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        scanLegacyDir(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs || stat.size === 0 || stat.size > MAX_SESSION_DISCOVERY_JSON_BYTES) {
          continue;
        }
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
        const rawId = typeof parsed.id === 'string' ? parsed.id : path.basename(entry.name, '.json');
        const id = normalizeSafeSessionId(rawId);
        if (!id || exclude?.has(id)) continue;
        const rawDir =
          typeof parsed.directory === 'string'
            ? parsed.directory
            : typeof parsed.cwd === 'string'
              ? parsed.cwd
              : typeof parsed.path === 'string'
                ? parsed.path
                : '';
        if (rawDir && normalizeDirectoryKey(rawDir) === targetCwdKey) {
          candidates.push({ id, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // Ignore malformed legacy session files.
      }
    }
  };

  for (const dataDir of dataDirs) {
    scanLegacyDir(path.join(dataDir, 'storage', 'session'), 0);
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.id ?? null;
}

/**
 * Discovers the most recently created/updated Gemini CLI chat session matching `cwd` since `sinceMs`.
 * Scans `${GEMINI_CLI_HOME || ~/.gemini}/tmp/<project>/chats/session-*.json` and matches either
 * `sha256(resolvedCwd)` (`projectHash` / dir name) or `.project_root`.
 */
export function findRecentGeminiSessionForCwd(
  cwd: string,
  sinceMs: number,
  options?: SessionDiscoveryOptions,
): string | null {
  const targetCwdKey = normalizeDirectoryKey(cwd);
  if (!targetCwdKey) return null;

  const expectedHashes = new Set<string>();
  const resolvedRaw = path.resolve(cwd.trim()).replace(/[\\/]+$/, '');
  expectedHashes.add(crypto.createHash('sha256').update(resolvedRaw).digest('hex'));
  try {
    const realRaw = fs.realpathSync(resolvedRaw).replace(/[\\/]+$/, '');
    expectedHashes.add(crypto.createHash('sha256').update(realRaw).digest('hex'));
  } catch {
    // Path may not exist on disk in tests.
  }

  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const exclude = options?.excludeSessionIds;
  const cutoffMs = sinceMs - 2000;
  const tmpDirs = resolveGeminiTmpDirs(homeDir, env);

  const matched: Array<{ id: string; mtimeMs: number }> = [];
  const unmatchedNoProjectMeta: Array<{ id: string; mtimeMs: number }> = [];

  for (const tmpDir of tmpDirs) {
    let projectEntries: Dirent[];
    try {
      projectEntries = fs.readdirSync(tmpDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const projEntry of projectEntries) {
      if (!projEntry.isDirectory()) continue;
      const projDirPath = path.join(tmpDir, projEntry.name);
      const dirIsSha256 = /^[0-9a-f]{64}$/i.test(projEntry.name);
      let dirMatchesProject = dirIsSha256 && expectedHashes.has(projEntry.name.toLowerCase());
      let dirHasExplicitDifferentProject = dirIsSha256 && !dirMatchesProject;

      if (!dirMatchesProject) {
        const projectRootMarker = path.join(projDirPath, '.project_root');
        try {
          if (fs.existsSync(projectRootMarker)) {
            const rootText = fs.readFileSync(projectRootMarker, 'utf8').trim();
            if (rootText) {
              if (normalizeDirectoryKey(rootText) === targetCwdKey) {
                dirMatchesProject = true;
                dirHasExplicitDifferentProject = false;
              } else {
                dirHasExplicitDifferentProject = true;
              }
            }
          }
        } catch {
          // Ignore unreadable .project_root marker.
        }
      }

      const chatsDir = path.join(projDirPath, 'chats');
      let chatEntries: Dirent[];
      try {
        chatEntries = fs.readdirSync(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const chatEntry of chatEntries) {
        if (!chatEntry.isFile() || !chatEntry.name.endsWith('.json')) continue;
        const chatPath = path.join(chatsDir, chatEntry.name);
        try {
          const stat = fs.statSync(chatPath);
          if (stat.mtimeMs < cutoffMs || stat.size === 0) continue;

          let sessionId: string | null = null;
          let projectHash = '';
          if (stat.size <= MAX_SESSION_DISCOVERY_JSON_BYTES) {
            const parsed = JSON.parse(fs.readFileSync(chatPath, 'utf8')) as Record<string, unknown>;
            sessionId = normalizeSafeSessionId(typeof parsed.sessionId === 'string' ? parsed.sessionId : '');
            projectHash = typeof parsed.projectHash === 'string' ? parsed.projectHash.trim().toLowerCase() : '';
          } else {
            // Fast header read for very large chat transcripts.
            const fd = fs.openSync(chatPath, 'r');
            try {
              const buf = Buffer.allocUnsafe(4096);
              const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
              const head = buf.subarray(0, bytesRead).toString('utf8');
              const sidMatch = /"sessionId"\s*:\s*"([^"]+)"/.exec(head);
              const hashMatch = /"projectHash"\s*:\s*"([^"]+)"/.exec(head);
              sessionId = normalizeSafeSessionId(sidMatch?.[1] ?? '');
              projectHash = (hashMatch?.[1] ?? '').trim().toLowerCase();
            } finally {
              fs.closeSync(fd);
            }
          }

          if (!sessionId || exclude?.has(sessionId)) continue;
          const hashMatches = Boolean(projectHash && expectedHashes.has(projectHash));
          if (dirMatchesProject || hashMatches) {
            matched.push({ id: sessionId, mtimeMs: stat.mtimeMs });
          } else if (!projectHash && !dirHasExplicitDifferentProject) {
            unmatchedNoProjectMeta.push({ id: sessionId, mtimeMs: stat.mtimeMs });
          }
        } catch {
          // Ignore partial or unreadable chat files while Gemini is writing.
        }
      }
    }
  }

  matched.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (matched[0]) return matched[0].id;
  unmatchedNoProjectMeta.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return unmatchedNoProjectMeta[0]?.id ?? null;
}

const CODEX_SESSION_META_HEAD_BYTES = 65_536;
const CODEX_SESSION_META_PREFIX_FALLBACK_CHARS = 2048;

function isCodexSubagentMetaPayload(payload: Record<string, unknown>): boolean {
  if (payload.thread_source === 'subagent') return true;
  const source = payload.source;
  return typeof source === 'object' && source !== null && 'subagent' in source;
}

function parseJsonStringToken(token: string | undefined): string {
  if (!token) return '';
  try {
    const decoded = JSON.parse(token) as unknown;
    return typeof decoded === 'string' ? decoded : '';
  } catch {
    return '';
  }
}

/**
 * Fallback prefix extractor for oversized Codex `session_meta` lines (`> 64KB`, e.g. huge
 * `base_instructions`) where `JSON.parse` fails on a truncated 64KB head buffer.
 */
function extractCodexSessionMetaFromPrefix(rawLine: string): {
  isSubagent: boolean;
  id: string;
  cwd: string;
  rawTs: unknown;
} | null {
  const prefix = rawLine.slice(0, CODEX_SESSION_META_PREFIX_FALLBACK_CHARS);
  if (
    /"thread_source"\s*:\s*"subagent"/.test(prefix)
    || /"source"\s*:\s*\{\s*"subagent"\s*:/.test(prefix)
  ) {
    return { isSubagent: true, id: '', cwd: '', rawTs: undefined };
  }

  const idMatch = /"id"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(prefix);
  const cwdMatch = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(prefix);
  const id = parseJsonStringToken(idMatch?.[1]);
  const cwd = parseJsonStringToken(cwdMatch?.[1]);
  if (!id || !cwd) return null;

  // Prefer payload's timestamp if multiple `"timestamp"` fields exist; otherwise use first.
  const tsMatches = [...prefix.matchAll(/"timestamp"\s*:\s*("(?:[^"\\]|\\.)*"|\d+)/g)];
  const lastTsToken = tsMatches[tsMatches.length - 1]?.[1];
  let rawTs: unknown;
  if (lastTsToken) {
    try {
      rawTs = JSON.parse(lastTsToken);
    } catch {
      rawTs = undefined;
    }
  }
  return { isSubagent: false, id, cwd, rawTs };
}

/**
 * Discovers the most recently created top-level Codex rollout session (`rollout-*.jsonl`)
 * matching `cwd`. Managed launches require native creation time at or after spawn, even
 * when OSC terminal titles are absent (`v3.3.0 G2-P1-1`).
 */
export function findRecentCodexSessionForCwd(
  cwd: string,
  sinceMs: number,
  options?: SessionDiscoveryOptions,
): string | null {
  const targetCwdKey = normalizeDirectoryKey(cwd);
  if (!targetCwdKey) return null;

  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const exclude = options?.excludeSessionIds;
  const acceptFresh = options?.acceptFreshCodexSession;
  const cutoffMs = acceptFresh ? sinceMs : sinceMs - 2000;
  const codexHomeDirs = listAllCodexHomeDirs({ homeDir, env });

  const candidates: Array<{ id: string; ts: number }> = [];

  const scanDir = (dirPath: string, depth: number): void => {
    if (depth > MAX_CODEX_SEARCH_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    // Walk newest YYYY/MM/DD directories first.
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith('.jsonl')) {
        continue;
      }
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs || stat.size === 0) continue;

        let head = '';
        const fd = fs.openSync(fullPath, 'r');
        try {
          const buf = Buffer.allocUnsafe(CODEX_SESSION_META_HEAD_BYTES);
          const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
          head = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          fs.closeSync(fd);
        }

        const lines = head.split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;

          let isSubagent = false;
          let rawId = '';
          let rawCwd = '';
          let rawTs: unknown;

          try {
            const parsed = JSON.parse(line) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            const record = parsed as Record<string, unknown>;
            if (acceptFresh && record.type !== 'session_meta') break;
            const payload =
              record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
                ? (record.payload as Record<string, unknown>)
                : record;
            isSubagent = isCodexSubagentMetaPayload(payload);
            rawId = typeof payload.id === 'string' ? payload.id : '';
            rawCwd = typeof payload.cwd === 'string' ? payload.cwd : '';
            rawTs = payload.timestamp ?? record.timestamp;
          } catch {
            if (acceptFresh && (stat.size <= CODEX_SESSION_META_HEAD_BYTES
              || !/"type"\s*:\s*"session_meta"/.test(line))) break;
            const fallback = extractCodexSessionMetaFromPrefix(line);
            if (!fallback) continue;
            isSubagent = fallback.isSubagent;
            rawId = fallback.id;
            rawCwd = fallback.cwd;
            rawTs = fallback.rawTs;
          }

          if (isSubagent) break;
          if (!rawId || !rawCwd) continue;

          const id = normalizeSafeSessionId(rawId);
          if (!id || exclude?.has(id)) break;
          if (normalizeDirectoryKey(rawCwd) !== targetCwdKey) break;

          const parsedDateMs =
            typeof rawTs === 'string'
              ? Date.parse(rawTs)
              : normalizeEpochMs(rawTs) ?? Number.NaN;
          if (acceptFresh && !Number.isFinite(parsedDateMs)) break;
          const effectiveTs = Number.isFinite(parsedDateMs) ? parsedDateMs : stat.mtimeMs;
          if (effectiveTs < cutoffMs) break;

          candidates.push({ id, ts: effectiveTs });
          break;
        }
      } catch {
        // Ignore partial or unreadable rollout files while Codex is writing.
      }
    }
  };

  for (const codexDir of codexHomeDirs) {
    scanDir(path.join(codexDir, 'sessions'), 0);
  }
  if (acceptFresh) {
    const eligible = candidates.filter(({ id }) => acceptFresh(id));
    return eligible.length === 1 ? eligible[0].id : null;
  }
  candidates.sort((a, b) => b.ts - a.ts);
  return candidates[0]?.id ?? null;
}

function normalizeProvider(raw: string | null | undefined): SupportedTokenCollectorProvider | null {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === 'agy' || clean === 'antigravity' || clean === 'antigravity-cli') return 'agy';
  if (clean === 'claude' || clean === 'claude-code') return 'claude';
  if (clean === 'codex') return 'codex';
  if (clean === 'opencode') return 'opencode';
  if (clean === 'pi' || clean === 'pi-coding-agent') return 'pi';
  if (clean === 'gemini' || clean === 'gemini-cli') return 'gemini';
  return null;
}

function normalizeSafeSessionId(raw: string | null | undefined): string | null {
  const clean = (raw ?? '').trim();
  if (!clean) return null;
  // Guard against path traversal in session identifiers.
  if (clean.includes('/') || clean.includes('\\') || clean.includes('..') || clean.includes('\0')) {
    return null;
  }
  return clean;
}

function readNonNegativeInt(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function readOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

async function defaultReadTextFileTail(
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; isComplete: boolean }> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size <= maxBytes) {
      return { content: await handle.readFile({ encoding: 'utf8' }), isComplete: true };
    }
    const buffer = Buffer.alloc(maxBytes);
    await handle.read(buffer, 0, maxBytes, size - maxBytes);
    const content = buffer.toString('utf8');
    const firstNewline = content.indexOf('\n');
    return {
      content: firstNewline === -1 ? '' : content.slice(firstNewline + 1),
      isComplete: false,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Parses an Antigravity (AGY) `transcript.jsonl` and sums real non-cached tokens
 * (`input_tokens + output_tokens`), strictly excluding `cache_read_tokens`.
 */
export function parseAgyTranscriptNonCachedTokens(fileContent: string): number {
  let total = 0;
  const lines = fileContent.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || (!line.includes('input_tokens') && !line.includes('output_tokens'))) {
      continue;
    }
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const usageSource = (
        entry.usage && typeof entry.usage === 'object'
          ? (entry.usage as Record<string, unknown>)
          : entry
      );
      const rawInput = readOptionalNumber(usageSource.input_tokens);
      const rawOutput = readOptionalNumber(usageSource.output_tokens);
      if (rawInput === null && rawOutput === null) continue;
      total += readNonNegativeInt(rawInput) + readNonNegativeInt(rawOutput);
    } catch {
      // Tolerate partial lines while AGY is actively appending to transcript.jsonl.
    }
  }
  return total;
}

/**
 * Parses a Claude Code `<sessionId>.jsonl` and sums assistant non-cached real tokens
 * (`input_tokens + cache_creation_input_tokens + output_tokens`), strictly excluding
 * `cache_read_input_tokens` and deduplicating repeated streaming chunks sharing `message.id`.
 */
export function parseClaudeTranscriptNonCachedTokens(fileContent: string): number {
  const byMessageId = new Map<string, number>();
  let unkeyedTotal = 0;

  const lines = fileContent.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || (!line.includes('input_tokens') && !line.includes('output_tokens'))) {
      continue;
    }
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const messageObj = entry.message && typeof entry.message === 'object'
        ? (entry.message as Record<string, unknown>)
        : null;
      const isAssistantRecord =
        entry.type === 'assistant'
        || messageObj?.role === 'assistant';
      if (!isAssistantRecord) continue;

      const usage = (
        messageObj?.usage && typeof messageObj.usage === 'object'
          ? (messageObj.usage as Record<string, unknown>)
          : entry.usage && typeof entry.usage === 'object'
            ? (entry.usage as Record<string, unknown>)
            : null
      );
      if (!usage) continue;

      const nonCached =
        readNonNegativeInt(usage.input_tokens)
        + readNonNegativeInt(usage.cache_creation_input_tokens)
        + readNonNegativeInt(usage.output_tokens);

      const messageId = typeof messageObj?.id === 'string' ? messageObj.id.trim() : '';
      if (messageId) {
        const previous = byMessageId.get(messageId) ?? 0;
        if (nonCached > previous) {
          byMessageId.set(messageId, nonCached);
        }
      } else {
        unkeyedTotal += nonCached;
      }
    } catch {
      // Tolerate partial JSONL lines while Claude Code is mid-write.
    }
  }

  let total = unkeyedTotal;
  for (const value of byMessageId.values()) {
    total += value;
  }
  return total;
}

/**
 * Parses a Codex rollout JSONL and extracts the latest `total_token_usage` non-cached total:
 * `Math.max(0, input_tokens - cached_input_tokens) + output_tokens`.
 * Returns `null` when no `total_token_usage` snapshot is present in the chunk.
 */
export function parseCodexTranscriptNonCachedTokens(fileContent: string): number | null {
  const lines = fileContent.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line || !line.includes('total_token_usage')) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const payload = entry.payload && typeof entry.payload === 'object'
        ? (entry.payload as Record<string, unknown>)
        : null;
      const info = payload?.info && typeof payload.info === 'object'
        ? (payload.info as Record<string, unknown>)
        : entry.info && typeof entry.info === 'object'
          ? (entry.info as Record<string, unknown>)
          : null;
      const totalUsage = info?.total_token_usage && typeof info.total_token_usage === 'object'
        ? (info.total_token_usage as Record<string, unknown>)
        : entry.total_token_usage && typeof entry.total_token_usage === 'object'
          ? (entry.total_token_usage as Record<string, unknown>)
          : null;
      if (!totalUsage) continue;

      const inputTokens = readNonNegativeInt(totalUsage.input_tokens);
      const cachedInputTokens = readNonNegativeInt(
        totalUsage.cached_input_tokens ?? totalUsage.cache_read_input_tokens,
      );
      const outputTokens = readNonNegativeInt(totalUsage.output_tokens);
      const nonCachedInput = Math.max(0, inputTokens - cachedInputTokens);
      return nonCachedInput + outputTokens;
    } catch {
      // Tolerate partial trailing JSONL line during active writes.
    }
  }
  return null;
}

/**
 * Parses a Pi (`pi-coding-agent`) tree JSONL transcript and sums assistant non-cached tokens
 * (`input + cacheWrite + output`), strictly excluding `cacheRead` / `cache_read_input_tokens`.
 */
export function parsePiTranscriptNonCachedTokens(fileContent: string): number {
  let total = 0;
  const lines = fileContent.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || (!line.includes('usage') && !line.includes('input'))) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const msg = entry.message && typeof entry.message === 'object'
        ? (entry.message as Record<string, unknown>)
        : entry;
      const role = typeof msg.role === 'string' ? msg.role.trim().toLowerCase() : '';
      if (role && role !== 'assistant') continue;
      const usage =
        msg.usage && typeof msg.usage === 'object'
          ? (msg.usage as Record<string, unknown>)
          : entry.usage && typeof entry.usage === 'object'
            ? (entry.usage as Record<string, unknown>)
            : null;
      if (!usage) continue;
      const input = readNonNegativeInt(usage.input ?? usage.input_tokens);
      const cacheWrite = readNonNegativeInt(usage.cacheWrite ?? usage.cache_creation_input_tokens);
      const output = readNonNegativeInt(usage.output ?? usage.output_tokens);
      total += input + cacheWrite + output;
    } catch {
      // Tolerate partial trailing JSONL lines during active Pi writes.
    }
  }
  return total;
}

/**
 * Parses an OpenCode session/message JSON payload (or newline-delimited JSON records) and sums
 * non-cached tokens (`input + output + reasoning + cache.write`), strictly excluding `cache.read`.
 */
export function parseOpenCodeTranscriptNonCachedTokens(fileContent: string): number {
  let total = 0;
  const sumRecord = (record: Record<string, unknown>): void => {
    const tokensObj =
      record.tokens && typeof record.tokens === 'object'
        ? (record.tokens as Record<string, unknown>)
        : record.usage && typeof record.usage === 'object'
          ? (record.usage as Record<string, unknown>)
          : null;
    if (tokensObj) {
      const cacheObj =
        tokensObj.cache && typeof tokensObj.cache === 'object'
          ? (tokensObj.cache as Record<string, unknown>)
          : null;
      const input = readNonNegativeInt(tokensObj.input ?? tokensObj.input_tokens);
      const output = readNonNegativeInt(tokensObj.output ?? tokensObj.output_tokens);
      const reasoning = readNonNegativeInt(tokensObj.reasoning ?? tokensObj.reasoning_tokens);
      const cacheWrite = readNonNegativeInt(cacheObj?.write ?? tokensObj.cache_creation_input_tokens);
      total += input + output + reasoning + cacheWrite;
    }
    const messages = Array.isArray(record.messages) ? record.messages : null;
    if (messages) {
      for (const item of messages) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          sumRecord(item as Record<string, unknown>);
        }
      }
    }
  };

  const trimmed = fileContent.trim();
  if (!trimmed) return 0;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          sumRecord(item as Record<string, unknown>);
        }
      }
      return total;
    }
    if (parsed && typeof parsed === 'object') {
      sumRecord(parsed as Record<string, unknown>);
      return total;
    }
  } catch {
    // Fall back to line-delimited JSON.
  }

  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        sumRecord(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed lines.
    }
  }
  return total;
}

/**
 * Parses a Gemini CLI `session-*.json` chat transcript and sums non-cached tokens
 * (`Math.max(0, input - cached) + output + thoughts`), strictly excluding cached input tokens.
 */
export function parseGeminiTranscriptNonCachedTokens(fileContent: string): number {
  const trimmed = fileContent.trim();
  if (!trimmed) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return 0;
  }
  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
  if (!root) return 0;

  const messages = Array.isArray(root.messages) ? root.messages : [];
  let total = 0;
  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) continue;
    const msg = rawMsg as Record<string, unknown>;
    const tokensObj =
      msg.tokens && typeof msg.tokens === 'object'
        ? (msg.tokens as Record<string, unknown>)
        : msg.usageMetadata && typeof msg.usageMetadata === 'object'
          ? (msg.usageMetadata as Record<string, unknown>)
          : null;
    if (!tokensObj) continue;
    const input = readNonNegativeInt(tokensObj.input ?? tokensObj.promptTokenCount ?? tokensObj.input_tokens);
    const cached = readNonNegativeInt(tokensObj.cached ?? tokensObj.cachedContentTokenCount ?? tokensObj.cache_read_input_tokens);
    const output = readNonNegativeInt(tokensObj.output ?? tokensObj.candidatesTokenCount ?? tokensObj.output_tokens);
    const thoughts = readNonNegativeInt(tokensObj.thoughts ?? tokensObj.thoughtsTokenCount);
    total += Math.max(0, input - cached) + output + thoughts;
  }
  return total;
}

/**
 * Creates a cached multi-CLI real non-cached token collector covering AGY, Claude Code, and Codex.
 * Uses `(mtimeMs, size)` per-file caching so repeated high-frequency `GET /api/agents` polling stays O(1).
 */
export function createAgentTokenCollector(dependencies: AgentTokenCollectorDependencies = {}) {
  const getHomeDirectory = dependencies.getHomeDirectory ?? (() => os.homedir());
  const statFile = dependencies.statFile ?? ((filePath: string) => fsp.stat(filePath));
  const readDirectory =
    dependencies.readDirectory ?? ((dirPath: string) => fsp.readdir(dirPath, { withFileTypes: true }));
  const readTextFile =
    dependencies.readTextFile ?? ((filePath: string) => fsp.readFile(filePath, 'utf8'));
  const readTextFileTail = dependencies.readTextFileTail ?? defaultReadTextFileTail;

  const sessionPathCache = new Map<string, string>();
  const fileTokenCache = new Map<string, CachedFileTokens>();

  const setBoundedCache = <K, V>(map: Map<K, V>, key: K, value: V): void => {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) {
        map.delete(oldest);
      }
    }
  };

  const tryStat = async (filePath: string): Promise<Pick<Stats, 'mtimeMs' | 'size'> | null> => {
    try {
      return await statFile(filePath);
    } catch {
      return null;
    }
  };

  const isNewerFileStats = (
    candidate: Pick<Stats, 'mtimeMs' | 'size'>,
    current: Pick<Stats, 'mtimeMs' | 'size'>,
  ): boolean => (
    candidate.mtimeMs > current.mtimeMs
    || (candidate.mtimeMs === current.mtimeMs && candidate.size > current.size)
  );

  const findNewestMatchingFileAcrossRoots = async (
    roots: readonly string[],
    predicate: (entryName: string, entryPath: string) => boolean | Promise<boolean>,
    maxDepth: number,
  ): Promise<{ filePath: string; stats: Pick<Stats, 'mtimeMs' | 'size'> } | null> => {
    let best: { filePath: string; stats: Pick<Stats, 'mtimeMs' | 'size'> } | null = null;
    const visit = async (dirPath: string, depth: number): Promise<void> => {
      if (depth > maxDepth) return;
      let entries: Dirent[];
      try {
        entries = await readDirectory(dirPath);
      } catch {
        return;
      }
      for (const entry of entries) {
        const entryPath = path.join(dirPath, entry.name);
        if (entry.isFile() && (await predicate(entry.name, entryPath))) {
          const stats = await tryStat(entryPath);
          if (stats && (!best || isNewerFileStats(stats, best.stats))) {
            best = { filePath: entryPath, stats };
          }
        }
      }
      if (depth >= maxDepth) return;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        await visit(path.join(dirPath, entry.name), depth + 1);
      }
    };
    for (const root of roots) {
      await visit(root, 0);
    }
    return best;
  };

  const findMatchingFileRecursive = async (
    dirPath: string,
    predicate: (entryName: string, entryPath: string) => boolean | Promise<boolean>,
    maxDepth: number,
    depth = 0,
  ): Promise<string | null> => {
    if (depth > maxDepth) return null;
    let entries: Dirent[];
    try {
      entries = await readDirectory(dirPath);
    } catch {
      return null;
    }
    for (const entry of entries) {
      const entryPath = path.join(dirPath, entry.name);
      if (entry.isFile() && (await predicate(entry.name, entryPath))) {
        return entryPath;
      }
    }
    if (depth >= maxDepth) return null;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const nested = await findMatchingFileRecursive(
        path.join(dirPath, entry.name),
        predicate,
        maxDepth,
        depth + 1,
      );
      if (nested) return nested;
    }
    return null;
  };

  const readJsonFileHead = async (filePath: string, maxBytes = 4096): Promise<string | null> => {
    if (dependencies.readTextFile) {
      try {
        return (await readTextFile(filePath)).slice(0, maxBytes);
      } catch {
        return null;
      }
    }
    let handle: fsp.FileHandle | null = null;
    try {
      handle = await fsp.open(filePath, 'r');
      const buf = Buffer.allocUnsafe(maxBytes);
      const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  };

  const extractGeminiHeaderSessionId = (head: string | null): string | null => {
    if (!head) return null;
    const match = /"sessionId"\s*:\s*"([^"]+)"/.exec(head);
    return match?.[1]?.trim() || null;
  };

  const tryStatWithWal = async (filePath: string): Promise<Pick<Stats, 'mtimeMs' | 'size'> | null> => {
    const mainStats = await tryStat(filePath);
    if (!mainStats) return null;
    if (!filePath.endsWith('.db')) return mainStats;
    const walStats = await tryStat(`${filePath}-wal`);
    if (!walStats) return mainStats;
    return {
      mtimeMs: Math.max(mainStats.mtimeMs, walStats.mtimeMs),
      size: mainStats.size + walStats.size,
    };
  };

  const resolveSessionLogFile = async (
    provider: SupportedTokenCollectorProvider,
    sessionId: string,
  ): Promise<{ filePath: string; stats: Pick<Stats, 'mtimeMs' | 'size'> } | null> => {
    const homeDir = getHomeDirectory();
    const pathOptions = { homeDir, env: dependencies.env ?? process.env };

    if (provider === 'agy') {
      const filePath = path.join(
        resolveAgyDataDir(pathOptions),
        'brain',
        sessionId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      const stats = await tryStat(filePath);
      return stats ? { filePath, stats } : null;
    }

    const cacheKey = `${provider}:${sessionId}`;
    const cachedPath = sessionPathCache.get(cacheKey);
    const claudeDirs = provider === 'claude' ? listAllClaudeConfigDirs(pathOptions) : null;
    const codexDirs = provider === 'codex' ? listAllCodexHomeDirs(pathOptions) : null;
    const hasMultipleIsolatedDirs =
      (claudeDirs !== null && claudeDirs.length > 1)
      || (codexDirs !== null && codexDirs.length > 1);

    if (cachedPath && !hasMultipleIsolatedDirs) {
      const stats = await tryStatWithWal(cachedPath);
      if (stats) {
        return { filePath: cachedPath, stats };
      }
      sessionPathCache.delete(cacheKey);
      fileTokenCache.delete(cachedPath);
      fileTokenCache.delete(`${cachedPath}#${sessionId}`);
    }

    let foundPath: string | null = null;
    if (provider === 'claude') {
      const expectedFilename = `${sessionId}.jsonl`;
      const newest = await findNewestMatchingFileAcrossRoots(
        (claudeDirs ?? listAllClaudeConfigDirs(pathOptions)).map((configDir) => path.join(configDir, 'projects')),
        (name) => name === expectedFilename,
        MAX_CLAUDE_SEARCH_DEPTH,
      );
      if (newest) {
        sessionPathCache.set(cacheKey, newest.filePath);
        return newest;
      }
      if (cachedPath) {
        sessionPathCache.delete(cacheKey);
        fileTokenCache.delete(cachedPath);
        fileTokenCache.delete(`${cachedPath}#${sessionId}`);
      }
      return null;
    } else if (provider === 'codex') {
      const newest = await findNewestMatchingFileAcrossRoots(
        (codexDirs ?? listAllCodexHomeDirs(pathOptions)).map((codexDir) => path.join(codexDir, 'sessions')),
        (name) => name.includes(sessionId) && name.endsWith('.jsonl'),
        MAX_CODEX_SEARCH_DEPTH,
      );
      if (newest) {
        sessionPathCache.set(cacheKey, newest.filePath);
        return newest;
      }
      if (cachedPath) {
        sessionPathCache.delete(cacheKey);
        fileTokenCache.delete(cachedPath);
        fileTokenCache.delete(`${cachedPath}#${sessionId}`);
      }
      return null;
    } else if (provider === 'pi') {
      const piDir = pathOptions.env?.PI_CODING_AGENT_DIR?.trim()
        ? path.resolve(pathOptions.env.PI_CODING_AGENT_DIR.trim())
        : path.join(homeDir, '.pi', 'agent');
      const piSessionsDir = path.join(piDir, 'sessions');
      const expectedFilename = `${sessionId}.jsonl`;
      foundPath = await findMatchingFileRecursive(
        piSessionsDir,
        (name) => name === expectedFilename || (name.includes(sessionId) && name.endsWith('.jsonl')),
        MAX_PI_SEARCH_DEPTH,
      );
    } else if (provider === 'opencode') {
      const dataDirs = resolveOpenCodeDataDirs(homeDir, pathOptions.env);
      // 1. Modern OpenCode SQLite (`~/.local/share/opencode/opencode.db`)
      for (const dataDir of dataDirs) {
        const dbPath = path.join(dataDir, 'opencode.db');
        const dbStats = await tryStat(dbPath);
        if (!dbStats) continue;
        const dbProbe = readOpenCodeDbSessionTokensSync(dbPath, sessionId);
        if (dbProbe?.found) {
          foundPath = dbPath;
          break;
        }
      }
      // 2. Legacy OpenCode JSON storage (`~/.local/share/opencode/storage/`)
      if (!foundPath) {
        for (const dataDir of dataDirs) {
          const storageDir = path.join(dataDir, 'storage');
          const messageDir = path.join(storageDir, 'message', sessionId);
          const dirStats = await tryStat(messageDir);
          if (dirStats) {
            foundPath = messageDir;
            break;
          }
          const matched = await findMatchingFileRecursive(
            storageDir,
            (name) => name.includes(sessionId) && name.endsWith('.json'),
            MAX_OPENCODE_SEARCH_DEPTH,
          );
          if (matched) {
            foundPath = matched;
            break;
          }
        }
      }
    } else {
      const geminiTmpDirs = resolveGeminiTmpDirs(homeDir, pathOptions.env);
      const shortPrefix = sessionId.length >= 8 ? sessionId.slice(0, 8) : '';
      for (const tmpDir of geminiTmpDirs) {
        // 1. Exact full sessionId in filename
        const exactMatch = await findMatchingFileRecursive(
          tmpDir,
          (name) => name.includes(sessionId) && name.endsWith('.json'),
          MAX_GEMINI_SEARCH_DEPTH,
        );
        if (exactMatch) {
          foundPath = exactMatch;
          break;
        }
        // 2. Real Gemini CLI naming: `session-<timestamp>-<8-char-short-id>.json`, verified via JSON header
        if (shortPrefix) {
          const shortMatch = await findMatchingFileRecursive(
            tmpDir,
            async (name, fullPath) => {
              if (!name.endsWith('.json') || !name.includes(shortPrefix)) return false;
              const headerId = extractGeminiHeaderSessionId(await readJsonFileHead(fullPath));
              return headerId === null || headerId === sessionId;
            },
            MAX_GEMINI_SEARCH_DEPTH,
          );
          if (shortMatch) {
            foundPath = shortMatch;
            break;
          }
        }
        // 3. Fallback: inspect JSON header `"sessionId"` across `chats/*.json` (aligned with handoff-extractor)
        const contentMatch = await findMatchingFileRecursive(
          tmpDir,
          async (name, fullPath) => {
            if (!name.endsWith('.json') || !fullPath.includes(`${path.sep}chats${path.sep}`)) {
              return false;
            }
            const headerId = extractGeminiHeaderSessionId(await readJsonFileHead(fullPath));
            return headerId === sessionId;
          },
          MAX_GEMINI_SEARCH_DEPTH,
        );
        if (contentMatch) {
          foundPath = contentMatch;
          break;
        }
      }
    }

    if (!foundPath) return null;
    const stats = await tryStatWithWal(foundPath);
    if (!stats) return null;
    setBoundedCache(sessionPathCache, cacheKey, foundPath);
    return { filePath: foundPath, stats };
  };

  const resolveTranscriptPath = async (
    input: CollectSessionNonCachedTokensInput,
  ): Promise<string | null> => {
    const provider = normalizeProvider(input.provider);
    const sessionId = normalizeSafeSessionId(input.sessionId);
    if (!provider || !sessionId) return null;
    const located = await resolveSessionLogFile(provider, sessionId);
    return located?.filePath ?? null;
  };

  const collectSessionNonCachedTokens = async (
    input: CollectSessionNonCachedTokensInput,
  ): Promise<number | null> => {
    const provider = normalizeProvider(input.provider);
    const sessionId = normalizeSafeSessionId(input.sessionId);
    if (!provider || !sessionId) {
      return null;
    }

    const located = await resolveSessionLogFile(provider, sessionId);
    if (!located) {
      return null;
    }

    const { filePath, stats } = located;
    const tokenCacheKey = provider === 'opencode' && filePath.endsWith('.db')
      ? `${filePath}#${sessionId}`
      : filePath;
    const cached = fileTokenCache.get(tokenCacheKey);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return cached.tokens;
    }

    let tokens: number;
    try {
      if (provider === 'agy') {
        const content = await readTextFile(filePath);
        tokens = parseAgyTranscriptNonCachedTokens(content);
      } else if (provider === 'claude') {
        const content = await readTextFile(filePath);
        tokens = parseClaudeTranscriptNonCachedTokens(content);
      } else if (provider === 'codex') {
        const tail = await readTextFileTail(filePath, CODEX_TAIL_BYTES);
        let parsed = parseCodexTranscriptNonCachedTokens(tail.content);
        if (parsed === null && !tail.isComplete) {
          const full = await readTextFile(filePath);
          parsed = parseCodexTranscriptNonCachedTokens(full);
        }
        tokens = parsed ?? 0;
      } else if (provider === 'pi') {
        const content = await readTextFile(filePath);
        tokens = parsePiTranscriptNonCachedTokens(content);
      } else if (provider === 'gemini') {
        const content = await readTextFile(filePath);
        tokens = parseGeminiTranscriptNonCachedTokens(content);
      } else if (filePath.endsWith('.db')) {
        // Modern OpenCode SQLite (`opencode.db`)
        const dbResult = readOpenCodeDbSessionTokensSync(filePath, sessionId);
        if (!dbResult || !dbResult.found) {
          return null;
        }
        tokens = dbResult.tokens;
      } else {
        // Legacy OpenCode: either a per-session directory of message JSON files or a single session JSON file.
        let dirEntries: Dirent[] | null = null;
        try {
          dirEntries = await readDirectory(filePath);
        } catch {
          dirEntries = null;
        }
        if (dirEntries) {
          let sum = 0;
          for (const entry of dirEntries) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            try {
              const content = await readTextFile(path.join(filePath, entry.name));
              sum += parseOpenCodeTranscriptNonCachedTokens(content);
            } catch {
              // Ignore unreadable individual message files.
            }
          }
          tokens = sum;
        } else {
          const content = await readTextFile(filePath);
          tokens = parseOpenCodeTranscriptNonCachedTokens(content);
        }
      }
    } catch {
      return null;
    }

    setBoundedCache(fileTokenCache, tokenCacheKey, {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      tokens,
    });
    return tokens;
  };

  const clearCache = (): void => {
    sessionPathCache.clear();
    fileTokenCache.clear();
  };

  return {
    collectSessionNonCachedTokens,
    resolveTranscriptPath,
    clearCache,
  };
}

export const defaultAgentTokenCollector = createAgentTokenCollector();

/** Collects real non-cached tokens for any of the 6 Coding Agent providers (cached by file mtime + size). */
export function collectSessionNonCachedTokens(
  input: CollectSessionNonCachedTokensInput,
): Promise<number | null> {
  return defaultAgentTokenCollector.collectSessionNonCachedTokens(input);
}

/** Resolves the local transcript path for any of the 6 Coding Agent providers. */
export function resolveProviderTranscriptPath(
  input: CollectSessionNonCachedTokensInput,
): Promise<string | null> {
  return defaultAgentTokenCollector.resolveTranscriptPath(input);
}

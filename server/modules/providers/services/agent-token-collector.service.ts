import type { Dirent, Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  resolveAgyDataDir,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
} from '@/shared/cli-paths.js';

export type SupportedTokenCollectorProvider = 'agy' | 'claude' | 'codex';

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

function normalizeProvider(raw: string | null | undefined): SupportedTokenCollectorProvider | null {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === 'agy' || clean === 'antigravity') return 'agy';
  if (clean === 'claude' || clean === 'claude-code') return 'claude';
  if (clean === 'codex') return 'codex';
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

  const findMatchingFileRecursive = async (
    dirPath: string,
    predicate: (entryName: string) => boolean,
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
      if (entry.isFile() && predicate(entry.name)) {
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
    if (cachedPath) {
      const stats = await tryStat(cachedPath);
      if (stats) {
        return { filePath: cachedPath, stats };
      }
      sessionPathCache.delete(cacheKey);
      fileTokenCache.delete(cachedPath);
    }

    let foundPath: string | null = null;
    if (provider === 'claude') {
      const claudeProjectsDir = path.join(resolveClaudeConfigDir(pathOptions), 'projects');
      const expectedFilename = `${sessionId}.jsonl`;
      foundPath = await findMatchingFileRecursive(
        claudeProjectsDir,
        (name) => name === expectedFilename,
        MAX_CLAUDE_SEARCH_DEPTH,
      );
    } else {
      const codexSessionsDir = path.join(resolveCodexHomeDir(pathOptions), 'sessions');
      foundPath = await findMatchingFileRecursive(
        codexSessionsDir,
        (name) => name.includes(sessionId) && name.endsWith('.jsonl'),
        MAX_CODEX_SEARCH_DEPTH,
      );
    }

    if (!foundPath) return null;
    const stats = await tryStat(foundPath);
    if (!stats) return null;
    setBoundedCache(sessionPathCache, cacheKey, foundPath);
    return { filePath: foundPath, stats };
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
    const cached = fileTokenCache.get(filePath);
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
      } else {
        const tail = await readTextFileTail(filePath, CODEX_TAIL_BYTES);
        let parsed = parseCodexTranscriptNonCachedTokens(tail.content);
        if (parsed === null && !tail.isComplete) {
          const full = await readTextFile(filePath);
          parsed = parseCodexTranscriptNonCachedTokens(full);
        }
        tokens = parsed ?? 0;
      }
    } catch {
      return null;
    }

    setBoundedCache(fileTokenCache, filePath, {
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
    clearCache,
  };
}

export const defaultAgentTokenCollector = createAgentTokenCollector();

/** Collects real non-cached tokens for an AGY / Claude Code / Codex session (cached by file mtime + size). */
export function collectSessionNonCachedTokens(
  input: CollectSessionNonCachedTokensInput,
): Promise<number | null> {
  return defaultAgentTokenCollector.collectSessionNonCachedTokens(input);
}

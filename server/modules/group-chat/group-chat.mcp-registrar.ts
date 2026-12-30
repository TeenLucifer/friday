import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isLegacyMcpRegistrationEnabled } from '@shared/friday-cli-contract.js';
import {
  FRIDAY_ACTOR_TOKEN_ENV,
  getOrCreateLocalDispatchToken,
} from '@/modules/auth/index.js';
import { isCommandInPath } from '@/shared/cli-paths.js';
import { writeFileAtomicallySync as writeFileAtomically } from '@/shared/fs-utils.js';

/** Default MCP server identifier for FRIDAY group chat across local coding-agent CLIs. */
export const GROUP_MCP_SERVER_NAME = 'friday-group';

/** Default MCP server identifier for FRIDAY task ledger across local coding-agent CLIs. */
export const TASKS_MCP_SERVER_NAME = 'friday-tasks';

/** Default MCP server identifier for FRIDAY persistent agents across local coding-agent CLIs. */
export const AGENTS_MCP_SERVER_NAME = 'friday-agents';

/** Exact built-in FRIDAY MCP keys eligible for legacy host cleanup (never touches any other user MCP). */
export const LEGACY_WORKBENCH_MCP_SERVER_NAMES: readonly string[] = [
  GROUP_MCP_SERVER_NAME,
  TASKS_MCP_SERVER_NAME,
  AGENTS_MCP_SERVER_NAME,
];

const LEGACY_WORKBENCH_MCP_NAME_SET = new Set<string>(LEGACY_WORKBENCH_MCP_SERVER_NAMES);
const MAX_MCP_CONFIG_FILE_BYTES = 16 * 1024 * 1024;

/**
 * Private POSIX permissions for local CLI MCP configs containing dispatch tokens.
 * Prevents Ubuntu `umask 0002` from creating group-writable files (`0664`) or dirs (`0775`)
 * that would expose tokens and fail quota vault `private-files.ts` permission checks.
 */
const PRIVATE_MCP_WRITE_OPTIONS = { mode: 0o600, dirMode: 0o700 } as const;

export type McpClientTarget = 'agy' | 'codex' | 'claude' | 'gemini';

export type McpClientRegistrationOutcome = {
  client: McpClientTarget;
  serverName?: string;
  configPath: string;
  status: 'updated' | 'unchanged' | 'skipped' | 'error';
  reason?: string;
};

export type LegacyMcpCleanupOutcome = {
  client: McpClientTarget;
  configPath: string;
  status: 'updated' | 'unchanged' | 'skipped' | 'error';
  removed: string[];
  reason?: string;
};

export type UnregisterLegacyMcpOptions = {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional subset of clients to clean (defaults to all 4: claude, codex, agy, gemini). */
  clients?: readonly McpClientTarget[];
  /** Optional explicit primary config path overrides. */
  claudeConfigPath?: string;
  codexConfigPath?: string;
  agyConfigPath?: string;
  geminiConfigPath?: string;
  /** Additional Claude `.claude.json` paths (e.g. managed isolated account directories). */
  extraClaudeConfigPaths?: readonly string[];
  /** Additional Codex `config.toml` paths (e.g. managed isolated account directories). */
  extraCodexConfigPaths?: readonly string[];
  /** Additional AGY `mcp_config.json` paths. */
  extraAgyConfigPaths?: readonly string[];
  /** Additional Gemini CLI `settings.json` paths. */
  extraGeminiConfigPaths?: readonly string[];
  /** Optional subset of legacy FRIDAY MCP server names (strictly restricted to the 3 built-in keys). */
  serverNames?: readonly string[];
};

export type RegisterLocalMcpOptions = {
  serverPort?: number;
  serverName?: string;
  endpointPath?: string;
  dispatchToken?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional explicit config path overrides (e.g. for custom installs or isolated tests). */
  agyConfigPath?: string;
  codexConfigPath?: string;
  claudeConfigPath?: string;
  geminiConfigPath?: string;
  /** Optional platform override for PATH lookup (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeTomlBasicString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatTomlTableKeySegment(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : `"${escapeTomlBasicString(key)}"`;
}

function deepEqualJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJsonValue(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqualJsonValue(a[key], b[key]));
  }
  return false;
}

/**
 * Merges a single MCP server entry into a JSON config file (`mcpServers[serverName]`),
 * preserving all other keys and existing MCP servers untouched. Returns `unchanged`
 * without touching disk when the target entry already matches.
 */
export function upsertJsonMcpConfigFile(options: {
  configPath: string;
  serverName: string;
  serverEntry: Record<string, unknown>;
}): { status: 'updated' | 'unchanged' } {
  const { configPath, serverName, serverEntry } = options;
  let root: Record<string, unknown> = {};

  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    if (raw.trim().length > 0) {
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        throw new Error(`Expected JSON object at ${configPath}`);
      }
      root = parsed;
    }
  }

  const existingServers = isPlainObject(root.mcpServers) ? root.mcpServers : {};
  const currentEntry = existingServers[serverName];
  if (deepEqualJsonValue(currentEntry, serverEntry)) {
    return { status: 'unchanged' };
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    mcpServers: {
      ...existingServers,
      [serverName]: serverEntry,
    },
  };
  writeFileAtomically(configPath, `${JSON.stringify(nextRoot, null, 2)}\n`, PRIVATE_MCP_WRITE_OPTIONS);
  return { status: 'updated' };
}

function parseTomlHeaderPath(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return null;
  const closeIdx = trimmed.indexOf(']');
  if (closeIdx <= 1) return null;
  const trailing = trimmed.slice(closeIdx + 1).trim();
  if (trailing.length > 0 && !trailing.startsWith('#')) return null;

  const inner = trimmed.slice(1, closeIdx).trim();
  const segments: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i])) i += 1;
    if (i >= inner.length) break;
    if (inner[i] === '"' || inner[i] === '\'') {
      const quote = inner[i];
      i += 1;
      let token = '';
      while (i < inner.length && inner[i] !== quote) {
        if (quote === '"' && inner[i] === '\\' && i + 1 < inner.length) {
          i += 1;
        }
        token += inner[i];
        i += 1;
      }
      if (i >= inner.length) return null;
      i += 1; // closing quote
      segments.push(token);
    } else {
      let token = '';
      while (i < inner.length && inner[i] !== '.' && !/\s/.test(inner[i])) {
        token += inner[i];
        i += 1;
      }
      if (!token) return null;
      segments.push(token);
    }
    while (i < inner.length && /\s/.test(inner[i])) i += 1;
    if (i < inner.length) {
      if (inner[i] !== '.') return null;
      i += 1;
    }
  }
  return segments.length > 0 ? segments : null;
}

function isTargetCodexMcpHeader(segments: string[], serverName: string): boolean {
  return segments.length >= 2 && segments[0] === 'mcp_servers' && segments[1] === serverName;
}

function isTomlArrayTableHeader(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[[')) return false;
  const closeIdx = trimmed.indexOf(']]', 2);
  if (closeIdx <= 2) return false;
  const trailing = trimmed.slice(closeIdx + 2).trim();
  return trailing.length === 0 || trailing.startsWith('#');
}

function advanceTomlMultilineStringState(
  line: string,
  currentDelim: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let delim = currentDelim;
  let i = 0;
  while (i < line.length) {
    if (delim === null) {
      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith('"""', i)) {
        delim = '"""';
        i += 3;
        continue;
      }
      if (line.startsWith("'''", i)) {
        delim = "'''";
        i += 3;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < line.length) {
          if (line[i] === '\\') {
            i += 2;
            continue;
          }
          if (line[i] === '"') {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "'") {
        i += 1;
        while (i < line.length && line[i] !== "'") {
          i += 1;
        }
        if (i < line.length) i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (delim === '"""') {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        delim = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    if (line.startsWith("'''", i)) {
      delim = null;
      i += 3;
      continue;
    }
    i += 1;
  }
  return delim;
}

function isAnyTomlTableHeader(line: string): boolean {
  return parseTomlHeaderPath(line) !== null || isTomlArrayTableHeader(line);
}

/**
 * Surgically removes ONLY the specified exact `mcpServers[name]` keys from an existing JSON
 * MCP config file, preserving all other MCP servers and top-level keys untouched.
 *
 * - Never creates missing files (`status: 'skipped'`).
 * - Never modifies symlinks, non-regular files, or malformed/corrupt JSON (`status: 'skipped'`).
 * - Never rewrites the file when none of the target keys are present (`status: 'unchanged'`).
 * - Atomically writes back with `0o600` permissions when entries are removed (`status: 'updated'`).
 */
export function removeJsonMcpServerEntries(options: {
  configPath: string;
  serverNames?: readonly string[];
}): { status: 'updated' | 'unchanged' | 'skipped'; removed: string[]; reason?: string } {
  const { configPath } = options;
  const targetNames = Array.from(
    new Set((options.serverNames ?? LEGACY_WORKBENCH_MCP_SERVER_NAMES).map((n) => n.trim()).filter(Boolean)),
  );
  if (targetNames.length === 0) {
    return { status: 'unchanged', removed: [] };
  }

  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(configPath, { throwIfNoEntry: false });
  } catch (error) {
    return {
      status: 'skipped',
      removed: [],
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat) {
    return { status: 'skipped', removed: [], reason: 'Config file not found' };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: 'skipped', removed: [], reason: 'Refusing to modify symlink or non-regular file' };
  }
  if (stat.size > MAX_MCP_CONFIG_FILE_BYTES) {
    return { status: 'skipped', removed: [], reason: 'Config file exceeds maximum safe size' };
  }
  if (stat.size === 0) {
    return { status: 'unchanged', removed: [] };
  }

  const raw = fs.readFileSync(configPath, 'utf8');
  if (raw.trim().length === 0) {
    return { status: 'unchanged', removed: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return { status: 'skipped', removed: [], reason: 'Malformed JSON config; skipped without overwriting' };
  }
  if (!isPlainObject(parsed)) {
    return { status: 'skipped', removed: [], reason: 'Expected JSON object root; skipped without overwriting' };
  }
  if (!isPlainObject(parsed.mcpServers)) {
    return { status: 'unchanged', removed: [] };
  }

  const existingServers = parsed.mcpServers;
  const removed = targetNames.filter((name) => Object.prototype.hasOwnProperty.call(existingServers, name));
  if (removed.length === 0) {
    return { status: 'unchanged', removed: [] };
  }

  const removedSet = new Set(removed);
  const nextServers: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existingServers)) {
    if (!removedSet.has(key)) {
      nextServers[key] = value;
    }
  }

  const nextRoot: Record<string, unknown> = {
    ...parsed,
    mcpServers: nextServers,
  };
  writeFileAtomically(configPath, `${JSON.stringify(nextRoot, null, 2)}\n`, PRIVATE_MCP_WRITE_OPTIONS);
  return { status: 'updated', removed };
}

/**
 * Surgically removes `[mcp_servers.<name>]` and all nested subtables `[mcp_servers.<name>.*]`
 * for the specified exact server names from a Codex `config.toml` string while preserving all
 * unrelated sections, `[[array_of_tables]]`, comments (including header comments above following
 * sections), and line endings.
 */
export function removeCodexMcpServersToml(
  rawToml: string,
  serverNames: readonly string[] = LEGACY_WORKBENCH_MCP_SERVER_NAMES,
): { content: string; changed: boolean; removed: string[] } {
  const targetNames = Array.from(new Set(serverNames.map((n) => n.trim()).filter(Boolean)));
  if (!rawToml.trim() || targetNames.length === 0) {
    return { content: rawToml, changed: false, removed: [] };
  }

  const eol = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const normalized = rawToml.replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = (hadTrailingNewline ? normalized.slice(0, -1) : normalized).split('\n');

  const removeRanges: Array<{ start: number; end: number }> = [];
  const removedNamesSet = new Set<string>();
  let multilineDelim: '"""' | "'''" | null = null;
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (multilineDelim !== null) {
      multilineDelim = advanceTomlMultilineStringState(line, multilineDelim);
      idx += 1;
      continue;
    }

    const segments = parseTomlHeaderPath(line);
    const matchedServer = segments
      ? targetNames.find((name) => isTargetCodexMcpHeader(segments, name))
      : undefined;

    if (!matchedServer) {
      multilineDelim = advanceTomlMultilineStringState(line, multilineDelim);
      idx += 1;
      continue;
    }

    removedNamesSet.add(matchedServer);

    let sectionEnd = idx + 1;
    let bodyDelim: '"""' | "'''" | null = null;
    while (sectionEnd < lines.length) {
      const scanLine = lines[sectionEnd]!;
      if (bodyDelim === null && isAnyTomlTableHeader(scanLine)) {
        break;
      }
      bodyDelim = advanceTomlMultilineStringState(scanLine, bodyDelim);
      sectionEnd += 1;
    }

    // Preserve comment blocks separated from the removed section's body by a blank line
    // (whether they describe the next table header or sit as trailing user notes at EOF).
    let deleteEnd = sectionEnd;
    let cursor = sectionEnd - 1;
    while (cursor > idx) {
      let probe = cursor;
      while (probe > idx && lines[probe]!.trim() === '') {
        probe -= 1;
      }
      if (probe <= idx || !lines[probe]!.trim().startsWith('#')) {
        break;
      }
      let commentStart = probe;
      while (commentStart > idx + 1 && lines[commentStart - 1]!.trim().startsWith('#')) {
        commentStart -= 1;
      }
      if (commentStart > idx + 1 && lines[commentStart - 1]!.trim() === '') {
        deleteEnd = commentStart;
        cursor = commentStart - 1;
      } else {
        break;
      }
    }

    removeRanges.push({ start: idx, end: deleteEnd });
    idx = sectionEnd;
  }

  if (removeRanges.length === 0) {
    return { content: rawToml, changed: false, removed: [] };
  }

  const keptLines: string[] = [];
  let rangeCursor = 0;
  let lineIdx = 0;
  let justSkippedRange = false;

  while (lineIdx < lines.length) {
    const currentRange = removeRanges[rangeCursor];
    if (currentRange && lineIdx === currentRange.start) {
      lineIdx = currentRange.end;
      rangeCursor += 1;
      justSkippedRange = true;
      continue;
    }

    const line = lines[lineIdx]!;
    if (justSkippedRange) {
      // Avoid leaving duplicate blank lines at the splice boundary or leading blanks if top block was removed.
      if (line.trim() === '' && (keptLines.length === 0 || keptLines[keptLines.length - 1]!.trim() === '')) {
        lineIdx += 1;
        continue;
      }
      justSkippedRange = false;
    }

    keptLines.push(line);
    lineIdx += 1;
  }

  while (keptLines.length > 0 && keptLines[keptLines.length - 1]!.trim() === '') {
    keptLines.pop();
  }

  const removed = targetNames.filter((name) => removedNamesSet.has(name));
  const rebuilt = keptLines.length === 0 ? '' : `${keptLines.join(eol)}${hadTrailingNewline ? eol : ''}`;
  return {
    content: rebuilt,
    changed: rebuilt !== rawToml,
    removed,
  };
}

/**
 * Surgically updates or inserts `[mcp_servers.<serverName>]` in a Codex `config.toml`
 * string while preserving all comments, formatting, line endings, and unrelated sections.
 */
export function upsertCodexMcpServerToml(
  rawToml: string,
  options: {
    serverName: string;
    url: string;
    dispatchToken: string;
  },
): { content: string; changed: boolean } {
  const eol = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const keySegment = formatTomlTableKeySegment(options.serverName);
  const blockLines = [
    `[mcp_servers.${keySegment}]`,
    `url = "${escapeTomlBasicString(options.url)}"`,
    `http_headers = { "X-Dispatch-Token" = "${escapeTomlBasicString(options.dispatchToken)}" }`,
    `env_http_headers = { "X-Friday-Actor-Token" = "${FRIDAY_ACTOR_TOKEN_ENV}" }`,
  ];

  if (!rawToml.trim()) {
    const content = `${blockLines.join(eol)}${eol}`;
    return { content, changed: content !== rawToml };
  }

  const normalized = rawToml.replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = (hadTrailingNewline ? normalized.slice(0, -1) : normalized).split('\n');

  // Scan all top-level/nested table sections and identify every section belonging to `mcp_servers.<serverName>`.
  const targetRanges: Array<{ start: number; end: number }> = [];
  let lastMcpSectionEnd = -1;
  let idx = 0;

  while (idx < lines.length) {
    const segments = parseTomlHeaderPath(lines[idx]);
    if (!segments) {
      idx += 1;
      continue;
    }

    let end = idx + 1;
    while (end < lines.length && parseTomlHeaderPath(lines[end]) === null) {
      end += 1;
    }

    if (segments[0] === 'mcp_servers') {
      lastMcpSectionEnd = end;
    }
    if (isTargetCodexMcpHeader(segments, options.serverName)) {
      targetRanges.push({ start: idx, end });
    }
    idx = end;
  }

  let nextLines: string[];

  if (targetRanges.length > 0) {
    // Replace the first matching section in place and strip any duplicate/nested subtables of the same server.
    const first = targetRanges[0];
    // Preserve trailing blank lines that visually separated this section from the next section.
    let trailingBlankCount = 0;
    while (
      first.end - trailingBlankCount > first.start + 1
      && lines[first.end - trailingBlankCount - 1].trim() === ''
    ) {
      trailingBlankCount += 1;
    }
    const replacement = [...blockLines, ...Array(trailingBlankCount).fill('')];

    nextLines = [];
    for (let i = 0; i < lines.length; ) {
      const matchedRange = targetRanges.find((range) => range.start === i);
      if (matchedRange) {
        if (matchedRange === first) {
          nextLines.push(...replacement);
        }
        i = matchedRange.end;
      } else {
        nextLines.push(lines[i]);
        i += 1;
      }
    }
  } else if (lastMcpSectionEnd >= 0) {
    // Insert right after the existing `[mcp_servers.*]` region for tidy grouping.
    const before = lines.slice(0, lastMcpSectionEnd);
    const after = lines.slice(lastMcpSectionEnd);
    const needsLeadingBlank = before.length > 0 && before[before.length - 1].trim() !== '';
    const needsTrailingBlank = after.length > 0 && after[0].trim() !== '';
    nextLines = [
      ...before,
      ...(needsLeadingBlank ? [''] : []),
      ...blockLines,
      ...(needsTrailingBlank ? [''] : []),
      ...after,
    ];
  } else {
    const needsLeadingBlank = lines.length > 0 && lines[lines.length - 1].trim() !== '';
    nextLines = [...lines, ...(needsLeadingBlank ? [''] : []), ...blockLines];
  }

  const rebuilt = `${nextLines.join(eol)}${eol}`;
  return {
    content: rebuilt,
    changed: rebuilt !== rawToml,
  };
}

/**
 * Resolves the executable path to `mcp-stdio-bridge` (.js in compiled dist-server,
 * or .ts in dev mode on Node 22.6+) so AGY stdio servers forward `FRIDAY_ACTOR_TOKEN`
 * from each AGY PTY's process environment to `127.0.0.1:<port>/mcp/*`.
 */
export function resolveMcpStdioBridgeScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const jsPath = path.join(currentDir, 'mcp-stdio-bridge.js');
  if (fs.existsSync(jsPath)) return jsPath;
  const tsPath = path.join(currentDir, 'mcp-stdio-bridge.ts');
  if (fs.existsSync(tsPath)) return tsPath;
  return jsPath;
}

function registerAgyMcp(options: {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  explicitConfigPath?: string;
  serverName: string;
  url: string;
  dispatchToken: string;
}): McpClientRegistrationOutcome {
  const explicitPath = options.explicitConfigPath?.trim();
  const geminiConfigDir = path.join(options.homeDir, '.gemini', 'config');
  const agyCliDir = path.join(options.homeDir, '.gemini', 'antigravity-cli');
  const agyAppDir = path.join(options.homeDir, '.gemini', 'antigravity');
  const configPath = explicitPath || path.join(geminiConfigDir, 'mcp_config.json');

  const detected =
    Boolean(explicitPath)
    || fs.existsSync(geminiConfigDir)
    || fs.existsSync(agyCliDir)
    || fs.existsSync(agyAppDir)
    || isCommandInPath(['agy', 'antigravity-cli'], options.env, options.platform);
  if (!detected) {
    return { client: 'agy', configPath, status: 'skipped', reason: 'AGY CLI and config directory not found' };
  }

  // Phase 0 confirmed AGY 1.5.29 passes PTY `FRIDAY_ACTOR_TOKEN` to stdio MCP children (not HTTP header env interpolation).
  const bridgeScriptPath = resolveMcpStdioBridgeScriptPath();
  const result = upsertJsonMcpConfigFile({
    configPath,
    serverName: options.serverName,
    serverEntry: {
      command: process.execPath,
      args: [bridgeScriptPath, options.url],
      env: {
        FRIDAY_DISPATCH_TOKEN: options.dispatchToken,
      },
    },
  });
  return { client: 'agy', serverName: options.serverName, configPath, status: result.status };
}

function registerCodexMcp(options: {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  explicitConfigPath?: string;
  serverName: string;
  url: string;
  dispatchToken: string;
}): McpClientRegistrationOutcome {
  const explicitPath = options.explicitConfigPath?.trim();
  const codexHome = options.env.CODEX_HOME?.trim() || path.join(options.homeDir, '.codex');
  const configPath = explicitPath || path.join(codexHome, 'config.toml');

  const detected =
    Boolean(explicitPath)
    || fs.existsSync(codexHome)
    || isCommandInPath(['codex'], options.env, options.platform);
  if (!detected) {
    return { client: 'codex', configPath, status: 'skipped', reason: 'Codex CLI and config directory not found' };
  }

  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const merged = upsertCodexMcpServerToml(existing, {
    serverName: options.serverName,
    url: options.url,
    dispatchToken: options.dispatchToken,
  });
  if (!merged.changed) {
    return { client: 'codex', configPath, status: 'unchanged' };
  }

  writeFileAtomically(configPath, merged.content, PRIVATE_MCP_WRITE_OPTIONS);
  return { client: 'codex', serverName: options.serverName, configPath, status: 'updated' };
}

function registerClaudeMcp(options: {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  explicitConfigPath?: string;
  serverName: string;
  url: string;
  dispatchToken: string;
}): McpClientRegistrationOutcome {
  const explicitPath = options.explicitConfigPath?.trim();
  const configPath = explicitPath || path.join(options.homeDir, '.claude.json');
  const claudeDir = path.join(options.homeDir, '.claude');

  const detected =
    Boolean(explicitPath)
    || fs.existsSync(configPath)
    || fs.existsSync(claudeDir)
    || isCommandInPath(['claude'], options.env, options.platform);
  if (!detected) {
    return { client: 'claude', configPath, status: 'skipped', reason: 'Claude CLI and config not found' };
  }

  const result = upsertJsonMcpConfigFile({
    configPath,
    serverName: options.serverName,
    serverEntry: {
      type: 'http',
      url: options.url,
      headers: {
        'X-Dispatch-Token': options.dispatchToken,
      },
    },
  });
  return { client: 'claude', serverName: options.serverName, configPath, status: result.status };
}

/**
 * Idempotently registers a single FRIDAY MCP server into Gemini CLI's `~/.gemini/settings.json`
 * via `mcp-stdio-bridge` (NEVER writing any personal `FRIDAY_ACTOR_TOKEN` to disk).
 * Also ensures `contextFileName` includes `AGENTS.md` and `GEMINI.md` when not explicitly configured.
 */
export function registerGeminiMcp(options: {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  explicitConfigPath?: string;
  serverName: string;
  url: string;
  dispatchToken: string;
}): McpClientRegistrationOutcome {
  const explicitPath = options.explicitConfigPath?.trim();
  const explicitHome = options.env.GEMINI_CLI_HOME?.trim()
    ? path.resolve(options.env.GEMINI_CLI_HOME.trim())
    : '';
  const geminiSettingsPath =
    explicitPath
    || (explicitHome ? path.join(explicitHome, 'settings.json') : path.join(options.homeDir, '.gemini', 'settings.json'));
  const geminiOAuthPath = explicitHome
    ? path.join(explicitHome, 'oauth_creds.json')
    : path.join(options.homeDir, '.gemini', 'oauth_creds.json');

  const detected =
    Boolean(explicitPath)
    || fs.existsSync(geminiSettingsPath)
    || fs.existsSync(geminiOAuthPath)
    || isCommandInPath(['gemini'], options.env, options.platform);
  if (!detected) {
    return { client: 'gemini', configPath: geminiSettingsPath, status: 'skipped', reason: 'Gemini CLI and config not found' };
  }

  let root: Record<string, unknown> = {};
  if (fs.existsSync(geminiSettingsPath)) {
    const raw = fs.readFileSync(geminiSettingsPath, 'utf8');
    if (raw.trim().length > 0) {
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        throw new Error(`Expected JSON object at ${geminiSettingsPath}`);
      }
      root = parsed;
    }
  }

  const bridgeScriptPath = resolveMcpStdioBridgeScriptPath();
  const serverEntry: Record<string, unknown> = {
    command: process.execPath,
    args: [bridgeScriptPath, options.url],
    env: {
      FRIDAY_DISPATCH_TOKEN: options.dispatchToken,
    },
  };

  const existingServers = isPlainObject(root.mcpServers) ? root.mcpServers : {};
  const existingEntry = existingServers[options.serverName];
  const hasContextFileName =
    typeof root.contextFileName === 'string'
    || (Array.isArray(root.contextFileName) && root.contextFileName.length > 0);
  const desiredContextFileName = hasContextFileName ? root.contextFileName : ['AGENTS.md', 'GEMINI.md'];

  if (
    deepEqualJsonValue(existingEntry, serverEntry)
    && deepEqualJsonValue(root.contextFileName, desiredContextFileName)
  ) {
    return { client: 'gemini', serverName: options.serverName, configPath: geminiSettingsPath, status: 'unchanged' };
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    contextFileName: desiredContextFileName,
    mcpServers: {
      ...existingServers,
      [options.serverName]: serverEntry,
    },
  };
  writeFileAtomically(geminiSettingsPath, `${JSON.stringify(nextRoot, null, 2)}\n`, PRIVATE_MCP_WRITE_OPTIONS);
  return { client: 'gemini', serverName: options.serverName, configPath: geminiSettingsPath, status: 'updated' };
}

/**
 * Idempotently registers all 3 FRIDAY Workbench MCP stdio bridges into Gemini CLI's `~/.gemini/settings.json`.
 * Never writes any personal `FRIDAY_ACTOR_TOKEN` to disk (actor identity is injected per-PTY via env).
 */
export function registerGeminiWorkbenchMcps(
  options: Omit<RegisterLocalMcpOptions, 'serverName' | 'endpointPath'> = {},
): McpClientRegistrationOutcome[] {
  const port = options.serverPort ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const dispatchToken = options.dispatchToken ?? getOrCreateLocalDispatchToken();
  const servers: Array<{ serverName: string; endpointPath: string }> = [
    { serverName: GROUP_MCP_SERVER_NAME, endpointPath: '/mcp/group' },
    { serverName: TASKS_MCP_SERVER_NAME, endpointPath: '/mcp/tasks' },
    { serverName: AGENTS_MCP_SERVER_NAME, endpointPath: '/mcp/agents' },
  ];
  return servers.map((server) =>
    registerGeminiMcp({
      homeDir,
      env,
      platform,
      explicitConfigPath: options.geminiConfigPath,
      serverName: server.serverName,
      url: `http://127.0.0.1:${port}${server.endpointPath}`,
      dispatchToken,
    }),
  );
}

/**
 * Idempotently registers the local FRIDAY group-chat Streamable HTTP MCP endpoint
 * (`http://127.0.0.1:<port>/mcp/group`) across installed local AI CLIs (AGY, Codex, Claude).
 *
 * Failures for any single CLI are isolated and logged as warnings (never logging token values)
 * so server startup is never blocked. Consumed by `server/modules/group-chat/index.ts` and tests.
 */
export function registerGroupChatMcpForLocalClients(
  options: RegisterLocalMcpOptions = {},
): McpClientRegistrationOutcome[] {
  const port = options.serverPort ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const serverName = options.serverName?.trim() || GROUP_MCP_SERVER_NAME;
  const endpointPath = options.endpointPath?.trim() || '/mcp/group';
  const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const url = `http://127.0.0.1:${port}${normalizedPath}`;
  const dispatchToken = options.dispatchToken ?? getOrCreateLocalDispatchToken();

  const tasks: Array<{ client: McpClientTarget; run: () => McpClientRegistrationOutcome }> = [
    {
      client: 'agy',
      run: () =>
        registerAgyMcp({
          homeDir,
          env,
          platform,
          explicitConfigPath: options.agyConfigPath,
          serverName,
          url,
          dispatchToken,
        }),
    },
    {
      client: 'codex',
      run: () =>
        registerCodexMcp({
          homeDir,
          env,
          platform,
          explicitConfigPath: options.codexConfigPath,
          serverName,
          url,
          dispatchToken,
        }),
    },
    {
      client: 'claude',
      run: () =>
        registerClaudeMcp({
          homeDir,
          env,
          platform,
          explicitConfigPath: options.claudeConfigPath,
          serverName,
          url,
          dispatchToken,
        }),
    },
  ];

  const outcomes: McpClientRegistrationOutcome[] = [];
  for (const task of tasks) {
    try {
      const outcome = task.run();
      outcomes.push({ ...outcome, serverName });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[WARN] Workbench MCP (${serverName}) auto-register skipped for ${task.client}: ${reason}`);
      outcomes.push({
        client: task.client,
        serverName,
        configPath: '',
        status: 'error',
        reason,
      });
    }
  }

  // Gemini CLI: register automatically when installed / configured or explicitly targeted,
  // without polluting AGY/Codex/Claude-only outcome lists when Gemini CLI is absent.
  try {
    const geminiOutcome = registerGeminiMcp({
      homeDir,
      env,
      platform,
      explicitConfigPath: options.geminiConfigPath,
      serverName,
      url,
      dispatchToken,
    });
    if (geminiOutcome.status !== 'skipped' || Boolean(options.geminiConfigPath)) {
      outcomes.push({ ...geminiOutcome, serverName });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[WARN] Workbench MCP (${serverName}) auto-register skipped for gemini: ${reason}`);
    outcomes.push({
      client: 'gemini',
      serverName,
      configPath: '',
      status: 'error',
      reason,
    });
  }

  return outcomes;
}

/**
 * Idempotently registers ALL built-in FRIDAY Workbench Streamable HTTP MCP endpoints
 * (`friday-group` -> `/mcp/group`, `friday-tasks` -> `/mcp/tasks`, and `friday-agents` -> `/mcp/agents`)
 * across installed local AI CLIs (AGY, Codex, Claude) on both macOS and Windows.
 */
export function registerWorkbenchMcpsForLocalClients(
  options: Omit<RegisterLocalMcpOptions, 'serverName' | 'endpointPath'> = {},
): McpClientRegistrationOutcome[] {
  const servers: Array<{ serverName: string; endpointPath: string }> = [
    { serverName: GROUP_MCP_SERVER_NAME, endpointPath: '/mcp/group' },
    { serverName: TASKS_MCP_SERVER_NAME, endpointPath: '/mcp/tasks' },
    { serverName: AGENTS_MCP_SERVER_NAME, endpointPath: '/mcp/agents' },
  ];

  const outcomes: McpClientRegistrationOutcome[] = [];
  for (const server of servers) {
    outcomes.push(
      ...registerGroupChatMcpForLocalClients({
        ...options,
        serverName: server.serverName,
        endpointPath: server.endpointPath,
      }),
    );
  }
  return outcomes;
}

function dedupeResolvedPaths(candidates: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function removeCodexMcpConfigFile(options: {
  configPath: string;
  serverNames: readonly string[];
}): { status: 'updated' | 'unchanged' | 'skipped'; removed: string[]; reason?: string } {
  const { configPath, serverNames } = options;
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(configPath, { throwIfNoEntry: false });
  } catch (error) {
    return {
      status: 'skipped',
      removed: [],
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat) {
    return { status: 'skipped', removed: [], reason: 'Config file not found' };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: 'skipped', removed: [], reason: 'Refusing to modify symlink or non-regular file' };
  }
  if (stat.size > MAX_MCP_CONFIG_FILE_BYTES) {
    return { status: 'skipped', removed: [], reason: 'Config file exceeds maximum safe size' };
  }
  if (stat.size === 0) {
    return { status: 'unchanged', removed: [] };
  }

  const raw = fs.readFileSync(configPath, 'utf8');
  const result = removeCodexMcpServersToml(raw, serverNames);
  if (!result.changed) {
    return { status: 'unchanged', removed: [] };
  }

  writeFileAtomically(configPath, result.content, PRIVATE_MCP_WRITE_OPTIONS);
  return { status: 'updated', removed: result.removed };
}

/**
 * Surgically removes residual legacy FRIDAY Workbench MCP entries (`friday-group`,
 * `friday-tasks`, `friday-agents`) from existing local CLI and managed-account config files
 * while leaving all other user MCP configs, settings, and comments untouched.
 *
 * - Never runs when `FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1`.
 * - Never creates missing files (`status: 'skipped'`) or rewrites files with no match (`status: 'unchanged'`).
 * - Never overwrites malformed JSON (`status: 'skipped'`).
 */
export function unregisterLegacyWorkbenchMcpsForLocalClients(
  options: UnregisterLegacyMcpOptions = {},
): LegacyMcpCleanupOutcome[] {
  const env = options.env ?? process.env;
  if (isLegacyMcpRegistrationEnabled(env)) {
    return [];
  }

  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const requestedNames = options.serverNames ?? LEGACY_WORKBENCH_MCP_SERVER_NAMES;
  const targetNames = Array.from(
    new Set(requestedNames.map((name) => name.trim()).filter((name) => LEGACY_WORKBENCH_MCP_NAME_SET.has(name))),
  );
  if (targetNames.length === 0) {
    return [];
  }

  const clientSet = new Set<McpClientTarget>(
    options.clients && options.clients.length > 0
      ? options.clients
      : ['claude', 'codex', 'agy', 'gemini'],
  );

  const targets: Array<{ client: McpClientTarget; configPath: string; format: 'json' | 'toml' }> = [];

  if (clientSet.has('claude')) {
    const primaryClaudePaths = options.claudeConfigPath?.trim()
      ? [options.claudeConfigPath]
      : [
          path.join(homeDir, '.claude.json'),
          env.CLAUDE_CONFIG_DIR?.trim()
            ? path.join(path.resolve(env.CLAUDE_CONFIG_DIR.trim()), '.claude.json')
            : null,
        ];
    for (const configPath of dedupeResolvedPaths([
      ...primaryClaudePaths,
      ...(options.extraClaudeConfigPaths ?? []),
    ])) {
      targets.push({ client: 'claude', configPath, format: 'json' });
    }
  }

  if (clientSet.has('codex')) {
    const primaryCodexPath = options.codexConfigPath?.trim()
      ? options.codexConfigPath
      : path.join(
          env.CODEX_HOME?.trim() ? path.resolve(env.CODEX_HOME.trim()) : path.join(homeDir, '.codex'),
          'config.toml',
        );
    for (const configPath of dedupeResolvedPaths([
      primaryCodexPath,
      ...(options.extraCodexConfigPaths ?? []),
    ])) {
      targets.push({ client: 'codex', configPath, format: 'toml' });
    }
  }

  if (clientSet.has('agy')) {
    const primaryAgyPaths = options.agyConfigPath?.trim()
      ? [options.agyConfigPath]
      : [
          path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'mcp_config.json'),
          path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
        ];
    for (const configPath of dedupeResolvedPaths([
      ...primaryAgyPaths,
      ...(options.extraAgyConfigPaths ?? []),
    ])) {
      targets.push({ client: 'agy', configPath, format: 'json' });
    }
  }

  if (clientSet.has('gemini')) {
    const primaryGeminiPath = options.geminiConfigPath?.trim()
      ? options.geminiConfigPath
      : path.join(
          env.GEMINI_CLI_HOME?.trim()
            ? path.resolve(env.GEMINI_CLI_HOME.trim())
            : path.join(homeDir, '.gemini'),
          'settings.json',
        );
    for (const configPath of dedupeResolvedPaths([
      primaryGeminiPath,
      ...(options.extraGeminiConfigPaths ?? []),
    ])) {
      targets.push({ client: 'gemini', configPath, format: 'json' });
    }
  }

  const outcomes: LegacyMcpCleanupOutcome[] = [];
  for (const target of targets) {
    try {
      const result = target.format === 'toml'
        ? removeCodexMcpConfigFile({ configPath: target.configPath, serverNames: targetNames })
        : removeJsonMcpServerEntries({ configPath: target.configPath, serverNames: targetNames });
      outcomes.push({
        client: target.client,
        configPath: target.configPath,
        status: result.status,
        removed: result.removed,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(
        `[WARN] Legacy workbench MCP cleanup failed for ${target.client} (${target.configPath}): ${reason}`,
      );
      outcomes.push({
        client: target.client,
        configPath: target.configPath,
        status: 'error',
        removed: [],
        reason,
      });
    }
  }

  return outcomes;
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import TOML from '@iarna/toml';

import { listManagedAccountDirs } from '@/shared/cli-paths.js';

const MAX_CODEX_CONFIG_BYTES = 16 * 1024 * 1024;
const CODEX_CONFIG_FILE_MODE = 0o600;
const CODEX_PROJECTS_HEADER_REGEX =
  /^\s*\[\s*projects\s*\.\s*(?:'([^']*)'|"((?:\\.|[^"\\])*)"|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?$/;
const TOML_ANY_TABLE_HEADER_REGEX = /^\s*\[/;
const TRUST_LEVEL_ASSIGNMENT_REGEX = /^(\s*)trust_level\s*=/;

export type CodexConfigPathOptions = {
  /** Override `~/.codex/config.toml` file path directly (useful in tests). */
  configPath?: string;
  /** Override Codex home directory (`CODEX_HOME` / `~/.codex`). */
  codexHome?: string;
  /** Override home directory (defaults to `env.HOME` / `env.USERPROFILE` / `os.homedir()`). */
  homeDir?: string;
  /** Override environment variables map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
};

export type EnsureCodexProjectTrustedOptions = CodexConfigPathOptions & {
  /** Override platform detection (useful in tests). */
  platform?: NodeJS.Platform;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isWindowsStylePath(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(candidate) || /^\\\\/.test(candidate);
}

function resolveEffectiveHomeDir(options: CodexConfigPathOptions = {}): string {
  if (options.homeDir?.trim()) {
    return path.resolve(options.homeDir.trim());
  }
  const env = options.env ?? process.env;
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.resolve(os.homedir());
}

/**
 * Resolves Codex CLI's config file (`$CODEX_HOME/config.toml` when `CODEX_HOME` is set,
 * otherwise `~/.codex/config.toml`).
 */
export function resolveCodexConfigPath(options: CodexConfigPathOptions = {}): string {
  if (options.configPath?.trim()) {
    return path.resolve(options.configPath.trim());
  }
  const env = options.env ?? process.env;
  const codexHomeOverride = options.codexHome?.trim() || env.CODEX_HOME?.trim();
  if (codexHomeOverride) {
    return path.join(path.resolve(codexHomeOverride), 'config.toml');
  }
  return path.join(resolveEffectiveHomeDir(options), '.codex', 'config.toml');
}

/**
 * Normalizes a workspace directory path into the exact key format Codex CLI writes into
 * `config.toml`:
 * - Windows: lowercase drive letter + backslashes (`d:\workbench\agents\agent-e70247`)
 * - POSIX: resolved POSIX path (`/Users/alice/workbench/agents/agent-1`)
 */
export function normalizeCodexProjectKey(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = cwd.trim();
  if (isWindowsStylePath(trimmed, platform)) {
    const resolved = path.win32.resolve(trimmed);
    return resolved.replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`);
  }
  if (trimmed.startsWith('/')) {
    return path.posix.resolve(trimmed);
  }
  return path.resolve(trimmed);
}

/**
 * Formats the `[projects.<key>]` TOML table header matching real Codex CLI conventions:
 * - Windows: `[projects.'d:\...']` (literal string; falls back to basic double-quoted string only if path contains `'`)
 * - POSIX: `[projects."/..."]` (TOML basic string)
 */
export function formatCodexProjectTableHeader(
  projectKey: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (
    isWindowsStylePath(projectKey, platform)
    && !projectKey.includes("'")
    && !/[\0\r\n\t]/.test(projectKey)
  ) {
    return `[projects.'${projectKey}']`;
  }
  return `[projects.${JSON.stringify(projectKey)}]`;
}

function canonicalComparableProjectKey(key: string, isWindows: boolean): string {
  if (isWindows) {
    return normalizeCodexProjectKey(key, 'win32').toLowerCase();
  }
  return normalizeCodexProjectKey(key, 'linux');
}

function projectKeysMatch(a: string, b: string, isWindows: boolean): boolean {
  if (a === b) return true;
  if (isWindows || isWindowsStylePath(a, 'linux') || isWindowsStylePath(b, 'linux')) {
    return canonicalComparableProjectKey(a, true) === canonicalComparableProjectKey(b, true);
  }
  return canonicalComparableProjectKey(a, false) === canonicalComparableProjectKey(b, false);
}

function parseProjectHeaderLine(line: string): string | null {
  const match = CODEX_PROJECTS_HEADER_REGEX.exec(line);
  if (!match) return null;
  if (match[1] !== undefined) {
    return match[1];
  }
  if (match[2] !== undefined) {
    try {
      return JSON.parse(`"${match[2]}"`) as string;
    } catch {
      return null;
    }
  }
  if (match[3] !== undefined) {
    return match[3];
  }
  return null;
}

/**
 * Advances TOML multiline string delimiter state (`"""` / `'''`) across a single line
 * so bracketed text inside multiline strings is never misidentified as a table header.
 */
function advanceMultilineStringState(
  line: string,
  currentDelim: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let delim = currentDelim;
  let i = 0;
  while (i < line.length) {
    if (delim === null) {
      const ch = line[i];
      if (ch === '#') {
        break;
      }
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

function findMatchingProjectSection(
  lines: readonly string[],
  canonicalKey: string,
  isWindows: boolean,
): { headerIndex: number; endIndex: number; existingKey: string } | null {
  let multilineDelim: '"""' | "'''" | null = null;
  let matchedHeaderIndex = -1;
  let matchedKey: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (multilineDelim === null && TOML_ANY_TABLE_HEADER_REGEX.test(line)) {
      if (matchedHeaderIndex >= 0) {
        return {
          headerIndex: matchedHeaderIndex,
          endIndex: i,
          existingKey: matchedKey!,
        };
      }
      const headerKey = parseProjectHeaderLine(line);
      if (headerKey !== null && projectKeysMatch(headerKey, canonicalKey, isWindows)) {
        matchedHeaderIndex = i;
        matchedKey = headerKey;
      }
    }
    multilineDelim = advanceMultilineStringState(line, multilineDelim);
  }

  if (matchedHeaderIndex >= 0) {
    return {
      headerIndex: matchedHeaderIndex,
      endIndex: lines.length,
      existingKey: matchedKey!,
    };
  }
  return null;
}

function findMatchingParsedProjectEntry(
  parsed: Record<string, unknown>,
  canonicalKey: string,
  isWindows: boolean,
): { key: string; entry: Record<string, unknown> } | null {
  if (!isPlainRecord(parsed.projects)) return null;
  for (const [key, value] of Object.entries(parsed.projects)) {
    if (projectKeysMatch(key, canonicalKey, isWindows) && isPlainRecord(value)) {
      return { key, entry: value };
    }
  }
  return null;
}

function cloneWithoutTargetProjectTrust(
  parsed: Record<string, unknown>,
  canonicalKey: string,
  isWindows: boolean,
): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...parsed };
  if (!isPlainRecord(parsed.projects)) {
    return clone;
  }
  const nextProjects: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.projects)) {
    if (projectKeysMatch(key, canonicalKey, isWindows) && isPlainRecord(value)) {
      const { trust_level: _ignored, ...rest } = value;
      if (Object.keys(rest).length > 0) {
        nextProjects[canonicalComparableProjectKey(key, isWindows)] = rest;
      }
    } else {
      nextProjects[key] = value;
    }
  }
  if (Object.keys(nextProjects).length > 0) {
    clone.projects = nextProjects;
  } else {
    delete clone.projects;
  }
  return clone;
}

/**
 * Atomically ensures `[projects.<workspace>]` has `trust_level = "trusted"` in
 * `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) while preserving all existing
 * comments, MCP servers, `model_providers`, and unrelated settings.
 *
 * Returns `true` when the workspace is already trusted or successfully persisted, and `false`
 * on non-fatal I/O or TOML parse errors (never throws or clobbers corrupt user config).
 */
export function ensureCodexProjectTrusted(
  cwd: string,
  options: EnsureCodexProjectTrustedOptions = {},
): boolean {
  const ok = ensureSingleCodexProjectTrusted(cwd, options);
  const env = options.env ?? process.env;
  const hasExplicitOverride = Boolean(
    options.configPath?.trim()
    || options.codexHome?.trim()
    || env.CODEX_HOME?.trim(),
  );
  if (!hasExplicitOverride) {
    const hasExplicitContext = Boolean(options.homeDir?.trim() || options.env);
    if (hasExplicitContext || process.env.NODE_ENV !== 'test') {
      const managedDirs = listManagedAccountDirs('codex', {
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.env ? { env: options.env } : {}),
      });
      for (const dir of managedDirs) {
        ensureSingleCodexProjectTrusted(cwd, {
          ...options,
          codexHome: dir,
        });
      }
    }
  }
  return ok;
}

function ensureSingleCodexProjectTrusted(
  cwd: string,
  options: EnsureCodexProjectTrustedOptions = {},
): boolean {
  if (typeof cwd !== 'string' || !cwd.trim() || /[\0\r\n]/.test(cwd)) {
    return false;
  }

  const hasExplicitTarget = Boolean(
    options.configPath?.trim()
    || options.codexHome?.trim()
    || options.homeDir?.trim()
    || options.env,
  );
  if (!hasExplicitTarget && process.env.NODE_ENV === 'test' && !process.env.CODEX_HOME?.trim()) {
    // Protect the developer's real `~/.codex/config.toml` during automated tests when
    // no isolated config path, homeDir, env, or CODEX_HOME override is supplied.
    return false;
  }

  const platform = options.platform ?? process.platform;
  const canonicalKey = normalizeCodexProjectKey(cwd, platform);
  const isWindows = isWindowsStylePath(canonicalKey, platform);
  const configPath = resolveCodexConfigPath(options);

  let rawText = '';
  let hasBom = false;
  let parsedExisting: Record<string, unknown> = {};

  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile()) {
      console.warn(`[WARN] Codex config is not a regular file, skipping trust pre-write: ${configPath}`);
      return false;
    }
    if (stat.size > MAX_CODEX_CONFIG_BYTES) {
      console.warn(`[WARN] Codex config exceeds size limit, skipping trust pre-write: ${configPath}`);
      return false;
    }
    if (stat.size > 0) {
      rawText = fs.readFileSync(configPath, 'utf8');
      if (rawText.startsWith('\uFEFF')) {
        hasBom = true;
        rawText = rawText.slice(1);
      }
      const parsed: unknown = TOML.parse(rawText);
      if (!isPlainRecord(parsed)) {
        console.warn(`[WARN] Codex config root is not a TOML table, skipping trust pre-write: ${configPath}`);
        return false;
      }
      parsedExisting = parsed;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[WARN] Failed to read/parse Codex config (${configPath}), skipping trust pre-write: ${message}`);
      return false;
    }
  }

  const existingParsedEntry = findMatchingParsedProjectEntry(parsedExisting, canonicalKey, isWindows);
  if (existingParsedEntry?.entry.trust_level === 'trusted') {
    return true;
  }

  const nl = rawText.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = rawText.endsWith('\n');
  const lines = rawText.length > 0 ? rawText.split(/\r?\n/) : [];
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const matchingSection = findMatchingProjectSection(lines, canonicalKey, isWindows);
  let nextBody: string;

  if (matchingSection) {
    const nextLines = [...lines];
    let replaced = false;
    let multilineDelim: '"""' | "'''" | null = null;
    for (let i = matchingSection.headerIndex + 1; i < matchingSection.endIndex; i += 1) {
      const line = nextLines[i]!;
      if (multilineDelim === null) {
        const assignMatch = TRUST_LEVEL_ASSIGNMENT_REGEX.exec(line);
        if (assignMatch) {
          nextLines[i] = `${assignMatch[1]}trust_level = "trusted"`;
          replaced = true;
          break;
        }
      }
      multilineDelim = advanceMultilineStringState(line, multilineDelim);
    }
    if (!replaced) {
      nextLines.splice(matchingSection.headerIndex + 1, 0, 'trust_level = "trusted"');
    }
    nextBody = `${nextLines.join(nl)}${nl}`;
  } else {
    const header = formatCodexProjectTableHeader(canonicalKey, platform);
    const block = `${header}${nl}trust_level = "trusted"${nl}`;
    if (rawText.trim().length === 0) {
      nextBody = block;
    } else if (rawText.endsWith(`${nl}${nl}`)) {
      nextBody = `${rawText}${block}`;
    } else if (rawText.endsWith(nl)) {
      nextBody = `${rawText}${nl}${block}`;
    } else {
      nextBody = `${rawText}${nl}${nl}${block}`;
    }
  }

  // Strictly validate patched TOML before writing so we can never corrupt comments or unrelated sections.
  let parsedNext: Record<string, unknown>;
  try {
    const parsed: unknown = TOML.parse(nextBody);
    if (!isPlainRecord(parsed)) {
      console.warn(`[WARN] Patched Codex config root is invalid, aborting trust pre-write: ${configPath}`);
      return false;
    }
    parsedNext = parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[WARN] Patched Codex config failed TOML verification (${configPath}): ${message}`);
    return false;
  }

  const verifiedEntry = findMatchingParsedProjectEntry(parsedNext, canonicalKey, isWindows);
  if (verifiedEntry?.entry.trust_level !== 'trusted') {
    console.warn(`[WARN] Patched Codex config missing verified trust_level entry (${configPath})`);
    return false;
  }
  const baselineBefore = cloneWithoutTargetProjectTrust(parsedExisting, canonicalKey, isWindows);
  const baselineAfter = cloneWithoutTargetProjectTrust(parsedNext, canonicalKey, isWindows);
  if (!isDeepStrictEqual(baselineBefore, baselineAfter)) {
    console.warn(`[WARN] Patched Codex config altered unrelated keys, aborting trust pre-write: ${configPath}`);
    return false;
  }

  const finalOutput = `${hasBom ? '\uFEFF' : ''}${nextBody}`;
  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  const tempPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempPath, finalOutput, {
      encoding: 'utf8',
      mode: CODEX_CONFIG_FILE_MODE,
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(tempPath, CODEX_CONFIG_FILE_MODE);
    }
    fs.renameSync(tempPath, configPath);
    return true;
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore temp cleanup errors.
    }
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[WARN] Failed to atomically write Codex config (${configPath}): ${message}`);
    return false;
  }
}

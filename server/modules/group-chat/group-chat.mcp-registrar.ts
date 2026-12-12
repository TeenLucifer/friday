import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensurePerAgentClaudeMcpConfigFile as ensurePerAgentClaudeMcpConfigFileCore,
  FRIDAY_ACTOR_TOKEN_ENV,
  getOrCreateLocalDispatchToken,
} from '@/modules/auth/index.js';
import { isCommandInPath } from '@/shared/cli-paths.js';

/** Default MCP server identifier for FRIDAY group chat across local coding-agent CLIs. */
export const GROUP_MCP_SERVER_NAME = 'friday-group';

/** Default MCP server identifier for FRIDAY task ledger across local coding-agent CLIs. */
export const TASKS_MCP_SERVER_NAME = 'friday-tasks';

/** Default MCP server identifier for FRIDAY persistent agents across local coding-agent CLIs. */
export const AGENTS_MCP_SERVER_NAME = 'friday-agents';

export type McpClientTarget = 'agy' | 'codex' | 'claude' | 'gemini';

export type McpClientRegistrationOutcome = {
  client: McpClientTarget;
  serverName?: string;
  configPath: string;
  status: 'updated' | 'unchanged' | 'skipped' | 'error';
  reason?: string;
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

function writeFileAtomically(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failures.
    }
    fs.writeFileSync(filePath, content, 'utf8');
  }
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
  writeFileAtomically(configPath, `${JSON.stringify(nextRoot, null, 2)}\n`);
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

/**
 * Writes a per-agent Claude Code `--mcp-config` file (`0600`) injecting `X-Friday-Actor-Token`
 * alongside `X-Dispatch-Token` for all 3 FRIDAY MCP endpoints (`friday-group`, `friday-tasks`, `friday-agents`).
 */
export function ensurePerAgentClaudeMcpConfigFile(options: {
  agentId: string;
  actorToken: string;
  serverPort?: number;
  dispatchToken?: string;
  dataDir?: string;
}): string {
  return ensurePerAgentClaudeMcpConfigFileCore({
    agentId: options.agentId,
    actorToken: options.actorToken,
    dispatchToken: options.dispatchToken ?? getOrCreateLocalDispatchToken(),
    serverPort: options.serverPort,
    dataDir: options.dataDir,
  });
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

  writeFileAtomically(configPath, merged.content);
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
  writeFileAtomically(geminiSettingsPath, `${JSON.stringify(nextRoot, null, 2)}\n`);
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

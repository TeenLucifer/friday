import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import TOML from '@iarna/toml';

import type { QuotaPoolProviderId } from '@shared/quota-contract.js';
import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { encodeClaudeProjectDirName } from '@/modules/providers/index.js';
import { ensurePrivateDir, fileSlot } from '@/modules/quota/accounts/private-files.js';
import {
  readProfile,
  renderProfile,
  type NativeProfile,
} from '@/modules/quota/accounts/profiles.js';
import {
  notifyManagedAccountDirCreated,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
  resolveManagedAccountDir,
  type ManagedAccountProviderId,
} from '@/shared/cli-paths.js';

const CODEX_MANAGED_STRIP_ROOT_KEYS = new Set([
  'model',
  'model_provider',
  'openai_base_url',
  'model_reasoning_effort',
  'cli_auth_credentials_store',
  'profile',
  'chatgpt_base_url',
]);

const CLAUDE_CREDENTIAL_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]);

const CLAUDE_SAFE_GLOBAL_KEYS = [
  'projects',
  'mcpServers',
  'installations',
  'theme',
  'hasCompletedOnboarding',
  'numStartups',
  'tipsHistory',
  'autoUpdates',
  'preferredNotifChannel',
] as const;

const WORKBENCH_MCP_SERVERS: ReadonlyArray<{ serverName: string; endpointPath: string }> = [
  { serverName: 'friday-group', endpointPath: '/mcp/group' },
  { serverName: 'friday-tasks', endpointPath: '/mcp/tasks' },
  { serverName: 'friday-agents', endpointPath: '/mcp/agents' },
];

function escapeTomlBasicString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatCodexMcpHeaderKey(serverName: string): string {
  return /^[A-Za-z0-9_-]+$/.test(serverName)
    ? serverName
    : `"${escapeTomlBasicString(serverName)}"`;
}

function upsertManagedCodexMcpServerToml(
  rawToml: string,
  options: { serverName: string; url: string; dispatchToken: string },
): string {
  const eol = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const keySegment = formatCodexMcpHeaderKey(options.serverName);
  const blockLines = [
    `[mcp_servers.${keySegment}]`,
    `url = "${escapeTomlBasicString(options.url)}"`,
    `http_headers = { "X-Dispatch-Token" = "${escapeTomlBasicString(options.dispatchToken)}" }`,
    `env_http_headers = { "X-Friday-Actor-Token" = "${FRIDAY_ACTOR_TOKEN_ENV}" }`,
  ];
  const normalized = rawToml.replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
  const headerPrefix = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\.(?:${options.serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|"${options.serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}")(?:\\s*\\.|\\s*\\])`,
  );

  const out: string[] = [];
  let replaced = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (headerPrefix.test(line)) {
      let end = i + 1;
      while (end < lines.length && !/^\s*\[/.test(lines[end]!)) {
        end += 1;
      }
      if (!replaced) {
        out.push(...blockLines, '');
        replaced = true;
      }
      i = end;
      continue;
    }
    out.push(line);
    i += 1;
  }

  if (!replaced) {
    if (out.length > 0 && out[out.length - 1]!.trim() !== '') {
      out.push('');
    }
    out.push(...blockLines);
  }
  return `${out.join(eol).replace(/(?:\r?\n)+$/, '')}${eol}`;
}

export { onManagedAccountDirCreated } from '@/shared/cli-paths.js';

export function isDirectoryIsolatedProvider(
  provider: QuotaPoolProviderId,
): provider is ManagedAccountProviderId {
  return provider === 'claude' || provider === 'codex';
}

export function resolveManagedAccountDirPath(
  dataDir: string,
  provider: ManagedAccountProviderId,
  accountId: string,
): string {
  return resolveManagedAccountDir(provider, accountId, { dataDir });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeReadUtf8File(filePath: string, maxBytes = 8 * 1024 * 1024): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readExistingLocalDispatchToken(dataDir: string, env: NodeJS.ProcessEnv): string | null {
  const configured = env.FRIDAY_DISPATCH_TOKEN_PATH?.trim();
  const tokenPath = configured || path.join(dataDir, 'local-dispatch-token');
  const raw = safeReadUtf8File(tokenPath, 4096);
  const trimmed = raw?.trim() ?? '';
  return trimmed.length >= 32 ? trimmed : null;
}

function resolveLocalServerPort(env: NodeJS.ProcessEnv): number {
  const raw = env.SERVER_PORT ?? env.PORT ?? process.env.SERVER_PORT ?? process.env.PORT ?? '3001';
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3001;
}

function stripCodexRootManagedKeys(rawToml: string): string {
  const nl = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawToml.split(nl);
  let atRoot = true;
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      atRoot = false;
    }
    if (atRoot) {
      const key = line.match(/^\s*(\w+)\s*=/)?.[1] ?? '';
      if (CODEX_MANAGED_STRIP_ROOT_KEYS.has(key)) {
        continue;
      }
    }
    kept.push(line);
  }
  return kept.join(nl);
}

function extractCodexTableBlocks(
  rawToml: string,
  predicate: (headerLine: string) => boolean,
): Map<string, string[]> {
  const nl = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawToml.split(nl);
  const blocks = new Map<string, string[]>();
  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx]!;
    if (/^\s*\[/.test(line)) {
      let end = idx + 1;
      while (end < lines.length && !/^\s*\[/.test(lines[end]!)) {
        end += 1;
      }
      if (predicate(line)) {
        const key = line.trim();
        blocks.set(key, lines.slice(idx, end));
      }
      idx = end;
    } else {
      idx += 1;
    }
  }
  return blocks;
}

function buildCodexManagedBaseToml(
  hostConfigRaw: string | null,
  existingManagedRaw: string | null,
  dataDir: string,
  env: NodeJS.ProcessEnv,
): string {
  const nl = hostConfigRaw?.includes('\r\n')
    ? '\r\n'
    : (existingManagedRaw?.includes('\r\n') ? '\r\n' : '\n');

  let baseBody = '';
  if (hostConfigRaw) {
    try {
      TOML.parse(hostConfigRaw);
      baseBody = stripCodexRootManagedKeys(hostConfigRaw);
    } catch {
      baseBody = '';
    }
  }

  // Retain any managed-dir `[projects.*]` trust entries not yet present in host config.
  if (existingManagedRaw) {
    try {
      TOML.parse(existingManagedRaw);
      const existingProjects = extractCodexTableBlocks(existingManagedRaw, (h) => /^\s*\[\s*projects\./.test(h));
      const hostProjects = baseBody
        ? extractCodexTableBlocks(baseBody, (h) => /^\s*\[\s*projects\./.test(h))
        : new Map<string, string[]>();
      const extraBlocks: string[] = [];
      for (const [header, blockLines] of existingProjects.entries()) {
        if (!hostProjects.has(header)) {
          extraBlocks.push(blockLines.join(nl));
        }
      }
      if (extraBlocks.length > 0) {
        const sep = baseBody.trim().length > 0 ? `${nl}${nl}` : '';
        baseBody = `${baseBody.trimEnd()}${sep}${extraBlocks.join(`${nl}${nl}`)}${nl}`;
      }
    } catch {
      // Ignore corrupt existing managed TOML; regenerate cleanly.
    }
  }

  const trimmedBody = baseBody.replace(/^(?:\r?\n)+/, '');
  let merged = trimmedBody
    ? `cli_auth_credentials_store = "file"${nl}${trimmedBody}`
    : `cli_auth_credentials_store = "file"${nl}`;

  // Ensure FRIDAY Workbench MCP servers are registered inside the managed Codex config when
  // a local dispatch token exists in `<dataDir>` (zero writes outside `<managedDir>`).
  const dispatchToken = readExistingLocalDispatchToken(dataDir, env);
  if (dispatchToken) {
    const port = resolveLocalServerPort(env);
    for (const server of WORKBENCH_MCP_SERVERS) {
      merged = upsertManagedCodexMcpServerToml(merged, {
        serverName: server.serverName,
        url: `http://127.0.0.1:${port}${server.endpointPath}`,
        dispatchToken,
      });
    }
  }

  // Final parse sanity guard: if merged TOML ever fails to parse, fall back to minimal safe file store.
  try {
    TOML.parse(merged);
  } catch {
    merged = `cli_auth_credentials_store = "file"${nl}`;
  }
  return merged;
}

function sanitizeHostClaudeSettings(rawText: string | null): Record<string, unknown> {
  if (!rawText) return {};
  try {
    const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    if (!isPlainRecord(parsed)) return {};
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'apiKeyHelper') continue;
      if (key === 'env') {
        if (isPlainRecord(value)) {
          const cleanEnv: Record<string, unknown> = {};
          for (const [envKey, envVal] of Object.entries(value)) {
            if (CLAUDE_CREDENTIAL_ENV_KEYS.has(envKey)) continue;
            cleanEnv[envKey] = envVal;
          }
          if (Object.keys(cleanEnv).length > 0) {
            next.env = cleanEnv;
          }
        }
        continue;
      }
      next[key] = structuredClone(value);
    }
    return next;
  } catch {
    return {};
  }
}

function sanitizeHostClaudeGlobalConfig(rawText: string | null): Record<string, unknown> {
  if (!rawText) return {};
  try {
    const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    if (!isPlainRecord(parsed)) return {};
    const next: Record<string, unknown> = {};
    for (const key of CLAUDE_SAFE_GLOBAL_KEYS) {
      if (Object.hasOwn(parsed, key)) {
        next[key] = structuredClone(parsed[key]);
      }
    }
    return next;
  } catch {
    return {};
  }
}

function mergePlainRecords(
  base: Record<string, unknown> | undefined,
  overlay: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!base && !overlay) return undefined;
  return { ...(base ?? {}), ...(overlay ?? {}) };
}

function buildClaudeManagedBaseConfigs(options: {
  hostClaudeDir: string;
  hostHomeDir: string;
  hostHasCustomClaudeDir: boolean;
  existingSettingsRaw: string | null;
  existingAccountRaw: string | null;
  dataDir: string;
  env: NodeJS.ProcessEnv;
}): { baseSettings: string; baseAccount: string } {
  const hostSettingsRaw = safeReadUtf8File(path.join(options.hostClaudeDir, 'settings.json'));
  const hostGlobalConfigPath = path.join(
    options.hostHasCustomClaudeDir ? options.hostClaudeDir : options.hostHomeDir,
    '.claude.json',
  );
  const hostGlobalRaw = safeReadUtf8File(hostGlobalConfigPath, 64 * 1024 * 1024);

  const hostSettings = sanitizeHostClaudeSettings(hostSettingsRaw);
  const existingSettings = sanitizeHostClaudeSettings(options.existingSettingsRaw);
  const mergedEnv = mergePlainRecords(
    isPlainRecord(existingSettings.env) ? existingSettings.env : undefined,
    isPlainRecord(hostSettings.env) ? hostSettings.env : undefined,
  );
  const mergedSettings: Record<string, unknown> = {
    ...existingSettings,
    ...hostSettings,
    ...(mergedEnv && Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
  };
  if (!mergedEnv || Object.keys(mergedEnv).length === 0) {
    delete mergedSettings.env;
  }

  const hostGlobal = sanitizeHostClaudeGlobalConfig(hostGlobalRaw);
  const existingGlobal = sanitizeHostClaudeGlobalConfig(options.existingAccountRaw);
  const mergedProjects = mergePlainRecords(
    isPlainRecord(existingGlobal.projects) ? existingGlobal.projects : undefined,
    isPlainRecord(hostGlobal.projects) ? hostGlobal.projects : undefined,
  );
  const mergedMcpServers = mergePlainRecords(
    isPlainRecord(existingGlobal.mcpServers) ? existingGlobal.mcpServers : undefined,
    isPlainRecord(hostGlobal.mcpServers) ? hostGlobal.mcpServers : undefined,
  ) ?? {};

  const dispatchToken = readExistingLocalDispatchToken(options.dataDir, options.env);
  if (dispatchToken) {
    const port = resolveLocalServerPort(options.env);
    for (const server of WORKBENCH_MCP_SERVERS) {
      mergedMcpServers[server.serverName] = {
        type: 'http',
        url: `http://127.0.0.1:${port}${server.endpointPath}`,
        headers: {
          'X-Dispatch-Token': dispatchToken,
        },
      };
    }
  }

  const mergedAccount: Record<string, unknown> = {
    ...existingGlobal,
    ...hostGlobal,
    ...(mergedProjects && Object.keys(mergedProjects).length > 0 ? { projects: mergedProjects } : {}),
    ...(Object.keys(mergedMcpServers).length > 0 ? { mcpServers: mergedMcpServers } : {}),
  };

  return {
    baseSettings: `${JSON.stringify(mergedSettings, null, 2)}\n`,
    baseAccount: `${JSON.stringify(mergedAccount, null, 2)}\n`,
  };
}

function linkSharedSubdirIfPresent(
  sourceDir: string,
  targetLinkPath: string,
  platform: NodeJS.Platform,
): void {
  try {
    const sourceStat = fs.statSync(sourceDir);
    if (!sourceStat.isDirectory()) return;
    const existing = fs.lstatSync(targetLinkPath, { throwIfNoEntry: false });
    if (existing) return;
    fs.symlinkSync(sourceDir, targetLinkPath, platform === 'win32' ? 'junction' : 'dir');
  } catch {
    // Best-effort symlink/junction for shared host skills/commands; never fail account sync.
  }
}

/**
 * Reads an isolated managed account directory (`<dataDir>/accounts/<provider>/<accountId>`)
 * without touching host `~/.claude`, `~/.codex`, or the OS keyring.
 */
export function readManagedDirProfile(options: {
  dataDir: string;
  provider: ManagedAccountProviderId;
  accountId: string;
}): { dir: string; exists: boolean; profile: NativeProfile | null } {
  const dir = resolveManagedAccountDirPath(options.dataDir, options.provider, options.accountId);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) {
    return { dir, exists: false, profile: null };
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('UNSAFE_PATH');
  }

  if (options.provider === 'codex') {
    const configSlot = fileSlot(path.join(dir, 'config.toml'));
    const credsSlot = fileSlot(path.join(dir, 'auth.json'), true, { allowCodexSandboxReadOnly: true });
    const configRaw = configSlot.read();
    const credsRaw = credsSlot.read();
    const profile = readProfile('codex', configRaw, credsRaw, null);
    return { dir, exists: true, profile };
  }

  const configSlot = fileSlot(path.join(dir, 'settings.json'));
  const credsSlot = fileSlot(path.join(dir, '.credentials.json'), true);
  const accountSlot = fileSlot(path.join(dir, '.claude.json'));
  const configRaw = configSlot.read();
  const credsRaw = credsSlot.read();
  const accountRaw = accountSlot.read();
  const profile = readProfile('claude', configRaw, credsRaw, accountRaw);
  return { dir, exists: true, profile };
}

/**
 * Materializes or updates a FRIDAY-managed isolated account directory under
 * `<dataDir>/accounts/<provider>/<accountId>/` with strict private permissions (`0o700`/`0o600`
 * on POSIX, owner-only ACL on Windows) and one-way sync of host non-secret preferences, MCP
 * servers, project trust entries, and skills links.
 *
 * NEVER writes to host `~/.claude`, `~/.claude.json`, `~/.codex`, or the OS keyring.
 */
export function materializeManagedAccountDir(options: {
  dataDir: string;
  provider: ManagedAccountProviderId;
  accountId: string;
  profile: NativeProfile;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const dir = resolveManagedAccountDirPath(options.dataDir, options.provider, options.accountId);
  const existedBefore = fs.existsSync(dir);
  ensurePrivateDir(dir);

  if (options.provider === 'codex') {
    const hostCodexHome = resolveCodexHomeDir({ homeDir: options.homeDir, env: options.env });
    const configSlot = fileSlot(path.join(dir, 'config.toml'));
    const credsSlot = fileSlot(path.join(dir, 'auth.json'), true, { allowCodexSandboxReadOnly: true });
    const existingConfigRaw = configSlot.read();
    const existingCredsRaw = credsSlot.read();
    const hostConfigRaw = path.resolve(hostCodexHome) === path.resolve(dir)
      ? null
      : safeReadUtf8File(path.join(hostCodexHome, 'config.toml'));
    const mergedBase = buildCodexManagedBaseToml(hostConfigRaw, existingConfigRaw, options.dataDir, options.env);
    const rendered = renderProfile('codex', options.profile, mergedBase, existingCredsRaw, null);
    configSlot.replace(existingConfigRaw, rendered.config);
    credsSlot.replace(existingCredsRaw, rendered.credentials);
    linkSharedSubdirIfPresent(path.join(hostCodexHome, 'skills'), path.join(dir, 'skills'), platform);
  } else {
    const hostClaudeDir = resolveClaudeConfigDir({ homeDir: options.homeDir, env: options.env });
    const hostHasCustomClaudeDir = Boolean(options.env.CLAUDE_CONFIG_DIR?.trim());
    const configSlot = fileSlot(path.join(dir, 'settings.json'));
    const credsSlot = fileSlot(path.join(dir, '.credentials.json'), true);
    const accountSlot = fileSlot(path.join(dir, '.claude.json'));
    const existingSettingsRaw = configSlot.read();
    const existingCredsRaw = credsSlot.read();
    const existingAccountRaw = accountSlot.read();
    const { baseSettings, baseAccount } = buildClaudeManagedBaseConfigs({
      hostClaudeDir,
      hostHomeDir: options.homeDir,
      hostHasCustomClaudeDir,
      existingSettingsRaw,
      existingAccountRaw,
      dataDir: options.dataDir,
      env: options.env,
    });
    const rendered = renderProfile('claude', options.profile, baseSettings, existingCredsRaw, baseAccount);
    configSlot.replace(existingSettingsRaw, rendered.config);
    accountSlot.replace(existingAccountRaw, rendered.account);
    credsSlot.replace(existingCredsRaw, rendered.credentials);
    linkSharedSubdirIfPresent(path.join(hostClaudeDir, 'skills'), path.join(dir, 'skills'), platform);
    linkSharedSubdirIfPresent(path.join(hostClaudeDir, 'commands'), path.join(dir, 'commands'), platform);
  }

  if (!existedBefore) {
    notifyManagedAccountDirCreated(options.provider, dir);
  }
  return dir;
}

function directoryContainsJsonl(dirPath: string, depth = 0): boolean {
  if (depth > 6) return false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      return true;
    }
    if (entry.isDirectory() && directoryContainsJsonl(full, depth + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * Removes credential & config files from a deleted managed account directory.
 * If the directory holds no session transcripts, removes the directory completely;
 * otherwise strips all secrets/configs while preserving `projects/` or `sessions/` history.
 */
export function cleanupManagedAccountDir(options: {
  dataDir: string;
  provider: ManagedAccountProviderId;
  accountId: string;
}): void {
  const dir = resolveManagedAccountDirPath(options.dataDir, options.provider, options.accountId);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;

  const historySubdir = options.provider === 'claude' ? 'projects' : 'sessions';
  const hasHistory = directoryContainsJsonl(path.join(dir, historySubdir));
  if (!hasHistory) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
    return;
  }

  const filesToStrip = options.provider === 'claude'
    ? ['.credentials.json', '.claude.json', 'settings.json', 'skills', 'commands']
    : ['auth.json', 'config.toml', 'skills'];
  for (const name of filesToStrip) {
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch {
      // Best-effort credential stripping.
    }
  }
}

function isPathInsideDir(parentDir: string, childPath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Copies an existing verified transcript read-only into a target managed account directory
 * before reopening a session on that account so `claude --resume` / `codex resume` finds the
 * session under the new `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, while leaving the original file
 * untouched for rollback and history preservation.
 */
export function copyTranscriptToManagedDirIfNeeded(options: {
  provider: ManagedAccountProviderId;
  targetConfigDir: string;
  transcriptPath: string;
  sessionId: string;
  cwd: string;
}): string | null {
  const targetRoot = path.resolve(options.targetConfigDir);
  const sourcePath = path.resolve(options.transcriptPath);
  if (isPathInsideDir(targetRoot, sourcePath)) {
    return sourcePath;
  }
  const sourceStat = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
  if (!sourceStat || !sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size === 0) {
    return null;
  }

  let destPath: string;
  if (options.provider === 'claude') {
    const encoded = encodeClaudeProjectDirName(options.cwd);
    destPath = path.join(targetRoot, 'projects', encoded, `${options.sessionId}.jsonl`);
  } else {
    const sessionsToken = `${path.sep}sessions${path.sep}`;
    const idx = sourcePath.lastIndexOf(sessionsToken);
    const relFromSessions = idx >= 0
      ? sourcePath.slice(idx + sessionsToken.length)
      : path.basename(sourcePath);
    if (!relFromSessions || relFromSessions.includes('..') || path.isAbsolute(relFromSessions)) {
      return null;
    }
    destPath = path.join(targetRoot, 'sessions', relFromSessions);
  }

  if (!isPathInsideDir(targetRoot, destPath)) {
    return null;
  }
  const existingDest = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (existingDest?.isSymbolicLink()) {
    return null;
  }
  if (
    existingDest?.isFile()
    && existingDest.size > 0
    && (
      existingDest.mtimeMs > sourceStat.mtimeMs
      || (existingDest.mtimeMs === sourceStat.mtimeMs && existingDest.size >= sourceStat.size)
    )
  ) {
    return destPath;
  }

  try {
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
    const tempPath = path.join(path.dirname(destPath), `.friday-copy-${randomUUID()}.tmp`);
    const content = fs.readFileSync(sourcePath);
    const fd = fs.openSync(tempPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tempPath, destPath);
    } catch (renameErr) {
      try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
      throw renameErr;
    }
    return destPath;
  } catch {
    return null;
  }
}

type PersistedProviderSettingsFile = {
  providers?: Partial<Record<QuotaPoolProviderId, { autoSwitchOnLimit?: boolean }>>;
};

/**
 * Reads persisted non-secret per-provider quota settings from `<vaultRoot>/settings.json`.
 * Strictly read-only (never creates directories or files on disk).
 */
export function readProviderQuotaSettings(
  vaultRoot: string,
  provider: QuotaPoolProviderId,
): { autoSwitchOnLimit: boolean } {
  const raw = safeReadUtf8File(path.join(vaultRoot, 'settings.json'), 64 * 1024);
  if (!raw) {
    return { autoSwitchOnLimit: false };
  }
  try {
    const parsed = JSON.parse(raw) as PersistedProviderSettingsFile;
    const enabled = parsed?.providers?.[provider]?.autoSwitchOnLimit === true;
    return { autoSwitchOnLimit: enabled };
  } catch {
    return { autoSwitchOnLimit: false };
  }
}

/**
 * Atomically persists non-secret per-provider quota settings to `<vaultRoot>/settings.json` (`0o600`).
 */
export function writeProviderQuotaSettings(
  vaultRoot: string,
  provider: QuotaPoolProviderId,
  autoSwitchOnLimit: boolean,
): { autoSwitchOnLimit: boolean } {
  ensurePrivateDir(vaultRoot);
  const slot = fileSlot(path.join(vaultRoot, 'settings.json'), false);
  const before = slot.read();
  let parsed: PersistedProviderSettingsFile = {};
  if (before) {
    try {
      const candidate: unknown = JSON.parse(before);
      if (isPlainRecord(candidate)) {
        parsed = candidate as PersistedProviderSettingsFile;
      }
    } catch {
      parsed = {};
    }
  }
  const next: PersistedProviderSettingsFile = {
    ...parsed,
    providers: {
      ...(isPlainRecord(parsed.providers) ? parsed.providers : {}),
      [provider]: {
        ...(isPlainRecord(parsed.providers?.[provider]) ? parsed.providers?.[provider] : {}),
        autoSwitchOnLimit: Boolean(autoSwitchOnLimit),
      },
    },
  };
  slot.replace(before, `${JSON.stringify(next, null, 2)}\n`);
  return { autoSwitchOnLimit: Boolean(autoSwitchOnLimit) };
}

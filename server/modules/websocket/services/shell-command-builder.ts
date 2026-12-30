import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type pty from 'node-pty';
import { WebSocket, type RawData } from 'ws';

import type { WorkbenchAgentsRepository } from '@/modules/database/index.js';
import {
  buildProviderModelLaunchArgs,
  normalizeSupportedAgentProvider,
  resolveCodexCommandLine,
  resolvePiSessionFilePath,
  type AgyConversationStatusSummary,
} from '@/modules/providers/index.js';
import type {
  ReadClaudeSessionBusyFn,
  ReadPiSessionBusyFn,
} from '@/modules/websocket/services/provider-busy-probe.js';
import { isExecutableFile } from '@/shared/cli-paths.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';

export {
  buildManagedAgentCliEnv,
  stripAmbientFridayActorEnv,
  type BuildManagedAgentCliEnvOptions,
} from '@/shared/friday-cli-bin.js';

export type ShellIncomingMessage = {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string;
  terminalId?: string;
  agentId?: string | null;
  nodeId?: string | null;
  hasSession?: boolean;
  provider?: string;
  initialCommand?: string;
  isPlainShell?: boolean;
  trackNewSession?: boolean;
  forceRestart?: boolean;
  bypassPermissions?: boolean;
  colorScheme?: string;
  addDirs?: string[];
};

/** Server-internal launch options that MUST NEVER be accepted from external WS payloads. */
export type ShellBuildInternalOptions = {
  /** Set only by the PTY pool for a named agent. Codex otherwise prompts to reuse its historical directory. */
  agentWorkspace?: boolean;
  /** Per-agent Claude Code `--mcp-config` path carrying signed `X-Friday-Actor-Token`. */
  claudeMcpConfigPath?: string;
  /** Server-materialized Pi `-e <extPath>` extension script path. */
  piExtensionPath?: string;
  /** Server-computed Pi `--session <filePath>` deterministic JSONL path. */
  piSessionFilePath?: string;
  /** Pre-allocated Pi session ID corresponding to `piSessionFilePath`. */
  piSessionId?: string;
  /** Server-resolved persisted agent model override (`NULL` = follow CLI default). */
  model?: string | null;
  /** Server-resolved persisted agent reasoning effort override (`NULL` = follow CLI default). */
  reasoningEffort?: string | null;
  /** Server-resolved persisted agent service tier override (Codex only; `NULL` = follow CLI default). */
  serviceTier?: string | null;
};

export type ShellColorScheme = 'light' | 'dark';

export type ResolvePlainShellOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  getUserShell?: () => string | null | undefined;
  isExecutable?: (filePath: string) => boolean;
};

export type PlainShellLaunch = {
  shell: string;
  args: string[];
  envShell?: string;
};

export type ShellWebSocketDependencies = {
  resolveProviderSessionId: (
    sessionId: string,
    provider: string,
  ) => string | null | undefined;
  spawnPty?: typeof pty.spawn;
  /** Program and arguments that start Codex; tests replace the real resolver. */
  resolveCodexCommandLine?: () => string[] | null;
  /** Resolves a uniquely indexed native thread when Codex truncates its OSC title. */
  resolveCodexSessionIdPrefix?: (prefix: string) => string | null;
  /** Reads AGY's local conversation status & latest transcript summary (overrideable in tests). */
  readAgyConversationSummary?: (conversationId: string) => AgyConversationStatusSummary | null;
  /** Resolves the authoritative local agent owning a managed browser shell (overrideable in tests). */
  resolveAgentForShell?: (query: {
    provider: string;
    sessionIds: string[];
    projectPath: string;
  }) => {
    id: string;
    nodeId?: string | null;
    isCoordinator?: boolean;
    provider?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
    serviceTier?: string | null;
  } | null;
  /** Resolves this server node's authoritative peerId for `/shell` init identity checks (overrideable in tests). */
  getLocalNodeId?: () => string;
  /** Looks up a persisted agent record by ID for `/shell` init identity verification (overrideable in tests). */
  getAgentById?: (agentId: string) => {
    id: string;
    nodeId?: string | null;
    status?: string | null;
    provider?: string | null;
    sessionId?: string | null;
    workspaceDir?: string | null;
    isCoordinator?: boolean;
    model?: string | null;
    reasoningEffort?: string | null;
    serviceTier?: string | null;
  } | null;
  /** Optional pending-handoff repository override for `/shell` interactive handoff tests. */
  handoffAgentsRepository?: {
    getHandoffSource?: WorkbenchAgentsRepository['getHandoffSource'];
    setPendingHandoff?: WorkbenchAgentsRepository['setPendingHandoff'];
    getPendingHandoff: (agentId: string) => {
      pendingHandoffPath: string | null;
      pendingHandoffAttempts: number;
    };
    consumePendingHandoff: (
      agentId: string,
      maxAttempts?: number,
      expectedPath?: string,
    ) => { consumed: boolean; handoffPath: string | null; attempts: number };
    clearPendingHandoff: (agentId: string) => boolean;
    getAgent: (agentId: string) => {
      id: string;
      provider?: string;
      name?: string | null;
      workspaceDir?: string | null;
    } | null;
  };
  /** Reads Claude Code's real-time session busy state from `~/.claude/sessions/` (overrideable in tests). */
  readClaudeSessionBusy?: ReadClaudeSessionBusyFn;
  /** Reads Pi's real-time session busy state from `~/.friday/runtime-status/pi-<pid>.json` (overrideable in tests). */
  readPiSessionBusy?: ReadPiSessionBusyFn;
  /** Resolves shell executable and login arguments for plain interactive terminals (overrideable in tests). */
  resolvePlainShellLaunch?: () => PlainShellLaunch;
  /** Pre-trusts a Claude workspace directory in `~/.claude.json` (overrideable in tests). */
  ensureClaudeProjectTrusted?: (cwd: string) => boolean;
  /** Pre-trusts a Codex workspace directory in `~/.codex/config.toml` (overrideable in tests). */
  ensureCodexProjectTrusted?: (cwd: string) => boolean;
  /** Override `$CODEX_HOME` directory for Codex trust pre-write (overrideable in tests). */
  codexHome?: string;
  /** Verifies that `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl` exists before `--resume` (overrideable in tests). */
  hasClaudeSessionTranscript?: (cwd: string, sessionId: string) => boolean;
  /** Override `~/.claude` config directory for Claude transcript & drift tracking (overrideable in tests). */
  claudeConfigDir?: string;
  /** Override polling interval (ms) for Claude session ID drift detection (overrideable in tests). */
  claudeDriftPollIntervalMs?: number;
  /** Override polling interval (ms) for OpenCode/Gemini session discovery trackers (overrideable in tests). */
  sessionDiscoveryPollIntervalMs?: number;
  /** Override home directory for OpenCode/Gemini session discovery trackers (overrideable in tests). */
  sessionDiscoveryHomeDir?: string;
  /** Override environment for OpenCode/Gemini session discovery trackers (overrideable in tests). */
  sessionDiscoveryEnv?: NodeJS.ProcessEnv;
};

export type ShellLaunch = {
  command: string;
  /**
   * Whether the command starts a Claude CLI that paints in the app's colour
   * scheme, so a later theme toggle can be applied by restarting it.
   */
  claudeFollowsAppTheme: boolean;
  /** Pre-allocated Claude `--session-id` UUID to bind once the user submits a prompt. */
  pendingClaudeSessionId?: string;
  /** Pre-allocated Pi `--session` ID bound deterministically to its JSONL path. */
  pendingPiSessionId?: string;
  /** Per-PTY AGY `--log-file` path tailed to discover the conversation UUID. */
  agyLogFile?: string;
};

export const SAFE_SESSION_ID_PATTERN = /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9_.\-:]{0,127}$/;
export const SAFE_AGENT_ID_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,79}$/;

/** Validates a local/remote agent ID (aligned with `AGENT_ID_PATTERN`, allowing leading `_` such as `_friday`). */
export function isSafeAgentId(value: string): boolean {
  return SAFE_AGENT_ID_PATTERN.test(value) && !value.includes('..');
}
export const SHELL_URL_PARSE_BUFFER_LIMIT = 4096;
export const MAX_ANNOUNCED_AUTH_URLS = 200;

const TRAILING_URL_PUNCTUATION_REGEX = /[)\]}>.,;:!?]+$/;

const NON_LOGIN_SHELL_NAMES = new Set(['nologin', 'false']);
const POSIX_DASH_L_LOGIN_SHELLS = new Set([
  'zsh',
  'bash',
  'fish',
  'sh',
  'dash',
  'ash',
  'ksh',
  'ksh93',
  'mksh',
  'tcsh',
  'csh',
  'nu',
]);

// Claude Code's built-in theme ids (the `/theme` picker of CLI 2.1.280). A
// `custom:<slug>` theme is valid too; any other value is ignored by the CLI.
const CLAUDE_THEME_IDS = new Set([
  'auto',
  'dark',
  'light',
  'dark-daltonized',
  'light-daltonized',
  'dark-ansi',
  'light-ansi',
]);

// Dark themes and their light counterparts. A light theme, `auto` (it asks the
// terminal for its background, which xterm answers from the live theme) or a
// custom theme is the user's own choice and is left alone.
const LIGHT_CLAUDE_THEME_BY_DARK_THEME = new Map([
  ['dark', 'light'],
  ['dark-daltonized', 'light-daltonized'],
  ['dark-ansi', 'light-ansi'],
]);

// The CLI refuses settings files over 2 MiB, so a bigger one holds no theme it
// would use. The legacy global config (`~/.claude.json`) is not a settings file
// and can grow to several MB; its cap is only there so a huge file is never
// pulled into the server's memory.
const MAX_CLAUDE_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES = 64 * 1024 * 1024;

let hasLoggedThemeSettingsFileError = false;

/** Reads a string field from untyped payloads and falls back when absent. */
export function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** Reads a boolean field from untyped payloads and falls back when absent. */
export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Reads a finite number field from untyped payloads and falls back when absent. */
export function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Reads the app theme the Shell tab is painted in. Older clients send none and
 * anything unexpected is ignored, which keeps the launch exactly as before.
 */
export function readColorScheme(value: unknown): ShellColorScheme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

/**
 * Parses incoming websocket shell messages and keeps processing safe when
 * malformed payloads are received.
 */
export function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  const payload = parseIncomingJsonObject(rawMessage);
  if (!payload) {
    return null;
  }

  return payload as ShellIncomingMessage;
}

export function clampTerminalDimension(value: unknown, fallback: number, min: number, max: number): number {
  const num = readNumber(value, fallback);
  const rounded = Math.floor(num);
  if (!Number.isFinite(rounded) || rounded < min) return min;
  return Math.min(rounded, max);
}

export function normalizeDetectedUrl(url: string): string | null {
  const cleanedUrl = url.trim().replace(TRAILING_URL_PUNCTUATION_REGEX, '');
  if (!cleanedUrl) {
    return null;
  }

  try {
    const parsedUrl = new URL(cleanedUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return null;
    }
    return parsedUrl.toString();
  } catch {
    return null;
  }
}

export function extractUrlsFromText(value: string): string[] {
  const directMatches = value.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/gi) ?? [];

  // Terminal width can split a URL across lines, so valid URL characters on
  // immediately following lines are joined before the URL is validated.
  const wrappedMatches: string[] = [];
  const urlContinuationPattern = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;
  const lines = value.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex].trim();
    const startMatch = line.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/i);
    if (!startMatch) {
      continue;
    }

    let combinedUrl = startMatch[0];
    let continuationIndex = lineIndex + 1;
    while (continuationIndex < lines.length) {
      const continuation = lines[continuationIndex].trim();
      if (!continuation || !urlContinuationPattern.test(continuation)) {
        break;
      }
      combinedUrl += continuation;
      continuationIndex += 1;
    }

    wrappedMatches.push(combinedUrl);
  }

  return Array.from(new Set([...directMatches, ...wrappedMatches]));
}

/**
 * Tells the client which app theme the Claude CLI in its pty was launched for,
 * so the Shell can suggest a restart once the app theme no longer matches it.
 * Clients that predate this frame ignore unknown frame types.
 */
export function sendClaudeColorScheme(ws: WebSocket, colorScheme: ShellColorScheme | null): void {
  if (colorScheme && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'claude_theme', colorScheme }));
  }
}

export function shouldAutoOpenUrlFromOutput(value: string): boolean {
  const normalizedOutput = value.toLowerCase();
  return (
    normalizedOutput.includes("browser didn't open") ||
    normalizedOutput.includes('open this url') ||
    normalizedOutput.includes('continue in your browser') ||
    normalizedOutput.includes('press enter to open') ||
    normalizedOutput.includes('open_url:')
  );
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves `powershell.exe` to an absolute path on Windows by scanning every `PATH`
 * directory (including the final entry when there is no trailing `;`, working around
 * node-pty's PATH search bug) and falling back to `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.
 */
export function resolveWindowsPowerShellPath(options: {
  env?: NodeJS.ProcessEnv;
  isExecutable?: (filePath: string) => boolean;
} = {}): string {
  const env = options.env ?? process.env;
  const checkFile = options.isExecutable ?? isExistingRegularFile;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const rawPath = env[pathKey] ?? '';
  const pathDirs = rawPath
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidate: string) => {
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(candidate);
    }
  };

  for (const dir of pathDirs) {
    addCandidate(path.win32.join(dir, 'powershell.exe'));
  }

  const systemRoot =
    (env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? 'C:\\Windows').trim() || 'C:\\Windows';
  addCandidate(path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));

  for (const candidate of candidates) {
    if (checkFile(candidate)) {
      return candidate;
    }
  }

  return 'powershell.exe';
}

function resolvePosixLoginArgs(shellPath: string): string[] {
  const shellName = path.posix.basename(shellPath).toLowerCase();
  if (POSIX_DASH_L_LOGIN_SHELLS.has(shellName)) {
    return ['-l'];
  }
  if (shellName === 'pwsh') {
    return ['-Login'];
  }
  return [];
}

/**
 * Resolves the shell executable and login arguments for a plain interactive terminal
 * (isPlainShell with no initialCommand). On POSIX systems this prefers the current user
 * account's configured login shell (`os.userInfo().shell`), falling back to `env.SHELL`
 * and available system shells; Windows retains `powershell.exe`.
 */
export function resolvePlainShellLaunch(options: ResolvePlainShellOptions = {}): PlainShellLaunch {
  const platform = options.platform ?? os.platform();
  const env = options.env ?? process.env;
  if (platform === 'win32') {
    return {
      shell: resolveWindowsPowerShellPath({
        env,
        isExecutable: options.isExecutable,
      }),
      args: ['-NoExit', '-Command', ''],
    };
  }

  const isExecutable = options.isExecutable ?? isExecutableFile;
  const getUserShell =
    options.getUserShell ??
    (() => {
      try {
        return os.userInfo().shell;
      } catch {
        return null;
      }
    });

  const systemFallbacks =
    platform === 'darwin' ? ['/bin/zsh', '/bin/bash', '/bin/sh'] : ['/bin/bash', '/bin/sh'];
  const candidates = [getUserShell(), env.SHELL, ...systemFallbacks];

  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) continue;
    const shellName = path.posix.basename(trimmed).toLowerCase();
    if (NON_LOGIN_SHELL_NAMES.has(shellName)) continue;
    if (!isExecutable(trimmed)) continue;
    return {
      shell: trimmed,
      args: resolvePosixLoginArgs(trimmed),
      envShell: trimmed,
    };
  }

  const lastResort = platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
  return {
    shell: lastResort,
    args: resolvePosixLoginArgs(lastResort),
    envShell: lastResort,
  };
}

export function resolveResumeSessionId(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies,
): string {
  const hasSession = readBoolean(message.hasSession);
  const sessionId = readString(message.sessionId);
  const provider = readString(message.provider, 'claude');

  if (!hasSession || !sessionId) {
    return '';
  }

  let resumeSessionId: string | null | undefined;
  try {
    resumeSessionId = dependencies.resolveProviderSessionId(sessionId, provider);
  } catch (error) {
    console.error('Failed to resolve provider session ID:', error);
    resumeSessionId = undefined;
  }

  const resolvedSessionId = resumeSessionId === undefined ? sessionId : resumeSessionId;
  if (
    !resolvedSessionId
    || resolvedSessionId.includes('..')
    || !SAFE_SESSION_ID_PATTERN.test(resolvedSessionId)
  ) {
    return '';
  }

  return resolvedSessionId;
}

/**
 * Quotes one argument for the shell that runs the launch command. bash takes
 * everything between single quotes literally, so a `'` closes the quote, adds
 * an escaped one and reopens it. PowerShell (win32) single quotes are literal
 * too, backslashes included; a quote is doubled, and PowerShell also treats
 * the typographic single quotes as quote characters.
 */
export function quoteShellArgument(value: string): string {
  if (os.platform() === 'win32') {
    return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildAddDirFlags(addDirs: unknown): string {
  if (!Array.isArray(addDirs) || addDirs.length === 0) return '';
  const unique = new Set<string>();
  const flags: string[] = [];
  for (const item of addDirs) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || unique.has(trimmed)) continue;
    unique.add(trimmed);
    flags.push(` --add-dir ${quoteShellArgument(trimmed)}`);
  }
  return flags.join('');
}

function buildModelShellFlags(provider: string, internalOptions?: ShellBuildInternalOptions): string {
  const normalized = normalizeSupportedAgentProvider(provider);
  if (
    !normalized
    || (!internalOptions?.model && !internalOptions?.reasoningEffort && !internalOptions?.serviceTier)
  ) {
    return '';
  }
  const argTokens = buildProviderModelLaunchArgs(normalized, {
    model: internalOptions.model,
    reasoningEffort: internalOptions.reasoningEffort,
    serviceTier: internalOptions.serviceTier,
  });
  if (argTokens.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < argTokens.length; i += 2) {
    const flag = argTokens[i];
    const value = argTokens[i + 1];
    if (flag && value !== undefined) {
      parts.push(` ${flag} ${quoteShellArgument(value)}`);
    } else if (flag) {
      parts.push(` ${flag}`);
    }
  }
  return parts.join('');
}

function readRegularConfigFile(filePath: string, maxBytes = MAX_CLAUDE_SETTINGS_FILE_BYTES): string | null {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size === 0 || stats.size > maxBytes) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readClaudeThemeFile(filePath: string, maxBytes: number): string | null {
  const text = readRegularConfigFile(filePath, maxBytes);
  if (text === null) {
    return null;
  }
  try {
    const config: unknown = JSON.parse(text);
    const theme = config && typeof config === 'object' ? (config as Record<string, unknown>).theme : undefined;
    if (typeof theme !== 'string') {
      return null;
    }
    return CLAUDE_THEME_IDS.has(theme) || theme.startsWith('custom:') ? theme : null;
  } catch {
    return null;
  }
}

function resolveClaudeTheme(projectPath: string, claudeConfigDir?: string): string {
  const configDirOverride = claudeConfigDir?.trim() || process.env.CLAUDE_CONFIG_DIR;
  const configHome = configDirOverride || path.join(os.homedir(), '.claude');
  const legacyGlobalConfigPath = path.join(configHome, '.config.json');
  const configFiles: Array<[string, number]> = [
    [path.join(projectPath, '.claude', 'settings.local.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(projectPath, '.claude', 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(configHome, 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [
      fs.existsSync(legacyGlobalConfigPath)
        ? legacyGlobalConfigPath
        : path.join(configDirOverride || os.homedir(), '.claude.json'),
      MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES,
    ],
  ];

  for (const [filePath, maxBytes] of configFiles) {
    const theme = readClaudeThemeFile(filePath, maxBytes);
    if (theme) {
      return theme;
    }
  }
  return 'dark';
}

function ensureClaudeThemeSettingsFile(theme: string): string | null {
  const contents = `${JSON.stringify({ theme })}\n`;
  let tempPath: string | null = null;
  try {
    const filePath = path.join(resolveFridayDataDir(), `claude-shell-theme-${theme}.json`);
    if (readRegularConfigFile(filePath) !== contents) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      tempPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, contents);
      fs.renameSync(tempPath, filePath);
    }
    return filePath;
  } catch (error) {
    if (tempPath) {
      fs.rm(tempPath, { force: true }, () => undefined);
    }
    if (!hasLoggedThemeSettingsFileError) {
      hasLoggedThemeSettingsFileError = true;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[WARN] Shell: cannot write the Claude theme settings file, launching without it: ${message}`);
    }
    return null;
  }
}

type ClaudeThemeLaunch = {
  flag: string;
  followsAppTheme: boolean;
};

function buildClaudeThemeLaunch(
  colorScheme: ShellColorScheme | null,
  projectPath: string,
  claudeConfigDir?: string,
): ClaudeThemeLaunch {
  if (!colorScheme) {
    return { flag: '', followsAppTheme: false };
  }
  const userTheme = resolveClaudeTheme(projectPath, claudeConfigDir);
  if (userTheme === 'auto') {
    return { flag: '', followsAppTheme: true };
  }
  const lightTheme = LIGHT_CLAUDE_THEME_BY_DARK_THEME.get(userTheme);
  if (!lightTheme) {
    return { flag: '', followsAppTheme: false };
  }
  if (colorScheme === 'dark') {
    return { flag: '', followsAppTheme: true };
  }
  const settingsPath = ensureClaudeThemeSettingsFile(lightTheme);
  return settingsPath
    ? { flag: ` --settings ${quoteShellArgument(settingsPath)}`, followsAppTheme: true }
    : { flag: '', followsAppTheme: false };
}

/**
 * Resolves provider command line for plain shell and agent-backed shell modes.
 */
export function buildShellCommand(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies,
  projectPath: string,
  internalOptions?: ShellBuildInternalOptions,
): ShellLaunch {
  const hasSession = readBoolean(message.hasSession);
  const initialCommand = readString(message.initialCommand);
  const provider = readString(message.provider, 'claude');
  const resumeSessionId = resolveResumeSessionId(message, dependencies);
  const addDirFlags = buildAddDirFlags(message.addDirs);
  const modelFlags = buildModelShellFlags(provider, internalOptions);
  const isPlainShell =
    readBoolean(message.isPlainShell) ||
    (!!initialCommand && !hasSession) ||
    provider === 'plain-shell';

  const otherProgram = (command: string): ShellLaunch => ({ command, claudeFollowsAppTheme: false });

  if (isPlainShell) {
    return otherProgram(initialCommand);
  }

  if (provider === 'cursor') {
    if (resumeSessionId) {
      return otherProgram(`cursor-agent --resume="${resumeSessionId}"`);
    }
    return otherProgram('cursor-agent');
  }

  if (provider === 'codex') {
    const commandLine = (dependencies.resolveCodexCommandLine ?? resolveCodexCommandLine)();
    let codex = commandLine ? commandLine.map(quoteShellArgument).join(' ') : 'codex';
    if (os.platform() === 'win32' && commandLine) {
      codex = `& ${codex}`;
    }
    const titleConfig =
      os.platform() === 'win32'
        ? "tui.terminal_title=['session-id']"
        : 'tui.terminal_title=["session-id"]';
    const directoryFlag = internalOptions?.agentWorkspace ? ` -C ${quoteShellArgument(projectPath)}` : '';
    const identityFlag = `${directoryFlag} -c ${quoteShellArgument(titleConfig)}`;
    const bypassFlag = readBoolean(message.bypassPermissions)
      ? ' --dangerously-bypass-approvals-and-sandbox'
      : '';
    if (resumeSessionId) {
      return otherProgram(`${codex} resume "${resumeSessionId}"${identityFlag}${modelFlags}${addDirFlags}${bypassFlag}`);
    }
    return otherProgram(`${codex}${identityFlag}${modelFlags}${addDirFlags}${bypassFlag}`);
  }

  if (provider === 'opencode') {
    if (resumeSessionId) {
      return otherProgram(`opencode --session ${quoteShellArgument(resumeSessionId)}${modelFlags}`);
    }
    return otherProgram(`opencode${modelFlags}`);
  }

  if (provider === 'pi') {
    const extPath = internalOptions?.piExtensionPath?.trim() || '';
    const extFlag = extPath ? ` -e ${quoteShellArgument(extPath)}` : '';
    let sessionFilePath = internalOptions?.piSessionFilePath?.trim() || '';
    let pendingPiSessionId = internalOptions?.piSessionId?.trim() || undefined;
    if (!sessionFilePath) {
      const targetId = resumeSessionId || (readBoolean(message.trackNewSession) ? crypto.randomUUID() : '');
      if (targetId) {
        sessionFilePath = resolvePiSessionFilePath(targetId, projectPath);
        if (!resumeSessionId) {
          pendingPiSessionId = targetId;
        }
      }
    }
    const sessionFlag = sessionFilePath ? ` --session ${quoteShellArgument(sessionFilePath)}` : '';
    return {
      command: `pi${extFlag}${sessionFlag}${modelFlags}`,
      claudeFollowsAppTheme: false,
      ...(pendingPiSessionId ? { pendingPiSessionId } : {}),
    };
  }

  if (provider === 'gemini') {
    const yoloFlag = readBoolean(message.bypassPermissions) ? ' --yolo' : '';
    if (resumeSessionId) {
      return otherProgram(`gemini --resume ${quoteShellArgument(resumeSessionId)}${yoloFlag}${modelFlags}`);
    }
    return otherProgram(`gemini${yoloFlag}${modelFlags}`);
  }

  if (provider === 'agy') {
    const bypassFlag = readBoolean(message.bypassPermissions) ? ' --dangerously-skip-permissions' : '';
    if (resumeSessionId) {
      return otherProgram(`agy --resume "${resumeSessionId}"${addDirFlags}${bypassFlag}${modelFlags}`);
    }
    if (readBoolean(message.trackNewSession)) {
      const agyLogFile = path.join(os.tmpdir(), `cloudcli-agy-${crypto.randomUUID()}.log`);
      return {
        command: `agy --log-file ${quoteShellArgument(agyLogFile)}${addDirFlags}${bypassFlag}${modelFlags}`,
        claudeFollowsAppTheme: false,
        agyLogFile,
      };
    }
    return otherProgram(`agy${addDirFlags}${bypassFlag}${modelFlags}`);
  }

  const bypassFlag = readBoolean(message.bypassPermissions)
    ? ' --dangerously-skip-permissions'
    : '';
  const theme = buildClaudeThemeLaunch(
    readColorScheme(message.colorScheme),
    projectPath,
    dependencies.claudeConfigDir,
  );
  const mcpConfigPath = internalOptions?.claudeMcpConfigPath?.trim() || '';
  const mcpConfigFlag = mcpConfigPath ? ` --mcp-config ${quoteShellArgument(mcpConfigPath)}` : '';
  const launchFlags = `${addDirFlags}${bypassFlag}${modelFlags}${theme.flag}${mcpConfigFlag}`;
  if (resumeSessionId) {
    const command = `claude --resume "${resumeSessionId}"${launchFlags}`;
    return { command, claudeFollowsAppTheme: theme.followsAppTheme };
  }
  if (initialCommand) {
    return otherProgram(initialCommand);
  }
  if (readBoolean(message.trackNewSession)) {
    const pendingClaudeSessionId = crypto.randomUUID();
    return {
      command: `claude --session-id "${pendingClaudeSessionId}"${launchFlags}`,
      claudeFollowsAppTheme: theme.followsAppTheme,
      pendingClaudeSessionId,
    };
  }
  return { command: `claude${launchFlags}`, claudeFollowsAppTheme: theme.followsAppTheme };
}

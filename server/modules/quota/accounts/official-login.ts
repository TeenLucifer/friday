import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

import type {
  ProviderQuotaSnapshot,
  QuotaAccountSummary,
  QuotaOfficialLoginCancelResponse,
  QuotaOfficialLoginFlowSnapshot,
  QuotaOfficialLoginMode,
  QuotaOfficialLoginPasteRequest,
  QuotaOfficialLoginStartRequest,
  QuotaOfficialLoginState,
  QuotaPoolProviderId,
  QuotaSessionReopenResponse,
} from '@shared/quota-contract.js';
import {
  createIsolatedAuthTempDir,
  getProviderAccountPoolCapabilities,
  startAgyLoginBox,
  type AgyLoginBox,
} from '@/modules/quota/accounts/agy-login-linux.js';
import { REMOVE } from '@/modules/quota/accounts/index.js';
import { isAgyFileStorageForced } from '@/modules/quota/accounts/native.js';
import { systemRing } from '@/modules/quota/accounts/keyring.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import {
  applySystemProxyToEnv,
  defaultIsCommandInstalled,
  type SystemProxySettings,
} from '@/modules/quota/quota.collectors.js';
import {
  normalizeQuotaError,
  QuotaControlError,
  type QuotaAccountVaultPort,
} from '@/modules/quota/quota.vault-port.js';
import { buildAugmentedCliEnv } from '@/shared/cli-paths.js';

export const DEFAULT_OFFICIAL_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_OFFICIAL_LOGIN_STARTUP_CAPTURE_MS = 12_000;
const DEFAULT_KILL_GRACE_MS = 1_500;
const COMPLETED_FLOW_RETENTION_MS = 10 * 60 * 1000;
const MAX_RETAINED_FLOWS = 50;
const MAX_OUTPUT_BUFFER_CHARS = 32 * 1024;
const CAPTURE_FILE_POLL_INTERVAL_MS = 80;
const LOOPBACK_CALLBACK_TIMEOUT_MS = 10_000;

export const AGY_GATEWAY_ENABLED_LOGIN_MESSAGE =
  '当前 AGY 正在使用第三方网关，无法直接发起 Google 登录。请先切回官方号或停用网关后再添加。';
export const AGY_MULTI_PLAN_LOGIN_MESSAGE =
  '该 Google 账号包含多个计费套餐，请在普通终端运行 agy login 手动选择套餐。';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const LOCAL_BROWSER_STRIP_ENV_KEYS = [
  'SSH_CONNECTION',
  'SSH_CLIENT',
  'SSH_TTY',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
] as const;

const PROVIDER_DISPLAY_NAMES: Record<QuotaPoolProviderId, string> = {
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude Code',
};

export type OfficialLoginProcessHandle = {
  pid?: number;
  stdout: Readable | null;
  stderr: Readable | null;
  stdin: Writable | null;
  onExit: (listener: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
  onError: (listener: (error: Error) => void) => void;
  killTree: () => void;
};

export type OfficialLoginSpawnRequest = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  provider: QuotaPoolProviderId;
  mode: QuotaOfficialLoginMode;
};

export type OfficialLoginRunner = (
  request: OfficialLoginSpawnRequest,
) => OfficialLoginProcessHandle;

export type OfficialLoginOptions = {
  /** Injectable process runner for deterministic tests without spawning real OAuth CLIs. */
  spawnLoginProcess?: OfficialLoginRunner;
  /** Injectable loopback HTTP forwarder for Claude `paste_code` callback URL tests. */
  forwardLoopbackCallback?: (url: string, timeoutMs: number) => Promise<{ statusCode: number }>;
  /** Flow auto-expiration timeout in milliseconds (default 300_000 = 5 minutes). */
  flowTimeoutMs?: number;
  /** How long POST /login/start waits for authUrl/userCode before returning 201 pending (default 12_000ms). */
  startupCaptureTimeoutMs?: number;
  /** Grace period between SIGTERM and SIGKILL on Unix process-group termination (default 1_500ms). */
  killGraceMs?: number;
  /** Injectable cleanup hook for temporary macOS Claude keychain items. */
  cleanupTempClaudeKeyring?: (tempDir: string) => void;
};

export type OfficialLoginManagerDeps = {
  isProviderIsolated?: (provider: QuotaPoolProviderId) => boolean;
  canSetDefault?: (provider: QuotaPoolProviderId) => boolean;
  onStandbyChanged?: (provider: QuotaPoolProviderId, revision: number) => void;
  getDataDir?: () => string;
  getLocalNodeId: () => string;
  getLocalPlatform: () => string;
  homeDir: string;
  env?: NodeJS.ProcessEnv;
  now: () => Date;
  vault: QuotaAccountVaultPort | null;
  isCommandInstalled?: (commands: readonly string[]) => boolean;
  readSystemProxy?: () => Promise<SystemProxySettings | null>;
  withProviderLock: <T>(provider: QuotaPoolProviderId, fn: () => Promise<T>) => Promise<T>;
  onAccountActivated: (input: {
    provider: QuotaPoolProviderId;
    previousAccountId: string | null;
    previousAccountLabel: string | null;
    targetAccountId: string;
    targetIdentityKey: string | null;
    targetAccountLabel: string;
    revision: number;
  }) => Promise<QuotaSessionReopenResponse | null> | QuotaSessionReopenResponse | null | void;
  bumpProviderEpoch: (provider: QuotaPoolProviderId) => void;
  refreshProviderSnapshot: (provider: QuotaPoolProviderId) => Promise<ProviderQuotaSnapshot | null>;
  options?: OfficialLoginOptions;
};

type InternalFlowRecord = {
  flowId: string;
  nodeId: string;
  provider: QuotaPoolProviderId;
  mode: QuotaOfficialLoginMode;
  state: QuotaOfficialLoginState;
  authUrl: string | null;
  userCode: string | null;
  supportsPaste: boolean;
  expiresAt: string;
  expiresAtMs: number;
  finishedAtMs: number | null;
  message: string | null;
  account: QuotaAccountSummary | null;
  revision: number | undefined;
  snapshot: ProviderQuotaSnapshot | null;
  autoReopen: QuotaSessionReopenResponse | null;
  expectedState: string | null;
  expectedCallbackPort: number | null;
  expectedCallbackPath: string | null;
  preLoginRevision?: number;
  preLoginAccountId: string | null;
  preLoginAccountLabel: string | null;
  handle: OfficialLoginProcessHandle | null;
  shimDir: string | null;
  tempLoginDir: string | null;
  agyBox: AgyLoginBox | null;
  captureFilePath: string | null;
  capturePollTimer: ReturnType<typeof setInterval> | null;
  expireTimer: ReturnType<typeof setTimeout> | null;
  outputBuffer: string;
  cleanedUp: boolean;
  finalizing: Promise<void> | null;
  startupWaiters: Array<() => void>;
};

export function stripAnsiCodes(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '');
}

/**
 * Strictly validates an official OAuth authorize URL against per-provider HTTPS allowlists.
 * Rejects non-HTTPS schemes, embedded credentials, whitespace/control chars, and any foreign host/path.
 */
export function validateOfficialAuthUrl(
  provider: QuotaPoolProviderId,
  rawCandidate: string,
): string | null {
  const cleaned = stripAnsiCodes(rawCandidate).trim().replace(/[.,;)>\]'"`]+$/, '');
  if (!cleaned || cleaned.length > 4096 || /[\s\p{C}]/u.test(cleaned)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (provider === 'agy') {
    if (host !== 'accounts.google.com') return null;
    if (!parsed.pathname.startsWith('/o/oauth2/')) return null;
    return parsed.href;
  }
  if (provider === 'codex') {
    if (host !== 'auth.openai.com') return null;
    return parsed.href;
  }
  if (provider === 'claude') {
    if (host === 'claude.com' && parsed.pathname === '/cai/oauth/authorize' && !parsed.port) {
      return parsed.href;
    }
    if (
      host !== 'claude.ai'
      && host !== 'console.anthropic.com'
      && host !== 'platform.claude.com'
    ) {
      return null;
    }
    return parsed.href;
  }
  return null;
}

function isCompletePkceAuthUrl(url: string): boolean {
  try {
    const p = new URL(url).searchParams;
    return Boolean(
      p.get('state')
      && p.get('code_challenge')
      && p.get('code_challenge_method') === 'S256'
      && p.get('redirect_uri')
      && p.getAll('state').length === 1,
    );
  } catch {
    return false;
  }
}

function scoreAllowlistedAuthUrl(provider: QuotaPoolProviderId, url: string): number {
  if (isCompletePkceAuthUrl(url)) return 4;
  try {
    const parsed = new URL(url);
    const p = parsed.searchParams;
    const hasSingleState = Boolean(p.get('state') && p.getAll('state').length === 1);
    if (hasSingleState && p.get('redirect_uri')) return 3;
    if (
      (provider === 'codex' && parsed.pathname.includes('/codex/device'))
      || (provider !== 'claude' && hasSingleState)
    ) {
      return 2;
    }
    return 1;
  } catch {
    return 0;
  }
}

export function extractAllowlistedAuthUrl(
  provider: QuotaPoolProviderId,
  rawText: string,
  options?: { requireTerminator?: boolean; requirePkce?: boolean; minScore?: number },
): string | null {
  const cleaned = stripAnsiCodes(rawText);
  const pattern = options?.requireTerminator
    ? /https:\/\/[^\s"'<>`]+(?=[\s"'<>`])/g
    : /https:\/\/[^\s"'<>`]+/g;
  const matches = cleaned.match(pattern);
  if (!matches) return null;
  const minScore = options?.minScore ?? 1;
  let bestUrl: string | null = null;
  let bestScore = -1;
  for (const candidate of matches) {
    const validated = validateOfficialAuthUrl(provider, candidate);
    if (!validated) continue;
    if (options?.requirePkce && !isCompletePkceAuthUrl(validated)) continue;
    const score = scoreAllowlistedAuthUrl(provider, validated);
    if (score < minScore) continue;
    if (score > bestScore) {
      bestScore = score;
      bestUrl = validated;
      if (score >= 4) return bestUrl;
    }
  }
  return bestUrl;
}

export function extractDeviceUserCode(
  rawText: string,
  options?: { requireTerminator?: boolean },
): string | null {
  const withoutUrls = stripAnsiCodes(rawText).replace(/https?:\/\/[^\s"'<>`]+/g, ' ');
  const labeledPattern = options?.requireTerminator
    ? /(?:code|验证码|enter(?:\s+this)?(?:\s+one-time)?\s+code)[^A-Z0-9\n]{0,24}\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})(?=[\s.,;)\]}'"`])/i
    : /(?:code|验证码|enter(?:\s+this)?(?:\s+one-time)?\s+code)[^A-Z0-9\n]{0,24}\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/i;
  const labeled = labeledPattern.exec(withoutUrls);
  if (labeled?.[1]) {
    return labeled[1].toUpperCase();
  }
  const lines = withoutUrls.split(/\r?\n/);
  const limit = options?.requireTerminator ? Math.max(0, lines.length - 1) : lines.length;
  for (let i = 0; i < limit; i += 1) {
    const standalone = /^\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\s*$/.exec(lines[i]!);
    if (standalone?.[1] && /[0-9]/.test(standalone[1])) {
      return standalone[1];
    }
  }
  return null;
}

function resolvePlatform(raw: string): NodeJS.Platform {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') return raw;
  return process.platform;
}

function resolveEffectiveMode(
  provider: QuotaPoolProviderId,
  requested: 'auto' | QuotaOfficialLoginMode | undefined,
  isRemoteProxy: boolean,
): QuotaOfficialLoginMode {
  const mode = !requested || requested === 'auto'
    ? (isRemoteProxy ? (provider === 'codex' ? 'device_code' : 'paste_code') : 'browser')
    : requested;

  if (provider === 'agy' && mode === 'device_code') {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', 'AGY 不支持设备码登录模式');
  }
  if (provider === 'codex' && mode === 'paste_code') {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', 'Codex 请使用浏览器登录或设备码登录模式');
  }
  if (provider === 'claude' && mode === 'device_code') {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', 'Claude Code 不支持设备码登录模式');
  }
  return mode;
}

function buildLoginCliCommand(
  provider: QuotaPoolProviderId,
  mode: QuotaOfficialLoginMode,
): { command: string; args: string[] } {
  if (provider === 'agy') {
    return { command: 'agy', args: mode === 'paste_code' ? ['login', '--no-browser'] : ['login'] };
  }
  if (provider === 'codex') {
    return { command: 'codex', args: mode === 'device_code' ? ['login', '--device-auth'] : ['login'] };
  }
  return { command: 'claude', args: ['auth', 'login', '--claudeai'] };
}

function deleteEnvKeys(env: NodeJS.ProcessEnv, keys: readonly string[], caseInsensitive: boolean): void {
  if (!caseInsensitive) {
    for (const key of keys) {
      delete env[key];
    }
    return;
  }
  const lowerSet = new Set(keys.map((k) => k.toLowerCase()));
  for (const existing of Object.keys(env)) {
    if (lowerSet.has(existing.toLowerCase())) {
      delete env[existing];
    }
  }
}

function deleteEnvPrefixes(env: NodeJS.ProcessEnv, prefixes: readonly string[]): void {
  const upperPrefixes = prefixes.map((p) => p.toUpperCase());
  for (const existing of Object.keys(env)) {
    const upper = existing.toUpperCase();
    if (upperPrefixes.some((p) => upper.startsWith(p))) {
      delete env[existing];
    }
  }
}

function prependPathDir(env: NodeJS.ProcessEnv, dir: string, platform: NodeJS.Platform): void {
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = platform === 'win32'
    ? (Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH')
    : 'PATH';
  const current = env[pathKey] ?? '';
  env[pathKey] = current ? `${dir}${sep}${current}` : dir;
}

function resolveWindowsExecutable(command: string, env: NodeJS.ProcessEnv): { file: string; isCmd: boolean } {
  if (/[\\/]/.test(command)) {
    return { file: command, isCmd: /\.(?:cmd|bat)$/i.test(command) };
  }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const pathEntries = (env[pathKey] ?? '').split(';').map((p) => p.trim()).filter(Boolean);
  const exts = ['.exe', '.cmd', '.bat'];
  for (const dir of pathEntries) {
    for (const ext of exts) {
      const candidate = path.join(dir, command.endsWith(ext) ? command : `${command}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) {
          return { file: candidate, isCmd: ext !== '.exe' };
        }
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return { file: command, isCmd: false };
}

function createDefaultRunner(killGraceMs: number): OfficialLoginRunner {
  return (request) => {
    const isWin = request.platform === 'win32' && process.platform === 'win32';
    let child;
    if (isWin) {
      const resolved = resolveWindowsExecutable(request.command, request.env);
      if (resolved.isCmd) {
        const comspec = request.env.ComSpec || process.env.ComSpec || 'cmd.exe';
        child = spawn(comspec, ['/d', '/s', '/c', resolved.file, ...request.args], {
          cwd: request.cwd,
          env: request.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        child = spawn(resolved.file, request.args, {
          cwd: request.cwd,
          env: request.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      }
    } else {
      child = spawn(request.command, request.args, {
        cwd: request.cwd,
        env: request.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        windowsHide: true,
      });
    }

    let exited = false;
    child.once('exit', () => {
      exited = true;
    });

    const killTree = () => {
      if (exited) return;
      const pid = child.pid;
      if (isWin) {
        if (typeof pid === 'number' && pid > 0) {
          try {
            const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
            killer.on('error', () => {
              try { child.kill(); } catch { /* ignore */ }
            });
            return;
          } catch {
            // Fall through to direct child.kill().
          }
        }
        try { child.kill(); } catch { /* ignore */ }
        return;
      }

      if (typeof pid === 'number' && pid > 0) {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
        const forceTimer = setTimeout(() => {
          if (exited) return;
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }, killGraceMs);
        forceTimer.unref();
      } else {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    };

    return {
      pid: child.pid,
      stdout: child.stdout,
      stderr: child.stderr,
      stdin: child.stdin,
      onExit: (listener) => {
        child.once('exit', listener);
      },
      onError: (listener) => {
        child.once('error', listener);
      },
      killTree,
    };
  };
}

function defaultForwardLoopbackCallback(urlStr: string, timeoutMs: number): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(new Error('INVALID_CALLBACK_URL'));
      return;
    }
    const port = Number(parsed.port);
    if (
      parsed.protocol !== 'http:'
      || !['localhost', '127.0.0.1'].includes(parsed.hostname.toLowerCase())
      || !Number.isInteger(port)
      || port <= 0
      || port > 65535
    ) {
      reject(new Error('INVALID_CALLBACK_URL'));
      return;
    }

    // Always connect directly to 127.0.0.1 (no proxy / bypassProxy semantics).
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Host: `${parsed.hostname}:${port}`,
          Connection: 'close',
        },
      },
      (res) => {
        res.resume();
        res.once('end', () => {
          resolve({ statusCode: res.statusCode ?? 200 });
        });
      },
    );
    req.once('timeout', () => {
      req.destroy(new Error('LOOPBACK_TIMEOUT'));
    });
    req.once('error', reject);
    req.end();
  });
}

function isAgyGatewayEnabledOnDisk(homeDir: string): boolean {
  const configPath = path.join(homeDir, '.gemini', 'config', 'config.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as { gateway?: { enabled?: unknown } } | null;
    return parsed?.gateway?.enabled === true;
  } catch {
    return false;
  }
}

function createBrowserSuppressionShim(
  provider: QuotaPoolProviderId,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { shimDir: string; captureFilePath: string } {
  const shimDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-login-shim-')));
  if (process.platform !== 'win32') {
    try { fs.chmodSync(shimDir, 0o700); } catch { /* ignore */ }
  }
  const captureFilePath = path.join(shimDir, 'captured-url.txt');
  env.FRIDAY_LOGIN_CAPTURE_FILE = captureFilePath;

  if (platform !== 'win32') {
    const unixScript = [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    http://*|https://*)',
      '      if [ -n "$FRIDAY_LOGIN_CAPTURE_FILE" ]; then',
      '        printf "%s\\n" "$arg" >> "$FRIDAY_LOGIN_CAPTURE_FILE"',
      '      fi',
      '      ;;',
      '  esac',
      'done',
      'exit 0',
      '',
    ].join('\n');

    for (const name of ['open', 'xdg-open', 'capture-browser.sh']) {
      const target = path.join(shimDir, name);
      fs.writeFileSync(target, unixScript, { mode: 0o700 });
    }
    prependPathDir(env, shimDir, platform);
    env.BROWSER = path.join(shimDir, 'capture-browser.sh');
  } else if (provider === 'agy') {
    // Suppress Go `rundll32 url.dll,FileProtocolHandler <url>` without interfering with `cmd`/`node`.
    // Use DisableDelayedExpansion + shift + EnableDelayedExpansion so `=`, `,`, `&`, `|`, and `!`
    // inside OAuth query strings are preserved verbatim and NEVER parsed as cmd command separators.
    const winScript = [
      '@echo off',
      'setlocal EnableExtensions DisableDelayedExpansion',
      ':loop',
      'if "%~1"=="" goto :eof',
      'set "arg=%~1"',
      'setlocal EnableDelayedExpansion',
      'if /i "!arg:~0,8!"=="https://" (',
      '  >>"%FRIDAY_LOGIN_CAPTURE_FILE%" echo(!arg!',
      ') else if /i "!arg:~0,7!"=="http://" (',
      '  >>"%FRIDAY_LOGIN_CAPTURE_FILE%" echo(!arg!',
      ')',
      'endlocal',
      'shift',
      'goto :loop',
      '',
    ].join('\r\n');
    fs.writeFileSync(path.join(shimDir, 'rundll32.cmd'), winScript, { mode: 0o600 });
    prependPathDir(env, shimDir, platform);
  } else {
    // For Codex / Claude on Windows, point BROWSER to a nonexistent private path so the CLI
    // does not pop a host browser window while still printing the authorize URL to stdout/stderr.
    env.BROWSER = path.join(shimDir, 'friday-noop-browser.exe');
  }

  return { shimDir, captureFilePath };
}

function classifyFailureMessage(provider: QuotaPoolProviderId, output: string): {
  code: 'QUOTA_LOGIN_UNAVAILABLE';
  status: number;
  message: string;
} {
  if (provider === 'agy' && output.includes('Enter plan number (')) {
    return {
      code: 'QUOTA_LOGIN_UNAVAILABLE',
      status: 400,
      message: AGY_MULTI_PLAN_LOGIN_MESSAGE,
    };
  }
  if (/\b(?:EADDRINUSE|address already in use|port\s+1455|1455\b.*(?:in use|busy|bind))/i.test(output)) {
    return {
      code: 'QUOTA_LOGIN_UNAVAILABLE',
      status: 400,
      message: '本地回调端口已被占用，请稍后重试或改用设备码/粘贴回调模式登录。',
    };
  }
  if (/\b(?:invalid_grant|invalid\s+(?:authorization\s+)?code|state\s+mismatch)\b/i.test(output)) {
    return {
      code: 'QUOTA_LOGIN_UNAVAILABLE',
      status: 400,
      message: '授权码无效或已过期，请重新发起官方登录。',
    };
  }
  if (/\b(?:ETIMEDOUT|ENOTFOUND|ECONNREFUSED|ECONNRESET|TLS|certificate|proxy)\b/i.test(output)) {
    return {
      code: 'QUOTA_LOGIN_UNAVAILABLE',
      status: 503,
      message: '无法连接到官方登录服务，请检查网络或代理设置后重试。',
    };
  }
  return {
    code: 'QUOTA_LOGIN_UNAVAILABLE',
    status: 400,
    message: '官方登录未完成，请重试或改用普通终端手动登录。',
  };
}

function isPortOccupiedError(output: string): boolean {
  return /\b(?:EADDRINUSE|address already in use|port\s+1455|1455\b.*(?:in use|busy|bind))/i.test(output);
}

/**
 * Manages short-lived one-click official CLI OAuth login flows for AGY, Codex, and Claude Code.
 */
export function createOfficialLoginManager(deps: OfficialLoginManagerDeps) {
  const flowTimeoutMs = deps.options?.flowTimeoutMs ?? DEFAULT_OFFICIAL_LOGIN_TIMEOUT_MS;
  const startupCaptureTimeoutMs =
    deps.options?.startupCaptureTimeoutMs ?? DEFAULT_OFFICIAL_LOGIN_STARTUP_CAPTURE_MS;
  const killGraceMs = deps.options?.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const runner = deps.options?.spawnLoginProcess ?? createDefaultRunner(killGraceMs);
  const forwardLoopback = deps.options?.forwardLoopbackCallback ?? defaultForwardLoopbackCallback;
  const hasInjectedRunner = Boolean(deps.options?.spawnLoginProcess);

  const flowsById = new Map<string, InternalFlowRecord>();
  const activeFlowByProvider = new Map<QuotaPoolProviderId, InternalFlowRecord>();
  const startingProviders = new Set<QuotaPoolProviderId>();

  function toSnapshot(flow: InternalFlowRecord): QuotaOfficialLoginFlowSnapshot {
    return {
      ok: true,
      flowId: flow.flowId,
      nodeId: flow.nodeId,
      provider: flow.provider,
      mode: flow.mode,
      state: flow.state,
      authUrl: flow.authUrl,
      userCode: flow.userCode,
      supportsPaste: flow.supportsPaste,
      expiresAt: flow.expiresAt,
      ...(flow.message !== null ? { message: flow.message } : { message: null }),
      ...(flow.state === 'completed'
        ? {
            account: flow.account,
            ...(flow.revision !== undefined ? { revision: flow.revision } : {}),
            snapshot: flow.snapshot,
            ...(flow.autoReopen !== null ? { autoReopen: flow.autoReopen } : {}),
          }
        : {}),
    };
  }

  function wakeStartupWaiters(flow: InternalFlowRecord): void {
    const waiters = flow.startupWaiters.splice(0);
    for (const wake of waiters) {
      wake();
    }
  }

  function clearFlowTimers(flow: InternalFlowRecord): void {
    if (flow.capturePollTimer) {
      clearInterval(flow.capturePollTimer);
      flow.capturePollTimer = null;
    }
    if (flow.expireTimer) {
      clearTimeout(flow.expireTimer);
      flow.expireTimer = null;
    }
  }

  const isFlowIsolated = (provider: QuotaPoolProviderId): boolean => (
    deps.isProviderIsolated
      ? deps.isProviderIsolated(provider)
      : getProviderAccountPoolCapabilities(provider, resolvePlatform(deps.getLocalPlatform())).isolatedOfficialLogin
  );

  function cleanupFlowResources(flow: InternalFlowRecord, options?: { keepTempLoginDir?: boolean }): void {
    clearFlowTimers(flow);
    if (flow.shimDir) {
      try {
        fs.rmSync(flow.shimDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      flow.shimDir = null;
      flow.captureFilePath = null;
    }
    if (flow.tempLoginDir && !options?.keepTempLoginDir) {
      flow.agyBox?.close();
      flow.agyBox = null;
      const dirToClean = flow.tempLoginDir;
      flow.tempLoginDir = null;
      const platform = resolvePlatform(deps.getLocalPlatform());
      if (flow.provider === 'claude' && deps.options?.cleanupTempClaudeKeyring) {
        try { deps.options.cleanupTempClaudeKeyring(dirToClean); } catch { /* ignore */ }
      } else if (flow.provider === 'claude' && platform === 'darwin' && process.platform === 'darwin' && !hasInjectedRunner) {
        try {
          const suffix = '-' + createHash('sha256').update(dirToClean).digest('hex').slice(0, 8);
          const slot = systemRing('Claude Code-credentials' + suffix, os.userInfo().username);
          const existing = slot.read();
          if (existing !== null) slot.replace(existing, null);
        } catch {
          // Best-effort macOS temporary keychain cleanup.
        }
      }
      try {
        fs.rmSync(dirToClean, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
    flow.cleanedUp = true;
  }

  function releaseActiveSlot(flow: InternalFlowRecord): void {
    if (activeFlowByProvider.get(flow.provider) === flow) {
      activeFlowByProvider.delete(flow.provider);
    }
  }

  function pruneOldFlows(): void {
    const nowMs = deps.now().getTime();
    for (const [id, flow] of flowsById.entries()) {
      if (flow.state === 'pending' && nowMs >= flow.expiresAtMs) {
        expireFlow(flow);
      } else if (
        flow.state !== 'pending'
        && flow.finishedAtMs !== null
        && nowMs - flow.finishedAtMs > COMPLETED_FLOW_RETENTION_MS
      ) {
        flowsById.delete(id);
      }
    }
    while (flowsById.size > MAX_RETAINED_FLOWS) {
      const oldest = flowsById.keys().next().value;
      if (!oldest) break;
      const candidate = flowsById.get(oldest);
      if (candidate?.state === 'pending') break;
      flowsById.delete(oldest);
    }
  }

  async function restoreOriginalLoginIfCleared(flow: InternalFlowRecord): Promise<void> {
    if (isFlowIsolated(flow.provider) || flow.provider !== 'agy' || !flow.preLoginAccountId || !deps.vault) {
      return;
    }
    try {
      await deps.withProviderLock(flow.provider, async () => {
        if (!deps.vault || !flow.preLoginAccountId) return;
        const pool = await deps.vault.getProviderPoolState(flow.provider);
        if (pool.activeIdentityKey === null) {
          await deps.vault.activateAccount({
            provider: flow.provider,
            accountId: flow.preLoginAccountId,
          });
          deps.bumpProviderEpoch(flow.provider);
        }
      });
    } catch {
      // Best-effort restore; original account remains safely persisted in the encrypted vault.
    }
  }

  function expireFlow(flow: InternalFlowRecord): void {
    if (flow.state !== 'pending') return;
    flow.state = 'expired';
    flow.message = '登录已超时（5 分钟），请重新发起官方登录。';
    flow.finishedAtMs = deps.now().getTime();
    releaseActiveSlot(flow);
    try { flow.handle?.killTree(); } catch { /* ignore */ }
    cleanupFlowResources(flow);
    wakeStartupWaiters(flow);
    void restoreOriginalLoginIfCleared(flow);
  }

  function captureAuthMetadataFromUrl(flow: InternalFlowRecord, urlStr: string): void {
    try {
      const parsed = new URL(urlStr);
      const stateParam = parsed.searchParams.get('state');
      if (stateParam) {
        flow.expectedState = stateParam;
      }
      const redirectUri = parsed.searchParams.get('redirect_uri');
      if (redirectUri) {
        const redirectParsed = new URL(redirectUri);
        if (
          redirectParsed.protocol === 'http:'
          && ['localhost', '127.0.0.1'].includes(redirectParsed.hostname.toLowerCase())
          && redirectParsed.port
        ) {
          const port = Number(redirectParsed.port);
          if (Number.isInteger(port) && port > 0 && port <= 65535) {
            flow.expectedCallbackPort = port;
            flow.expectedCallbackPath = redirectParsed.pathname || '/callback';
          }
        }
      }
    } catch {
      // Ignore unparseable metadata; URL itself already passed strict allowlist.
    }
  }

  function minReadyScore(flow: InternalFlowRecord): number {
    if (flow.mode === 'device_code') return 2;
    if (flow.provider === 'claude') return hasInjectedRunner ? 3 : 4;
    return 2;
  }

  function isFlowAuthReady(flow: InternalFlowRecord): boolean {
    if (!flow.authUrl) return false;
    return scoreAllowlistedAuthUrl(flow.provider, flow.authUrl) >= minReadyScore(flow);
  }

  function ingestOutputText(
    flow: InternalFlowRecord,
    rawChunk: string,
    options?: { allowEof?: boolean },
  ): void {
    if (flow.state !== 'pending') return;
    if (rawChunk) {
      const cleaned = stripAnsiCodes(rawChunk);
      flow.outputBuffer = (flow.outputBuffer + cleaned).slice(-MAX_OUTPUT_BUFFER_CHARS);
    }

    if (flow.provider === 'agy' && flow.outputBuffer.includes('Enter plan number (')) {
      flow.state = 'failed';
      flow.message = AGY_MULTI_PLAN_LOGIN_MESSAGE;
      flow.finishedAtMs = deps.now().getTime();
      releaseActiveSlot(flow);
      try { flow.handle?.killTree(); } catch { /* ignore */ }
      cleanupFlowResources(flow);
      wakeStartupWaiters(flow);
      void restoreOriginalLoginIfCleared(flow);
      return;
    }

    const requireTerminator = !options?.allowEof;
    const requiredScore = minReadyScore(flow);

    if (!flow.authUrl || !isCompletePkceAuthUrl(flow.authUrl)) {
      const url = extractAllowlistedAuthUrl(flow.provider, flow.outputBuffer, {
        requireTerminator,
        minScore: requiredScore,
      });
      if (url && (!flow.authUrl || scoreAllowlistedAuthUrl(flow.provider, url) > scoreAllowlistedAuthUrl(flow.provider, flow.authUrl))) {
        flow.authUrl = url;
        captureAuthMetadataFromUrl(flow, url);
      }
    }

    if (flow.provider === 'codex' && flow.mode === 'device_code' && !flow.userCode) {
      const code = extractDeviceUserCode(flow.outputBuffer, { requireTerminator });
      if (code) {
        flow.userCode = code;
      }
    }

    const authReady = isFlowAuthReady(flow);
    const ready = flow.mode === 'device_code'
      ? Boolean(authReady && flow.userCode)
      : authReady;
    if (ready) {
      const captureComplete = flow.mode === 'device_code' || isCompletePkceAuthUrl(flow.authUrl!);
      if (captureComplete && flow.capturePollTimer) {
        clearInterval(flow.capturePollTimer);
        flow.capturePollTimer = null;
      }
      wakeStartupWaiters(flow);
    }
  }

  function pollCaptureFile(flow: InternalFlowRecord): void {
    if (flow.state !== 'pending' || !flow.captureFilePath) return;
    if (flow.authUrl && (flow.mode === 'device_code' || isCompletePkceAuthUrl(flow.authUrl))) return;
    try {
      const content = fs.readFileSync(flow.captureFilePath, 'utf8');
      if (content) {
        ingestOutputText(flow, content, { allowEof: true });
      }
    } catch {
      // Capture file not written yet.
    }
  }

  async function finalizeSuccessfulExit(flow: InternalFlowRecord): Promise<void> {
    if (flow.state !== 'pending') return;
    try {
      const isolated = isFlowIsolated(flow.provider);
      if (isolated || flow.provider === 'claude' || flow.provider === 'codex') {
        const provider = flow.provider;
        if (!deps.vault?.importOfficialProfile || !flow.tempLoginDir) {
          throw new QuotaControlError('QUOTA_VAULT_UNAVAILABLE', '本机账号存储模块尚未就绪，无法导入官方登录。');
        }
        const sourceEnv: NodeJS.ProcessEnv = flow.agyBox?.env ?? {
          ...(deps.env ?? process.env),
          [provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: flow.tempLoginDir,
        };
        let autoReopen: QuotaSessionReopenResponse | null = null;
        const imported = await deps.withProviderLock(provider, async () => {
          if (flow.state !== 'pending') throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', '本次登录已结束。');
          const result = await deps.vault!.importOfficialProfile!({
            provider,
            sourceEnv,
            expectedRevision: flow.preLoginRevision,
            addOnly: isolated,
            activateIfUnconfigured: Boolean(isolated && deps.canSetDefault?.(provider)),
          });
          const activeChanged = result.account.isActive
            && !result.renewedInPlace
            && result.previousAccountId !== result.account.id;
          if (isolated && !activeChanged) {
            deps.onStandbyChanged?.(provider, result.revision);
          } else {
            deps.bumpProviderEpoch(provider);
          }
          if (activeChanged) {
            const reopenRes = await deps.onAccountActivated({
              provider,
              previousAccountId: result.previousAccountId,
              previousAccountLabel: result.previousAccountLabel,
              targetAccountId: result.account.id,
              targetIdentityKey: result.account.identityKey ?? null,
              targetAccountLabel: result.account.label,
              revision: result.revision,
            });
            autoReopen = reopenRes ?? null;
          }
          return result;
        });

        cleanupFlowResources(flow);

        const snapshot = await deps.refreshProviderSnapshot(provider);
        const updatedAccount =
          snapshot?.accountPool?.accounts.find((a) => a.id === imported.account.id) ?? imported.account;
        if (flow.state !== 'pending') return;
        flow.account = updatedAccount;
        flow.revision = snapshot?.accountPool?.revision ?? imported.revision;
        flow.snapshot = snapshot;
        flow.autoReopen = autoReopen;
        flow.state = 'completed';
        flow.message = null;
        flow.finishedAtMs = deps.now().getTime();
        releaseActiveSlot(flow);
        wakeStartupWaiters(flow);
        return;
      }

      // Non-isolated AGY (macOS/Windows/headless Linux): auto-record / sync agyStorage via prepareQuotaCollection.
      let preparedAccount: QuotaAccountSummary | null = null;
      let preparedRevision: number | undefined;
      let autoReopen: QuotaSessionReopenResponse | null = null;
      if (deps.vault) {
        await deps.withProviderLock(flow.provider, async () => {
          const prepared = deps.vault!.prepareQuotaCollection
            ? await deps.vault!.prepareQuotaCollection(flow.provider)
            : { pool: await deps.vault!.getProviderPoolState(flow.provider) };
          deps.bumpProviderEpoch(flow.provider);
          preparedRevision = prepared.pool.revision;
          preparedAccount =
            prepared.pool.accounts.find((a) => a.id === prepared.pool.activeAccountId) ?? null;
          if (preparedAccount && preparedAccount.id !== flow.preLoginAccountId) {
            const reopenRes = await deps.onAccountActivated({
              provider: flow.provider,
              previousAccountId: flow.preLoginAccountId,
              previousAccountLabel: flow.preLoginAccountLabel,
              targetAccountId: preparedAccount.id,
              targetIdentityKey: preparedAccount.identityKey ?? null,
              targetAccountLabel: preparedAccount.label,
              revision: prepared.pool.revision,
            });
            autoReopen = reopenRes ?? null;
          }
        });
      }

      cleanupFlowResources(flow);

      const snapshot = await deps.refreshProviderSnapshot(flow.provider);
      const activeAccount =
        snapshot?.accountPool?.accounts.find((a) => a.id === snapshot.accountPool?.activeAccountId)
        ?? preparedAccount;
      if (flow.state !== 'pending') return;

      if (!activeAccount && (!snapshot || snapshot.status === 'unconfigured')) {
        flow.state = 'failed';
        flow.message = '未检测到新的官方登录凭证，请重新登录。';
        flow.finishedAtMs = deps.now().getTime();
        releaseActiveSlot(flow);
        wakeStartupWaiters(flow);
        return;
      }

      flow.account = activeAccount ?? null;
      flow.revision = snapshot?.accountPool?.revision ?? preparedRevision;
      flow.snapshot = snapshot;
      flow.autoReopen = autoReopen;
      flow.state = 'completed';
      flow.message = null;
      flow.finishedAtMs = deps.now().getTime();
      releaseActiveSlot(flow);
      wakeStartupWaiters(flow);
    } catch (error) {
      cleanupFlowResources(flow);
      if (flow.state !== 'pending') return;
      const normalized = normalizeQuotaError(error);
      flow.state = 'failed';
      flow.message = normalized.message;
      flow.finishedAtMs = deps.now().getTime();
      releaseActiveSlot(flow);
      wakeStartupWaiters(flow);
    }
  }

  async function startLogin(
    input: QuotaOfficialLoginStartRequest & { isRemoteProxy?: boolean },
  ): Promise<QuotaOfficialLoginFlowSnapshot> {
    pruneOldFlows();

    const provider = input.provider;
    const existing = activeFlowByProvider.get(provider);
    if (startingProviders.has(provider) || (existing && existing.state === 'pending')) {
      throw new QuotaControlError(
        'QUOTA_LOGIN_IN_PROGRESS',
        '该引擎已有正在进行的官方登录，请先完成或取消当前登录。',
      );
    }

    startingProviders.add(provider);
    let flow: InternalFlowRecord | null = null;
    let spawnError: Error | null = null;
    try {
      const mode = resolveEffectiveMode(provider, input.mode, Boolean(input.isRemoteProxy));
      const platform = resolvePlatform(deps.getLocalPlatform());

      // Check CLI availability before touching vault or spawning.
      const installed = deps.isCommandInstalled
        ? deps.isCommandInstalled([provider])
        : (hasInjectedRunner ? true : defaultIsCommandInstalled([provider], { env: deps.env, platform }));
      if (!installed) {
        throw new QuotaControlError(
          'QUOTA_LOGIN_UNAVAILABLE',
          `未检测到 ${PROVIDER_DISPLAY_NAMES[provider]} CLI，请先安装后再发起官方登录。`,
          { status: 503 },
        );
      }

      const isolated = isFlowIsolated(provider);

      // AGY fast-fail when Enterprise Gateway is currently enabled (only when AGY cannot run isolated).
      if (!isolated && provider === 'agy' && isAgyGatewayEnabledOnDisk(deps.homeDir)) {
        throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', AGY_GATEWAY_ENABLED_LOGIN_MESSAGE, { status: 400 });
      }

      // Pre-login safety: best-effort preserve current active login in the encrypted vault before spawning.
      if ((isolated || provider === 'codex' || provider === 'claude') && !deps.vault?.importOfficialProfile) {
        throw new QuotaControlError('QUOTA_VAULT_UNAVAILABLE', '本机账号存储模块尚未就绪，无法安全添加官方号。');
      }
      let preLoginRevision: number | undefined;
      let preLoginAccountId: string | null = null;
      let preLoginAccountLabel: string | null = null;
      if (deps.vault) {
        try {
          const prepared = deps.vault.prepareQuotaCollection
            ? await deps.vault.prepareQuotaCollection(provider)
            : { pool: await deps.vault.getProviderPoolState(provider) };
          if (input.expectedRevision !== undefined && prepared.pool.revision !== input.expectedRevision) {
            throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号列表已变化，请刷新后重试。', {
              revision: prepared.pool.revision,
            });
          }
          if (isolated || provider === 'codex' || provider === 'claude') preLoginRevision = prepared.pool.revision;
          preLoginAccountId = prepared.pool.activeAccountId;
          preLoginAccountLabel =
            prepared.pool.accounts.find((a) => a.id === preLoginAccountId)?.label ?? null;
        } catch (error) {
          if (isolated || provider === 'codex' || provider === 'claude' || (error instanceof QuotaControlError && error.code === 'QUOTA_REVISION_CONFLICT')) {
            throw error;
          }
          // Best-effort backup; do not block adding a new official account when no prior login is capturable.
        }
      }

      // Prepare neutral cwd, isolated temp dirs, browser suppression shims, and sanitized subprocess env.
      const rawEnv: NodeJS.ProcessEnv = deps.env
        ? { ...buildAugmentedCliEnv({ env: deps.env, platform }) }
        : { ...buildAugmentedCliEnv({ platform }) };
      rawEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';

      await applySystemProxyToEnv(rawEnv, {
        platform,
        readSystemProxy: deps.readSystemProxy,
      });

      const isWin = platform === 'win32';
      const agyHostFileForced = !isolated && provider === 'agy'
        && isAgyFileStorageForced(deps.env ?? process.env, platform);
      deleteEnvKeys(rawEnv, REMOVE[provider], isWin);
      if (mode === 'browser') {
        deleteEnvKeys(rawEnv, LOCAL_BROWSER_STRIP_ENV_KEYS, isWin);
      }
      if (agyHostFileForced) {
        // Keep `agy login` aligned with the host's active AGY file-storage mode even in
        // local browser mode (where SSH_* is stripped so `agy login` still uses loopback OAuth).
        deleteEnvKeys(rawEnv, ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'], isWin);
        rawEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
      }

      let tempLoginDir: string | null = null;
      let agyBox: AgyLoginBox | null = null;
      let shimDir: string;
      let captureFilePath: string;
      try {
        const resolveTempAuthDataDir = () => (
          deps.getDataDir
            ? deps.getDataDir()
            : resolveFridayDataDir({ homeDir: deps.homeDir, env: deps.env })
        );
        if (provider === 'codex') {
          // codex login revokes the existing grant BEFORE launching its browser.
          // Never let the child see a previous grant, even if the user cancels.
          tempLoginDir = createIsolatedAuthTempDir({
            dataDir: resolveTempAuthDataDir(),
            prefix: 'codex-',
          });
          deleteEnvKeys(rawEnv, ['CODEX_HOME'], isWin);
          rawEnv.CODEX_HOME = tempLoginDir;
          fs.writeFileSync(path.join(tempLoginDir, 'config.toml'), 'cli_auth_credentials_store = "file"\n', {
            mode: 0o600, flag: 'wx',
          });
        } else if (provider === 'claude') {
          tempLoginDir = createIsolatedAuthTempDir({
            dataDir: resolveTempAuthDataDir(),
            prefix: 'claude-',
          });
          deleteEnvPrefixes(rawEnv, ['ANTHROPIC_', 'CLAUDE_CODE_']);
          deleteEnvKeys(rawEnv, ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDECODE'], true);
          rawEnv.CLAUDE_CONFIG_DIR = tempLoginDir;
        } else if (isolated && provider === 'agy') {
          tempLoginDir = createIsolatedAuthTempDir({
            dataDir: resolveTempAuthDataDir(),
            prefix: 'agy-',
            requireShortDbusSocket: true,
          });
          deleteEnvPrefixes(rawEnv, ['AGY_', 'GEMINI_', 'GOOGLE_', 'ANTIGRAVITY_']);
          deleteEnvKeys(rawEnv, ['DBUS_SESSION_BUS_ADDRESS', 'GNOME_KEYRING_CONTROL', 'SSH_AUTH_SOCK'], true);
          rawEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
          agyBox = await startAgyLoginBox(tempLoginDir, rawEnv);
          Object.assign(rawEnv, agyBox.env);
        }
        ({ shimDir, captureFilePath } = createBrowserSuppressionShim(provider, platform, rawEnv));
      } catch {
        agyBox?.close();
        if (tempLoginDir) {
          try { fs.rmSync(tempLoginDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', '无法建立独立登录目录，已停止本次授权。');
      }
      const cwd = (() => {
        try { return fs.realpathSync(os.tmpdir()); } catch { return os.tmpdir(); }
      })();

      const nowMs = deps.now().getTime();
      const expiresAtMs = nowMs + flowTimeoutMs;
      const createdFlow: InternalFlowRecord = {
        flowId: randomUUID(),
        nodeId: deps.getLocalNodeId(),
        provider,
        mode,
        state: 'pending',
        authUrl: null,
        userCode: null,
        supportsPaste: mode === 'paste_code',
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresAtMs,
        finishedAtMs: null,
        message: null,
        account: null,
        revision: undefined,
        snapshot: null,
        autoReopen: null,
        expectedState: null,
        expectedCallbackPort: null,
        expectedCallbackPath: null,
        preLoginRevision,
        preLoginAccountId,
        preLoginAccountLabel,
        handle: null,
        shimDir,
        tempLoginDir,
        agyBox,
        captureFilePath,
        capturePollTimer: null,
        expireTimer: null,
        outputBuffer: '',
        cleanedUp: false,
        finalizing: null,
        startupWaiters: [],
      };

      const { command, args } = buildLoginCliCommand(provider, mode);

      let handle: OfficialLoginProcessHandle;
      try {
        handle = runner({
          command,
          args,
          cwd,
          env: rawEnv,
          platform,
          provider,
          mode,
        });
      } catch {
        cleanupFlowResources(createdFlow);
        throw new QuotaControlError(
          'QUOTA_LOGIN_UNAVAILABLE',
          `无法启动 ${PROVIDER_DISPLAY_NAMES[provider]} 登录进程，请确认 CLI 已正确安装。`,
          { status: 503 },
        );
      }

      createdFlow.handle = handle;
      flowsById.set(createdFlow.flowId, createdFlow);
      activeFlowByProvider.set(provider, createdFlow);
      flow = createdFlow;

      createdFlow.expireTimer = setTimeout(() => {
        expireFlow(createdFlow);
      }, flowTimeoutMs);
      createdFlow.expireTimer.unref();

      createdFlow.capturePollTimer = setInterval(() => {
        pollCaptureFile(createdFlow);
      }, CAPTURE_FILE_POLL_INTERVAL_MS);
      createdFlow.capturePollTimer.unref();

      const onChunk = (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        ingestOutputText(createdFlow, text, { allowEof: false });
      };
      handle.stdout?.on('data', onChunk);
      handle.stderr?.on('data', onChunk);

      handle.onError((err) => {
        spawnError = err;
        if (createdFlow.state !== 'pending') return;
        createdFlow.state = 'failed';
        createdFlow.message = `无法启动 ${PROVIDER_DISPLAY_NAMES[provider]} 登录进程，请确认 CLI 已正确安装。`;
        createdFlow.finishedAtMs = deps.now().getTime();
        releaseActiveSlot(createdFlow);
        cleanupFlowResources(createdFlow);
        wakeStartupWaiters(createdFlow);
      });

      handle.onExit((code) => {
        pollCaptureFile(createdFlow);
        ingestOutputText(createdFlow, '', { allowEof: true });
        if (createdFlow.state !== 'pending') {
          cleanupFlowResources(createdFlow);
          // Claude Code can flush settings on termination and recreate its directory.
          if (tempLoginDir) {
            try { fs.rmSync(tempLoginDir, { force: true, recursive: true }); } catch { /* already removed */ }
          }
          return;
        }
        if (code === 0) {
          // Keep `tempLoginDir` until `importOfficialProfile` finishes reading it.
          cleanupFlowResources(createdFlow, { keepTempLoginDir: createdFlow.tempLoginDir !== null });
          createdFlow.finalizing = finalizeSuccessfulExit(createdFlow);
          return;
        }
        const classified = classifyFailureMessage(createdFlow.provider, createdFlow.outputBuffer);
        createdFlow.state = 'failed';
        createdFlow.message = classified.message;
        createdFlow.finishedAtMs = deps.now().getTime();
        releaseActiveSlot(createdFlow);
        cleanupFlowResources(createdFlow);
        wakeStartupWaiters(createdFlow);
        void restoreOriginalLoginIfCleared(createdFlow);
      });
    } finally {
      startingProviders.delete(provider);
    }

    // Wait briefly for authUrl (and userCode in device_code mode) or early failure before returning 201.
    const isStartupReady = () => {
      if (flow!.state !== 'pending') return true;
      const authReady = isFlowAuthReady(flow!);
      if (flow!.mode === 'device_code') return Boolean(authReady && flow!.userCode);
      return authReady;
    };

    if (!isStartupReady()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          pollCaptureFile(flow!);
          ingestOutputText(flow!, '', { allowEof: true });
          resolve();
        }, startupCaptureTimeoutMs);
        timer.unref();
        flow!.startupWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    if (flow.finalizing) {
      await flow.finalizing;
    }

    if (spawnError) {
      throw new QuotaControlError(
        'QUOTA_LOGIN_UNAVAILABLE',
        `无法启动 ${PROVIDER_DISPLAY_NAMES[provider]} 登录进程，请确认 CLI 已正确安装。`,
        { status: 503 },
      );
    }

    if (flow.state === 'failed' && !flow.authUrl && isPortOccupiedError(flow.outputBuffer)) {
      throw new QuotaControlError(
        'QUOTA_LOGIN_UNAVAILABLE',
        flow.message || '本地回调端口已被占用，请稍后重试或改用设备码/粘贴回调模式登录。',
        { status: 400 },
      );
    }

    return toSnapshot(flow);
  }

  function getFlow(flowId: string, provider?: QuotaPoolProviderId): QuotaOfficialLoginFlowSnapshot {
    pruneOldFlows();
    const flow = flowsById.get(flowId);
    if (!flow) {
      throw new QuotaControlError('QUOTA_LOGIN_NOT_FOUND', '登录会话不存在或已清理，请重新发起登录。');
    }
    if (provider && flow.provider !== provider) {
      throw new QuotaControlError('QUOTA_INVALID_REQUEST', '登录会话与指定引擎不匹配');
    }
    if (flow.state === 'pending') {
      pollCaptureFile(flow);
    }
    return toSnapshot(flow);
  }

  async function submitPaste(
    flowId: string,
    input: QuotaOfficialLoginPasteRequest,
  ): Promise<QuotaOfficialLoginFlowSnapshot> {
    pruneOldFlows();
    const flow = flowsById.get(flowId);
    if (!flow) {
      throw new QuotaControlError('QUOTA_LOGIN_NOT_FOUND', '登录会话不存在或已清理，请重新发起登录。');
    }
    if (flow.provider !== input.provider) {
      throw new QuotaControlError('QUOTA_INVALID_REQUEST', '登录会话与指定引擎不匹配');
    }
    if (flow.state !== 'pending') {
      throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', '当前登录流程已结束，请重新发起登录。');
    }
    if (!flow.supportsPaste) {
      throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', '当前登录模式不支持粘贴授权码。');
    }

    const value = input.value;
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || /[\s\p{C}]/u.test(value)) {
      throw new QuotaControlError(
        'QUOTA_LOGIN_INVALID_PASTE',
        '粘贴内容格式无效，请粘贴完整的回调地址或授权码（不含空格或换行）。',
      );
    }

    if (flow.provider === 'agy') {
      let codeToWrite: string;
      if (/^https?:\/\//i.test(value)) {
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          throw new QuotaControlError('QUOTA_LOGIN_INVALID_PASTE', 'AGY 回调地址格式无效。');
        }
        if (
          parsed.protocol !== 'https:'
          || parsed.hostname.toLowerCase() !== 'antigravity.google'
          || parsed.pathname !== '/oauth-callback'
          || parsed.username
          || parsed.password
          || parsed.hash
        ) {
          throw new QuotaControlError(
            'QUOTA_LOGIN_INVALID_PASTE',
            '回调地址无效，仅接受 https://antigravity.google/oauth-callback 回调链接。',
          );
        }
        const code = parsed.searchParams.get('code')?.trim() ?? '';
        const state = parsed.searchParams.get('state')?.trim() ?? '';
        if (!code || /[\s\p{C}]/u.test(code)) {
          throw new QuotaControlError('QUOTA_LOGIN_INVALID_PASTE', '回调地址中缺少有效的授权码。');
        }
        if (flow.expectedState && state !== flow.expectedState) {
          throw new QuotaControlError(
            'QUOTA_LOGIN_INVALID_PASTE',
            '回调地址与本次登录会话不匹配，请确认复制了最新的回调链接。',
          );
        }
        codeToWrite = code;
      } else {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || !/^[A-Za-z0-9._~:/+-]{8,512}$/.test(value)) {
          throw new QuotaControlError('QUOTA_LOGIN_INVALID_PASTE', '授权码格式无效，请重新复制授权码或完整回调地址。');
        }
        codeToWrite = value;
      }

      if (!flow.handle?.stdin || flow.handle.stdin.writableEnded) {
        throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', '登录进程已无法接收输入，请重新发起登录。');
      }
      flow.handle.stdin.write(`${codeToWrite}\n`);
    } else if (flow.provider === 'claude') {
      if (/^https?:\/\//i.test(value)) {
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          throw new QuotaControlError('QUOTA_LOGIN_INVALID_PASTE', 'Claude 回调地址格式无效。');
        }
        const port = Number(parsed.port);
        const expectedPath = flow.expectedCallbackPath ?? '/callback';
        if (
          parsed.protocol !== 'http:'
          || !['localhost', '127.0.0.1'].includes(parsed.hostname.toLowerCase())
          || !Number.isInteger(port)
          || !flow.expectedCallbackPort
          || port !== flow.expectedCallbackPort
          || parsed.pathname !== expectedPath
          || parsed.searchParams.getAll('code').length !== 1
          || parsed.searchParams.getAll('state').length !== 1
          || parsed.username
          || parsed.password
          || parsed.hash
        ) {
          throw new QuotaControlError(
            'QUOTA_LOGIN_INVALID_PASTE',
            '回调地址与本次登录的本地回调端口不匹配，请确认复制了最新的回调链接。',
          );
        }
        const code = parsed.searchParams.get('code')?.trim() ?? '';
        const state = parsed.searchParams.get('state')?.trim() ?? '';
        if (!code) {
          throw new QuotaControlError('QUOTA_LOGIN_INVALID_PASTE', '回调地址中缺少有效的授权码。');
        }
        if (flow.expectedState && state !== flow.expectedState) {
          throw new QuotaControlError(
            'QUOTA_LOGIN_INVALID_PASTE',
            '回调地址与本次登录会话不匹配，请确认复制了最新的回调链接。',
          );
        }
        try {
          await forwardLoopback(parsed.href, LOOPBACK_CALLBACK_TIMEOUT_MS);
        } catch {
          throw new QuotaControlError(
            'QUOTA_LOGIN_UNAVAILABLE',
            '无法将回调转发至本机 Claude 登录服务，请确认登录会话尚未超时。',
          );
        }
      } else {
        const parts = value.split('#');
        if (
          parts.length !== 2
          || !/^[A-Za-z0-9._~+-]{4,512}$/.test(parts[0]!)
          || !/^[A-Za-z0-9._~+-]{4,512}$/.test(parts[1]!)
        ) {
          throw new QuotaControlError(
            'QUOTA_LOGIN_INVALID_PASTE',
            '粘贴内容格式无效，请粘贴完整的 localhost 回调地址或 code#state 授权码。',
          );
        }
        if (flow.expectedState && parts[1] !== flow.expectedState) {
          throw new QuotaControlError(
            'QUOTA_LOGIN_INVALID_PASTE',
            '授权码与本次登录会话不匹配，请重新复制授权码。',
          );
        }
        if (!flow.handle?.stdin || flow.handle.stdin.writableEnded) {
          throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', '登录进程已无法接收输入，请重新发起登录。');
        }
        flow.handle.stdin.write(`${value}\n`);
      }
    } else {
      throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', '当前引擎不支持粘贴授权码。');
    }

    // Allow immediate local completion to settle before responding when the CLI exits right away.
    if (flow.state === 'pending') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250);
        timer.unref();
        flow.startupWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (flow.finalizing) {
      await flow.finalizing;
    }

    return toSnapshot(flow);
  }

  async function cancelLogin(
    flowId: string,
    provider?: QuotaPoolProviderId,
  ): Promise<QuotaOfficialLoginCancelResponse> {
    pruneOldFlows();
    const flow = flowsById.get(flowId);
    if (!flow) {
      throw new QuotaControlError('QUOTA_LOGIN_NOT_FOUND', '登录会话不存在或已清理。');
    }
    if (provider && flow.provider !== provider) {
      throw new QuotaControlError('QUOTA_INVALID_REQUEST', '登录会话与指定引擎不匹配');
    }

    // Once the CLI succeeds, report the actual import outcome instead of a false cancellation.
    if (isFlowIsolated(flow.provider) && flow.finalizing) await flow.finalizing;
    if (flow.state === 'completed' || flow.state === 'expired') {
      return {
        ok: true,
        flowId: flow.flowId,
        nodeId: flow.nodeId,
        provider: flow.provider,
        state: flow.state,
      };
    }

    const wasPending = flow.state === 'pending';
    flow.state = 'cancelled';
    flow.message = '已取消官方登录。';
    flow.finishedAtMs = deps.now().getTime();
    releaseActiveSlot(flow);
    try { flow.handle?.killTree(); } catch { /* ignore */ }
    cleanupFlowResources(flow);
    wakeStartupWaiters(flow);
    if (wasPending) {
      await restoreOriginalLoginIfCleared(flow);
    }

    return {
      ok: true,
      flowId: flow.flowId,
      nodeId: flow.nodeId,
      provider: flow.provider,
      state: 'cancelled',
    };
  }

  function dispose(): void {
    for (const flow of flowsById.values()) {
      if (flow.state === 'pending') {
        flow.state = 'cancelled';
        flow.finishedAtMs = deps.now().getTime();
        try { flow.handle?.killTree(); } catch { /* ignore */ }
      }
      cleanupFlowResources(flow);
      wakeStartupWaiters(flow);
    }
    activeFlowByProvider.clear();
    flowsById.clear();
  }

  return {
    startLogin,
    getFlow,
    submitPaste,
    cancelLogin,
    dispose,
  };
}

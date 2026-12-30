import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

import {
  isQuotaPoolProvider,
  resolveProviderQuotaEnabled,
  type ProviderQuotaSnapshot,
  type QuotaBalance,
  type QuotaGroup,
  type QuotaWindow,
} from '@/modules/quota/quota.types.js';
import {
  redactQuotaSecrets,
  type QuotaActiveCollectorTarget,
} from '@/modules/quota/quota.vault-port.js';
import {
  buildAugmentedCliEnv,
  isCommandInPath,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
} from '@/shared/cli-paths.js';
import { isTestEnvironment } from '@/shared/data-dir.js';

export type HttpJsonResponse = {
  statusCode: number;
  body: unknown;
  error?: string;
};

export type SystemProxySettings = {
  httpProxy?: string | null;
  httpsProxy?: string | null;
  allProxy?: string | null;
  noProxy?: readonly string[] | string | null;
};

export type HttpJsonRequestOptions = {
  headers?: Record<string, string>;
  timeoutMs?: number;
  insecureTls?: boolean;
  /** Force direct connection without env or OS proxy (required for paired LAN nodes). */
  bypassProxy?: boolean;
  /** Optional env map override for proxy resolution (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional platform override for OS proxy resolution (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Transient network disconnect retry count for idempotent GET (`statusCode === 0`). Defaults to 1. */
  retries?: number;
  /** Delay in milliseconds before retrying a transient disconnect. Defaults to 250ms. */
  retryDelayMs?: number;
  /** Optional system proxy reader override for deterministic tests without shelling out to host OS. */
  readSystemProxy?: () => Promise<SystemProxySettings | null>;
};

export type ExecCommandResult = {
  stdout: string;
  stderr: string;
};

export type QuotaCollectorContext = {
  nodeId: string;
  nodeName: string;
  platform: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  now?: () => Date;
  execCommand?: (
    command: string,
    args: string[],
    options: { timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string },
  ) => Promise<ExecCommandResult>;
  fetchJson?: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  readTextFile?: (filePath: string) => Promise<string>;
  findRecentCodexSessionFiles?: (sessionsDir: string, limit: number) => Promise<string[]>;
  isCommandInstalled?: (commands: readonly string[]) => boolean;
  /** Optional system proxy reader override for deterministic tests without shelling out to host OS. */
  readSystemProxy?: () => Promise<SystemProxySettings | null>;
  /** Active account target resolved by local vault (ensures active-only refresh & official/API isolation). */
  activeTarget?: QuotaActiveCollectorTarget | null;
  /** When true, Codex session log fallback is forbidden unless the log explicitly matches the active account identity. */
  disableCodexSessionFallback?: boolean;
  /** When true, collectors MUST ONLY use in-memory `activeTarget` credentials and NEVER read live CLI files on disk. */
  standbyTargetOnly?: boolean;
};

export const DEFAULT_COLLECTOR_TIMEOUT_MS = 15_000;
export const DEFAULT_AGY_COLLECTOR_TIMEOUT_MS = 25_000;
const ONEAPI_BILLING_TIMEOUT_MS = 5_000;
const ARKCLI_PLAN_TIMEOUT_MS = 5_000;
const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;
const SYSTEM_PROXY_COMMAND_TIMEOUT_MS = 1_500;
const DEFAULT_FETCH_TRANSIENT_RETRIES = 1;
const DEFAULT_FETCH_RETRY_DELAY_MS = 250;
const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;
const MAX_CONFIG_FILE_BYTES = 512 * 1024;
const MAX_CODEX_SESSION_TAIL_BYTES = 1024 * 1024;
const MAX_CODEX_SESSION_FILES_TO_SCAN = 10;

export const DEFAULT_CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
export const DEFAULT_ANTHROPIC_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const DEFAULT_ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';

const AGY_AUTH_ERROR_PATTERN = /\b(?:unauthenticated|unauthorized|not\s+logged\s+in|login\s+required|please\s+log\s*in|auth(?:entication)?\s*(?:failed|expired|required|error|invalid)|token\s*(?:expired|invalid)|401)\b/i;
const ARK_AUTH_ERROR_PATTERN = /\b(?:unauthenticated|unauthorized|not\s+logged\s+in|login\s+required|auth(?:entication)?\s*(?:failed|expired|required|error|invalid)|token\s*(?:expired|invalid)|no\s+active\s+profile|401)\b/i;

function resolveUrlEndpointHost(rawUrl: string, fallback: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase() || fallback;
  } catch {
    return fallback;
  }
}

function readConfiguredEnv(env: NodeJS.ProcessEnv | undefined, key: string, fallback: string): string {
  const value = (env ?? process.env)[key];
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return fallback;
}

export function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function roundPercent(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  const clamped = Math.max(0, Math.min(100, raw));
  return Math.round(clamped * 10) / 10;
}

export function computeLowestRemainingPercent(groups: readonly QuotaGroup[]): number | null {
  let lowest: number | null = null;
  for (const group of groups) {
    for (const win of group.windows) {
      if (!Number.isFinite(win.remainingPercent)) continue;
      if (lowest === null || win.remainingPercent < lowest) {
        lowest = win.remainingPercent;
      }
    }
  }
  return lowest;
}

export function sha256Short(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export function formatBalanceDisplay(currency: string, amount: number): string {
  const upper = currency.trim().toUpperCase();
  if (upper === 'CNY' || upper === 'RMB') {
    return `¥${amount.toFixed(2)}`;
  }
  if (upper === 'USD') {
    return `$${amount.toFixed(2)}`;
  }
  if (upper === 'CREDITS') {
    return amount.toLocaleString('en-US', {
      minimumFractionDigits: Number.isInteger(amount) ? 0 : 1,
      maximumFractionDigits: 2,
    });
  }
  return `${amount.toFixed(2)} ${upper || ''}`.trim();
}

function formatPlanLabel(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function toIsoResetAt(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Handle both epoch seconds (10 digits) and epoch milliseconds (13 digits).
    const ms = raw > 1e12 ? raw : raw * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && /^\d+(\.\d+)?$/.test(trimmed)) {
      return toIsoResetAt(numeric);
    }
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function resolveWindowLabel(windowSeconds?: number, fallbackId?: string): string {
  if (typeof windowSeconds === 'number' && Number.isFinite(windowSeconds) && windowSeconds > 0) {
    if (windowSeconds <= 6 * 3600) {
      const hours = Math.max(1, Math.round(windowSeconds / 3600));
      return `${hours}h 额度`;
    }
    if (windowSeconds >= 6 * 24 * 3600) {
      return '周额度';
    }
    const hours = Math.round(windowSeconds / 3600);
    return `${hours}h 额度`;
  }
  if (fallbackId === '5h' || fallbackId === 'five_hour') return '5h 额度';
  if (fallbackId === 'weekly' || fallbackId === 'seven_day') return '周额度';
  return fallbackId || '配额';
}

export function defaultExecCommand(
  command: string,
  args: string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<ExecCommandResult> {
  return new Promise((resolve, reject) => {
    const env = options.env
      ? buildAugmentedCliEnv({ env: options.env })
      : buildAugmentedCliEnv();
    const run = (cmd: string, useShell: boolean) => {
      const child = execFile(
        cmd,
        args,
        {
          timeout: options.timeoutMs,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          shell: useShell,
          env,
          ...(options.cwd ? { cwd: options.cwd } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            const errCode = (error as NodeJS.ErrnoException).code;
            if (process.platform === 'win32' && !useShell && errCode === 'ENOENT' && !cmd.endsWith('.cmd')) {
              run(`${cmd}.cmd`, true);
              return;
            }
            const enriched = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
            if (typeof enriched.stdout !== 'string') {
              enriched.stdout = typeof stdout === 'string' ? stdout : String(stdout ?? '');
            }
            if (typeof enriched.stderr !== 'string') {
              enriched.stderr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
            }
            reject(enriched);
            return;
          }
          resolve({
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          });
        },
      );
      child.stdin?.end();
    };
    run(command, false);
  });
}

type SystemProxyCacheEntry = {
  platform: NodeJS.Platform;
  fetchedAtMs: number;
  settings: SystemProxySettings | null;
};

let systemProxyCache: SystemProxyCacheEntry | null = null;

/** Clears cached host OS proxy settings (for deterministic unit tests). */
export function clearSystemProxyCacheForTests(): void {
  systemProxyCache = null;
}

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim().toLowerCase();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

function parseIpv4ToUint32(host: string): number | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    value = (value * 256) + num;
  }
  return value >>> 0;
}

function parseIpv4PrefixToUint32(prefixHost: string): number | null {
  const parts = prefixHost.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const padded = [...parts];
  while (padded.length < 4) padded.push('0');
  return parseIpv4ToUint32(padded.join('.'));
}

export function isLoopbackHost(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const ipv4 = parseIpv4ToUint32(host);
  if (ipv4 !== null) {
    return (ipv4 >>> 24) === 127;
  }
  const v4Mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (v4Mapped) {
    const mapped = parseIpv4ToUint32(v4Mapped[1]!);
    return mapped !== null && (mapped >>> 24) === 127;
  }
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host)) {
    return true;
  }
  return false;
}

function formatHostPortUrl(scheme: 'http' | 'https', host: string, port?: number | string | null): string | null {
  const cleanHost = host.trim();
  if (!cleanHost) return null;
  if (/^https?:\/\//i.test(cleanHost)) {
    return normalizeProxyUrl(cleanHost)?.href ?? null;
  }
  const hostPart = cleanHost.includes(':') && !cleanHost.startsWith('[')
    ? `[${cleanHost}]`
    : cleanHost;
  const portNum = port !== undefined && port !== null && String(port).trim() !== ''
    ? Number(port)
    : null;
  if (portNum !== null && (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535)) {
    return null;
  }
  const raw = portNum ? `${scheme}://${hostPart}:${portNum}` : `${scheme}://${hostPart}`;
  return normalizeProxyUrl(raw)?.href ?? null;
}

export function normalizeProxyUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

function normalizeNoProxyRules(raw: readonly string[] | string | null | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[,;\s]+/);
  return items
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter(Boolean);
}

function escapeRegExpChars(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function splitRuleHostAndPort(rule: string): { host: string; port: string | null } {
  if (rule.startsWith('[')) {
    const endIdx = rule.indexOf(']');
    if (endIdx > 0) {
      const host = rule.slice(1, endIdx).toLowerCase();
      const rest = rule.slice(endIdx + 1);
      if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) {
        return { host, port: rest.slice(1) };
      }
      return { host, port: null };
    }
  }
  const colonIdx = rule.lastIndexOf(':');
  if (colonIdx > 0 && rule.indexOf(':') === colonIdx && /^\d+$/.test(rule.slice(colonIdx + 1))) {
    return {
      host: rule.slice(0, colonIdx).toLowerCase(),
      port: rule.slice(colonIdx + 1),
    };
  }
  return { host: rule.toLowerCase(), port: null };
}

/** Matches a target URL against `NO_PROXY`, macOS `ExceptionsList`, or Windows `ProxyOverride` rules. */
export function matchesNoProxy(targetUrl: URL, rawRules: readonly string[] | string | null | undefined): boolean {
  const rules = normalizeNoProxyRules(rawRules);
  if (rules.length === 0) return false;
  const targetHost = stripIpv6Brackets(targetUrl.hostname);
  const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  const targetIpv4 = parseIpv4ToUint32(targetHost);

  for (const rawRule of rules) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule === '<local>') {
      if (!targetHost.includes('.') || isLoopbackHost(targetHost)) return true;
      continue;
    }

    // IPv4 CIDR (including macOS shorthand like `169.254/16` or `10/8`)
    const slashIdx = rule.indexOf('/');
    if (slashIdx > 0 && !rule.includes('*')) {
      const prefixHost = rule.slice(0, slashIdx);
      const prefixBits = Number(rule.slice(slashIdx + 1));
      if (targetIpv4 !== null && Number.isInteger(prefixBits) && prefixBits >= 0 && prefixBits <= 32) {
        const netAddr = parseIpv4PrefixToUint32(prefixHost);
        if (netAddr !== null) {
          const mask = prefixBits === 0 ? 0 : (~0 << (32 - prefixBits)) >>> 0;
          if (((targetIpv4 & mask) >>> 0) === ((netAddr & mask) >>> 0)) {
            return true;
          }
        }
      }
      continue;
    }

    const { host: ruleHost, port: rulePort } = splitRuleHostAndPort(rule);
    if (rulePort && rulePort !== targetPort) continue;

    if (ruleHost.includes('*')) {
      // Leading `*.domain` matches subdomains only (not `evil-domain`), while general globs like `127.*` use anchored match.
      if (ruleHost.startsWith('*.') && !ruleHost.slice(2).includes('*')) {
        const suffix = ruleHost.slice(1); // `.domain`
        if (targetHost.endsWith(suffix) && targetHost.length > suffix.length) {
          return true;
        }
        continue;
      }
      const pattern = new RegExp(`^${ruleHost.split('*').map(escapeRegExpChars).join('.*')}$`);
      if (pattern.test(targetHost)) return true;
      continue;
    }

    const normalizedDomain = ruleHost.startsWith('.') ? ruleHost.slice(1) : ruleHost;
    if (!normalizedDomain) continue;
    if (targetHost === normalizedDomain || targetHost.endsWith(`.${normalizedDomain}`)) {
      return true;
    }
  }
  return false;
}

/** Pure parser for macOS `scutil --proxy` output (supports HTTPEnable/HTTPSEnable & ExceptionsList). */
export function parseMacScutilProxyOutput(stdout: string): SystemProxySettings {
  const scalars = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line);
      if (itemMatch?.[1]) {
        const val = itemMatch[1].trim();
        if (val) exceptions.push(val);
      }
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kv?.[1] && kv[2]) {
      scalars.set(kv[1], kv[2].trim());
    }
  }

  const httpEnabled = scalars.get('HTTPEnable') === '1';
  const httpsEnabled = scalars.get('HTTPSEnable') === '1';
  const httpProxy = httpEnabled
    ? formatHostPortUrl('http', scalars.get('HTTPProxy') ?? '', scalars.get('HTTPPort'))
    : null;
  const httpsProxy = httpsEnabled
    ? formatHostPortUrl('http', scalars.get('HTTPSProxy') ?? '', scalars.get('HTTPSPort'))
    : null;

  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(exceptions.length > 0 ? { noProxy: exceptions } : {}),
  };
}

/** Pure parser for Windows `reg query "HKCU\...\Internet Settings"` output. */
export function parseWindowsInternetSettingsOutput(stdout: string): SystemProxySettings {
  let proxyEnable = false;
  let proxyServer = '';
  let proxyOverride = '';

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.*)$/.exec(rawLine);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim();
    if (key === 'proxyenable') {
      proxyEnable = val === '0x1' || val === '1' || Number.parseInt(val, 0) === 1;
    } else if (key === 'proxyserver') {
      proxyServer = val;
    } else if (key === 'proxyoverride') {
      proxyOverride = val;
    }
  }

  if (!proxyEnable || !proxyServer) {
    return {};
  }

  let httpProxy: string | null = null;
  let httpsProxy: string | null = null;
  if (proxyServer.includes('=')) {
    for (const part of proxyServer.split(';')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0) continue;
      const scheme = part.slice(0, eqIdx).trim().toLowerCase();
      const addr = part.slice(eqIdx + 1).trim();
      const parsed = normalizeProxyUrl(addr);
      if (!parsed) continue;
      if (scheme === 'http') httpProxy = parsed.href;
      else if (scheme === 'https') httpsProxy = parsed.href;
    }
  } else {
    const parsed = normalizeProxyUrl(proxyServer);
    if (parsed) {
      httpProxy = parsed.href;
      httpsProxy = parsed.href;
    }
  }

  const noProxy = proxyOverride
    ? proxyOverride.split(/[;,]+/).map((s) => s.trim()).filter(Boolean)
    : [];

  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(noProxy.length > 0 ? { noProxy } : {}),
  };
}

function execShortCommand(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
      },
    );
    child.stdin?.end();
  });
}

async function readHostSystemProxy(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<SystemProxySettings | null> {
  const nowMs = Date.now();
  if (
    systemProxyCache
    && systemProxyCache.platform === platform
    && nowMs - systemProxyCache.fetchedAtMs < SYSTEM_PROXY_CACHE_TTL_MS
  ) {
    return systemProxyCache.settings;
  }

  let settings: SystemProxySettings | null = null;
  try {
    if (platform === 'darwin') {
      const out = await execShortCommand('/usr/sbin/scutil', ['--proxy'], SYSTEM_PROXY_COMMAND_TIMEOUT_MS);
      settings = parseMacScutilProxyOutput(out);
    } else if (platform === 'win32') {
      const systemRoot = env.SystemRoot?.trim() || process.env.SystemRoot?.trim() || '';
      const regCmd = systemRoot && path.isAbsolute(systemRoot)
        ? path.join(systemRoot, 'System32', 'reg.exe')
        : 'reg';
      const out = await execShortCommand(
        regCmd,
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        SYSTEM_PROXY_COMMAND_TIMEOUT_MS,
      );
      settings = parseWindowsInternetSettingsOutput(out);
    }
  } catch {
    settings = null;
  }

  systemProxyCache = {
    platform,
    fetchedAtMs: nowMs,
    settings,
  };
  return settings;
}

/**
 * Resolves the effective HTTP(S) proxy URL for a target URL:
 * 1. `bypassProxy: true` or loopback target -> always direct (`null`).
 * 2. Env `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` + `NO_PROXY` take priority.
 * 3. When no env proxy is set, falls back to OS system proxy (macOS `scutil` / Windows `Internet Settings`),
 *    never shelling out to host OS in test environments unless `readSystemProxy` is injected.
 */
export async function resolveProxyUrlForTarget(
  targetUrl: URL,
  options: Pick<HttpJsonRequestOptions, 'bypassProxy' | 'env' | 'platform' | 'readSystemProxy'> = {},
): Promise<URL | null> {
  if (options.bypassProxy) return null;
  if (isLoopbackHost(targetUrl.hostname)) return null;

  const env = options.env ?? process.env;
  const envNoProxy = env.NO_PROXY ?? env.no_proxy;
  if (envNoProxy && matchesNoProxy(targetUrl, envNoProxy)) {
    return null;
  }

  const httpsProxyRaw = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || '';
  const httpProxyRaw = env.HTTP_PROXY?.trim() || env.http_proxy?.trim() || '';
  const allProxyRaw = env.ALL_PROXY?.trim() || env.all_proxy?.trim() || '';

  const envProxy = targetUrl.protocol === 'https:'
    ? (normalizeProxyUrl(httpsProxyRaw) ?? normalizeProxyUrl(allProxyRaw))
    : (normalizeProxyUrl(httpProxyRaw) ?? normalizeProxyUrl(allProxyRaw));
  if (envProxy) {
    return envProxy;
  }

  let sysProxy: SystemProxySettings | null = null;
  if (options.readSystemProxy) {
    try {
      sysProxy = await options.readSystemProxy();
    } catch {
      sysProxy = null;
    }
  } else if (!isTestEnvironment()) {
    const platform = options.platform ?? process.platform;
    sysProxy = await readHostSystemProxy(platform, env);
  }

  if (!sysProxy) return null;
  if (sysProxy.noProxy && matchesNoProxy(targetUrl, sysProxy.noProxy)) {
    return null;
  }
  if (targetUrl.protocol === 'https:') {
    return normalizeProxyUrl(sysProxy.httpsProxy) ?? normalizeProxyUrl(sysProxy.allProxy);
  }
  return normalizeProxyUrl(sysProxy.httpProxy) ?? normalizeProxyUrl(sysProxy.allProxy);
}

function collectProxySecrets(proxyUrl: URL | null, proxyAuth?: string): string[] {
  if (!proxyUrl) return [];
  const raw: string[] = [];
  if (proxyAuth) raw.push(proxyAuth);
  for (const piece of [proxyUrl.username, proxyUrl.password]) {
    if (!piece) continue;
    raw.push(piece);
    try {
      const decoded = decodeURIComponent(piece);
      if (decoded && decoded !== piece) raw.push(decoded);
    } catch { /* ignore malformed percent-encoding */ }
  }
  return raw;
}

function redactProxyErrorText(raw: string, proxySecrets: readonly string[]): string {
  let text = raw
    .replace(/(https?:\/\/)([^/@\s]+)@/gi, '$1[REDACTED]@')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]');
  for (const secret of proxySecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 3) {
      text = text.split(trimmed).join('[REDACTED]');
    }
  }
  return redactQuotaSecrets(text, proxySecrets);
}

function isTlsCertError(error: NodeJS.ErrnoException): boolean {
  const code = String(error.code ?? '').toUpperCase();
  if (
    code.startsWith('CERT_')
    || code.startsWith('UNABLE_TO_VERIFY')
    || code.startsWith('DEPTH_ZERO')
    || code === 'SELF_SIGNED_CERT_IN_CHAIN'
    || code === 'ERR_TLS_CERT_ALTNAME_INVALID'
  ) {
    return true;
  }
  return /(?:self[- ]signed|unable to verify|certificate|altname|untrusted)/i.test(error.message ?? '');
}

function isTransientNetworkError(error: NodeJS.ErrnoException, targetIsLoopback: boolean): boolean {
  if (isTlsCertError(error)) return false;
  const code = String(error.code ?? '').toUpperCase();
  if (
    code === 'ECONNRESET'
    || code === 'ETIMEDOUT'
    || code === 'EPIPE'
    || code === 'ECONNABORTED'
    || code === 'EAI_AGAIN'
    || code === 'ENETRESET'
    || code === 'ERR_SOCKET_CLOSED'
    || code === 'ERR_SOCKET_CONNECTION_TIMEOUT'
  ) {
    return true;
  }
  if (code === 'ECONNREFUSED' && targetIsLoopback) {
    return false;
  }
  return /(?:socket hang up|disconnected before secure tls|connection reset|premature close|econnreset|etimedout)/i.test(
    error.message ?? '',
  );
}

function formatNetworkError(
  error: NodeJS.ErrnoException,
  viaProxy: boolean,
  proxySecrets: readonly string[],
): string {
  const code = String(error.code ?? '').toUpperCase();
  const msg = redactProxyErrorText(error.message || '', proxySecrets);
  if (isTlsCertError(error)) {
    return code ? `TLS 证书校验失败 (${code})` : 'TLS 证书校验失败';
  }
  if (code === 'ETIMEDOUT' || code === 'ERR_SOCKET_CONNECTION_TIMEOUT') {
    return viaProxy ? '经代理连接超时 (ETIMEDOUT)' : '网络连接超时 (ETIMEDOUT)';
  }
  if (
    code === 'ECONNRESET'
    || code === 'EPIPE'
    || code === 'ECONNABORTED'
    || /socket hang up|disconnected before secure tls|connection reset/i.test(msg)
  ) {
    const tag = code || 'ECONNRESET';
    return viaProxy ? `经代理转发连接中断 (${tag})` : `网络连接中断 (${tag})`;
  }
  if (code === 'ECONNREFUSED') {
    return viaProxy ? '无法连接代理服务器 (ECONNREFUSED)' : '目标拒绝连接 (ECONNREFUSED)';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return viaProxy ? `无法解析代理地址 (${code})` : `无法解析目标域名 (${code})`;
  }
  return msg || (viaProxy ? '经代理网络请求失败' : '网络请求失败');
}

type FetchAttemptResult = HttpJsonResponse & {
  retryable: boolean;
};

function fetchJsonOnce(
  parsedUrl: URL,
  proxyUrl: URL | null,
  options: HttpJsonRequestOptions,
): Promise<FetchAttemptResult> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanupHandles: Array<() => void> = [];
    const timeoutMs = options.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
    const isHttps = parsedUrl.protocol === 'https:';
    const targetIsLoopback = isLoopbackHost(parsedUrl.hostname);
    const proxyAuth = proxyUrl && (proxyUrl.username || proxyUrl.password)
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
      : undefined;
    const proxySecrets = collectProxySecrets(proxyUrl, proxyAuth);

    const destroyAll = () => {
      for (const fn of cleanupHandles) {
        try { fn(); } catch { /* ignore cleanup error */ }
      }
    };

    let masterTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: FetchAttemptResult) => {
      if (settled) return;
      settled = true;
      if (masterTimer) {
        clearTimeout(masterTimer);
        masterTimer = null;
      }
      resolve(result);
    };

    masterTimer = setTimeout(() => {
      finish({
        statusCode: 0,
        body: null,
        error: `请求超时 (${timeoutMs}ms)`,
        retryable: false,
      });
      destroyAll();
    }, timeoutMs);
    masterTimer.unref?.();

    const attachResponse = (res: http.IncomingMessage, onDoneCleanup?: () => void) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let ended = false;
      cleanupHandles.push(() => res.destroy());

      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
          res.destroy();
          onDoneCleanup?.();
          finish({
            statusCode: 0,
            body: null,
            error: `响应体积超过上限 (${MAX_HTTP_RESPONSE_BYTES} bytes)`,
            retryable: false,
          });
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', (error: NodeJS.ErrnoException) => {
        onDoneCleanup?.();
        finish({
          statusCode: 0,
          body: null,
          error: formatNetworkError(error, Boolean(proxyUrl), proxySecrets),
          retryable: isTransientNetworkError(error, targetIsLoopback),
        });
      });
      res.on('close', () => {
        if (!ended && !settled) {
          onDoneCleanup?.();
          finish({
            statusCode: 0,
            body: null,
            error: proxyUrl ? '经代理读取响应中断 (ECONNRESET)' : '读取响应中断 (ECONNRESET)',
            retryable: true,
          });
        }
      });
      res.on('end', () => {
        ended = true;
        const statusCode = res.statusCode ?? 0;
        let body: unknown = null;
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          body = text.trim() ? JSON.parse(text) : null;
        } catch {
          body = null;
        }
        onDoneCleanup?.();
        finish({ statusCode, body, retryable: false });
      });
    };

    // Mode 1: Direct request (no proxy)
    if (!proxyUrl) {
      const transport = isHttps ? https : http;
      const req = transport.request(
        parsedUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(options.headers ?? {}),
          },
          ...(isHttps && options.insecureTls ? { rejectUnauthorized: false } : {}),
        },
        (res) => attachResponse(res),
      );
      cleanupHandles.push(() => req.destroy());
      req.on('error', (error: NodeJS.ErrnoException) => {
        finish({
          statusCode: 0,
          body: null,
          error: formatNetworkError(error, false, proxySecrets),
          retryable: isTransientNetworkError(error, targetIsLoopback),
        });
      });
      req.end();
      return;
    }

    const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
    const proxyHost = stripIpv6Brackets(proxyUrl.hostname);
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);

    // Mode 2: Plain HTTP target over HTTP(S) proxy
    if (!isHttps) {
      const req = proxyTransport.request(
        {
          host: proxyHost,
          port: proxyPort,
          method: 'GET',
          path: parsedUrl.href,
          agent: false,
          headers: {
            Host: parsedUrl.host,
            Accept: 'application/json',
            Connection: 'close',
            ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
            ...(options.headers ?? {}),
          },
        },
        (res) => attachResponse(res),
      );
      cleanupHandles.push(() => req.destroy());
      req.on('error', (error: NodeJS.ErrnoException) => {
        finish({
          statusCode: 0,
          body: null,
          error: formatNetworkError(error, true, proxySecrets),
          retryable: isTransientNetworkError(error, false),
        });
      });
      req.end();
      return;
    }

    // Mode 3: HTTPS target via pure Node HTTP CONNECT tunnel
    const targetPort = Number(parsedUrl.port) || 443;
    const targetAuthority = `${parsedUrl.hostname}:${targetPort}`;
    const connectReq = proxyTransport.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: targetAuthority,
      agent: false,
      headers: {
        Host: targetAuthority,
        ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
      },
    });
    cleanupHandles.push(() => connectReq.destroy());

    connectReq.on('connect', (proxyRes, tunnelSocket, head) => {
      cleanupHandles.push(() => tunnelSocket.destroy());
      if (settled) {
        tunnelSocket.destroy();
        return;
      }
      const connectStatus = proxyRes.statusCode ?? 0;
      if (connectStatus !== 200) {
        tunnelSocket.destroy();
        finish({
          statusCode: 0,
          body: null,
          error: `代理隧道建立失败 (HTTP ${connectStatus})`,
          retryable: connectStatus >= 500 && connectStatus < 600,
        });
        return;
      }

      if (head.length > 0) {
        tunnelSocket.unshift(head);
      }

      const rawHost = stripIpv6Brackets(parsedUrl.hostname);
      const tlsSocket = tls.connect({
        socket: tunnelSocket,
        ...(net.isIP(rawHost) === 0 ? { servername: rawHost } : {}),
        ...(options.insecureTls ? { rejectUnauthorized: false } : {}),
      });
      cleanupHandles.push(() => tlsSocket.destroy());

      const closeTunnel = () => {
        try { tlsSocket.destroy(); } catch { /* ignore */ }
        try { tunnelSocket.destroy(); } catch { /* ignore */ }
      };

      tunnelSocket.on('error', (error: NodeJS.ErrnoException) => {
        closeTunnel();
        finish({
          statusCode: 0,
          body: null,
          error: formatNetworkError(error, true, proxySecrets),
          retryable: isTransientNetworkError(error, false),
        });
      });

      tlsSocket.on('error', (error: NodeJS.ErrnoException) => {
        closeTunnel();
        finish({
          statusCode: 0,
          body: null,
          error: formatNetworkError(error, true, proxySecrets),
          retryable: isTransientNetworkError(error, false),
        });
      });

      const req = http.request(
        {
          host: rawHost,
          port: targetPort,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: 'GET',
          createConnection: () => tlsSocket,
          headers: {
            Host: parsedUrl.host,
            Accept: 'application/json',
            Connection: 'close',
            ...(options.headers ?? {}),
          },
        },
        (res) => attachResponse(res, closeTunnel),
      );
      cleanupHandles.push(() => req.destroy());
      req.on('error', (error: NodeJS.ErrnoException) => {
        closeTunnel();
        finish({
          statusCode: 0,
          body: null,
          error: formatNetworkError(error, true, proxySecrets),
          retryable: isTransientNetworkError(error, false),
        });
      });
      req.end();
    });

    connectReq.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        statusCode: 0,
        body: null,
        error: formatNetworkError(error, true, proxySecrets),
        retryable: isTransientNetworkError(error, false),
      });
    });

    connectReq.end();
  });
}

export async function defaultFetchJson(
  rawUrl: string,
  options: HttpJsonRequestOptions = {},
): Promise<HttpJsonResponse> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { statusCode: 0, body: null, error: '无效的请求地址' };
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { statusCode: 0, body: null, error: '不支持的请求协议' };
  }

  const proxyUrl = await resolveProxyUrlForTarget(parsedUrl, options);
  const maxRetries = Math.max(0, options.retries ?? DEFAULT_FETCH_TRANSIENT_RETRIES);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_FETCH_RETRY_DELAY_MS);

  let last: FetchAttemptResult | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    last = await fetchJsonOnce(parsedUrl, proxyUrl, options);
    if (last.statusCode > 0 || !last.retryable || attempt >= maxRetries) {
      break;
    }
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  const finalRes = last ?? { statusCode: 0, body: null, error: '网络请求失败', retryable: false };
  return {
    statusCode: finalRes.statusCode,
    body: finalRes.body,
    ...(finalRes.error ? { error: finalRes.error } : {}),
  };
}

function formatHttpFailureMessage(
  serviceLabel: string,
  res: HttpJsonResponse,
  extraSecrets?: readonly (string | null | undefined)[],
): string {
  if (res.statusCode > 0) {
    return `${serviceLabel} 接口返回 HTTP ${res.statusCode}`;
  }
  const detail = res.error ? redactQuotaSecrets(res.error.trim(), extraSecrets) : '';
  if (!detail) {
    return `无法连接 ${serviceLabel} 接口`;
  }
  if (/超时|ETIMEDOUT/i.test(detail)) {
    return `${serviceLabel} ${detail}`;
  }
  if (/连接中断|连接被重置|ECONNRESET|EPIPE|socket hang up/i.test(detail)) {
    return `${serviceLabel} ${detail}`;
  }
  if (/代理|TLS|证书/i.test(detail)) {
    return `${serviceLabel} ${detail}`;
  }
  return `无法连接 ${serviceLabel} 接口（${detail}）`;
}

export async function defaultReadTextFile(filePath: string): Promise<string> {
  const stat = await fsPromises.stat(filePath);
  if (!stat.isFile()) {
    throw Object.assign(new Error('目标路径不是常规文件'), { code: 'EINVAL' });
  }
  if (filePath.toLowerCase().endsWith('.jsonl')) {
    if (stat.size <= MAX_CODEX_SESSION_TAIL_BYTES) {
      return fsPromises.readFile(filePath, 'utf8');
    }
    const fh = await fsPromises.open(filePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(MAX_CODEX_SESSION_TAIL_BYTES);
      const offset = Math.max(0, stat.size - MAX_CODEX_SESSION_TAIL_BYTES);
      const { bytesRead } = await fh.read(buffer, 0, MAX_CODEX_SESSION_TAIL_BYTES, offset);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  }
  if (stat.size > MAX_CONFIG_FILE_BYTES) {
    throw Object.assign(new Error(`配置文件体积超过上限 (${MAX_CONFIG_FILE_BYTES} bytes)`), { code: 'EFBIG' });
  }
  return fsPromises.readFile(filePath, 'utf8');
}

async function defaultFindRecentCodexSessionFiles(
  sessionsDir: string,
  limit: number,
): Promise<string[]> {
  const entries: Array<{ filePath: string; mtimeMs: number }> = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 4) return;
    let dirEntries;
    try {
      dirEntries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = await fsPromises.stat(fullPath);
          entries.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
        } catch {
          // Ignore disappeared files while scanning.
        }
      }
    }
  }

  await walk(sessionsDir, 0);
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(0, limit).map((item) => item.filePath);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

type BaseSnapshot = Omit<
  ProviderQuotaSnapshot,
  'status' | 'groups' | 'balances' | 'lowestRemainingPercent'
>;

function finalizeCollectorSnapshot(
  snapshot: ProviderQuotaSnapshot,
  extraSecrets?: readonly (string | null | undefined)[],
): ProviderQuotaSnapshot {
  const enabled = resolveProviderQuotaEnabled({
    installed: snapshot.installed,
    status: snapshot.status,
    accountPool: snapshot.accountPool,
  });
  const errorMessage = typeof snapshot.errorMessage === 'string'
    ? redactQuotaSecrets(snapshot.errorMessage, extraSecrets)
    : snapshot.errorMessage;
  return {
    ...snapshot,
    supportsAccountPool: isQuotaPoolProvider(snapshot.provider),
    enabled,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

function buildCollectorSubprocessEnv(
  ctx: QuotaCollectorContext,
  target?: QuotaActiveCollectorTarget | null,
): NodeJS.ProcessEnv | undefined {
  if (!ctx.env && !target?.env && !target?.unsetEnv?.length) {
    return undefined;
  }
  const merged: NodeJS.ProcessEnv = { ...(ctx.env ?? process.env) };
  if (target?.unsetEnv) {
    for (const key of target.unsetEnv) {
      delete merged[key];
    }
  }
  if (target?.env) {
    for (const [key, value] of Object.entries(target.env)) {
      merged[key] = value;
    }
  }
  return merged;
}

async function collectActiveApiTargetQuota(
  base: BaseSnapshot,
  ctx: QuotaCollectorContext,
  target: QuotaActiveCollectorTarget,
): Promise<ProviderQuotaSnapshot> {
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
  const fetchJson = ctx.fetchJson ?? defaultFetchJson;
  const now = ctx.now ? ctx.now() : new Date();
  const rawBaseUrl = target.baseUrl?.trim() ?? '';
  const apiKey = target.apiKey?.trim() ?? '';
  const modelName = target.model?.trim() || undefined;
  const parsedBaseUrl = rawBaseUrl ? parseHttpUrl(rawBaseUrl) : null;
  const secrets = apiKey ? [apiKey] : undefined;

  const withActiveMeta = (snap: ProviderQuotaSnapshot): ProviderQuotaSnapshot =>
    finalizeCollectorSnapshot(
      {
        ...snap,
        ...(target.identityKey ? { accountFingerprint: target.identityKey } : {}),
        activeAccountId: target.accountId ?? null,
        activeAccountLabel: target.label ?? null,
        activeAccountKind: 'api',
      },
      secrets,
    );

  if (!parsedBaseUrl) {
    return withActiveMeta({
      ...base,
      status: 'unconfigured',
      source: `${base.provider}-api`,
      ...(modelName ? { planLabel: modelName } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置有效的 API 接口地址',
    });
  }

  const upstream = await collectUpstreamChannelQuota(base, ctx, {
    parsedBaseUrl,
    rawBaseUrl,
    authToken: apiKey,
    modelName,
    now,
    timeoutMs,
    fetchJson,
    customSource: `${base.provider}-api-gateway`,
  });
  if (upstream) {
    return withActiveMeta(upstream);
  }

  const hostname = parsedBaseUrl.hostname.toLowerCase();
  return withActiveMeta({
    ...base,
    status: 'unsupported',
    source: `${base.provider}-api-gateway`,
    endpoint: hostname,
    ...(modelName ? { planLabel: modelName } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: '当前 API 通道暂不支持余额直查',
  });
}

export function defaultIsCommandInstalled(
  commands: readonly string[],
  ctx: Pick<QuotaCollectorContext, 'env' | 'homeDir' | 'platform'>,
): boolean {
  const platform: NodeJS.Platform =
    ctx.platform === 'win32' || ctx.platform === 'darwin' || ctx.platform === 'linux'
      ? ctx.platform
      : process.platform;
  const augmentedEnv = buildAugmentedCliEnv({
    env: ctx.env,
    homeDir: ctx.homeDir,
    platform,
  });
  return isCommandInPath(commands, augmentedEnv, platform);
}

function checkCliInstalled(commands: readonly string[], ctx: QuotaCollectorContext): boolean {
  if (ctx.isCommandInstalled) {
    return ctx.isCommandInstalled(commands);
  }
  return defaultIsCommandInstalled(commands, ctx);
}

function makeBaseSnapshot(
  ctx: QuotaCollectorContext,
  provider: ProviderQuotaSnapshot['provider'],
  displayName: string,
  source: string,
  installed: boolean,
): BaseSnapshot {
  return {
    provider,
    displayName,
    nodeId: ctx.nodeId,
    nodeName: ctx.nodeName,
    platform: ctx.platform,
    installed,
    enabled: false,
    supportsAccountPool: isQuotaPoolProvider(provider),
    source,
    fetchedAt: (ctx.now ? ctx.now() : new Date()).toISOString(),
  };
}

/**
 * Collects AGY quota by running read-only `agy usage --json`.
 * Never touches session locks or writes to disk.
 */
export async function collectAgyQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const result = await collectAgyQuotaInternal(ctx);
  return finalizeCollectorSnapshot(result, ctx.activeTarget ? [ctx.activeTarget.apiKey, ctx.activeTarget.accessToken] : undefined);
}

function resolveCollectorNodePlatform(platform: string | undefined): NodeJS.Platform | undefined {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux'
    ? platform
    : undefined;
}

function buildCollectorFetchContextOptions(
  ctx: Pick<QuotaCollectorContext, 'env' | 'readSystemProxy' | 'platform'>,
): Pick<HttpJsonRequestOptions, 'env' | 'readSystemProxy' | 'platform'> {
  const platform = resolveCollectorNodePlatform(ctx.platform);
  return {
    ...(ctx.env ? { env: ctx.env } : {}),
    ...(ctx.readSystemProxy ? { readSystemProxy: ctx.readSystemProxy } : {}),
    ...(platform ? { platform } : {}),
  };
}

function formatProxyEnvValue(url: URL): string {
  return url.pathname === '/' && !url.search && !url.hash
    ? url.href.replace(/\/$/, '')
    : url.href;
}

/**
 * Injects host OS HTTP(S)/NO_PROXY settings into a subprocess env map without overriding
 * any valid proxy URLs already configured by the caller.
 */
export async function applySystemProxyToEnv(
  merged: NodeJS.ProcessEnv,
  options: {
    platform?: string;
    readSystemProxy?: () => Promise<SystemProxySettings | null>;
  } = {},
): Promise<NodeJS.ProcessEnv> {
  const validAllProxy = normalizeProxyUrl(merged.ALL_PROXY) ?? normalizeProxyUrl(merged.all_proxy);
  const hasValidHttpsProxy = Boolean(
    normalizeProxyUrl(merged.HTTPS_PROXY)
    || normalizeProxyUrl(merged.https_proxy)
    || validAllProxy,
  );
  const hasValidHttpProxy = Boolean(
    normalizeProxyUrl(merged.HTTP_PROXY)
    || normalizeProxyUrl(merged.http_proxy)
    || validAllProxy,
  );

  if (!hasValidHttpsProxy || !hasValidHttpProxy) {
    let sysProxy: SystemProxySettings | null = null;
    if (options.readSystemProxy) {
      try {
        sysProxy = await options.readSystemProxy();
      } catch {
        sysProxy = null;
      }
    } else if (!isTestEnvironment()) {
      const platform = resolveCollectorNodePlatform(options.platform) ?? process.platform;
      sysProxy = await readHostSystemProxy(platform, merged);
    }

    if (sysProxy) {
      const httpsProxy = normalizeProxyUrl(sysProxy.httpsProxy) ?? normalizeProxyUrl(sysProxy.allProxy);
      const httpProxy = normalizeProxyUrl(sysProxy.httpProxy) ?? normalizeProxyUrl(sysProxy.allProxy);
      if (!hasValidHttpsProxy && httpsProxy && !merged.HTTPS_PROXY?.trim() && !merged.https_proxy?.trim()) {
        merged.HTTPS_PROXY = formatProxyEnvValue(httpsProxy);
      }
      if (!hasValidHttpProxy && httpProxy && !merged.HTTP_PROXY?.trim() && !merged.http_proxy?.trim()) {
        merged.HTTP_PROXY = formatProxyEnvValue(httpProxy);
      }
      const noProxyRules = normalizeNoProxyRules(sysProxy.noProxy);
      if (noProxyRules.length > 0 && !merged.NO_PROXY?.trim() && !merged.no_proxy?.trim()) {
        merged.NO_PROXY = noProxyRules.join(',');
      }
    }
  }

  return merged;
}

async function buildAgySubprocessEnv(
  ctx: QuotaCollectorContext,
  target?: QuotaActiveCollectorTarget | null,
): Promise<NodeJS.ProcessEnv> {
  const merged: NodeJS.ProcessEnv = {
    ...(buildCollectorSubprocessEnv(ctx, target) ?? (ctx.env ? { ...ctx.env } : { ...process.env })),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };

  return applySystemProxyToEnv(merged, {
    platform: ctx.platform,
    readSystemProxy: ctx.readSystemProxy,
  });
}

async function collectAgyQuotaInternal(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const execCommand = ctx.execCommand ?? defaultExecCommand;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_AGY_COLLECTOR_TIMEOUT_MS;
  const probeInstalled = ctx.isCommandInstalled
    ? ctx.isCommandInstalled(['agy'])
    : (ctx.execCommand ? true : defaultIsCommandInstalled(['agy'], ctx));

  if (!probeInstalled) {
    return {
      ...makeBaseSnapshot(ctx, 'agy', 'AGY', 'agy-cli', false),
      status: 'unconfigured',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未安装 agy CLI',
    };
  }

  const base = makeBaseSnapshot(ctx, 'agy', 'AGY', 'agy-cli', true);
  const activeTarget = ctx.activeTarget?.provider === 'agy' ? ctx.activeTarget : null;

  if (activeTarget?.mode === 'api') {
    return collectActiveApiTargetQuota(base, ctx, activeTarget);
  }
  if (activeTarget?.mode === 'unconfigured') {
    return {
      ...base,
      status: 'unconfigured',
      source: 'agy-cli',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置 AGY 登录态',
    };
  }

  const subprocessEnv = await buildAgySubprocessEnv(ctx, activeTarget);
  const neutralCwd = os.tmpdir();
  const attachOfficialMeta = (snap: ProviderQuotaSnapshot): ProviderQuotaSnapshot => {
    if (!activeTarget) return snap;
    return {
      ...snap,
      ...(activeTarget.identityKey ? { accountFingerprint: activeTarget.identityKey } : {}),
      ...(activeTarget.planLabel && !snap.planLabel ? { planLabel: activeTarget.planLabel } : {}),
      activeAccountId: activeTarget.accountId ?? null,
      activeAccountLabel: activeTarget.label ?? null,
      activeAccountKind: 'official',
    };
  };

  let stdout = '';
  try {
    const result = await execCommand(
      'agy',
      ['usage', '--json'],
      { timeoutMs, env: subprocessEnv, cwd: neutralCwd },
    );
    stdout = result.stdout;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean };
    if (err.code === 'ENOENT') {
      return {
        ...base,
        installed: false,
        status: 'unconfigured',
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: '未检测到 agy CLI',
      };
    }
    const combined = `${err.message || ''} ${err.stderr || ''} ${err.stdout || ''}`;
    if (AGY_AUTH_ERROR_PATTERN.test(combined)) {
      return attachOfficialMeta({
        ...base,
        status: 'auth_expired',
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: 'AGY 登录态已过期',
      });
    }
    const isTimeout = Boolean(err.killed || err.code === 'ETIMEDOUT');
    return attachOfficialMeta({
      ...base,
      status: 'error',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: isTimeout ? `查询 AGY 额度超时 (${Math.max(1, Math.round(timeoutMs / 1000))}s)` : '查询 AGY 额度失败',
    });
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const trimmed = stdout.trim();
    const jsonStart = trimmed.indexOf('{');
    const jsonText = jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed;
    parsed = asRecord(JSON.parse(jsonText));
  } catch {
    return {
      ...base,
      status: 'error',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '解析 AGY 额度输出失败',
    };
  }

  const commandObj = asRecord(parsed?.command);
  const dataObj = asRecord(commandObj?.data) ?? asRecord(parsed?.data);
  const rawGroups = Array.isArray(dataObj?.groups) ? dataObj.groups : [];

  const groups: QuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    const groupObj = asRecord(rawGroup);
    if (!groupObj) continue;
    const name = typeof groupObj.name === 'string' && groupObj.name.trim() ? groupObj.name.trim() : 'AGY';
    const description = typeof groupObj.description === 'string' && groupObj.description.trim()
      ? groupObj.description.trim()
      : undefined;
    const rawBuckets = Array.isArray(groupObj.buckets) ? groupObj.buckets : [];
    const windows: QuotaWindow[] = [];

    for (const rawBucket of rawBuckets) {
      const bucket = asRecord(rawBucket);
      if (!bucket) continue;
      const fraction = parseFiniteNumber(bucket.remaining_fraction);
      if (fraction === null) continue;
      const remainingPercent = roundPercent(fraction * 100);
      const usedPercent = roundPercent(100 - remainingPercent);
      const rawWindow = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : '';
      const windowSeconds =
        rawWindow === '5h'
          ? 5 * 3600
          : rawWindow === 'weekly'
            ? 7 * 24 * 3600
            : undefined;
      const id = typeof bucket.id === 'string' && bucket.id.trim()
        ? bucket.id.trim()
        : (rawWindow || 'quota');
      const label = resolveWindowLabel(windowSeconds, rawWindow || (typeof bucket.name === 'string' ? bucket.name : undefined));
      windows.push({
        id,
        label,
        remainingPercent,
        usedPercent,
        resetAt: toIsoResetAt(bucket.reset_time),
        ...(windowSeconds ? { windowSeconds } : {}),
      });
    }

    // Order shorter windows (5h) before weekly for compact readability.
    windows.sort((a, b) => (a.windowSeconds ?? Number.MAX_SAFE_INTEGER) - (b.windowSeconds ?? Number.MAX_SAFE_INTEGER));

    if (windows.length > 0) {
      groups.push({
        name,
        ...(description ? { description } : {}),
        windows,
      });
    }
  }

  if (groups.length === 0) {
    return attachOfficialMeta({
      ...base,
      status: 'error',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'AGY 未返回有效额度分组',
    });
  }

  return attachOfficialMeta({
    ...base,
    status: 'ok',
    groups,
    balances: [],
    lowestRemainingPercent: computeLowestRemainingPercent(groups),
  });
}

function parseCodexWindow(raw: unknown, fallbackId: string): QuotaWindow | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const usedRaw = parseFiniteNumber(obj.used_percent);
  if (usedRaw === null) return null;
  const usedPercent = roundPercent(usedRaw);
  const remainingPercent = roundPercent(100 - usedPercent);

  const windowSecondsRaw =
    typeof obj.limit_window_seconds === 'number' && Number.isFinite(obj.limit_window_seconds)
      ? obj.limit_window_seconds
      : typeof obj.window_minutes === 'number' && Number.isFinite(obj.window_minutes)
        ? obj.window_minutes * 60
        : undefined;
  const windowSeconds =
    typeof windowSecondsRaw === 'number' && windowSecondsRaw > 0
      ? Math.round(windowSecondsRaw)
      : undefined;
  // Upstream Codex WHAM may emit a placeholder `reset_at` when `used_percent === 0`; omit to avoid fake countdowns.
  const resetAt = usedRaw === 0 ? null : toIsoResetAt(obj.reset_at ?? obj.resets_at);

  return {
    id: fallbackId,
    label: resolveWindowLabel(windowSeconds, fallbackId),
    remainingPercent,
    usedPercent,
    resetAt,
    ...(windowSeconds ? { windowSeconds } : {}),
  };
}

function parseCodexBalances(rawCredits: unknown): QuotaBalance[] {
  const credits = asRecord(rawCredits);
  if (!credits) return [];
  const amount = parseFiniteNumber(credits.balance);
  if (amount === null) return [];
  return [
    {
      currency: 'CREDITS',
      amount: Math.round(amount * 100) / 100,
      display: formatBalanceDisplay('CREDITS', amount),
      note: credits.unlimited === true ? '无限' : 'Credits',
    },
  ];
}

function parseCodexUsagePayload(payload: Record<string, unknown>): {
  planLabel?: string;
  groups: QuotaGroup[];
  balances: QuotaBalance[];
} | null {
  const planLabel = formatPlanLabel(typeof payload.plan_type === 'string' ? payload.plan_type : undefined);
  const rateLimit = asRecord(payload.rate_limit) ?? asRecord(payload.rate_limits) ?? payload;

  const windows: QuotaWindow[] = [];
  const primary = parseCodexWindow(
    rateLimit.primary_window ?? rateLimit.primary,
    'primary',
  );
  if (primary) windows.push(primary);
  const secondary = parseCodexWindow(
    rateLimit.secondary_window ?? rateLimit.secondary,
    'secondary',
  );
  if (secondary) windows.push(secondary);

  windows.sort((a, b) => (a.windowSeconds ?? Number.MAX_SAFE_INTEGER) - (b.windowSeconds ?? Number.MAX_SAFE_INTEGER));

  const balances = parseCodexBalances(payload.credits ?? rateLimit.credits);
  if (windows.length === 0 && balances.length === 0) {
    return null;
  }

  const groups: QuotaGroup[] = windows.length > 0
    ? [{ name: planLabel ? `Codex ${planLabel}` : 'Codex', windows }]
    : [];

  return {
    ...(planLabel ? { planLabel } : {}),
    groups,
    balances,
  };
}

async function readCodexFallbackFromSessions(
  codexHomeDir: string,
  readTextFile: (filePath: string) => Promise<string>,
  findFiles: (sessionsDir: string, limit: number) => Promise<string[]>,
  options?: {
    expectedAccountId?: string;
    requireAccountMatch?: boolean;
  },
): Promise<{ planLabel?: string; groups: QuotaGroup[]; balances: QuotaBalance[] } | null> {
  const requireMatch = Boolean(options?.requireAccountMatch);
  const expectedAccountId = options?.expectedAccountId?.trim() || '';
  if (requireMatch && !expectedAccountId) {
    return null;
  }
  const sessionsDir = path.join(codexHomeDir, 'sessions');
  const files = await findFiles(sessionsDir, MAX_CODEX_SESSION_FILES_TO_SCAN);

  for (const filePath of files) {
    let text = '';
    try {
      text = await readTextFile(filePath);
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    let fileAccountId = '';
    if (requireMatch) {
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || (!trimmed.includes('account_id') && !trimmed.includes('accountId'))) continue;
        try {
          const parsedLine = asRecord(JSON.parse(trimmed));
          const payloadObj = asRecord(parsedLine?.payload);
          const candidate =
            (typeof parsedLine?.account_id === 'string' && parsedLine.account_id.trim())
            || (typeof parsedLine?.accountId === 'string' && parsedLine.accountId.trim())
            || (typeof payloadObj?.account_id === 'string' && payloadObj.account_id.trim())
            || (typeof payloadObj?.accountId === 'string' && payloadObj.accountId.trim())
            || '';
          if (candidate) {
            fileAccountId = candidate;
            break;
          }
        } catch {
          // Ignore malformed JSONL lines.
        }
      }
      if (!fileAccountId || fileAccountId !== expectedAccountId) {
        continue;
      }
    }

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.includes('rate_limits')) continue;
      try {
        const entry = asRecord(JSON.parse(line));
        const payload = asRecord(entry?.payload);
        const rateLimits = asRecord(payload?.rate_limits);
        if (!rateLimits) continue;
        if (requireMatch) {
          const entryAccountId =
            (typeof payload?.account_id === 'string' && payload.account_id.trim())
            || (typeof rateLimits.account_id === 'string' && rateLimits.account_id.trim())
            || fileAccountId;
          if (!entryAccountId || entryAccountId !== expectedAccountId) {
            continue;
          }
        }
        const parsed = parseCodexUsagePayload(rateLimits);
        if (parsed) return parsed;
      } catch {
        // Ignore malformed JSONL lines.
      }
    }
  }
  return null;
}

/**
 * Collects Codex quota via official ChatGPT WHAM usage endpoint (using `~/.codex/auth.json` or active vault target),
 * strictly blocking cross-identity fallback to `~/.codex/sessions/*.jsonl`.
 */
export async function collectCodexQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const result = await collectCodexQuotaInternal(ctx);
  return finalizeCollectorSnapshot(result, ctx.activeTarget ? [ctx.activeTarget.apiKey, ctx.activeTarget.accessToken] : undefined);
}

async function collectCodexQuotaInternal(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const homeDir = ctx.homeDir ?? os.homedir();
  const activeTarget = ctx.activeTarget?.provider === 'codex' ? ctx.activeTarget : null;
  const effectiveCodexEnv = activeTarget?.env
    ? { ...(ctx.env ?? process.env), ...activeTarget.env }
    : ctx.env;
  const codexHomeDir = resolveCodexHomeDir({ homeDir, env: effectiveCodexEnv });
  const usageUrl = readConfiguredEnv(ctx.env, 'FRIDAY_CODEX_USAGE_URL', DEFAULT_CODEX_USAGE_URL);
  const endpointHost = resolveUrlEndpointHost(usageUrl, 'chatgpt.com');
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
  const fetchJson = ctx.fetchJson ?? defaultFetchJson;
  const readTextFile = ctx.readTextFile ?? defaultReadTextFile;
  const findFiles = ctx.findRecentCodexSessionFiles ?? defaultFindRecentCodexSessionFiles;
  const installed = checkCliInstalled(['codex'], ctx);
  const base = makeBaseSnapshot(ctx, 'codex', 'Codex', 'codex-wham-api', installed);

  if (activeTarget?.mode === 'api') {
    return collectActiveApiTargetQuota(base, ctx, activeTarget);
  }
  if (activeTarget?.mode === 'unconfigured') {
    return {
      ...base,
      status: 'unconfigured',
      source: 'codex-auth',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置 Codex 登录态',
    };
  }

  let authObj: Record<string, unknown> | null = null;
  let authMissing = false;
  let accessToken = activeTarget?.accessToken?.trim() ?? '';
  let accountId = activeTarget?.workspaceId?.trim() ?? '';
  if (!accessToken && !ctx.standbyTargetOnly) {
    try {
      const rawAuth = await readTextFile(path.join(codexHomeDir, 'auth.json'));
      authObj = asRecord(JSON.parse(rawAuth));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        authMissing = true;
      }
    }
    const tokensObj = asRecord(authObj?.tokens);
    accessToken = typeof tokensObj?.access_token === 'string' ? tokensObj.access_token.trim() : '';
    if (!accountId) {
      accountId = typeof tokensObj?.account_id === 'string' ? tokensObj.account_id.trim() : '';
    }
  }
  const accountFingerprint = activeTarget?.identityKey || (accountId ? sha256Short(accountId) : undefined);

  const attachOfficialMeta = (snap: ProviderQuotaSnapshot): ProviderQuotaSnapshot => {
    if (!activeTarget) return snap;
    return {
      ...snap,
      ...(accountFingerprint ? { accountFingerprint } : {}),
      ...(activeTarget.planLabel && !snap.planLabel ? { planLabel: activeTarget.planLabel } : {}),
      activeAccountId: activeTarget.accountId ?? null,
      activeAccountLabel: activeTarget.label ?? null,
      activeAccountKind: 'official',
    };
  };

  let primaryAuthExpired = false;
  let primaryError: string | undefined;

  if (accessToken) {
    const res = await fetchJson(usageUrl, {
      timeoutMs,
      ...buildCollectorFetchContextOptions(ctx),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'codex-cli',
        ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
      },
    });

    if (res.statusCode >= 200 && res.statusCode < 300) {
      const bodyObj = asRecord(res.body);
      const parsed = bodyObj ? parseCodexUsagePayload(bodyObj) : null;
      if (parsed) {
        return attachOfficialMeta({
          ...base,
          status: 'ok',
          source: 'codex-wham-api',
          endpoint: endpointHost,
          ...(parsed.planLabel ? { planLabel: parsed.planLabel } : {}),
          ...(accountFingerprint ? { accountFingerprint } : {}),
          groups: parsed.groups,
          balances: parsed.balances,
          lowestRemainingPercent: computeLowestRemainingPercent(parsed.groups),
        });
      }
      primaryError = 'Codex 额度响应格式异常';
    } else if (res.statusCode === 401 || res.statusCode === 403) {
      const detail = asRecord(res.body);
      const code = asRecord(detail?.error)?.code ?? detail?.code;
      const revoked = code === 'token_revoked';
      primaryAuthExpired = revoked || res.statusCode === 401;
      primaryError = revoked
        ? '该账号的授权已撤销，请通过「添加官方号」重新授权。'
        : res.statusCode === 403
          ? '该账号无权查看额度，请检查账号权限。'
          : '登录凭据无效或已过期，请重新授权。';
      if (revoked || activeTarget) {
        return attachOfficialMeta({
          ...base,
          status: primaryAuthExpired ? 'auth_expired' : 'error',
          endpoint: endpointHost,
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          ...(accountFingerprint ? { accountFingerprint } : {}),
          errorMessage: primaryError,
        });
      }
    } else {
      primaryError = formatHttpFailureMessage('Codex', res, [accessToken]);
    }
  }

  // Fallback: strictly forbid cross-identity session log fallback when account-pool isolation is active.
  const forbidBlindFallback = Boolean(ctx.disableCodexSessionFallback || activeTarget);
  const fallback = await readCodexFallbackFromSessions(codexHomeDir, readTextFile, findFiles, {
    expectedAccountId: accountId,
    requireAccountMatch: forbidBlindFallback,
  });
  if (fallback) {
    return attachOfficialMeta({
      ...base,
      status: 'ok',
      source: 'codex-session-log',
      endpoint: endpointHost,
      ...(fallback.planLabel ? { planLabel: fallback.planLabel } : {}),
      ...(accountFingerprint ? { accountFingerprint } : {}),
      groups: fallback.groups,
      balances: fallback.balances,
      lowestRemainingPercent: computeLowestRemainingPercent(fallback.groups),
      stale: true,
    });
  }

  if (authMissing || !accessToken) {
    return attachOfficialMeta({
      ...base,
      status: 'unconfigured',
      source: 'codex-auth',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置 Codex 登录态',
    });
  }

  return attachOfficialMeta({
    ...base,
    status: primaryAuthExpired ? 'auth_expired' : 'error',
    endpoint: endpointHost,
    ...(accountFingerprint ? { accountFingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: primaryError || '查询 Codex 额度失败',
  });
}

function parseAnthropicOAuthWindow(raw: unknown, id: string, windowSeconds: number): QuotaWindow | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const rawUtil = parseFiniteNumber(obj.utilization);
  if (rawUtil === null) return null;
  const usedPercent = roundPercent(rawUtil);
  const remainingPercent = roundPercent(100 - usedPercent);
  return {
    id,
    label: resolveWindowLabel(windowSeconds, id),
    remainingPercent,
    usedPercent,
    resetAt: toIsoResetAt(obj.resets_at ?? obj.reset_at),
    windowSeconds,
  };
}

function formatDateYmd(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isDeepSeekHost(hostname: string): boolean {
  return hostname === 'deepseek.com' || hostname.endsWith('.deepseek.com');
}

function isVolcengineArkHost(hostname: string): boolean {
  return (
    hostname === 'volces.com'
    || hostname.endsWith('.volces.com')
    || hostname === 'volcengine.com'
    || hostname.endsWith('.volcengine.com')
    || hostname === 'bytepluses.com'
    || hostname.endsWith('.bytepluses.com')
  );
}

function isMoonshotKimiHost(hostname: string): boolean {
  return (
    hostname === 'moonshot.cn'
    || hostname.endsWith('.moonshot.cn')
    || hostname === 'moonshot.ai'
    || hostname.endsWith('.moonshot.ai')
    || hostname === 'kimi.com'
    || hostname.endsWith('.kimi.com')
  );
}

function isZhipuGlmHost(hostname: string): boolean {
  return (
    hostname === 'bigmodel.cn'
    || hostname.endsWith('.bigmodel.cn')
    || hostname === 'zhipuai.cn'
    || hostname.endsWith('.zhipuai.cn')
    || hostname === 'z.ai'
    || hostname.endsWith('.z.ai')
  );
}

function isAnthropicOfficialHost(hostname: string): boolean {
  return hostname === 'api.anthropic.com' || hostname.endsWith('.anthropic.com');
}

async function collectDeepSeekBalance(
  base: BaseSnapshot,
  params: {
    origin: string;
    hostname: string;
    authToken: string;
    modelName?: string;
    timeoutMs: number;
    fetchCtxOpts?: Pick<HttpJsonRequestOptions, 'env' | 'readSystemProxy' | 'platform'>;
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  },
): Promise<ProviderQuotaSnapshot> {
  const { origin, hostname, authToken, modelName, timeoutMs, fetchCtxOpts, fetchJson } = params;
  const fingerprint = authToken ? sha256Short(`deepseek:${authToken}`) : undefined;
  if (!authToken) {
    return {
      ...base,
      status: 'unconfigured',
      source: 'deepseek-balance-api',
      planLabel: 'DeepSeek',
      endpoint: hostname,
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置 DeepSeek API Key',
    };
  }

  const res = await fetchJson(`${origin}/user/balance`, {
    timeoutMs,
    ...fetchCtxOpts,
    headers: {
      Authorization: `Bearer ${authToken}`,
    },
  });

  if (res.statusCode >= 200 && res.statusCode < 300) {
    const bodyObj = asRecord(res.body);
    const rawInfos = Array.isArray(bodyObj?.balance_infos) ? bodyObj.balance_infos : [];
    const balances: QuotaBalance[] = [];
    for (const item of rawInfos) {
      const info = asRecord(item);
      if (!info) continue;
      const currency = typeof info.currency === 'string' && info.currency.trim()
        ? info.currency.trim().toUpperCase()
        : 'CNY';
      const total = parseFiniteNumber(info.total_balance);
      if (total === null) continue;
      balances.push({
        currency,
        amount: Math.round(total * 100) / 100,
        display: formatBalanceDisplay(currency, total),
        ...(modelName ? { note: modelName } : {}),
      });
    }

    if (balances.length > 0) {
      return {
        ...base,
        status: 'ok',
        source: 'deepseek-balance-api',
        planLabel: 'DeepSeek',
        endpoint: hostname,
        ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
        groups: [],
        balances,
        lowestRemainingPercent: null,
      };
    }
    return {
      ...base,
      status: 'error',
      source: 'deepseek-balance-api',
      planLabel: 'DeepSeek',
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'DeepSeek 未返回余额信息',
    };
  }

  if (res.statusCode === 401 || res.statusCode === 403) {
    return {
      ...base,
      status: 'auth_expired',
      source: 'deepseek-balance-api',
      planLabel: 'DeepSeek',
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'DeepSeek 密钥无效或已过期',
    };
  }

  return {
    ...base,
    status: 'error',
    source: 'deepseek-balance-api',
    planLabel: 'DeepSeek',
    endpoint: hostname,
    ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: formatHttpFailureMessage('DeepSeek', res, [authToken]),
  };
}

async function collectMoonshotBalance(
  base: BaseSnapshot,
  params: {
    origin: string;
    hostname: string;
    authToken: string;
    modelName?: string;
    timeoutMs: number;
    fetchCtxOpts?: Pick<HttpJsonRequestOptions, 'env' | 'readSystemProxy' | 'platform'>;
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  },
): Promise<ProviderQuotaSnapshot> {
  const { origin, hostname, authToken, modelName, timeoutMs, fetchCtxOpts, fetchJson } = params;
  const isKimiHost = hostname === 'kimi.com' || hostname.endsWith('.kimi.com');
  const planLabel = isKimiHost ? 'Kimi' : 'Moonshot / Kimi';
  const fingerprint = authToken ? sha256Short(`moonshot:${hostname}:${authToken}`) : undefined;

  if (!authToken) {
    return {
      ...base,
      status: 'unconfigured',
      source: 'moonshot-balance-api',
      planLabel,
      endpoint: hostname,
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置 Moonshot / Kimi API Key',
    };
  }

  const res = await fetchJson(`${origin}/v1/users/me/balance`, {
    timeoutMs,
    ...fetchCtxOpts,
    headers: {
      Authorization: `Bearer ${authToken}`,
    },
  });

  if (res.statusCode >= 200 && res.statusCode < 300) {
    const bodyObj = asRecord(res.body);
    const dataObj = asRecord(bodyObj?.data) ?? bodyObj;
    let amount = parseFiniteNumber(dataObj?.available_balance);
    if (amount === null) {
      const cash = parseFiniteNumber(dataObj?.cash_balance);
      const voucher = parseFiniteNumber(dataObj?.voucher_balance);
      if (cash !== null || voucher !== null) {
        amount = (cash ?? 0) + (voucher ?? 0);
      }
    }

    if (amount !== null) {
      const currency = typeof dataObj?.currency === 'string' && dataObj.currency.trim()
        ? dataObj.currency.trim().toUpperCase()
        : (hostname === 'moonshot.ai' || hostname.endsWith('.moonshot.ai') ? 'USD' : 'CNY');
      const rounded = Math.round(amount * 100) / 100;
      return {
        ...base,
        status: 'ok',
        source: 'moonshot-balance-api',
        planLabel,
        endpoint: hostname,
        ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
        groups: [],
        balances: [
          {
            currency,
            amount: rounded,
            display: formatBalanceDisplay(currency, rounded),
            ...(modelName ? { note: modelName } : {}),
          },
        ],
        lowestRemainingPercent: null,
      };
    }

    return {
      ...base,
      status: 'error',
      source: 'moonshot-balance-api',
      planLabel,
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'Moonshot 未返回有效余额字段',
    };
  }

  if (res.statusCode === 404 && isKimiHost) {
    return {
      ...base,
      status: 'unsupported',
      source: 'moonshot-balance-api',
      planLabel,
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '已识别 Kimi 通道，当前接口暂不开放余额直查',
    };
  }

  if (res.statusCode === 401 || res.statusCode === 403) {
    return {
      ...base,
      status: 'auth_expired',
      source: 'moonshot-balance-api',
      planLabel,
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'Moonshot / Kimi 密钥无效或已过期',
    };
  }

  return {
    ...base,
    status: 'error',
    source: 'moonshot-balance-api',
    planLabel,
    endpoint: hostname,
    ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: formatHttpFailureMessage('Moonshot', res, [authToken]),
  };
}

function formatArkProductName(product: string, tier?: string): string {
  const normalized = product.trim().toLowerCase();
  const baseName =
    normalized === 'coding-plan'
      ? 'Coding Plan'
      : normalized === 'coding-plan-team'
        ? 'Coding Plan Team'
        : normalized === 'agent-plan'
          ? 'Agent Plan'
          : normalized === 'agent-plan-team'
            ? 'Agent Plan Team'
            : (product.trim() || '火山方舟套餐');
  const formattedTier = formatPlanLabel(tier);
  return formattedTier ? `${baseName} · ${formattedTier}` : baseName;
}

function resolveArkPeriodMeta(rawLabel: string): { id: string; label: string; windowSeconds?: number } {
  const normalized = rawLabel.trim().toLowerCase();
  if (normalized === '5h' || normalized === 'five_hour') {
    return { id: '5h', label: '5h 额度', windowSeconds: 5 * 3600 };
  }
  if (normalized === 'session') {
    return { id: 'session', label: '会话额度', windowSeconds: 5 * 3600 };
  }
  if (normalized === 'daily' || normalized === 'day') {
    return { id: 'daily', label: '日额度', windowSeconds: 24 * 3600 };
  }
  if (normalized === 'weekly' || normalized === 'week') {
    return { id: 'weekly', label: '周额度', windowSeconds: 7 * 24 * 3600 };
  }
  if (normalized === 'monthly' || normalized === 'month') {
    return { id: 'monthly', label: '月额度', windowSeconds: 30 * 24 * 3600 };
  }
  return { id: normalized || 'quota', label: rawLabel.trim() || '配额' };
}

function resolveArkPlanLabel(rawBaseUrl: string, products: readonly string[]): string {
  const lowerUrl = rawBaseUrl.toLowerCase();
  const lowerProducts = products.map((p) => p.toLowerCase());
  const hasCoding = lowerProducts.some((p) => p.startsWith('coding-plan'));
  const hasAgent = lowerProducts.some((p) => p.startsWith('agent-plan'));
  if (lowerUrl.includes('/coding') || (hasCoding && !hasAgent)) {
    return '火山方舟 Coding Plan';
  }
  if (lowerUrl.includes('/agent') || (hasAgent && !hasCoding)) {
    return '火山方舟 Agent Plan';
  }
  if (hasCoding && hasAgent) {
    return '火山方舟套餐';
  }
  return '火山方舟';
}

async function collectVolcengineArkQuota(
  base: BaseSnapshot,
  ctx: QuotaCollectorContext,
  params: {
    rawBaseUrl: string;
    hostname: string;
    authToken: string;
    timeoutMs: number;
  },
): Promise<ProviderQuotaSnapshot> {
  const { rawBaseUrl, hostname, authToken, timeoutMs } = params;
  const fallbackPlanLabel = resolveArkPlanLabel(rawBaseUrl, []);
  const tokenFingerprint = authToken ? sha256Short(`ark:${hostname}:${authToken}`) : undefined;
  const execCommand = ctx.execCommand ?? defaultExecCommand;
  const arkCliAvailable = ctx.isCommandInstalled
    ? ctx.isCommandInstalled(['arkcli'])
    : (ctx.execCommand ? true : defaultIsCommandInstalled(['arkcli'], ctx));

  if (!arkCliAvailable) {
    return {
      ...base,
      status: 'unsupported',
      source: 'volcengine-ark',
      planLabel: fallbackPlanLabel,
      endpoint: hostname,
      ...(tokenFingerprint ? { accountFingerprint: tokenFingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '已识别火山方舟通道（安装并登录 arkcli 后可查看套餐额度）',
    };
  }

  let stdout = '';
  try {
    const result = await execCommand(
      'arkcli',
      ['usage', 'plan', '--format', 'json'],
      { timeoutMs: Math.min(timeoutMs, ARKCLI_PLAN_TIMEOUT_MS) },
    );
    stdout = result.stdout;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean };
    if (err.code === 'ENOENT') {
      return {
        ...base,
        status: 'unsupported',
        source: 'volcengine-ark',
        planLabel: fallbackPlanLabel,
        endpoint: hostname,
        ...(tokenFingerprint ? { accountFingerprint: tokenFingerprint } : {}),
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: '已识别火山方舟通道（安装并登录 arkcli 后可查看套餐额度）',
      };
    }
    const combined = `${err.message || ''} ${err.stderr || ''} ${err.stdout || ''}`;
    if (ARK_AUTH_ERROR_PATTERN.test(combined)) {
      return {
        ...base,
        status: 'auth_expired',
        source: 'arkcli-usage-plan',
        planLabel: fallbackPlanLabel,
        endpoint: hostname,
        ...(tokenFingerprint ? { accountFingerprint: tokenFingerprint } : {}),
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: 'arkcli 登录态未就绪或已过期，请执行 arkcli auth login',
      };
    }
    return {
      ...base,
      status: 'unsupported',
      source: 'arkcli-usage-plan',
      planLabel: fallbackPlanLabel,
      endpoint: hostname,
      ...(tokenFingerprint ? { accountFingerprint: tokenFingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: err.killed ? '查询火山方舟套餐额度超时' : '暂无法通过 arkcli 获取火山方舟套餐额度',
    };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const trimmed = stdout.trim();
    const jsonStart = trimmed.indexOf('{');
    const jsonText = jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed;
    parsed = asRecord(JSON.parse(jsonText));
  } catch {
    return {
      ...base,
      status: 'error',
      source: 'arkcli-usage-plan',
      planLabel: fallbackPlanLabel,
      endpoint: hostname,
      ...(tokenFingerprint ? { accountFingerprint: tokenFingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '解析 arkcli 套餐额度输出失败',
    };
  }

  const viewer = asRecord(parsed?.viewer);
  const viewerAccountId = typeof viewer?.account_id === 'string' ? viewer.account_id.trim() : '';
  const fingerprint = tokenFingerprint || (viewerAccountId ? sha256Short(`ark-viewer:${viewerAccountId}`) : undefined);
  const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];

  const lowerUrl = rawBaseUrl.toLowerCase();
  const preferCoding = lowerUrl.includes('/coding');
  const preferAgent = lowerUrl.includes('/agent');

  const parsedEntries: Array<{ product: string; group: QuotaGroup }> = [];
  let sawAuthError = false;

  for (const rawItem of rawItems) {
    const item = asRecord(rawItem);
    if (!item) continue;
    const itemError = typeof item.error === 'string' ? item.error : '';
    if (itemError && ARK_AUTH_ERROR_PATTERN.test(itemError)) {
      sawAuthError = true;
    }
    if (item.subscribed !== true) continue;
    const product = typeof item.product === 'string' ? item.product.trim() : '';
    const tier = typeof item.tier === 'string' ? item.tier.trim() : undefined;
    const rawPeriods = Array.isArray(item.periods) ? item.periods : [];
    const windows: QuotaWindow[] = [];

    for (const rawPeriod of rawPeriods) {
      const period = asRecord(rawPeriod);
      if (!period) continue;
      let usedPercentRaw = parseFiniteNumber(period.percent);
      if (usedPercentRaw === null) {
        const used = parseFiniteNumber(period.used);
        const total = parseFiniteNumber(period.total);
        if (used !== null && total !== null && total > 0) {
          usedPercentRaw = (used / total) * 100;
        }
      }
      if (usedPercentRaw === null) continue;
      const usedPercent = roundPercent(usedPercentRaw);
      const remainingPercent = roundPercent(100 - usedPercent);
      const rawLabel = typeof period.label === 'string' ? period.label : '';
      const meta = resolveArkPeriodMeta(rawLabel);
      windows.push({
        id: `${product || 'ark'}-${meta.id}`,
        label: meta.label,
        remainingPercent,
        usedPercent,
        resetAt: toIsoResetAt(period.reset_at),
        ...(meta.windowSeconds ? { windowSeconds: meta.windowSeconds } : {}),
      });
    }

    windows.sort((a, b) => (a.windowSeconds ?? Number.MAX_SAFE_INTEGER) - (b.windowSeconds ?? Number.MAX_SAFE_INTEGER));
    if (windows.length > 0) {
      parsedEntries.push({
        product,
        group: {
          name: formatArkProductName(product, tier),
          windows,
        },
      });
    }
  }

  if (parsedEntries.length > 0) {
    parsedEntries.sort((a, b) => {
      const rank = (prod: string) => {
        const p = prod.toLowerCase();
        if (preferCoding && p.startsWith('coding-plan')) return 0;
        if (preferAgent && p.startsWith('agent-plan')) return 0;
        if (p.startsWith('coding-plan')) return 1;
        if (p.startsWith('agent-plan')) return 2;
        return 3;
      };
      return rank(a.product) - rank(b.product);
    });
    const groups = parsedEntries.map((entry) => entry.group);
    const planLabel = resolveArkPlanLabel(rawBaseUrl, parsedEntries.map((e) => e.product));
    return {
      ...base,
      status: 'ok',
      source: 'arkcli-usage-plan',
      planLabel,
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups,
      balances: [],
      lowestRemainingPercent: computeLowestRemainingPercent(groups),
    };
  }

  if (sawAuthError) {
    return {
      ...base,
      status: 'auth_expired',
      source: 'arkcli-usage-plan',
      planLabel: fallbackPlanLabel,
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'arkcli 登录态已过期，请执行 arkcli auth login',
    };
  }

  return {
    ...base,
    status: 'unsupported',
    source: 'arkcli-usage-plan',
    planLabel: fallbackPlanLabel,
    endpoint: hostname,
    ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: '未检测到火山方舟有效套餐订阅（按量计费通道暂不支持余额直查）',
  };
}

function buildZhipuGlmSnapshot(
  base: BaseSnapshot,
  params: {
    rawBaseUrl: string;
    hostname: string;
    authToken: string;
    modelName?: string;
  },
): ProviderQuotaSnapshot {
  const { rawBaseUrl, hostname, authToken, modelName } = params;
  const isCodingPlan = rawBaseUrl.toLowerCase().includes('/coding');
  const planLabel = isCodingPlan
    ? '智谱 GLM Coding Plan'
    : (modelName ? `智谱 GLM · ${modelName}` : '智谱 GLM');
  const fingerprint = authToken ? sha256Short(`zhipu:${hostname}:${authToken}`) : undefined;

  if (!authToken) {
    return {
      ...base,
      status: 'unconfigured',
      source: 'zhipu-glm-config',
      planLabel,
      endpoint: hostname,
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置智谱 GLM API Key',
    };
  }

  return {
    ...base,
    status: 'unsupported',
    source: 'zhipu-glm-config',
    planLabel,
    endpoint: hostname,
    ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: '已识别智谱 GLM 通道，官方 API 暂不开放余额直查',
  };
}

async function collectOneApiOrCustomGatewayQuota(
  base: BaseSnapshot,
  params: {
    origin: string;
    hostname: string;
    authToken: string;
    modelName?: string;
    now: Date;
    timeoutMs: number;
    fetchCtxOpts?: Pick<HttpJsonRequestOptions, 'env' | 'readSystemProxy' | 'platform'>;
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
    customSource: string;
  },
): Promise<ProviderQuotaSnapshot> {
  const { origin, hostname, authToken, modelName, now, timeoutMs, fetchCtxOpts, fetchJson, customSource } = params;
  const fingerprint = authToken ? sha256Short(`gateway:${hostname}:${authToken}`) : undefined;
  const planLabel = modelName || hostname;

  const unsupported: ProviderQuotaSnapshot = {
    ...base,
    status: 'unsupported',
    source: customSource,
    planLabel,
    endpoint: hostname,
    ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
  };

  if (authToken) {
    const subRes = await fetchJson(`${origin}/v1/dashboard/billing/subscription`, {
      timeoutMs: Math.min(timeoutMs, ONEAPI_BILLING_TIMEOUT_MS),
      ...fetchCtxOpts,
      headers: { Authorization: `Bearer ${authToken}` },
    });

    if (subRes.statusCode >= 200 && subRes.statusCode < 300) {
      const subObj = asRecord(subRes.body);
      const hardLimit = parseFiniteNumber(subObj?.hard_limit_usd);
      if (hardLimit !== null && hardLimit > 0) {
        const endDate = new Date(now.getTime() + 24 * 3600 * 1000);
        const startDate = new Date(now.getTime() - 90 * 24 * 3600 * 1000);
        const usageUrl = `${origin}/v1/dashboard/billing/usage?start_date=${formatDateYmd(startDate)}&end_date=${formatDateYmd(endDate)}`;
        const usageRes = await fetchJson(usageUrl, {
          timeoutMs: Math.min(timeoutMs, ONEAPI_BILLING_TIMEOUT_MS),
          ...fetchCtxOpts,
          headers: { Authorization: `Bearer ${authToken}` },
        });
        const usageObj = usageRes.statusCode >= 200 && usageRes.statusCode < 300
          ? asRecord(usageRes.body)
          : null;
        const totalUsageCents = parseFiniteNumber(usageObj?.total_usage);
        // A subscription limit alone says nothing about the available balance.
        if (totalUsageCents === null || totalUsageCents < 0) return unsupported;
        const usedUsd = totalUsageCents / 100;
        const remainingUsd = Math.max(0, Math.round((hardLimit - usedUsd) * 100) / 100);
        const remainingPercent = roundPercent((remainingUsd / hardLimit) * 100);
        const usedPercent = roundPercent(100 - remainingPercent);

        const groups: QuotaGroup[] = [
          {
            name: hostname,
            windows: [
              {
                id: 'billing-quota',
                label: '额度',
                remainingPercent,
                usedPercent,
                resetAt: null,
              },
            ],
          },
        ];

        return {
          ...base,
          status: 'ok',
          source: 'oneapi-billing-api',
          planLabel,
          endpoint: hostname,
          ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
          groups,
          balances: [
            {
              currency: 'USD',
              amount: remainingUsd,
              display: formatBalanceDisplay('USD', remainingUsd),
              ...(modelName ? { note: modelName } : {}),
            },
          ],
          lowestRemainingPercent: computeLowestRemainingPercent(groups),
        };
      }
    }
  }

  return unsupported;
}

async function collectAnthropicOAuthQuota(
  base: BaseSnapshot,
  params: {
    oauthToken: string;
    usageUrl: string;
    betaHeader: string;
    endpointHost: string;
    timeoutMs: number;
    fetchCtxOpts?: Pick<HttpJsonRequestOptions, 'env' | 'readSystemProxy' | 'platform'>;
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  },
): Promise<ProviderQuotaSnapshot> {
  const { oauthToken, usageUrl, betaHeader, endpointHost, timeoutMs, fetchCtxOpts, fetchJson } = params;
  const fingerprint = sha256Short(`anthropic-oauth:${oauthToken}`);
  const res = await fetchJson(usageUrl, {
    timeoutMs,
    ...fetchCtxOpts,
    headers: {
      Authorization: `Bearer ${oauthToken}`,
      'anthropic-beta': betaHeader,
    },
  });

  if (res.statusCode >= 200 && res.statusCode < 300) {
    const bodyObj = asRecord(res.body);
    const windows: QuotaWindow[] = [];
    const fiveHour = parseAnthropicOAuthWindow(bodyObj?.five_hour, 'five_hour', 5 * 3600);
    if (fiveHour) windows.push(fiveHour);
    const sevenDay = parseAnthropicOAuthWindow(bodyObj?.seven_day, 'seven_day', 7 * 24 * 3600);
    if (sevenDay) windows.push(sevenDay);

    if (windows.length > 0) {
      const groups: QuotaGroup[] = [{ name: 'Claude', windows }];
      return {
        ...base,
        status: 'ok',
        source: 'anthropic-oauth-api',
        planLabel: 'Claude',
        endpoint: endpointHost,
        accountFingerprint: fingerprint,
        groups,
        balances: [],
        lowestRemainingPercent: computeLowestRemainingPercent(groups),
      };
    }

    return {
      ...base,
      status: 'error',
      source: 'anthropic-oauth-api',
      planLabel: 'Claude',
      endpoint: endpointHost,
      accountFingerprint: fingerprint,
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'Anthropic 未返回有效额度窗口',
    };
  }

  if (res.statusCode === 401 || res.statusCode === 403) {
    return {
      ...base,
      status: 'auth_expired',
      source: 'anthropic-oauth-api',
      planLabel: 'Claude',
      endpoint: endpointHost,
      accountFingerprint: fingerprint,
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'Claude OAuth 登录态已过期',
    };
  }

  return {
    ...base,
    status: 'error',
    source: 'anthropic-oauth-api',
    planLabel: 'Claude',
    endpoint: endpointHost,
    accountFingerprint: fingerprint,
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: formatHttpFailureMessage('Claude', res, [oauthToken]),
  };
}

async function collectUpstreamChannelQuota(
  base: BaseSnapshot,
  ctx: QuotaCollectorContext,
  params: {
    parsedBaseUrl: URL;
    rawBaseUrl: string;
    authToken: string;
    modelName?: string;
    now: Date;
    timeoutMs: number;
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
    customSource: string;
  },
): Promise<ProviderQuotaSnapshot | null> {
  const { parsedBaseUrl, rawBaseUrl, authToken, modelName, now, timeoutMs, fetchJson, customSource } = params;
  const hostname = parsedBaseUrl.hostname.toLowerCase();
  const fetchCtxOpts = buildCollectorFetchContextOptions(ctx);

  if (isDeepSeekHost(hostname)) {
    return collectDeepSeekBalance(base, {
      origin: parsedBaseUrl.origin,
      hostname,
      authToken,
      modelName,
      timeoutMs,
      fetchCtxOpts,
      fetchJson,
    });
  }

  if (isVolcengineArkHost(hostname)) {
    return collectVolcengineArkQuota(base, ctx, {
      rawBaseUrl,
      hostname,
      authToken,
      timeoutMs,
    });
  }

  if (isMoonshotKimiHost(hostname)) {
    return collectMoonshotBalance(base, {
      origin: parsedBaseUrl.origin,
      hostname,
      authToken,
      modelName,
      timeoutMs,
      fetchCtxOpts,
      fetchJson,
    });
  }

  if (isZhipuGlmHost(hostname)) {
    return buildZhipuGlmSnapshot(base, {
      rawBaseUrl,
      hostname,
      authToken,
      modelName,
    });
  }

  if (!isAnthropicOfficialHost(hostname)) {
    return collectOneApiOrCustomGatewayQuota(base, {
      origin: parsedBaseUrl.origin,
      hostname,
      authToken,
      modelName,
      now,
      timeoutMs,
      fetchCtxOpts,
      fetchJson,
      customSource,
    });
  }

  return null;
}

/**
 * Collects Claude Code quota/balance by inspecting `~/.claude/settings.json` (and `~/.claude/.credentials.json`):
 * - DeepSeek (`deepseek.com`): `/user/balance`
 * - Volcengine Ark (`*.volces.com` / `*.volcengine.com`): Coding Plan / Agent Plan via short-timeout `arkcli usage plan --format json`
 * - Moonshot / Kimi (`*.moonshot.cn` / `*.moonshot.ai` / `*.kimi.com`): `/v1/users/me/balance`
 * - Zhipu GLM (`*.bigmodel.cn` / `*.zhipuai.cn` / `*.z.ai`): endpoint & plan recognition
 * - Official Anthropic OAuth: `api.anthropic.com/api/oauth/usage`
 * - Third-party / OneAPI gateway: probes `/v1/dashboard/billing/subscription` + `/usage`, degrading gracefully to `unsupported`.
 */
export async function collectClaudeQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const result = await collectClaudeQuotaInternal(ctx);
  return finalizeCollectorSnapshot(result, ctx.activeTarget ? [ctx.activeTarget.apiKey, ctx.activeTarget.accessToken] : undefined);
}

async function collectClaudeQuotaInternal(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const homeDir = ctx.homeDir ?? os.homedir();
  const activeTarget = ctx.activeTarget?.provider === 'claude' ? ctx.activeTarget : null;
  const effectiveClaudeEnv = activeTarget?.env
    ? { ...(ctx.env ?? process.env), ...activeTarget.env }
    : ctx.env;
  const claudeConfigDir = resolveClaudeConfigDir({ homeDir, env: effectiveClaudeEnv });
  const anthropicOAuthUsageUrl = readConfiguredEnv(
    ctx.env,
    'FRIDAY_ANTHROPIC_OAUTH_USAGE_URL',
    DEFAULT_ANTHROPIC_OAUTH_USAGE_URL,
  );
  const anthropicOAuthBeta = readConfiguredEnv(
    ctx.env,
    'FRIDAY_ANTHROPIC_OAUTH_BETA',
    DEFAULT_ANTHROPIC_OAUTH_BETA,
  );
  const anthropicEndpointHost = resolveUrlEndpointHost(anthropicOAuthUsageUrl, 'api.anthropic.com');
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
  const fetchJson = ctx.fetchJson ?? defaultFetchJson;
  const readTextFile = ctx.readTextFile ?? defaultReadTextFile;
  const now = ctx.now ? ctx.now() : new Date();
  const installed = checkCliInstalled(['claude'], ctx);
  const base = makeBaseSnapshot(ctx, 'claude', 'Claude', 'claude-settings', installed);

  if (activeTarget?.mode === 'api') {
    return collectActiveApiTargetQuota(base, ctx, activeTarget);
  }
  if (activeTarget?.mode === 'unconfigured') {
    return {
      ...base,
      status: 'unconfigured',
      source: 'claude-settings',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置 Claude OAuth 或余额渠道',
    };
  }
  if (activeTarget?.mode === 'official') {
    let oauthToken = activeTarget.accessToken?.trim() ?? '';
    if (!oauthToken && !ctx.standbyTargetOnly) {
      try {
        const rawCreds = await readTextFile(path.join(claudeConfigDir, '.credentials.json'));
        const credsObj = asRecord(JSON.parse(rawCreds));
        const claudeOAuth = asRecord(credsObj?.claudeAiOauth) ?? asRecord(credsObj?.oauth);
        oauthToken = (
          (typeof claudeOAuth?.accessToken === 'string' ? claudeOAuth.accessToken.trim() : '')
          || (typeof claudeOAuth?.access_token === 'string' ? claudeOAuth.access_token.trim() : '')
          || (typeof credsObj?.accessToken === 'string' ? credsObj.accessToken.trim() : '')
          || (typeof credsObj?.access_token === 'string' ? credsObj.access_token.trim() : '')
        );
      } catch {
        oauthToken = '';
      }
    }
    const attachMeta = (snap: ProviderQuotaSnapshot): ProviderQuotaSnapshot => ({
      ...snap,
      ...(activeTarget.identityKey ? { accountFingerprint: activeTarget.identityKey } : {}),
      ...(activeTarget.planLabel && !snap.planLabel ? { planLabel: activeTarget.planLabel } : {}),
      activeAccountId: activeTarget.accountId ?? null,
      activeAccountLabel: activeTarget.label ?? null,
      activeAccountKind: 'official',
    });
    if (!oauthToken) {
      return attachMeta({
        ...base,
        status: 'unconfigured',
        source: 'claude-settings',
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: '未配置 Claude OAuth 登录态',
      });
    }
    return attachMeta(
      await collectAnthropicOAuthQuota(base, {
        oauthToken,
        usageUrl: anthropicOAuthUsageUrl,
        betaHeader: anthropicOAuthBeta,
        endpointHost: anthropicEndpointHost,
        timeoutMs,
        fetchCtxOpts: buildCollectorFetchContextOptions(ctx),
        fetchJson,
      }),
    );
  }

  let settingsEnv: Record<string, unknown> = {};
  try {
    const rawSettings = await readTextFile(path.join(claudeConfigDir, 'settings.json'));
    const parsedSettings = asRecord(JSON.parse(rawSettings));
    settingsEnv = asRecord(parsedSettings?.env) ?? {};
  } catch {
    settingsEnv = {};
  }

  const rawBaseUrl = typeof settingsEnv.ANTHROPIC_BASE_URL === 'string'
    ? settingsEnv.ANTHROPIC_BASE_URL.trim()
    : '';
  const authToken = (
    (typeof settingsEnv.ANTHROPIC_AUTH_TOKEN === 'string' ? settingsEnv.ANTHROPIC_AUTH_TOKEN.trim() : '')
    || (typeof settingsEnv.ANTHROPIC_API_KEY === 'string' ? settingsEnv.ANTHROPIC_API_KEY.trim() : '')
  );
  const modelName = (
    (typeof settingsEnv.ANTHROPIC_MODEL === 'string' ? settingsEnv.ANTHROPIC_MODEL.trim() : '')
    || (typeof settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL === 'string' ? settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL.trim() : '')
    || undefined
  );

  const parsedBaseUrl = rawBaseUrl ? parseHttpUrl(rawBaseUrl) : null;
  const hostname = parsedBaseUrl?.hostname.toLowerCase() ?? '';

  if (parsedBaseUrl) {
    const upstreamResult = await collectUpstreamChannelQuota(base, ctx, {
      parsedBaseUrl,
      rawBaseUrl,
      authToken,
      modelName,
      now,
      timeoutMs,
      fetchJson,
      customSource: 'claude-custom-gateway',
    });
    if (upstreamResult) {
      return upstreamResult;
    }
  }

  // Official Anthropic OAuth (`<CLAUDE_CONFIG_DIR>/.credentials.json`)
  let oauthToken = '';
  try {
    const rawCreds = await readTextFile(path.join(claudeConfigDir, '.credentials.json'));
    const credsObj = asRecord(JSON.parse(rawCreds));
    const claudeOAuth = asRecord(credsObj?.claudeAiOauth) ?? asRecord(credsObj?.oauth);
    oauthToken = (
      (typeof claudeOAuth?.accessToken === 'string' ? claudeOAuth.accessToken.trim() : '')
      || (typeof claudeOAuth?.access_token === 'string' ? claudeOAuth.access_token.trim() : '')
      || (typeof credsObj?.accessToken === 'string' ? credsObj.accessToken.trim() : '')
      || (typeof credsObj?.access_token === 'string' ? credsObj.access_token.trim() : '')
    );
  } catch {
    oauthToken = '';
  }

  if (!oauthToken) {
    return {
      ...base,
      status: 'unconfigured',
      source: 'claude-settings',
      ...(modelName ? { planLabel: modelName } : {}),
      ...(hostname ? { endpoint: hostname } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '未配置 Claude OAuth 或余额渠道',
    };
  }

  return collectAnthropicOAuthQuota(base, {
    oauthToken,
    usageUrl: anthropicOAuthUsageUrl,
    betaHeader: anthropicOAuthBeta,
    endpointHost: anthropicEndpointHost,
    timeoutMs,
    fetchCtxOpts: buildCollectorFetchContextOptions(ctx),
    fetchJson,
  });
}

type LocalAgentProviderCandidate = {
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  oauthToken?: string;
  modelName?: string;
};

function resolveTemplateEnvValue(raw: unknown, env: NodeJS.ProcessEnv | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const match = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (!match) return trimmed;
  const envVal = (env ?? process.env)[match[1]!];
  return typeof envVal === 'string' ? envVal.trim() : '';
}

function defaultBaseUrlForProviderId(providerId: string): string | undefined {
  const key = providerId.trim().toLowerCase();
  if (key.includes('deepseek')) return 'https://api.deepseek.com';
  if (key.includes('moonshot') || key.includes('kimi')) return 'https://api.moonshot.cn';
  if (key.includes('volc') || key === 'ark' || key.startsWith('ark-') || key.includes('doubao')) {
    return 'https://ark.cn-beijing.volces.com/api/coding';
  }
  if (key.includes('zhipu') || key.includes('bigmodel') || key === 'glm' || key.startsWith('glm-') || key === 'z-ai' || key === 'zai') {
    return 'https://open.bigmodel.cn/api/paas/v4';
  }
  return undefined;
}

function candidatePriorityRank(candidate: LocalAgentProviderCandidate, preferredProviderId?: string): number {
  const id = candidate.providerId.toLowerCase();
  const isPreferred = Boolean(preferredProviderId && id === preferredProviderId.toLowerCase());
  const effectiveUrl = candidate.baseUrl || defaultBaseUrlForProviderId(id) || '';
  let host = '';
  try {
    host = effectiveUrl ? new URL(effectiveUrl).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  const hasBalanceSupport = Boolean(
    (host && (isDeepSeekHost(host) || isMoonshotKimiHost(host) || isVolcengineArkHost(host)))
    || candidate.oauthToken,
  );
  if (isPreferred && (hasBalanceSupport || candidate.apiKey || candidate.baseUrl)) return 0;
  if (host && isDeepSeekHost(host) && candidate.apiKey) return 1;
  if (host && isMoonshotKimiHost(host) && candidate.apiKey) return 2;
  if (host && isVolcengineArkHost(host)) return 3;
  if (candidate.oauthToken) return 4;
  if (host && isZhipuGlmHost(host) && candidate.apiKey) return 5;
  if (candidate.baseUrl && candidate.apiKey) return 6;
  if (isPreferred) return 7;
  return 8;
}

async function readFirstJsonFile(
  filePaths: readonly string[],
  readTextFile: (filePath: string) => Promise<string>,
): Promise<Record<string, unknown> | null> {
  for (const filePath of filePaths) {
    try {
      const raw = await readTextFile(filePath);
      const parsed = asRecord(JSON.parse(raw));
      if (parsed) return parsed;
    } catch {
      // Try next candidate path.
    }
  }
  return null;
}

function extractAuthEntryCredentials(
  rawEntry: unknown,
  env: NodeJS.ProcessEnv | undefined,
): { apiKey?: string; oauthToken?: string } {
  if (typeof rawEntry === 'string') {
    const key = resolveTemplateEnvValue(rawEntry, env);
    return key ? { apiKey: key } : {};
  }
  const obj = asRecord(rawEntry);
  if (!obj) return {};
  const entryType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  const access = resolveTemplateEnvValue(obj.access ?? obj.accessToken ?? obj.access_token, env);
  const apiKey = resolveTemplateEnvValue(obj.key ?? obj.apiKey ?? obj.api_key ?? obj.token, env);
  if (entryType === 'oauth' && access) {
    return { oauthToken: access };
  }
  if (apiKey) {
    return { apiKey };
  }
  if (access) {
    return { oauthToken: access };
  }
  return {};
}

async function collectFromLocalProviderCandidates(
  base: BaseSnapshot,
  ctx: QuotaCollectorContext,
  params: {
    candidates: LocalAgentProviderCandidate[];
    preferredProviderId?: string;
    configSource: string;
    unconfiguredMessage: string;
    notInstalledMessage: string;
  },
): Promise<ProviderQuotaSnapshot> {
  const { candidates, preferredProviderId, configSource, unconfiguredMessage, notInstalledMessage } = params;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
  const fetchJson = ctx.fetchJson ?? defaultFetchJson;
  const now = ctx.now ? ctx.now() : new Date();

  if (candidates.length === 0) {
    return {
      ...base,
      status: 'unconfigured',
      source: configSource,
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: base.installed ? unconfiguredMessage : notInstalledMessage,
    };
  }

  const ordered = [...candidates].sort(
    (a, b) => candidatePriorityRank(a, preferredProviderId) - candidatePriorityRank(b, preferredProviderId),
  );
  const chosen = ordered[0]!;
  const effectiveBaseUrl = chosen.baseUrl || defaultBaseUrlForProviderId(chosen.providerId) || '';

  const parsedBaseUrl = effectiveBaseUrl ? parseHttpUrl(effectiveBaseUrl) : null;

  if (parsedBaseUrl) {
    const upstreamResult = await collectUpstreamChannelQuota(base, ctx, {
      parsedBaseUrl,
      rawBaseUrl: effectiveBaseUrl,
      authToken: chosen.apiKey || '',
      modelName: chosen.modelName,
      now,
      timeoutMs,
      fetchJson,
      customSource: configSource,
    });
    if (upstreamResult) {
      return upstreamResult;
    }
  }

  if (chosen.oauthToken && chosen.providerId.toLowerCase().includes('anthropic')) {
    const anthropicOAuthUsageUrl = readConfiguredEnv(
      ctx.env,
      'FRIDAY_ANTHROPIC_OAUTH_USAGE_URL',
      DEFAULT_ANTHROPIC_OAUTH_USAGE_URL,
    );
    const anthropicOAuthBeta = readConfiguredEnv(
      ctx.env,
      'FRIDAY_ANTHROPIC_OAUTH_BETA',
      DEFAULT_ANTHROPIC_OAUTH_BETA,
    );
    const anthropicEndpointHost = resolveUrlEndpointHost(anthropicOAuthUsageUrl, 'api.anthropic.com');
    return collectAnthropicOAuthQuota(base, {
      oauthToken: chosen.oauthToken,
      usageUrl: anthropicOAuthUsageUrl,
      betaHeader: anthropicOAuthBeta,
      endpointHost: anthropicEndpointHost,
      timeoutMs,
      fetchCtxOpts: buildCollectorFetchContextOptions(ctx),
      fetchJson,
    });
  }

  const displayProvider = formatPlanLabel(chosen.providerId) || chosen.providerId;
  const fingerprint = chosen.apiKey
    ? sha256Short(`${base.provider}:${chosen.providerId}:${chosen.apiKey}`)
    : (chosen.oauthToken ? sha256Short(`${base.provider}:${chosen.providerId}:${chosen.oauthToken}`) : undefined);
  return {
    ...base,
    status: 'unsupported',
    source: configSource,
    planLabel: chosen.modelName ? `${displayProvider} · ${chosen.modelName}` : displayProvider,
    ...(parsedBaseUrl ? { endpoint: parsedBaseUrl.hostname.toLowerCase() } : {}),
    ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: `已配置 ${displayProvider}，当前通道暂不支持余额直查`,
  };
}

/**
 * Collects OpenCode (`opencode`) local CLI installation state and configured provider balances
 * by reading `~/.config/opencode/opencode.json` and `~/.local/share/opencode/auth.json`.
 */
export async function collectOpenCodeQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  return finalizeCollectorSnapshot(await collectOpenCodeQuotaInternal(ctx));
}

async function collectOpenCodeQuotaInternal(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const homeDir = ctx.homeDir ?? os.homedir();
  const env = ctx.env ?? process.env;
  const readTextFile = ctx.readTextFile ?? defaultReadTextFile;
  const installed = checkCliInstalled(['opencode'], ctx);
  const base = makeBaseSnapshot(ctx, 'opencode', 'OpenCode', 'opencode-config', installed);

  const xdgConfigHome = readConfiguredEnv(ctx.env, 'XDG_CONFIG_HOME', path.join(homeDir, '.config'));
  const xdgDataHome = readConfiguredEnv(ctx.env, 'XDG_DATA_HOME', path.join(homeDir, '.local', 'share'));
  const explicitConfig = typeof env.OPENCODE_CONFIG === 'string' && env.OPENCODE_CONFIG.trim()
    ? [path.resolve(env.OPENCODE_CONFIG.trim())]
    : [];
  const winAppData = typeof env.APPDATA === 'string' && env.APPDATA.trim() ? env.APPDATA.trim() : '';
  const winLocalAppData = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() ? env.LOCALAPPDATA.trim() : '';

  const configCandidates = [
    ...explicitConfig,
    path.join(xdgConfigHome, 'opencode', 'opencode.json'),
    path.join(xdgConfigHome, 'opencode', 'config.json'),
    path.join(homeDir, '.opencode', 'config.json'),
    ...(winAppData ? [path.join(winAppData, 'opencode', 'opencode.json')] : []),
  ];
  const authCandidates = [
    path.join(xdgDataHome, 'opencode', 'auth.json'),
    path.join(homeDir, '.opencode', 'auth.json'),
    ...(winLocalAppData ? [path.join(winLocalAppData, 'opencode', 'auth.json')] : []),
  ];

  const [configObj, authObj] = await Promise.all([
    readFirstJsonFile(configCandidates, readTextFile),
    readFirstJsonFile(authCandidates, readTextFile),
  ]);

  const rawModel = typeof configObj?.model === 'string' ? configObj.model.trim() : '';
  let preferredProviderId: string | undefined;
  let preferredModelName: string | undefined;
  if (rawModel.includes('/')) {
    const slashIdx = rawModel.indexOf('/');
    preferredProviderId = rawModel.slice(0, slashIdx).trim() || undefined;
    preferredModelName = rawModel.slice(slashIdx + 1).trim() || undefined;
  } else if (rawModel) {
    preferredModelName = rawModel;
  }

  const byProvider = new Map<string, LocalAgentProviderCandidate>();
  const providerMap = asRecord(configObj?.provider);
  if (providerMap) {
    for (const [providerId, rawCfg] of Object.entries(providerMap)) {
      const cfg = asRecord(rawCfg);
      if (!cfg) continue;
      const optionsObj = asRecord(cfg.options);
      const baseUrl = resolveTemplateEnvValue(
        optionsObj?.baseURL ?? optionsObj?.baseUrl ?? cfg.baseURL ?? cfg.baseUrl,
        ctx.env,
      ) || undefined;
      const apiKey = resolveTemplateEnvValue(
        optionsObj?.apiKey ?? optionsObj?.api_key ?? cfg.apiKey ?? cfg.api_key,
        ctx.env,
      ) || undefined;
      byProvider.set(providerId.toLowerCase(), {
        providerId,
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(preferredProviderId?.toLowerCase() === providerId.toLowerCase() && preferredModelName
          ? { modelName: preferredModelName }
          : {}),
      });
    }
  }

  if (authObj) {
    for (const [providerId, rawEntry] of Object.entries(authObj)) {
      const creds = extractAuthEntryCredentials(rawEntry, ctx.env);
      if (!creds.apiKey && !creds.oauthToken) continue;
      const key = providerId.toLowerCase();
      const existing = byProvider.get(key);
      byProvider.set(key, {
        providerId: existing?.providerId ?? providerId,
        ...(existing?.baseUrl ? { baseUrl: existing.baseUrl } : {}),
        ...(creds.apiKey ? { apiKey: creds.apiKey } : (existing?.apiKey ? { apiKey: existing.apiKey } : {})),
        ...(creds.oauthToken ? { oauthToken: creds.oauthToken } : {}),
        ...(existing?.modelName
          ? { modelName: existing.modelName }
          : (preferredProviderId?.toLowerCase() === key && preferredModelName ? { modelName: preferredModelName } : {})),
      });
    }
  }

  return collectFromLocalProviderCandidates(base, ctx, {
    candidates: [...byProvider.values()],
    preferredProviderId,
    configSource: 'opencode-config',
    unconfiguredMessage: '未检测到 OpenCode 模型配置，请运行 opencode auth login',
    notInstalledMessage: '未安装 OpenCode CLI',
  });
}

/**
 * Collects Pi (`pi-coding-agent`) local CLI installation state and configured provider balances
 * by reading `~/.pi/agent/{settings,auth,models}.json`.
 */
export async function collectPiQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  return finalizeCollectorSnapshot(await collectPiQuotaInternal(ctx));
}

async function collectPiQuotaInternal(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const homeDir = ctx.homeDir ?? os.homedir();
  const readTextFile = ctx.readTextFile ?? defaultReadTextFile;
  const installed = checkCliInstalled(['pi'], ctx);
  const base = makeBaseSnapshot(ctx, 'pi', 'Pi', 'pi-config', installed);

  const piAgentDir = readConfiguredEnv(ctx.env, 'PI_CODING_AGENT_DIR', path.join(homeDir, '.pi', 'agent'));
  const [settingsObj, authObj, modelsObj] = await Promise.all([
    readFirstJsonFile([path.join(piAgentDir, 'settings.json')], readTextFile),
    readFirstJsonFile([path.join(piAgentDir, 'auth.json')], readTextFile),
    readFirstJsonFile([path.join(piAgentDir, 'models.json')], readTextFile),
  ]);

  const preferredProviderId = typeof settingsObj?.defaultProvider === 'string' && settingsObj.defaultProvider.trim()
    ? settingsObj.defaultProvider.trim()
    : undefined;
  const preferredModelName = typeof settingsObj?.defaultModel === 'string' && settingsObj.defaultModel.trim()
    ? settingsObj.defaultModel.trim()
    : undefined;

  const byProvider = new Map<string, LocalAgentProviderCandidate>();
  const providersMap = asRecord(modelsObj?.providers);
  if (providersMap) {
    for (const [providerId, rawCfg] of Object.entries(providersMap)) {
      const cfg = asRecord(rawCfg);
      if (!cfg) continue;
      const baseUrl = resolveTemplateEnvValue(cfg.baseUrl ?? cfg.baseURL, ctx.env) || undefined;
      const apiKey = resolveTemplateEnvValue(cfg.apiKey ?? cfg.api_key ?? cfg.key, ctx.env) || undefined;
      byProvider.set(providerId.toLowerCase(), {
        providerId,
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(preferredProviderId?.toLowerCase() === providerId.toLowerCase() && preferredModelName
          ? { modelName: preferredModelName }
          : {}),
      });
    }
  }

  if (authObj) {
    for (const [providerId, rawEntry] of Object.entries(authObj)) {
      const creds = extractAuthEntryCredentials(rawEntry, ctx.env);
      if (!creds.apiKey && !creds.oauthToken) continue;
      const key = providerId.toLowerCase();
      const existing = byProvider.get(key);
      byProvider.set(key, {
        providerId: existing?.providerId ?? providerId,
        ...(existing?.baseUrl ? { baseUrl: existing.baseUrl } : {}),
        ...(creds.apiKey ? { apiKey: creds.apiKey } : (existing?.apiKey ? { apiKey: existing.apiKey } : {})),
        ...(creds.oauthToken ? { oauthToken: creds.oauthToken } : {}),
        ...(existing?.modelName
          ? { modelName: existing.modelName }
          : (preferredProviderId?.toLowerCase() === key && preferredModelName ? { modelName: preferredModelName } : {})),
      });
    }
  }

  return collectFromLocalProviderCandidates(base, ctx, {
    candidates: [...byProvider.values()],
    preferredProviderId,
    configSource: 'pi-config',
    unconfiguredMessage: '未检测到 Pi 模型配置（~/.pi/agent）',
    notInstalledMessage: '未安装 Pi CLI',
  });
}

/**
 * Collects Gemini CLI (`gemini`) local installation state and `~/.gemini` account/auth state.
 * Carefully ignores unrelated `~/.gemini/antigravity-cli` artifacts when Gemini CLI is not configured.
 */
export async function collectGeminiQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  return finalizeCollectorSnapshot(await collectGeminiQuotaInternal(ctx));
}

async function collectGeminiQuotaInternal(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const homeDir = ctx.homeDir ?? os.homedir();
  const env = ctx.env ?? process.env;
  const readTextFile = ctx.readTextFile ?? defaultReadTextFile;
  const now = ctx.now ? ctx.now() : new Date();
  const installed = checkCliInstalled(['gemini'], ctx);
  const base = makeBaseSnapshot(ctx, 'gemini', 'Gemini CLI', 'gemini-cli-auth', installed);

  const explicitGeminiHome = typeof env.GEMINI_CLI_HOME === 'string' && env.GEMINI_CLI_HOME.trim()
    ? path.resolve(env.GEMINI_CLI_HOME.trim())
    : '';
  const geminiDirs = explicitGeminiHome
    ? [...new Set([explicitGeminiHome, path.join(explicitGeminiHome, '.gemini')])]
    : [path.join(homeDir, '.gemini')];
  const [settingsObj, oauthObj, accountsObj] = await Promise.all([
    readFirstJsonFile(geminiDirs.map((dir) => path.join(dir, 'settings.json')), readTextFile),
    readFirstJsonFile(geminiDirs.map((dir) => path.join(dir, 'oauth_creds.json')), readTextFile),
    readFirstJsonFile(geminiDirs.map((dir) => path.join(dir, 'google_accounts.json')), readTextFile),
  ]);

  const securityObj = asRecord(settingsObj?.security);
  const securityAuthObj = asRecord(securityObj?.auth);
  const selectedAuthType = (
    (typeof securityAuthObj?.selectedType === 'string' ? securityAuthObj.selectedType.trim() : '')
    || (typeof settingsObj?.selectedAuthType === 'string' ? settingsObj.selectedAuthType.trim() : '')
  ).toLowerCase();

  const oauthAccessToken = typeof oauthObj?.access_token === 'string' ? oauthObj.access_token.trim() : '';
  const oauthRefreshToken = typeof oauthObj?.refresh_token === 'string' ? oauthObj.refresh_token.trim() : '';
  const rawExpiry = oauthObj?.expiry_date;
  const expiryMs = typeof rawExpiry === 'number' && Number.isFinite(rawExpiry)
    ? (rawExpiry > 1e12 ? rawExpiry : rawExpiry * 1000)
    : null;
  const activeAccount = typeof accountsObj?.active === 'string' ? accountsObj.active.trim() : '';
  const envApiKey = (
    (typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '')
    || (typeof env.GOOGLE_API_KEY === 'string' ? env.GOOGLE_API_KEY.trim() : '')
  );

  const hasOAuthArtifacts = Boolean(oauthAccessToken || oauthRefreshToken || activeAccount);
  const hasGeminiConfig = Boolean(hasOAuthArtifacts || selectedAuthType || (installed && envApiKey));

  if (!hasGeminiConfig) {
    return {
      ...base,
      status: 'unconfigured',
      source: 'gemini-cli-auth',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: installed ? '未检测到 Gemini CLI 登录态，请运行 gemini 完成登录' : '未安装 Gemini CLI',
    };
  }

  if (hasOAuthArtifacts || selectedAuthType.includes('oauth') || selectedAuthType.includes('google')) {
    const fingerprintSource = activeAccount || oauthAccessToken || oauthRefreshToken;
    const fingerprint = fingerprintSource ? sha256Short(`gemini-oauth:${fingerprintSource}`) : undefined;
    if (expiryMs !== null && expiryMs <= now.getTime() && !oauthRefreshToken) {
      return {
        ...base,
        status: 'auth_expired',
        source: 'gemini-cli-auth',
        planLabel: 'Google OAuth',
        endpoint: 'generativelanguage.googleapis.com',
        ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: 'Gemini CLI 登录态已过期，请重新运行 gemini 登录',
      };
    }

    if (hasOAuthArtifacts) {
      return {
        ...base,
        status: 'unsupported',
        source: 'gemini-cli-auth',
        planLabel: 'Google OAuth',
        endpoint: 'generativelanguage.googleapis.com',
        ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: '已登录 Google 账号（Gemini CLI 暂不提供官方实时额度接口）',
      };
    }
  }

  if (selectedAuthType === 'vertex-ai') {
    return {
      ...base,
      status: 'unsupported',
      source: 'gemini-cli-auth',
      planLabel: 'Vertex AI',
      endpoint: 'aiplatform.googleapis.com',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: '已配置 Vertex AI（请在 Google Cloud 控制台查看配额）',
    };
  }

  if (selectedAuthType === 'gemini-api-key' || (installed && envApiKey)) {
    const fingerprint = envApiKey ? sha256Short(`gemini-apikey:${envApiKey}`) : undefined;
    return {
      ...base,
      status: envApiKey ? 'unsupported' : 'unconfigured',
      source: 'gemini-cli-auth',
      planLabel: 'API Key',
      endpoint: 'generativelanguage.googleapis.com',
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: envApiKey
        ? '已配置 Gemini API Key（暂不提供余额直查接口）'
        : '未检测到 GEMINI_API_KEY 环境变量',
    };
  }

  return {
    ...base,
    status: 'unconfigured',
    source: 'gemini-cli-auth',
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: '未检测到 Gemini CLI 登录态，请运行 gemini 完成登录',
  };
}

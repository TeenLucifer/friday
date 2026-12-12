import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import type {
  ProviderQuotaSnapshot,
  QuotaBalance,
  QuotaGroup,
  QuotaWindow,
} from '@/modules/quota/quota.types.js';
import {
  buildAugmentedCliEnv,
  isCommandInPath,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
} from '@/shared/cli-paths.js';

export type HttpJsonResponse = {
  statusCode: number;
  body: unknown;
  error?: string;
};

export type HttpJsonRequestOptions = {
  headers?: Record<string, string>;
  timeoutMs?: number;
  insecureTls?: boolean;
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
    options: { timeoutMs: number },
  ) => Promise<ExecCommandResult>;
  fetchJson?: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  readTextFile?: (filePath: string) => Promise<string>;
  findRecentCodexSessionFiles?: (sessionsDir: string, limit: number) => Promise<string[]>;
  isCommandInstalled?: (commands: readonly string[]) => boolean;
};

const DEFAULT_COLLECTOR_TIMEOUT_MS = 8_000;
const ONEAPI_BILLING_TIMEOUT_MS = 5_000;
const ARKCLI_PLAN_TIMEOUT_MS = 5_000;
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
  options: { timeoutMs: number },
): Promise<ExecCommandResult> {
  return new Promise((resolve, reject) => {
    const env = buildAugmentedCliEnv();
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

export function defaultFetchJson(
  rawUrl: string,
  options: HttpJsonRequestOptions = {},
): Promise<HttpJsonResponse> {
  return new Promise((resolve) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      resolve({ statusCode: 0, body: null, error: '无效的请求地址' });
      return;
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      resolve({ statusCode: 0, body: null, error: '不支持的请求协议' });
      return;
    }

    let settled = false;
    const finish = (result: HttpJsonResponse) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const timeoutMs = options.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    const req = transport.request(
      parsedUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(options.headers ?? {}),
        },
        timeout: timeoutMs,
        ...(isHttps && options.insecureTls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
            res.destroy();
            finish({
              statusCode: 0,
              body: null,
              error: `响应体积超过上限 (${MAX_HTTP_RESPONSE_BYTES} bytes)`,
            });
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => {
          finish({
            statusCode: 0,
            body: null,
            error: error.message || '读取响应失败',
          });
        });
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          let body: unknown = null;
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            body = text.trim() ? JSON.parse(text) : null;
          } catch {
            body = null;
          }
          finish({ statusCode, body });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    });

    req.on('error', (error) => {
      finish({
        statusCode: 0,
        body: null,
        error: error.message || '网络请求失败',
      });
    });

    req.end();
  });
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

type BaseSnapshot = Omit<ProviderQuotaSnapshot, 'status' | 'groups' | 'balances' | 'lowestRemainingPercent'>;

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
    source,
    fetchedAt: (ctx.now ? ctx.now() : new Date()).toISOString(),
  };
}

/**
 * Collects AGY quota by running read-only `agy usage --json`.
 * Never touches session locks or writes to disk.
 */
export async function collectAgyQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const execCommand = ctx.execCommand ?? defaultExecCommand;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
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

  let stdout = '';
  try {
    const result = await execCommand('agy', ['usage', '--json'], { timeoutMs });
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
      return {
        ...base,
        status: 'auth_expired',
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: 'AGY 登录态已过期',
      };
    }
    return {
      ...base,
      status: 'error',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: err.killed ? '查询 AGY 额度超时' : '查询 AGY 额度失败',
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
    return {
      ...base,
      status: 'error',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: 'AGY 未返回有效额度分组',
    };
  }

  return {
    ...base,
    status: 'ok',
    groups,
    balances: [],
    lowestRemainingPercent: computeLowestRemainingPercent(groups),
  };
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
  const resetAt = toIsoResetAt(obj.reset_at ?? obj.resets_at);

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
): Promise<{ planLabel?: string; groups: QuotaGroup[]; balances: QuotaBalance[] } | null> {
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
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.includes('rate_limits')) continue;
      try {
        const entry = asRecord(JSON.parse(line));
        const payload = asRecord(entry?.payload);
        const rateLimits = asRecord(payload?.rate_limits);
        if (!rateLimits) continue;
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
 * Collects Codex quota via official ChatGPT WHAM usage endpoint (using `~/.codex/auth.json`),
 * gracefully falling back to the latest `rate_limits` entry in `~/.codex/sessions/*.jsonl`.
 */
export async function collectCodexQuota(ctx: QuotaCollectorContext): Promise<ProviderQuotaSnapshot> {
  const homeDir = ctx.homeDir ?? os.homedir();
  const codexHomeDir = resolveCodexHomeDir({ homeDir, env: ctx.env });
  const usageUrl = readConfiguredEnv(ctx.env, 'FRIDAY_CODEX_USAGE_URL', DEFAULT_CODEX_USAGE_URL);
  const endpointHost = resolveUrlEndpointHost(usageUrl, 'chatgpt.com');
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
  const fetchJson = ctx.fetchJson ?? defaultFetchJson;
  const readTextFile = ctx.readTextFile ?? defaultReadTextFile;
  const findFiles = ctx.findRecentCodexSessionFiles ?? defaultFindRecentCodexSessionFiles;
  const installed = checkCliInstalled(['codex'], ctx);
  const base = makeBaseSnapshot(ctx, 'codex', 'Codex', 'codex-wham-api', installed);

  let authObj: Record<string, unknown> | null = null;
  let authMissing = false;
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
  const accessToken = typeof tokensObj?.access_token === 'string' ? tokensObj.access_token.trim() : '';
  const accountId = typeof tokensObj?.account_id === 'string' ? tokensObj.account_id.trim() : '';
  const accountFingerprint = accountId ? sha256Short(accountId) : undefined;

  let primaryAuthExpired = false;
  let primaryError: string | undefined;

  if (accessToken) {
    const res = await fetchJson(usageUrl, {
      timeoutMs,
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
        return {
          ...base,
          status: 'ok',
          source: 'codex-wham-api',
          endpoint: endpointHost,
          ...(parsed.planLabel ? { planLabel: parsed.planLabel } : {}),
          ...(accountFingerprint ? { accountFingerprint } : {}),
          groups: parsed.groups,
          balances: parsed.balances,
          lowestRemainingPercent: computeLowestRemainingPercent(parsed.groups),
        };
      }
      primaryError = 'Codex 额度响应格式异常';
    } else if (res.statusCode === 401 || res.statusCode === 403) {
      primaryAuthExpired = true;
      primaryError = 'Codex 登录态已过期';
    } else {
      primaryError = res.statusCode > 0 ? `Codex 接口返回 HTTP ${res.statusCode}` : '无法连接 Codex 额度接口';
    }
  }

  // Fallback: read latest `rate_limits` snapshot from local Codex session logs.
  const fallback = await readCodexFallbackFromSessions(codexHomeDir, readTextFile, findFiles);
  if (fallback) {
    return {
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
    };
  }

  if (authMissing || !accessToken) {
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

  return {
    ...base,
    status: primaryAuthExpired ? 'auth_expired' : 'error',
    endpoint: endpointHost,
    ...(accountFingerprint ? { accountFingerprint } : {}),
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: primaryError || '查询 Codex 额度失败',
  };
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
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  },
): Promise<ProviderQuotaSnapshot> {
  const { origin, hostname, authToken, modelName, timeoutMs, fetchJson } = params;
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
    errorMessage: res.statusCode > 0 ? `DeepSeek 接口返回 HTTP ${res.statusCode}` : '无法连接 DeepSeek 余额接口',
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
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  },
): Promise<ProviderQuotaSnapshot> {
  const { origin, hostname, authToken, modelName, timeoutMs, fetchJson } = params;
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
    errorMessage: res.statusCode > 0 ? `Moonshot 接口返回 HTTP ${res.statusCode}` : '无法连接 Moonshot 余额接口',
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
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
    customSource: string;
  },
): Promise<ProviderQuotaSnapshot> {
  const { origin, hostname, authToken, modelName, now, timeoutMs, fetchJson, customSource } = params;
  const fingerprint = authToken ? sha256Short(`gateway:${hostname}:${authToken}`) : undefined;
  const planLabel = modelName || hostname;

  if (authToken) {
    const subRes = await fetchJson(`${origin}/v1/dashboard/billing/subscription`, {
      timeoutMs: Math.min(timeoutMs, ONEAPI_BILLING_TIMEOUT_MS),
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
          headers: { Authorization: `Bearer ${authToken}` },
        });
        const usageObj = usageRes.statusCode >= 200 && usageRes.statusCode < 300
          ? asRecord(usageRes.body)
          : null;
        const totalUsageCents = parseFiniteNumber(usageObj?.total_usage);
        const usedUsd = totalUsageCents !== null ? totalUsageCents / 100 : 0;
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

  // Gateway does not expose OpenAI-style billing endpoints -> graceful `unsupported`.
  return {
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
}

async function collectAnthropicOAuthQuota(
  base: BaseSnapshot,
  params: {
    oauthToken: string;
    usageUrl: string;
    betaHeader: string;
    endpointHost: string;
    timeoutMs: number;
    fetchJson: (url: string, options?: HttpJsonRequestOptions) => Promise<HttpJsonResponse>;
  },
): Promise<ProviderQuotaSnapshot> {
  const { oauthToken, usageUrl, betaHeader, endpointHost, timeoutMs, fetchJson } = params;
  const fingerprint = sha256Short(`anthropic-oauth:${oauthToken}`);
  const res = await fetchJson(usageUrl, {
    timeoutMs,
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
    errorMessage: res.statusCode > 0 ? `Claude 接口返回 HTTP ${res.statusCode}` : '无法连接 Claude 额度接口',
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

  if (isDeepSeekHost(hostname)) {
    return collectDeepSeekBalance(base, {
      origin: parsedBaseUrl.origin,
      hostname,
      authToken,
      modelName,
      timeoutMs,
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
  const homeDir = ctx.homeDir ?? os.homedir();
  const claudeConfigDir = resolveClaudeConfigDir({ homeDir, env: ctx.env });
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

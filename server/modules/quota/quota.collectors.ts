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
};

const DEFAULT_COLLECTOR_TIMEOUT_MS = 8_000;
const ONEAPI_BILLING_TIMEOUT_MS = 5_000;
const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;
const MAX_CODEX_SESSION_FILES_TO_SCAN = 10;

export const DEFAULT_CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
export const DEFAULT_ANTHROPIC_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const DEFAULT_ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';

const AGY_AUTH_ERROR_PATTERN = /\b(?:unauthenticated|unauthorized|not\s+logged\s+in|login\s+required|please\s+log\s*in|auth(?:entication)?\s*(?:failed|expired|required|error|invalid)|token\s*(?:expired|invalid)|401)\b/i;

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
      execFile(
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
            reject(error);
            return;
          }
          resolve({
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          });
        },
      );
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

async function defaultReadTextFile(filePath: string): Promise<string> {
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

function makeBaseSnapshot(
  ctx: QuotaCollectorContext,
  provider: ProviderQuotaSnapshot['provider'],
  displayName: string,
  source: string,
): Omit<ProviderQuotaSnapshot, 'status' | 'groups' | 'balances' | 'lowestRemainingPercent'> {
  return {
    provider,
    displayName,
    nodeId: ctx.nodeId,
    nodeName: ctx.nodeName,
    platform: ctx.platform,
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
  const base = makeBaseSnapshot(ctx, 'agy', 'AGY', 'agy-cli');

  let stdout = '';
  try {
    const result = await execCommand('agy', ['usage', '--json'], { timeoutMs });
    stdout = result.stdout;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean };
    if (err.code === 'ENOENT') {
      return {
        ...base,
        status: 'unconfigured',
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: '未检测到 agy CLI',
      };
    }
    const combined = `${err.message || ''} ${err.stderr || ''}`;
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
      const fraction = typeof bucket.remaining_fraction === 'number'
        ? bucket.remaining_fraction
        : Number(bucket.remaining_fraction);
      if (!Number.isFinite(fraction)) continue;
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
  const usedRaw = typeof obj.used_percent === 'number' ? obj.used_percent : Number(obj.used_percent);
  if (!Number.isFinite(usedRaw)) return null;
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
  const rawBalance = credits.balance;
  const amount = typeof rawBalance === 'number' ? rawBalance : Number(rawBalance);
  if (!Number.isFinite(amount)) return [];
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
  const base = makeBaseSnapshot(ctx, 'codex', 'Codex', 'codex-wham-api');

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
  const rawUtil = typeof obj.utilization === 'number' ? obj.utilization : Number(obj.utilization);
  if (!Number.isFinite(rawUtil)) return null;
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

/**
 * Collects Claude Code quota/balance by inspecting `~/.claude/settings.json` (and `~/.claude/.credentials.json`):
 * - DeepSeek (`deepseek.com`): `/user/balance`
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
  const base = makeBaseSnapshot(ctx, 'claude', 'Claude', 'claude-settings');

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

  let parsedBaseUrl: URL | null = null;
  if (rawBaseUrl) {
    try {
      parsedBaseUrl = new URL(rawBaseUrl);
    } catch {
      parsedBaseUrl = null;
    }
  }
  const hostname = parsedBaseUrl?.hostname.toLowerCase() ?? '';

  // Channel 1: DeepSeek Anthropic-compatible endpoint
  if (parsedBaseUrl && (hostname === 'deepseek.com' || hostname.endsWith('.deepseek.com'))) {
    const deepseekOrigin = parsedBaseUrl.origin;
    const deepseekEndpoint = hostname;
    const fingerprint = authToken ? sha256Short(`deepseek:${authToken}`) : undefined;
    if (!authToken) {
      return {
        ...base,
        status: 'unconfigured',
        source: 'deepseek-balance-api',
        planLabel: 'DeepSeek',
        endpoint: deepseekEndpoint,
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        errorMessage: '未配置 DeepSeek API Key',
      };
    }

    const res = await fetchJson(`${deepseekOrigin}/user/balance`, {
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
        const total = Number(info.total_balance);
        if (!Number.isFinite(total)) continue;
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
          endpoint: deepseekEndpoint,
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
        endpoint: deepseekEndpoint,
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
        endpoint: deepseekEndpoint,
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
      endpoint: deepseekEndpoint,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      errorMessage: res.statusCode > 0 ? `DeepSeek 接口返回 HTTP ${res.statusCode}` : '无法连接 DeepSeek 余额接口',
    };
  }

  // Channel 2: Third-party / OneAPI gateway (non-Anthropic custom base URL)
  if (parsedBaseUrl && hostname !== 'api.anthropic.com' && !hostname.endsWith('.anthropic.com')) {
    const fingerprint = authToken ? sha256Short(`gateway:${hostname}:${authToken}`) : undefined;
    const planLabel = modelName || hostname;

    if (authToken) {
      const subRes = await fetchJson(`${parsedBaseUrl.origin}/v1/dashboard/billing/subscription`, {
        timeoutMs: Math.min(timeoutMs, ONEAPI_BILLING_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${authToken}` },
      });

      if (subRes.statusCode >= 200 && subRes.statusCode < 300) {
        const subObj = asRecord(subRes.body);
        const hardLimit = Number(subObj?.hard_limit_usd);
        if (Number.isFinite(hardLimit) && hardLimit > 0) {
          const endDate = new Date(now.getTime() + 24 * 3600 * 1000);
          const startDate = new Date(now.getTime() - 90 * 24 * 3600 * 1000);
          const usageUrl = `${parsedBaseUrl.origin}/v1/dashboard/billing/usage?start_date=${formatDateYmd(startDate)}&end_date=${formatDateYmd(endDate)}`;
          const usageRes = await fetchJson(usageUrl, {
            timeoutMs: Math.min(timeoutMs, ONEAPI_BILLING_TIMEOUT_MS),
            headers: { Authorization: `Bearer ${authToken}` },
          });
          const usageObj = usageRes.statusCode >= 200 && usageRes.statusCode < 300
            ? asRecord(usageRes.body)
            : null;
          const totalUsageCents = Number(usageObj?.total_usage);
          const usedUsd = Number.isFinite(totalUsageCents) ? totalUsageCents / 100 : 0;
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
      source: 'claude-custom-gateway',
      planLabel,
      endpoint: hostname,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
    };
  }

  // Channel 3: Official Anthropic OAuth (`<CLAUDE_CONFIG_DIR>/.credentials.json`)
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

  const fingerprint = sha256Short(`anthropic-oauth:${oauthToken}`);
  const res = await fetchJson(anthropicOAuthUsageUrl, {
    timeoutMs,
    headers: {
      Authorization: `Bearer ${oauthToken}`,
      'anthropic-beta': anthropicOAuthBeta,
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
        endpoint: anthropicEndpointHost,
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
      endpoint: anthropicEndpointHost,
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
      endpoint: anthropicEndpointHost,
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
    endpoint: anthropicEndpointHost,
    accountFingerprint: fingerprint,
    groups: [],
    balances: [],
    lowestRemainingPercent: null,
    errorMessage: res.statusCode > 0 ? `Claude 接口返回 HTTP ${res.statusCode}` : '无法连接 Claude 额度接口',
  };
}

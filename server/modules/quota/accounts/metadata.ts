import { createHash } from 'node:crypto';

import { QuotaControlError, redactQuotaSecrets, type QuotaAccountVaultPort } from '@/modules/quota/quota.vault-port.js';
import { apiProfile, type NativeProfile } from '@/modules/quota/accounts/profiles.js';
import type { QuotaAccountProtocol, QuotaCachedSnapshot, QuotaPoolProviderId, QuotaWireProtocol } from '@shared/quota-contract.js';

function field(value: unknown, key: string) {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

function str(...values: unknown[]) {
  return values.find((s): s is string => typeof s === 'string' && s.trim().length > 0);
}

/** Vault-only projection for the current collector and secret redaction. */
export function material(profile: NativeProfile) {
  const { auth, settings } = profile;
  const oauth = auth.claudeAiOauth ?? auth.oauth;
  return {
    apiKey: str(auth.OPENAI_API_KEY, settings.ANTHROPIC_AUTH_TOKEN, settings.ANTHROPIC_API_KEY, field(settings.gateway, 'apiKey')),
    accessToken: str(field(auth.tokens, 'access_token'), field(auth.token, 'access_token'), field(oauth, 'accessToken'), field(oauth, 'access_token'), auth.access_token, auth.accessToken),
    workspaceId: str(field(auth.tokens, 'account_id'), field(profile.profile?.oauthAccount, 'organizationUuid'), auth.project_id, auth.projectId),
  };
}

/** Non-secret, stable across OAuth refreshes, scoped to provider and workspace. */
export function fingerprint(provider: string, profile: NativeProfile) {
  return createHash('sha256').update(JSON.stringify([provider, profile.kind, profile.identity])).digest('hex');
}

export function redactMaterial(profile: NativeProfile, input: string) {
  const secrets: string[] = [];
  function collect(value: unknown, depth: number) {
    if (!value || typeof value !== 'object' || depth > 5) return;
    for (const [name, item] of Object.entries(value)) {
      if (typeof item === 'string' && /token|key|cookie|password|authorization|secret/i.test(name) && name !== 'id_token_email') {
        secrets.push(item);
      } else collect(item, depth + 1);
    }
  }
  collect(profile.auth, 0);
  collect(profile.settings, 0);
  collect(profile.profile, 0);
  return redactQuotaSecrets(input, secrets);
}

function safe(profile: NativeProfile, raw?: string | null) {
  if (!raw) return null;
  return redactMaterial(profile, raw).replace(/[\p{C}]/gu, '').slice(0, 256);
}

function protocol(provider: QuotaPoolProviderId, profile: NativeProfile): {
  protocol: QuotaAccountProtocol; wireProtocol: QuotaWireProtocol;
} {
  if (provider === 'codex') return { protocol: 'codex-responses', wireProtocol: 'responses' };
  if (provider === 'claude') return { protocol: 'claude-messages', wireProtocol: 'anthropic' };
  return field(profile.settings.gateway, 'wireProtocol') === 'openai'
    ? { protocol: 'agy-openai', wireProtocol: 'openai' }
    : { protocol: 'agy-gemini-native', wireProtocol: 'gemini' };
}

/** Common allowlist for saved accounts and the unregistered active login. */
export function describe(provider: QuotaPoolProviderId, profile: NativeProfile) {
  const { kind, baseUrl, model } = profile;
  const { workspaceId } = material(profile);
  const identity = kind === 'official' ? JSON.parse(profile.identity)[0] : null;
  let claimsEmail: unknown;
  const jwt = str(field(profile.auth.tokens, 'id_token'), profile.auth.id_token);
  if (jwt) {
    try {
      claimsEmail = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).email;
    } catch { /* Email is optional and has no bearing on authentication. */ }
  }
  const email = str(field(profile.profile?.oauthAccount, 'emailAddress'), profile.auth.id_token_email, profile.auth.email, claimsEmail, identity);
  const accountEmailMasked = email && /^[^@\s]+@[\w.-]+$/.test(email) ? safe(profile, email) : null;
  const workspaceName = str(field(profile.profile?.oauthAccount, 'organizationName'));
  return {
    kind, identityKey: fingerprint(provider, profile), accountEmailMasked,
    workspaceId: safe(profile, workspaceId), workspaceName: safe(profile, workspaceName),
    baseUrl: safe(profile, baseUrl), model: safe(profile, model), secretHint: '••••',
    ...protocol(provider, profile),
  };
}

/**
 * Restores legacy auto-masked email labels (e.g. `w***@gmail.com` or `w***@gmail.com (a1b2)`)
 * to the clean full email while preserving any user-customized alias untouched.
 */
export function resolveDisplayAccountLabel(
  storedLabel: string,
  fullEmail?: string | null,
  hasDuplicateEmail = false,
): string {
  if (!fullEmail || !/^[^@\s]+@[\w.-]+$/.test(fullEmail)) {
    return storedLabel;
  }
  const at = fullEmail.indexOf('@');
  const legacyMasked = `${fullEmail[0]}***${fullEmail.slice(at)}`;
  const trimmed = storedLabel.trim();
  if (trimmed === legacyMasked) {
    return fullEmail.slice(0, 80);
  }
  if (trimmed.startsWith(legacyMasked)) {
    const tail = trimmed.slice(legacyMasked.length);
    if (/^ \([0-9a-f]{4}\)$/.test(tail)) {
      if (!hasDuplicateEmail) {
        return fullEmail.slice(0, 80);
      }
      const prefix = fullEmail.slice(0, Math.max(1, 80 - tail.length)).trimEnd();
      return `${prefix}${tail}`;
    }
  }
  return storedLabel;
}

/** Friendly, secret-free default label preferring full email / workspace / endpoint host. */
export function defaultAccountLabel(provider: QuotaPoolProviderId, profile: NativeProfile): string {
  const meta = describe(provider, profile);
  let endpointHost: string | null = null;
  if (meta.baseUrl) {
    try {
      const host = new URL(meta.baseUrl).hostname.toLowerCase();
      if (host) endpointHost = host;
    } catch { /* Fall back to identity suffix below. */ }
  }
  const candidates = profile.kind === 'official'
    ? [meta.accountEmailMasked, meta.workspaceName, endpointHost]
    : [endpointHost, meta.accountEmailMasked, meta.workspaceName];
  for (const raw of candidates) {
    if (!raw) continue;
    const redacted = redactMaterial(profile, raw);
    if (redacted !== raw || redacted.includes('[REDACTED]')) continue;
    const cleaned = redacted.replace(/[\p{C}]/gu, '').trim().slice(0, 80).trim();
    if (cleaned && redactMaterial(profile, cleaned) === cleaned) {
      return cleaned;
    }
  }
  return (profile.kind === 'official' ? '本机登录 ' : '本机 API ') + meta.identityKey.slice(-6);
}

/** Strictly pair an API endpoint with its CLI wire format. */
export function createProfile(input: Parameters<QuotaAccountVaultPort['createApiAccount']>[0]) {
  const { provider, wireProtocol, protocol: requested, apiKey, baseUrl } = input;
  const native = requested === 'agy-gemini-native' || wireProtocol === 'gemini';
  const model = input.model?.trim() || (provider === 'codex' ? 'gpt-5' : provider === 'claude' ? 'claude-sonnet-4-6' : '');
  let profile: NativeProfile;
  try {
    profile = apiProfile(provider, baseUrl, model, apiKey, native ? 'genai' : 'openai');
  } catch {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', '请检查 API 地址、密钥和模型。');
  }
  const selected = protocol(provider, profile);
  if ((wireProtocol && wireProtocol !== selected.wireProtocol) || (requested && requested !== selected.protocol)
    || (native && new URL(baseUrl).hostname === 'api.deepseek.com')) {
    throw new QuotaControlError('QUOTA_PROTOCOL_INCOMPATIBLE', '协议不匹配，请选择该引擎支持的接口。');
  }
  return profile;
}

/** Keep snapshots small and reconstruct nested records rather than saving arbitrary upstream fields. */
export function cleanSnapshot(profile: NativeProfile, input: QuotaCachedSnapshot): QuotaCachedSnapshot {
  const clean = (s: string) => typeof s === 'string' ? safe(profile, s) ?? '' : '';
  const numeric = (n: number) => Number.isFinite(n) ? n : 0;
  return {
    status: ['ok', 'error', 'auth_expired', 'unsupported', 'unconfigured'].includes(input.status) ? input.status : 'error',
    capturedAt: new Date(input.capturedAt).toISOString(),
    lowestRemainingPercent: input.lowestRemainingPercent === null ? null : numeric(input.lowestRemainingPercent),
    planLabel: safe(profile, input.planLabel),
    ...(input.endpoint ? { endpoint: safe(profile, input.endpoint) } : {}),
    ...(input.errorMessage ? { errorMessage: safe(profile, input.errorMessage) } : {}),
    groups: input.groups.slice(0, 32).map(g => ({
      name: clean(g.name),
      ...(g.description ? { description: clean(g.description) } : {}),
      windows: g.windows.slice(0, 32).map(w => ({
        id: clean(w.id), label: clean(w.label), remainingPercent: numeric(w.remainingPercent),
        usedPercent: numeric(w.usedPercent), resetAt: safe(profile, w.resetAt), windowSeconds: w.windowSeconds === undefined ? undefined : numeric(w.windowSeconds),
      })),
    })),
    balances: input.balances.slice(0, 16).map(x => ({
      currency: clean(x.currency),
      amount: numeric(x.amount),
      display: clean(x.display),
      ...(x.note ? { note: clean(x.note) } : {}),
    })),
  };
}

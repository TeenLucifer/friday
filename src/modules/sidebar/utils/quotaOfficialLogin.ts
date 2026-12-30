import type {
  QuotaAccountPoolState,
  QuotaAccountSummary,
  QuotaPoolProviderId,
} from '@shared/quota-contract';
import { api, authenticatedFetch, readApiJson } from '@/shared/api';
import { withNodeApiPrefix } from '@/shared/nodeRouting';
import type { ProviderQuotaSnapshot } from '@/shared/types';

export const OFFICIAL_LOGIN_POLL_INTERVAL_MS = 1200;

/**
 * Local view of the v3.5.21 per-provider capability fields added to `QuotaAccountPoolState`
 * by Track Q-BE so Track Q-FE compiles cleanly before and after merge without touching `shared/quota-contract.ts`.
 */
export type QuotaAccountPoolCapabilities = QuotaAccountPoolState & {
  /** Whether this provider on the owning node supports isolated official login without disrupting active sessions. */
  isolatedOfficialLogin?: boolean;
  /** Whether standby official accounts of this provider can refresh quota independently without switching active login. */
  supportsStandbyOfficialRefresh?: boolean;
  /** Revision incremented only on active account selection changes (standby mutations keep sessions valid). */
  selectionRevision?: number;
};

/** v3.6.0 Contract A: per-provider account isolation strategy. */
export type QuotaIsolationMode = 'directory' | 'native_slot';

/** v3.6.0 Contract A: storage backend for an individual managed or default account. */
export type QuotaAccountStorageKind = 'managed_dir' | 'system_default' | 'native_slot';

/** v3.6.0 Contract A: fine-grained skip reason returned when switching accounts with live sessions. */
export type QuotaSkippedSessionReason = 'busy' | 'draft' | 'shared_session';

/** v3.6.0 Contract A: session skipped during switch/reopen with idle-reopen eligibility. */
export type QuotaSkippedSessionItem = {
  ptyKey: string;
  sessionId?: string;
  agentId?: string;
  agentName?: string | null;
  reason: QuotaSkippedSessionReason;
  canReopenWhenIdle: boolean;
};

/** v3.6.0 Contract A: provider-level settings patch payload for `PATCH /api/quota/settings`. */
export type QuotaSettingsPatchRequest = {
  provider: QuotaPoolProviderId;
  autoSwitchOnLimit: boolean;
};

/** v3.6.0 Contract A: provider-level settings patch response from `PATCH /api/quota/settings`. */
export type QuotaSettingsPatchResponse = {
  ok: true;
  nodeId?: string;
  provider: QuotaPoolProviderId;
  autoSwitchOnLimit: boolean;
  revision?: number;
  snapshot?: ProviderQuotaSnapshot;
};

type QuotaSnapshotContractACompat = ProviderQuotaSnapshot & {
  isolationMode?: QuotaIsolationMode;
  autoSwitchOnLimit?: boolean;
};

type QuotaAccountPoolContractACompat = QuotaAccountPoolCapabilities & {
  isolationMode?: QuotaIsolationMode;
  autoSwitchOnLimit?: boolean;
};

type QuotaAccountSummaryContractACompat = QuotaAccountSummary & {
  storageKind?: QuotaAccountStorageKind;
};

/** Reads the Contract A `isolationMode` field safely from a provider snapshot (backward compatible with older peers). */
export function getQuotaIsolationMode(
  item: ProviderQuotaSnapshot | null | undefined,
): QuotaIsolationMode | null {
  if (!item) return null;
  const raw =
    (item as QuotaSnapshotContractACompat).isolationMode
    ?? (item.accountPool as QuotaAccountPoolContractACompat | null | undefined)?.isolationMode;
  return raw === 'directory' || raw === 'native_slot' ? raw : null;
}

/** Reads the Contract A `autoSwitchOnLimit` setting safely from a provider snapshot (defaults to `false`). */
export function getQuotaAutoSwitchOnLimit(
  item: ProviderQuotaSnapshot | null | undefined,
): boolean {
  if (!item) return false;
  const raw =
    (item as QuotaSnapshotContractACompat).autoSwitchOnLimit
    ?? (item.accountPool as QuotaAccountPoolContractACompat | null | undefined)?.autoSwitchOnLimit;
  return raw === true;
}

/** Reads the Contract A `storageKind` field safely from an account summary. */
export function getQuotaAccountStorageKind(
  account: QuotaAccountSummary | null | undefined,
): QuotaAccountStorageKind | null {
  if (!account) return null;
  const raw = (account as QuotaAccountSummaryContractACompat).storageKind;
  return raw === 'managed_dir' || raw === 'system_default' || raw === 'native_slot' ? raw : null;
}

/** Extracts and normalizes Contract A `skippedSessions` entries from a session summary or mutation response. */
export function getQuotaSkippedSessions(source: unknown): QuotaSkippedSessionItem[] {
  if (!source || typeof source !== 'object') return [];
  const rawList = (source as { skippedSessions?: unknown }).skippedSessions;
  if (!Array.isArray(rawList)) return [];
  const result: QuotaSkippedSessionItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const ptyKey = typeof rec.ptyKey === 'string' ? rec.ptyKey.trim() : '';
    const reason = rec.reason;
    if (!ptyKey || seen.has(ptyKey)) continue;
    if (reason !== 'busy' && reason !== 'draft' && reason !== 'shared_session') continue;
    seen.add(ptyKey);
    result.push({
      ptyKey,
      ...(typeof rec.sessionId === 'string' && rec.sessionId.trim() ? { sessionId: rec.sessionId.trim() } : {}),
      ...(typeof rec.agentId === 'string' && rec.agentId.trim() ? { agentId: rec.agentId.trim() } : {}),
      ...(typeof rec.agentName === 'string' && rec.agentName.trim() ? { agentName: rec.agentName.trim() } : {}),
      reason,
      canReopenWhenIdle: Boolean(rec.canReopenWhenIdle),
    });
  }
  return result;
}

/** Returns true when the owning node supports isolated official login for this provider. */
export function hasIsolatedOfficialLogin(pool: QuotaAccountPoolState | null | undefined): boolean {
  return Boolean((pool as QuotaAccountPoolCapabilities | null | undefined)?.isolatedOfficialLogin);
}

/**
 * Returns true when standby official accounts can be refreshed independently on the owning node.
 * Honors explicit backend `supportsStandbyOfficialRefresh`; falls back conservatively for older peers
 * (`agy` -> `false`, `codex` / `claude` -> `true`).
 */
export function supportsStandbyOfficialRefresh(
  provider: QuotaPoolProviderId | null | undefined,
  pool: QuotaAccountPoolState | null | undefined,
): boolean {
  const explicit = (pool as QuotaAccountPoolCapabilities | null | undefined)?.supportsStandbyOfficialRefresh;
  if (typeof explicit === 'boolean') return explicit;
  if (!provider) return false;
  return provider !== 'agy';
}

/**
 * Returns true when a standby account can be refreshed independently without disturbing the active login.
 * Directory-isolated accounts (`storageKind === 'managed_dir'`) always support independent live refresh;
 * native-slot / legacy accounts defer to `supportsStandbyOfficialRefresh`.
 */
export function canRefreshStandbyAccount(
  account: QuotaAccountSummary,
  provider: QuotaPoolProviderId | null | undefined,
  item: ProviderQuotaSnapshot,
): boolean {
  if (account.kind === 'api') return true;
  if (getQuotaAccountStorageKind(account) === 'managed_dir') return true;
  return supportsStandbyOfficialRefresh(provider, item.accountPool);
}

type QuotaApiWithOptionalSettings = typeof api.quota & {
  updateSettings?: (
    nodeId: string,
    payload: QuotaSettingsPatchRequest,
    signal?: AbortSignal,
  ) => Promise<Response>;
};

/**
 * Sends `PATCH /api/quota/settings` to the target node (local or proxied via `/api/nodes/:id/proxy`)
 * while strictly binding `X-Friday-Target-Node` and disabling redirects.
 */
export async function patchQuotaSettings(
  nodeId: string,
  payload: QuotaSettingsPatchRequest,
  signal?: AbortSignal,
): Promise<QuotaSettingsPatchResponse> {
  if (!nodeId.trim()) {
    throw new Error('请选择机器');
  }
  const quotaApi = api.quota as QuotaApiWithOptionalSettings | undefined;
  const response = typeof quotaApi?.updateSettings === 'function'
    ? await quotaApi.updateSettings(nodeId, payload, signal)
    : await authenticatedFetch(
        withNodeApiPrefix('/api/quota/settings', nodeId),
        {
          method: 'PATCH',
          body: JSON.stringify(payload),
          redirect: 'error',
          headers: { 'X-Friday-Target-Node': nodeId },
          ...(signal ? { signal } : {}),
        },
      );
  const result = await readApiJson<QuotaSettingsPatchResponse>(response);
  if (
    result?.ok !== true
    || (result.nodeId !== undefined && result.nodeId !== nodeId)
    || result.provider !== payload.provider
    || typeof result.autoSwitchOnLimit !== 'boolean'
  ) {
    throw new Error('自动切号设置响应异常');
  }
  return result;
}

const ALLOWED_OFFICIAL_AUTH_HOSTS = new Set([
  'accounts.google.com',
  'auth.openai.com',
  'claude.ai',
  'console.anthropic.com',
  'platform.claude.com',
]);

export function isSafeOfficialAuthUrl(raw: string | null | undefined): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'https:'
      && !parsed.username
      && !parsed.password
      && (ALLOWED_OFFICIAL_AUTH_HOSTS.has(host)
        || (host === 'claude.com' && parsed.pathname === '/cai/oauth/authorize' && !parsed.port));
  } catch {
    return false;
  }
}

export function isOfficialLoginSessionBlocked(pool: QuotaAccountPoolState): boolean {
  const { sessions } = pool;
  return sessions.busyCount > 0 || sessions.draftCount > 0
    || sessions.sessions.some((session) => session.busy || session.hasDraft || session.blockedReason === 'external_locked');
}

/**
 * Returns true when there is no active/live account and no blocking (busy or draft) sessions,
 * allowing a newly added account to automatically become the default (idle resumable sessions do not block).
 */
export function canAutoActivateNewAccount(pool: QuotaAccountPoolState): boolean {
  if (pool.activeAccountId || pool.currentUnmanaged || pool.activeKind) return false;
  const { sessions } = pool;
  return sessions.busyCount === 0
    && sessions.draftCount === 0
    && !sessions.sessions.some((session) => session.busy || session.hasDraft);
}

export function preopenOfficialAuthWindow(): Window | null {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
  try {
    const popup = window.open('/friday-authorizing.html', '_blank');
    if (popup) {
      try {
        popup.opener = null;
      } catch {
        // Ignore browsers that expose opener as read-only on newly opened windows.
      }
    }
    return popup ?? null;
  } catch {
    return null;
  }
}

export function closeOfficialAuthPopup(popup: Window | null | undefined): void {
  if (!popup) return;
  try {
    if (!popup.closed) popup.close();
  } catch {
    // Ignore cross-origin or already-closed popup errors.
  }
}

import type {
  QuotaAccountPoolState,
  QuotaPoolProviderId,
} from '@shared/quota-contract';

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

import type { QuotaAccountPoolState } from '@shared/quota-contract';

export const OFFICIAL_LOGIN_POLL_INTERVAL_MS = 1200;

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
    return parsed.protocol === 'https:'
      && !parsed.username
      && !parsed.password
      && ALLOWED_OFFICIAL_AUTH_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isOfficialLoginSessionBlocked(pool: QuotaAccountPoolState): boolean {
  const { sessions } = pool;
  return sessions.busyCount > 0 || sessions.draftCount > 0
    || sessions.sessions.some((session) => session.busy || session.hasDraft || session.blockedReason === 'external_locked');
}

export function preopenOfficialAuthWindow(): Window | null {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
  try {
    const popup = window.open('', '_blank');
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

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';

import { api } from '@/shared/api';
import { AUTH_SESSION_EXPIRED_EVENT, AUTH_TOKEN_REFRESHED_EVENT, getAuthTokenRefreshDelay, isValidRefreshedToken, storeAuthToken } from '@/shared/authToken';
import { hydrateChatDrafts } from '@/shared/chatDrafts';
import { hydrateUserPreferences } from '@/shared/userSettings';

type LocalUser = { id?: number | string; username: string; [key: string]: unknown };
type SessionPayload = { token?: string; user?: LocalUser };
type AuthContextValue = {
  user: LocalUser | null;
  token: string | null;
  isLoading: boolean;
  hasCompletedOnboarding: boolean;
  error: string | null;
  retry: () => Promise<void>;
  refreshOnboardingStatus: () => Promise<void>;
};
const AuthContext = createContext<AuthContextValue | null>(null);

/** Used by websocket and task-master to access the automatically opened local session. */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
}

/** Used by App to start the existing local user's workspace without credential forms. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation('auth');
  // Session identity scopes the existing preferences, drafts and websocket subscriptions.
  const [user, setUser] = useState<LocalUser | null>(null);
  // Internal credentials are acquired automatically and remain transparent to the user.
  const [token, setToken] = useState<string | null>(null);
  // Only the initial bootstrap gates the workspace; token rotation must not remount terminals.
  const [isLoading, setIsLoading] = useState(true);
  // Preserve the existing onboarding flow and its per-user completion flag.
  const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState(true);
  // Connection failures offer retry instead of falling back to a login page.
  const [error, setError] = useState<string | null>(null);
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);

  const userKey = user ? String(user.id ?? user.username) : null;
  useEffect(() => {
    if (!userKey) return;
    void hydrateUserPreferences();
    void hydrateChatDrafts();
  }, [userKey]);

  const refreshOnboardingStatus = useCallback(async () => {
    try {
      const response = await api.user.onboardingStatus();
      if (response.ok) {
        const payload = await response.json() as { hasCompletedOnboarding?: boolean };
        setHasCompletedOnboarding(Boolean(payload.hasCompletedOnboarding));
      }
    } catch { /* A temporary onboarding lookup failure must not block the local workspace. */ }
  }, []);

  const startSession = useCallback(async () => {
    try {
      setError(null);
      const response = await api.auth.status();
      const payload = await response.json() as SessionPayload;
      if (!response.ok || !payload.user || !isValidRefreshedToken(payload.token)) throw new Error('Local session unavailable');
      storeAuthToken(payload.token);
      await refreshOnboardingStatus();
      setToken(payload.token);
      setUser(payload.user);
    } catch (caughtError) {
      console.error('[Session] Could not open local workspace:', caughtError);
      setError(tRef.current('errors.authStatusCheckFailed'));
    } finally { setIsLoading(false); }
  }, [refreshOnboardingStatus]);

  useEffect(() => { void startSession(); }, [startSession]);

  useEffect(() => {
    const refreshed = (event: Event) => {
      const nextToken = (event as CustomEvent<unknown>).detail;
      if (isValidRefreshedToken(nextToken)) setToken(nextToken);
    };
    const expired = () => { void startSession(); };
    window.addEventListener(AUTH_TOKEN_REFRESHED_EVENT, refreshed);
    window.addEventListener(AUTH_SESSION_EXPIRED_EVENT, expired);
    return () => {
      window.removeEventListener(AUTH_TOKEN_REFRESHED_EVENT, refreshed);
      window.removeEventListener(AUTH_SESSION_EXPIRED_EVENT, expired);
    };
  }, [startSession]);

  const refreshSession = useCallback(async () => {
    try {
      const response = await api.auth.refresh();
      if (!response.ok) return;
      const payload = await response.json() as SessionPayload;
      if (isValidRefreshedToken(payload.token)) storeAuthToken(payload.token);
    } catch { /* Preserve the workspace on temporary network failures; focus retries refresh. */ }
  }, []);

  useEffect(() => {
    if (!token || !user) return;
    const refreshIfNeeded = () => {
      const delay = getAuthTokenRefreshDelay(token);
      if (delay !== null && delay <= 0) void refreshSession();
    };
    const visible = () => { if (document.visibilityState === 'visible') refreshIfNeeded(); };
    const delay = getAuthTokenRefreshDelay(token);
    const timer = delay === null ? null : window.setTimeout(() => void refreshSession(), delay);
    window.addEventListener('focus', refreshIfNeeded);
    document.addEventListener('visibilitychange', visible);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener('focus', refreshIfNeeded);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refreshSession, token, user]);

  const value = useMemo<AuthContextValue>(() => ({ user, token, isLoading, hasCompletedOnboarding, error, retry: startSession, refreshOnboardingStatus }),
    [user, token, isLoading, hasCompletedOnboarding, error, startSession, refreshOnboardingStatus]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

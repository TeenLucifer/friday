import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';

import { api } from '@/shared/api';
import {
  AUTH_SESSION_EXPIRED_EVENT,
  AUTH_TOKEN_REFRESHED_EVENT,
  getAuthTokenRefreshDelay,
  getStoredAuthToken,
  isValidRefreshedToken,
  storeAuthToken,
} from '@/shared/authToken';
import { hydrateUserPreferences } from '@/shared/userSettings';

type LocalUser = { id?: number | string; username: string; [key: string]: unknown };
type SessionPayload = { token?: string; user?: LocalUser; code?: string; error?: string };

export type TokenLoginResult =
  | { ok: true }
  | { ok: false; code?: string; error: string };

type AuthContextValue = {
  user: LocalUser | null;
  token: string | null;
  isLoading: boolean;
  hasCompletedOnboarding: boolean;
  requiresTokenLogin: boolean;
  error: string | null;
  loginWithNodeToken: (nodeToken: string) => Promise<TokenLoginResult>;
  retry: () => Promise<void>;
  refreshOnboardingStatus: () => Promise<void>;
};
const AuthContext = createContext<AuthContextValue | null>(null);

async function parseSessionPayload(response: Response): Promise<SessionPayload> {
  try {
    const data = (await response.json()) as unknown;
    return data && typeof data === 'object' ? (data as SessionPayload) : {};
  } catch {
    return {};
  }
}

function formatTokenLoginError(status: number, payload: SessionPayload): string {
  if (payload.code === 'AUTH_TOKEN_REQUIRED' || status === 400) {
    return '请输入节点令牌';
  }
  if (payload.code === 'NODE_TOKEN_INVALID' || status === 401) {
    return '节点令牌无效，请核对服务器 ~/.friday/node-token 内容后重试';
  }
  if (
    payload.code === 'AUTH_ORIGIN_FORBIDDEN'
    || payload.code === 'AUTH_CROSS_SITE_FORBIDDEN'
    || payload.code === 'AUTH_HOST_FORBIDDEN'
    || status === 403
  ) {
    return '当前访问来源未获授权，请检查服务端 FRIDAY_ALLOWED_ORIGINS 配置';
  }
  if (typeof payload.error === 'string' && payload.error.trim()) {
    return payload.error.trim();
  }
  return '节点令牌登录失败，请检查服务连接后重试';
}

/** Used by websocket and task-master to access the active local or LAN-authenticated session. */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
}

/** Used by App to start the existing user's workspace automatically on loopback or via node-token on LAN. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation('auth');
  // Session identity scopes the existing preferences, drafts and websocket subscriptions.
  const [user, setUser] = useState<LocalUser | null>(null);
  // Internal credentials are acquired automatically on loopback or via node-token on LAN.
  const [token, setToken] = useState<string | null>(null);
  // Only the initial bootstrap gates the workspace; token rotation must not remount terminals.
  const [isLoading, setIsLoading] = useState(true);
  // Preserve the existing onboarding flow and its per-user completion flag.
  const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState(true);
  // Shown when /api/auth/status returns 403 AUTH_LOOPBACK_REQUIRED on headless Linux / LAN access.
  const [requiresTokenLogin, setRequiresTokenLogin] = useState(false);
  // Connection failures offer retry instead of falling back to a blank screen.
  const [error, setError] = useState<string | null>(null);
  const tRef = useRef(t);
  const sessionRequestIdRef = useRef(0);
  useEffect(() => { tRef.current = t; }, [t]);

  const userKey = user ? String(user.id ?? user.username) : null;
  useEffect(() => {
    if (!userKey) return;
    void hydrateUserPreferences();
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
    const requestId = ++sessionRequestIdRef.current;
    try {
      setError(null);

      // Reuse an existing valid JWT (e.g. after LAN node-token login and page reload) before falling back to auto-auth.
      const storedToken = getStoredAuthToken();
      if (storedToken) {
        try {
          const userResponse = await api.auth.user();
          if (requestId !== sessionRequestIdRef.current) return;
          if (userResponse.ok) {
            const userPayload = await parseSessionPayload(userResponse);
            if (userPayload.user) {
              const activeToken = getStoredAuthToken() ?? storedToken;
              await refreshOnboardingStatus();
              if (requestId !== sessionRequestIdRef.current) return;
              setRequiresTokenLogin(false);
              setToken(activeToken);
              setUser(userPayload.user);
              return;
            }
          } else if (userResponse.status === 401) {
            localStorage.removeItem('auth-token');
          }
        } catch {
          // Fall through to /api/auth/status if stored-token verification fails.
        }
      }

      const response = await api.auth.status();
      if (requestId !== sessionRequestIdRef.current) return;
      const payload = await parseSessionPayload(response);

      if (response.status === 403 && payload.code === 'AUTH_LOOPBACK_REQUIRED') {
        setRequiresTokenLogin(true);
        setUser(null);
        setToken(null);
        setError(null);
        return;
      }

      if (!response.ok || !payload.user || !isValidRefreshedToken(payload.token)) {
        throw new Error(payload.error || 'Local session unavailable');
      }

      storeAuthToken(payload.token);
      await refreshOnboardingStatus();
      if (requestId !== sessionRequestIdRef.current) return;
      setRequiresTokenLogin(false);
      setToken(payload.token);
      setUser(payload.user);
    } catch (caughtError) {
      if (requestId !== sessionRequestIdRef.current) return;
      console.error('[Session] Could not open local workspace:', caughtError);
      setRequiresTokenLogin(false);
      setError(tRef.current('errors.authStatusCheckFailed'));
    } finally {
      if (requestId === sessionRequestIdRef.current) {
        setIsLoading(false);
      }
    }
  }, [refreshOnboardingStatus]);

  const loginWithNodeToken = useCallback(async (nodeToken: string): Promise<TokenLoginResult> => {
    const trimmed = nodeToken.trim();
    if (!trimmed) {
      return {
        ok: false,
        code: 'AUTH_TOKEN_REQUIRED',
        error: '请输入节点令牌',
      };
    }

    const requestId = ++sessionRequestIdRef.current;
    try {
      const response = await api.auth.tokenLogin(trimmed);
      const payload = await parseSessionPayload(response);
      if (!response.ok || !payload.user || !isValidRefreshedToken(payload.token)) {
        return {
          ok: false,
          code: payload.code,
          error: formatTokenLoginError(response.status, payload),
        };
      }

      storeAuthToken(payload.token);
      await refreshOnboardingStatus();
      if (requestId !== sessionRequestIdRef.current) {
        return { ok: true };
      }
      setRequiresTokenLogin(false);
      setError(null);
      setToken(payload.token);
      setUser(payload.user);
      setIsLoading(false);
      return { ok: true };
    } catch (caughtError) {
      console.error('[Session] Node token login failed:', caughtError);
      return {
        ok: false,
        error: '无法连接服务端，请检查网络后重试',
      };
    }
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
      const payload = await parseSessionPayload(response);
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

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      token,
      isLoading,
      hasCompletedOnboarding,
      requiresTokenLogin,
      error,
      loginWithNodeToken,
      retry: startSession,
      refreshOnboardingStatus,
    }),
    [
      user,
      token,
      isLoading,
      hasCompletedOnboarding,
      requiresTokenLogin,
      error,
      loginWithNodeToken,
      startSession,
      refreshOnboardingStatus,
    ],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

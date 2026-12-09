import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { AuthProvider, ProtectedRoute, useAuth } from '@/modules/auth';
import { i18n } from '@/modules/i18n';
import { expireAuthSession, storeAuthToken } from '@/shared/authToken';

const makeToken = (offset = 0) => {
  const now = Math.floor(Date.now() / 1000) + offset;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode({ userId: 7, iat: now, exp: now + 604800 })}.signature${offset}`;
};
let currentToken = makeToken();
let paths: string[] = [];
let mounts = 0;
let onboarding = true;
let seenToken: string | null = null;
function Workspace() {
  useEffect(() => { mounts++; }, []);
  return <div>workspace</div>;
}
function Gate() {
  const session = useAuth();
  useEffect(() => { seenToken = session.token; }, [session.token]);
  if (session.isLoading) return <div>loading</div>;
  if (!session.user) return <div>unavailable</div>;
  return session.hasCompletedOnboarding ? <Workspace /> : <div>onboarding</div>;
}
const renderApp = () => render(<AuthProvider><Gate /></AuthProvider>);
beforeEach(() => {
  localStorage.clear();
  currentToken = makeToken();
  paths = [];
  mounts = 0;
  onboarding = true;
  seenToken = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    paths.push(url);
    const body = url === '/api/auth/status'
      ? { needsSetup: false, isAuthenticated: true, user: { id: 7, username: 'existing-user' }, token: currentToken }
      : url === '/api/user/onboarding-status' ? { hasCompletedOnboarding: onboarding } : {};
    return new Response(JSON.stringify(body), { status: 200 });
  }));
});
afterEach(async () => { cleanup(); await i18n.changeLanguage('en'); vi.unstubAllGlobals(); });

test('a cold browser automatically opens the existing user without credential requests', async () => {
  renderApp();
  await screen.findByText('workspace');
  expect(localStorage.getItem('auth-token')).toBe(currentToken);
  expect(paths.filter(path => path.startsWith('/api/auth/'))).toEqual(['/api/auth/status']);
  expect(screen.queryByRole('textbox')).toBeNull();
});
test('token rotation does not remount terminals or repeat bootstrap', async () => {
  renderApp();
  await screen.findByText('workspace');
  const rotated = makeToken(1);
  act(() => { storeAuthToken(rotated); });
  await waitFor(() => expect(seenToken).toBe(rotated));
  expect(mounts).toBe(1);
  expect(paths.filter(path => path === '/api/auth/status')).toHaveLength(1);
});
test('changing language does not restart the session', async () => {
  renderApp();
  await screen.findByText('workspace');
  await act(() => i18n.changeLanguage('zh-CN'));
  expect(mounts).toBe(1);
  expect(paths.filter(path => path === '/api/auth/status')).toHaveLength(1);
});
test('an expired session is renewed automatically with the workspace still mounted', async () => {
  renderApp();
  await screen.findByText('workspace');
  currentToken = makeToken(2);
  act(() => { expireAuthSession(); });
  await waitFor(() => expect(seenToken).toBe(currentToken));
  expect(mounts).toBe(1);
  expect(paths.filter(path => path === '/api/auth/status')).toHaveLength(2);
});
test('a fresh local user still receives the existing onboarding flow', async () => {
  onboarding = false;
  renderApp();
  await screen.findByText('onboarding');
  expect(mounts).toBe(0);
});

test('renders LAN node-token login form on 403 AUTH_LOOPBACK_REQUIRED and enters workspace after valid submission', async () => {
  const issuedJwt = makeToken(10);
  const submittedTokens: string[] = [];

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/status') {
      return new Response(
        JSON.stringify({
          error: 'Automatic local authentication is restricted to loopback requests.',
          code: 'AUTH_LOOPBACK_REQUIRED',
        }),
        { status: 403 },
      );
    }
    if (url === '/api/auth/token-login') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string };
      submittedTokens.push(body.token ?? '');
      if (body.token === 'valid-node-secret') {
        return new Response(
          JSON.stringify({
            needsSetup: false,
            isAuthenticated: true,
            user: { id: 7, username: 'linux-user' },
            token: issuedJwt,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ error: 'Invalid node token.', code: 'NODE_TOKEN_INVALID' }),
        { status: 401 },
      );
    }
    if (url === '/api/user/onboarding-status') {
      return new Response(JSON.stringify({ hasCompletedOnboarding: true }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  render(
    <AuthProvider>
      <ProtectedRoute>
        <div>workspace-ready</div>
      </ProtectedRoute>
    </AuthProvider>,
  );

  await screen.findByText('局域网节点令牌登录');
  expect(screen.getByText('~/.friday/node-token')).toBeTruthy();

  const input = screen.getByTestId('lan-token-input') as HTMLInputElement;
  const submitButton = screen.getByTestId('lan-token-submit');

  fireEvent.change(input, { target: { value: 'bad-token' } });
  fireEvent.click(submitButton);

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('节点令牌无效');
  expect(localStorage.getItem('auth-token')).toBeNull();

  fireEvent.change(input, { target: { value: '  valid-node-secret  ' } });
  fireEvent.click(submitButton);

  await screen.findByText('workspace-ready');
  expect(submittedTokens).toEqual(['bad-token', 'valid-node-secret']);
  expect(localStorage.getItem('auth-token')).toBe(issuedJwt);
});

test('reuses a stored valid JWT on reload over LAN without re-prompting for node token', async () => {
  const storedJwt = makeToken(11);
  localStorage.setItem('auth-token', storedJwt);
  const calledPaths: string[] = [];

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calledPaths.push(url);
    if (url === '/api/auth/user') {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization === `Bearer ${storedJwt}`) {
        return new Response(
          JSON.stringify({ user: { id: 7, username: 'linux-user' } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
    }
    if (url === '/api/auth/status') {
      return new Response(
        JSON.stringify({ error: 'Loopback only', code: 'AUTH_LOOPBACK_REQUIRED' }),
        { status: 403 },
      );
    }
    if (url === '/api/user/onboarding-status') {
      return new Response(JSON.stringify({ hasCompletedOnboarding: true }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  render(
    <AuthProvider>
      <ProtectedRoute>
        <div>workspace-ready</div>
      </ProtectedRoute>
    </AuthProvider>,
  );

  await screen.findByText('workspace-ready');
  expect(calledPaths).toContain('/api/auth/user');
  expect(calledPaths).not.toContain('/api/auth/status');
  expect(screen.queryByText('局域网节点令牌登录')).toBeNull();
});

test('falls back to LAN node-token login form if a stored JWT is rejected with 401', async () => {
  localStorage.setItem('auth-token', makeToken(12));

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/auth/user') {
      return new Response(
        JSON.stringify({ error: 'Invalid token', code: 'AUTH_TOKEN_INVALID' }),
        { status: 401, headers: { 'X-Auth-Error': 'invalid-token' } },
      );
    }
    if (url === '/api/auth/status') {
      return new Response(
        JSON.stringify({ error: 'Loopback only', code: 'AUTH_LOOPBACK_REQUIRED' }),
        { status: 403 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  render(
    <AuthProvider>
      <ProtectedRoute>
        <div>workspace-ready</div>
      </ProtectedRoute>
    </AuthProvider>,
  );

  await screen.findByText('局域网节点令牌登录');
  await waitFor(() => expect(localStorage.getItem('auth-token')).toBeNull());
});

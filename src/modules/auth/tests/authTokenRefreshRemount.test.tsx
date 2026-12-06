import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { AuthProvider, useAuth } from '@/modules/auth/context/AuthContext';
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

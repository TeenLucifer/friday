import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type {
  ProviderQuotaSnapshot,
  QuotaAccountSummary,
  QuotaOfficialLoginFlowSnapshot,
  QuotaPoolProviderId,
} from '@shared/quota-contract';
import QuotaBoardPanel from '@/modules/sidebar/QuotaBoardPanel';
import { resolveQuotaErrorMessage } from '@/modules/sidebar/hooks/useQuotaChange';
import { fetchProviderQuota, resetQuotaStoreForTests } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import { QUOTA_PERCENT_DISPLAY_MODE_KEY } from '@/modules/sidebar/utils/quotaFormat';
import {
  isSafeOfficialAuthUrl,
  OFFICIAL_LOGIN_POLL_INTERVAL_MS,
  type QuotaAccountPoolCapabilities,
} from '@/modules/sidebar/utils/quotaOfficialLogin';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

const local = 'desk-A';
const remote = 'desk-a';
let selected = local;
let online = true;
vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    activeNodeId: selected,
    selfPeerId: local,
    nodes: [
      { id: local, isLocal: true, displayName: '工作机' },
      { id: remote, isLocal: false, displayName: '实验机', status: online ? 'online' : 'offline' },
    ],
  }),
  isNodeOnline: (node?: { isLocal: boolean; status: string }) => node?.isLocal || node?.status === 'online',
}));
vi.mock('@/shared/authToken', () => ({ getStoredAuthToken: () => null }));

const now = new Date().toISOString();
function snapshot(provider: QuotaPoolProviderId = 'codex', nodeId = local, active = 'A', revision = 7): ProviderQuotaSnapshot {
  const accounts: QuotaAccountSummary[] = ['A', 'B', 'DeepSeek'].map((id) => ({
    id, label: id, provider, isActive: active === id, identityKey: id, createdAt: now, updatedAt: now,
    kind: id === 'DeepSeek' ? 'api' : 'official',
    baseUrl: id === 'DeepSeek' ? 'https://unit.invalid/v1' : null,
    cachedQuota: { status: 'ok', capturedAt: now, lowestRemainingPercent: 29, balances: [],
      groups: [{ name: '周', windows: [{ label: '本周', id: 'week', remainingPercent: 29, usedPercent: 71, resetAt: null }] }] },
  }));
  return {
    provider, nodeId, nodeName: nodeId, displayName: provider, installed: true, enabled: true, supportsAccountPool: true,
    source: 'test', platform: 'linux', status: 'unsupported', groups: [], balances: [], fetchedAt: now, lowestRemainingPercent: null,
    accountPool: {
      accounts, activeAccountId: active, activeIdentityKey: active, activeKind: 'official', revision, currentUnmanaged: null,
      sessions: { liveTotal: 0, staleCount: 0, idleReopenableCount: 0, busyCount: 0, draftCount: 0,
        nonResumableCount: 0, pendingSwitchBanner: false, sessions: [] },
    },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const calls: Array<{ url: string; init: RequestInit }> = [];
const writes = () => calls.filter(({ init }) => init.method);
let items: ProviderQuotaSnapshot[];
let mutate: (body: Record<string, unknown>, url: string, method?: string) => Response | Promise<Response>;
let pollLogin: ((url: string, init: RequestInit) => Response | Promise<Response>) | null = null;
const read = () => json({ nodeId: selected, items, queriedAt: now, lowestRemainingPercent: null, cached: false });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const fill = (name: string, value: string) => fireEvent.change(input(name), { target: { value } });
const menu = (name: string) => fireEvent.click(screen.getByText(name));
async function ready() {
  const view = render(<QuotaBoardPanel />);
  await screen.findByTestId('quota-board-grid');
  return (id: string) => {
    selected = id;
    view.rerender(<QuotaBoardPanel />);
  };
}

beforeEach(() => {
  selected = local;
  online = true;
  setCurrentSelfPeerId(local);
  calls.length = 0;
  items = [snapshot()];
  mutate = () => json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  pollLogin = null;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.method) {
      return Promise.resolve(mutate(JSON.parse(String(init.body || '{}')), url, init.method));
    }
    if (pollLogin && url.includes('/api/quota/login/')) {
      return Promise.resolve(pollLogin(url, init));
    }
    return Promise.resolve(read());
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem(QUOTA_PERCENT_DISPLAY_MODE_KEY);
  setCurrentSelfPeerId('');
  resetQuotaStoreForTests();
});

test('all six cards use one grid, only three allow changes and standby quotas are cached only', async () => {
  items = [snapshot(), snapshot('agy'), snapshot('claude'),
    ...(['pi', 'opencode', 'gemini'] as const).map((provider) => ({ ...snapshot(), provider, displayName: provider }))];
  await ready();
  expect(screen.getAllByRole('button', { name: '添加' })).toHaveLength(3);
  expect(screen.getAllByText('29%')).toHaveLength(6);
  expect(screen.getByTestId('quota-board-grid').children).toHaveLength(6);
  expect(calls.map((call) => call.url)).toEqual(['/api/quota?scope=local&fast=1']);
  expect(writes()).toHaveLength(0);
});

test.each(['OpenAI 兼容', 'Gemini 原生'])('AGY %s requires a nonempty model before submitting', async (protocol) => {
  items = [snapshot('agy')];
  await ready();
  click('添加');
  menu('添加 API');
  if (protocol === 'Gemini 原生') {
    fireEvent.click(screen.getByLabelText('接口协议'));
    menu(protocol);
  }
  fill('名称', '测试配置');
  fill('接口地址', 'https://unit.invalid/v1');
  fill('密钥', 'synthetic-input');
  expect(input('模型（必填）').required).toBe(true);
  click('保存');
  expect(writes()).toHaveLength(0);
  fill('模型（必填）', '   ');
  click('保存');
  expect(screen.getByRole('alert').textContent).toContain('请填写目标服务支持的模型名');
  expect(writes()).toHaveLength(0);
  fill('模型（必填）', '  test-model  ');
  click('保存');
  await screen.findByRole('alert');
  expect(writes()).toHaveLength(1);
  expect(JSON.parse(String(writes()[0].init.body))).toMatchObject({
    model: 'test-model', protocol: protocol === 'Gemini 原生' ? 'agy-gemini-native' : 'agy-openai',
  });
});

function makeLoginFlow(
  overrides: Partial<QuotaOfficialLoginFlowSnapshot> & { provider: QuotaPoolProviderId; nodeId: string },
): QuotaOfficialLoginFlowSnapshot {
  const defaultUrls: Record<QuotaPoolProviderId, string> = {
    agy: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
    codex: 'https://auth.openai.com/oauth/authorize?state=s2',
    claude: 'https://claude.ai/oauth/authorize?state=s3',
  };
  return {
    ok: true,
    flowId: `flow-${overrides.provider}-1`,
    mode: 'browser',
    state: 'pending',
    authUrl: defaultUrls[overrides.provider],
    userCode: null,
    supportsPaste: false,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    message: null,
    ...overrides,
  };
}

test.each(['codex', 'agy', 'claude'] as const)('%s one-click official login opens browser popup safely, polls to completion, merges snapshot, and supports manual shell fallback', async (provider) => {
  selected = local;
  items = [snapshot(provider, local)];
  Object.assign(items[0].accountPool!, { activeAccountId: null, activeIdentityKey: null, activeKind: null, accounts: [] });
  items[0].enabled = false;

  const popup = { opener: window as unknown as Window | null, closed: false, location: { replace: vi.fn() }, close: vi.fn(() => { popup.closed = true; }) };
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  const launch = vi.fn();
  window.addEventListener('friday:open-companion-terminal', launch);

  const pendingFlow = makeLoginFlow({ provider, nodeId: local, mode: 'browser' });
  const completedSnap = snapshot(provider, local, 'A', 8);
  const completedFlow = makeLoginFlow({
    provider,
    nodeId: local,
    mode: 'browser',
    state: 'completed',
    account: completedSnap.accountPool!.accounts[0],
    revision: 8,
    snapshot: completedSnap,
  });

  const cancelUrls: string[] = [];
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(pendingFlow, 201);
    if (method === 'DELETE' && url.includes('/api/quota/login/')) {
      cancelUrls.push(url);
      return json({ ok: true, flowId: pendingFlow.flowId, nodeId: local, provider, state: 'cancelled' });
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  let pollCount = 0;
  pollLogin = () => {
    pollCount += 1;
    if (pollCount >= 1) {
      items = [completedSnap];
      return json(completedFlow);
    }
    return json(pendingFlow);
  };

  try {
    render(<QuotaBoardPanel />);
    await screen.findByTestId('quota-board-grid');
    expect(screen.queryByTestId('quota-inactive-channels-toggle')).toBeNull();
    expect(screen.getByTestId(`quota-add-${provider}-desk-A`).closest('details')).toBeNull();
    click('添加');
    expect(screen.queryByText('收录当前登录')).toBeNull();
    expect(screen.queryByText('暂无法收录')).toBeNull();
    menu('添加官方号');

    // Synchronously pre-opened popup in user gesture with opener cleared, and immediately called login/start.
    expect(openSpy).toHaveBeenCalledWith('/friday-authorizing.html', '_blank');
    expect(popup.opener).toBeNull();

    await screen.findByTestId('quota-login-pending');
    expect(popup.location.replace).toHaveBeenCalledWith(pendingFlow.authUrl);
    const startCall = writes().find((c) => c.url === '/api/quota/login/start')!;
    expect(new Headers(startCall.init.headers).get('X-Friday-Target-Node')).toBe(local);
    expect(JSON.parse(String(startCall.init.body))).toEqual({ provider, expectedRevision: 7, mode: 'auto' });

    const reopenLink = screen.getByTestId('quota-login-open-link') as HTMLAnchorElement;
    expect(reopenLink.href).toBe(pendingFlow.authUrl);
    expect(reopenLink.target).toBe('_blank');
    expect(reopenLink.rel).toContain('noopener');
    expect(reopenLink.rel).toContain('noreferrer');
    expect(screen.getByRole('dialog').textContent).not.toContain('收录');

    // Collapsible manual terminal fallback retains correct CLI command.
    const expectedCmd = provider === 'agy' ? '手动运行 agy login'
      : provider === 'codex' ? '手动运行 codex login' : '手动运行 claude auth login';
    expect(screen.getByTestId('quota-login-manual-fallback').textContent).toContain(expectedCmd);

    // Wait for poll completion -> dialog closes automatically and snapshot promotes card into grid.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: OFFICIAL_LOGIN_POLL_INTERVAL_MS + 1500 });
    await screen.findByTestId('quota-board-grid');
    expect(cancelUrls).toHaveLength(0);
    expect(launch).not.toHaveBeenCalled();
  } finally {
    openSpy.mockRestore();
    window.removeEventListener('friday:open-companion-terminal', launch);
  }
});

test('popup blocker fallback highlights primary open link, and manual terminal fallback cancels pending flow first', async () => {
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const launch = vi.fn();
  window.addEventListener('friday:open-companion-terminal', launch);
  const pendingFlow = makeLoginFlow({ provider: 'agy', nodeId: local, mode: 'browser' });
  const cancels: string[] = [];
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(pendingFlow, 201);
    if (method === 'DELETE') {
      cancels.push(url);
      return json({ ok: true, flowId: pendingFlow.flowId, nodeId: local, provider: 'agy', state: 'cancelled' });
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  pollLogin = () => json(pendingFlow);
  items = [snapshot('agy')];
  try {
    await ready();
    click('添加');
    menu('添加官方号');
    await screen.findByTestId('quota-login-pending');
    const primaryLink = screen.getByTestId('quota-login-open-link') as HTMLAnchorElement;
    expect(primaryLink.textContent).toContain('打开官方登录页');
    expect(primaryLink.className).toContain('friday-gba-btn-primary');
    expect(primaryLink.target).toBe('_blank');
    expect(primaryLink.rel).toBe('noopener noreferrer');

    // Switching to manual terminal MUST cancel the active flow first before dispatching terminal event.
    fireEvent.click(screen.getByText('改用普通终端手动登录'));
    click('打开普通终端');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(cancels).toEqual([`/api/quota/login/${pendingFlow.flowId}?provider=agy`]);
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0][0].detail).toEqual({ nodeId: local, isPlainShell: true, focus: true });
  } finally {
    openSpy.mockRestore();
    window.removeEventListener('friday:open-companion-terminal', launch);
  }
});

test('remote device_code closes preopened blank popup, shows monospace code & copy, and cancels cleanly on node switch', async () => {
  selected = remote;
  items = [snapshot('codex', remote)];
  const popup = { opener: window as unknown as Window | null, closed: false, location: { replace: vi.fn() }, close: vi.fn(() => { popup.closed = true; }) };
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

  const deviceFlow = makeLoginFlow({
    provider: 'codex',
    nodeId: remote,
    mode: 'device_code',
    userCode: 'WXYZ-9876',
    authUrl: 'https://auth.openai.com/codex/device',
  });
  const cancels: Array<{ url: string; targetNode: string | null }> = [];
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(deviceFlow, 201);
    if (method === 'DELETE') {
      const last = calls.at(-1)!;
      cancels.push({ url, targetNode: new Headers(last.init.headers).get('X-Friday-Target-Node') });
      return json({ ok: true, flowId: deviceFlow.flowId, nodeId: remote, provider: 'codex', state: 'cancelled' });
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  pollLogin = () => json(deviceFlow);

  try {
    const select = await ready();
    click('添加');
    menu('添加官方号');
    const codeEl = await screen.findByTestId('quota-login-device-code');
    expect(codeEl.textContent).toBe('WXYZ-9876');
    // Blank popup must be closed cleanly in device_code mode without navigating away first.
    expect(popup.location.replace).not.toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalledOnce();

    click('复制验证码');
    expect(writeText).toHaveBeenCalledWith('WXYZ-9876');
    expect(screen.getByTestId('quota-login-open-link').textContent).toContain('打开验证页');

    // Switching target machine closes dialog and cancels remote pending flow with target-node header.
    items = [snapshot('codex', local)];
    select(local);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(cancels).toEqual([{
      url: `/api/nodes/${remote}/proxy/api/quota/login/${deviceFlow.flowId}?provider=codex`,
      targetNode: remote,
    }]);
  } finally {
    openSpy.mockRestore();
  }
});

test('remote paste_code surfaces invalid paste error, submits valid callback, applies snapshot and shows completion notice', async () => {
  selected = remote;
  items = [snapshot('claude', remote, 'A', 7)];
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const pasteFlow = makeLoginFlow({
    provider: 'claude',
    nodeId: remote,
    mode: 'paste_code',
    supportsPaste: true,
    authUrl: 'https://claude.ai/oauth/authorize?state=s3',
  });
  const updatedSnap = snapshot('claude', remote, 'B', 8);
  const completedFlow = makeLoginFlow({
    provider: 'claude',
    nodeId: remote,
    mode: 'paste_code',
    supportsPaste: true,
    state: 'completed',
    account: updatedSnap.accountPool!.accounts[1],
    revision: 8,
    snapshot: updatedSnap,
  });
  mutate = (body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(pasteFlow, 201);
    if (method === 'POST' && url.endsWith(`/api/quota/login/${pasteFlow.flowId}/paste`)) {
      if (body.value === 'bad-code') {
        return json({ error: { code: 'QUOTA_LOGIN_INVALID_PASTE', message: '回调地址 state 不匹配，请重新复制完整回调地址。' } }, 400);
      }
      items = [updatedSnap];
      return json(completedFlow, 200);
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  pollLogin = () => json(pasteFlow);

  try {
    await ready();
    click('添加');
    menu('添加官方号');
    const pasteInput = await screen.findByTestId('quota-login-paste-input') as HTMLInputElement;
    fireEvent.change(pasteInput, { target: { value: 'bad-code' } });
    fireEvent.click(screen.getByTestId('quota-login-paste-submit'));
    expect((await screen.findByRole('alert')).textContent).toContain('回调地址 state 不匹配');

    fireEvent.change(pasteInput, { target: { value: 'valid-code#state' } });
    fireEvent.click(screen.getByTestId('quota-login-paste-submit'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findByRole('status')).textContent).toContain('已添加并切换至「B」');
  } finally {
    openSpy.mockRestore();
  }
});

test('closing dialog while loginStart is still in-flight cancels the late pending flow and closes preopened popup', async () => {
  const popup = { opener: window as unknown as Window | null, closed: false, location: { replace: vi.fn() }, close: vi.fn(() => { popup.closed = true; }) };
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  let resolveStart!: (res: Response) => void;
  const cancels: string[] = [];
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) {
      return new Promise<Response>((resolve) => { resolveStart = resolve; });
    }
    if (method === 'DELETE') {
      cancels.push(url);
      return json({ ok: true, flowId: 'late-flow', nodeId: local, provider: 'codex', state: 'cancelled' });
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };

  try {
    await ready();
    click('添加');
    menu('添加官方号');
    await screen.findByTestId('quota-login-starting');
    click('取消');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(popup.close).toHaveBeenCalledOnce();

    // Even if loginStart resolves late after close, frontend MUST send DELETE cancel to prevent orphan CLI process.
    await act(async () => {
      resolveStart(json(makeLoginFlow({ flowId: 'late-flow', provider: 'codex', nodeId: local }), 201));
    });
    expect(cancels).toEqual(['/api/quota/login/late-flow?provider=codex']);
  } finally {
    openSpy.mockRestore();
  }
});

test('failed login surfaces sanitized server error, offers retry, and blocks unsafe non-allowlisted authUrl', async () => {
  expect(isSafeOfficialAuthUrl('https://accounts.google.com/o/oauth2/v2/auth')).toBe(true);
  expect(isSafeOfficialAuthUrl('https://auth.openai.com/oauth/authorize')).toBe(true);
  expect(isSafeOfficialAuthUrl('https://claude.ai/oauth/authorize')).toBe(true);
  expect(isSafeOfficialAuthUrl('https://claude.com/cai/oauth/authorize?client_id=test&state=s1')).toBe(true);
  expect(isSafeOfficialAuthUrl('https://claude.com:8443/cai/oauth/authorize?state=s1')).toBe(false);
  expect(isSafeOfficialAuthUrl('https://claude.com/other')).toBe(false);
  expect(isSafeOfficialAuthUrl('javascript:alert(1)')).toBe(false);
  expect(isSafeOfficialAuthUrl('https://evil.example.com/oauth')).toBe(false);
  expect(isSafeOfficialAuthUrl('https://user:pass@accounts.google.com/o/oauth2/auth')).toBe(false);

  // Error wording fix verification
  const { ApiRequestError } = await import('@/shared/api');
  expect(resolveQuotaErrorMessage(new ApiRequestError('raw', { code: 'QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE', status: 400 })))
    .toBe('无法识别目标机器的当前登录配置，请检查该引擎的 CLI 登录状态后重试');
  expect(resolveQuotaErrorMessage(new ApiRequestError('当前 AGY 正在使用第三方网关，无法直接发起 Google 登录。', { code: 'QUOTA_LOGIN_UNAVAILABLE', status: 400 })))
    .toContain('第三方网关');
  // Unsafe raw secret/html in QUOTA_LOGIN_UNAVAILABLE must NOT be echoed.
  expect(resolveQuotaErrorMessage(new ApiRequestError('<html>Bearer sk-secret-1234567890</html>', { code: 'QUOTA_LOGIN_UNAVAILABLE', status: 503 })))
    .toBe('当前暂无法发起一键登录，请检查目标机器 CLI 配置或改用终端手动登录');

  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  let attempt = 0;
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) {
      attempt += 1;
      if (attempt === 1) {
        return json({ error: { code: 'QUOTA_LOGIN_UNAVAILABLE', message: '当前 AGY 正在使用第三方网关，无法直接发起 Google 登录。' } }, 400);
      }
      return json(makeLoginFlow({ provider: 'agy', nodeId: local, authUrl: 'https://evil.example.com/phish' }), 201);
    }
    if (method === 'DELETE') {
      return json({ ok: true, flowId: 'flow-agy-1', nodeId: local, provider: 'agy', state: 'cancelled' });
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  pollLogin = () => json(makeLoginFlow({ provider: 'agy', nodeId: local, authUrl: 'https://evil.example.com/phish' }));
  items = [snapshot('agy')];
  try {
    await ready();
    click('添加');
    menu('添加官方号');
    expect((await screen.findByRole('alert')).textContent).toContain('第三方网关');
    click('重试登录');
    await screen.findByTestId('quota-login-pending');
    // Unsafe authUrl MUST NOT render as clickable link.
    expect(screen.queryByTestId('quota-login-open-link')).toBeNull();
    click('取消');
  } finally {
    openSpy.mockRestore();
  }
});

test.each([true, false])('currentUnmanaged (canCapture=%s) never renders capture controls or blocks official login or switch dialog', async (canCapture) => {
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const pool = items[0].accountPool!;
  pool.activeAccountId = null;
  pool.currentUnmanaged = { suggestedLabel: '本机当前号', kind: 'official', identityKey: 'live-1', canCapture };
  // One idle live session keeps official login unblocked while exercising the switch confirmation modal.
  pool.sessions.liveTotal = 1;
  const pendingFlow = makeLoginFlow({ provider: 'codex', nodeId: local });
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(pendingFlow, 201);
    if (method === 'DELETE') return json({ ok: true, flowId: pendingFlow.flowId, nodeId: local, provider: 'codex', state: 'cancelled' });
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  pollLogin = () => json(pendingFlow);
  try {
    await ready();
    expect(screen.queryByText('收录当前登录')).toBeNull();
    expect(screen.queryByText('暂无法收录')).toBeNull();
    expect(document.body.textContent).not.toContain('收录');

    click('添加');
    expect(screen.getByText('添加官方号')).toBeTruthy();
    expect(screen.getByText('添加 API')).toBeTruthy();
    expect(screen.queryByText('收录当前登录')).toBeNull();

    // Official login starts directly even when currentUnmanaged is present.
    menu('添加官方号');
    await screen.findByTestId('quota-login-pending');
    expect(screen.getByRole('dialog').textContent).not.toContain('收录');
    click('取消');

    // Switch dialog (when a live session exists) no longer mentions "先收录".
    const row = screen.getByText('B').closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '切换' }));
    const switchDialog = screen.getByRole('dialog', { name: '切换账号' });
    expect(switchDialog.textContent).not.toContain('收录');
    click('取消');
  } finally {
    openSpy.mockRestore();
  }
});

test.each(['busyCount', 'draftCount', 'externalLocked', 'unavailable'])('official guide protects %s without calling window.open or loginStart and closes on switch', async (reason) => {
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const pool = items[0].accountPool!;
  if (reason === 'externalLocked') {
    pool.sessions.sessions = [{
      ptyKey: 'p1', agentId: null, agentName: null, taskId: null, sessionId: 's1', cwd: null,
      launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
      needsReopen: false, busy: false, hasDraft: false, canReopenNow: false, blockedReason: 'external_locked',
    }];
  } else if (reason === 'unavailable') {
    items[0].stale = true;
  } else {
    Object.assign(pool.sessions, { [reason]: 1 });
  }
  try {
    const select = await ready();
    click('添加');
    menu('添加官方号');
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('目标机器 · 工作机');
    expect(dialog.textContent).not.toMatch(/打开普通终端|codex login/);
    expect(openSpy).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);
    items = [snapshot('codex', remote)];
    select(remote);
    expect(screen.queryByRole('dialog')).toBeNull();
    await screen.findByTestId('quota-board-grid');
    expect(writes()).toHaveLength(0);
  } finally {
    openSpy.mockRestore();
  }
});

test('remote gateway form only posts on save and discards the secret and stale response across A→B→A', async () => {
  selected = remote;
  items = [snapshot('agy', remote)];
  let finish!: (response: Response) => void;
  mutate = () => new Promise((resolve) => { finish = resolve; });
  const select = await ready();
  click('添加');
  menu('添加 API');
  fill('名称', '测试配置');
  fill('接口地址', 'https://unit.invalid/v1');
  const field = input('密钥');
  expect(field.type).toBe('password');
  fill('密钥', 'synthetic-input');
  fill('模型（必填）', 'test-model');
  click('保存');
  expect(field.value.length).toBe(0);
  expect(writes()).toHaveLength(1);
  const { url, init } = writes()[0];
  expect(url).toBe('/api/nodes/desk-a/proxy/api/quota/accounts');
  expect(calls.every((call) => new Headers(call.init.headers).get('X-Friday-Target-Node') === remote)).toBe(true);
  const body = JSON.parse(String(init.body));
  expect(body.protocol).toBe('agy-openai');
  expect(body.model).toBe('test-model');
  expect(body.activate).toBe(false);
  expect(body.expectedRevision).toBe(7);
  expect(body.apiKey === 'synthetic-input').toBe(true);
  items = [snapshot()];
  select(local);
  expect(init.signal?.aborted).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  items = [snapshot('agy', remote)];
  select(remote);
  await screen.findByTestId('quota-board-grid');
  await act(async () => finish(json({ ok: true, snapshot: snapshot('agy', remote, 'B', 8), revision: 8, nodeId: remote, provider: 'agy' })));
  expect(calls).toHaveLength(4);
  click('添加');
  menu('添加 API');
  expect(input('密钥').value.length).toBe(0);
  fill('密钥', 'unsaved');
  const draft = input('密钥');
  online = false;
  select(remote);
  expect(draft.value.length).toBe(0);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText(/已离线/)).toBeTruthy();
  expect(calls).toHaveLength(4);
});

test.each([
  ['QUOTA_SEAL_KEY_UNAVAILABLE', 503, /可信 HTTPS.*证书校验.*目标机器本地/],
  ['QUOTA_VAULT_PERMISSION_DENIED', 403, /请检查目标机凭据文件的所有者和访问权限/],
])('%s explains how to retry without echoing the upstream response', async (code, status, hint) => {
  selected = remote;
  items = [snapshot('codex', remote)];
  await ready();
  click('DeepSeek 更多操作');
  menu('编辑');
  fill('密钥', 'synthetic-value');
  mutate = () => json({ error: { code, message: 'never-render-response' } }, status);
  click('保存');
  expect((await screen.findByRole('alert')).textContent).toMatch(hint);
  expect(input('密钥').value).toBe('');
  expect(document.body.textContent).not.toMatch(/never-render-response|synthetic-value/);
  expect(writes()).toHaveLength(1);
});

test('PATCH omits a blank secret, DELETE is versioned, an error cannot reflect API material', async () => {
  await ready();
  click('DeepSeek 更多操作');
  menu('编辑');
  expect(input('密钥').value).toBe('');
  expect(input('接口地址').value).toBe('https://unit.invalid/v1');
  mutate = () => json({ error: { code: 'QUOTA_KEYRING_UNAVAILABLE', message: 'never-render-value' } }, 503);
  click('保存');
  expect((await screen.findByRole('alert')).textContent).toContain('系统密钥环');
  expect(document.body.textContent?.includes('never-render-value')).toBe(false);
  const edit = writes()[0];
  expect(edit.init.method).toBe('PATCH');
  expect(edit.url).toBe('/api/quota/accounts/DeepSeek');
  expect('apiKey' in JSON.parse(String(edit.init.body))).toBe(false);
  click('取消');
  click('B 更多操作');
  menu('移除账号');
  expect(screen.getByText('当前账号和历史会话不受影响。')).toBeTruthy();
  expect(writes()).toHaveLength(1);
  mutate = () => json({ error: { code: 'QUOTA_REVISION_CONFLICT' } }, 409);
  click('确认移除');
  await screen.findByText(/账号已发生变化/);
  expect(writes()[1].url).toBe('/api/quota/accounts/B?provider=codex&expectedRevision=7');
  expect(writes()[1].init.method).toBe('DELETE');
  expect(screen.queryByRole('dialog')).toBeNull();
});

// Verify stale single-provider retry response with an older revision cannot overwrite the active account.
test('single-provider retry targets only that provider URL and discards stale older revision responses', async () => {
  items = [
    { ...snapshot('codex', local, 'B', 9), status: 'error', errorMessage: '凭据文件权限受限，请检查文件所有者' },
    snapshot('agy', local, 'A', 4),
  ];
  await ready();
  expect(screen.getByText('凭据文件权限受限，请检查文件所有者')).toBeTruthy();

  // First retry returns stale revision 8 -> must be discarded without reverting B -> A.
  let nextRead = json({
    nodeId: local,
    items: [{ ...snapshot('codex', local, 'A', 8), status: 'ok' }],
    queriedAt: now,
    lowestRemainingPercent: null,
    cached: false,
  });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(nextRead);
  });
  fireEvent.click(screen.getByTestId('quota-retry-btn-codex-desk-A'));
  await waitFor(() => expect(calls.at(-1)?.url).toBe('/api/quota?scope=local&refresh=1&provider=codex'));
  await waitFor(() => expect((screen.getByTestId('quota-retry-btn-codex-desk-A') as HTMLButtonElement).disabled).toBe(false));
  // Revision 8 was rejected: error state and active account B remain untouched.
  const codexCard = screen.getByTestId('quota-provider-section-codex-desk-A');
  expect(within(codexCard).getByText('凭据文件权限受限，请检查文件所有者')).toBeTruthy();
  expect(within(codexCard).getByText('B').closest('li')).toBeNull();

  // Second retry fails at HTTP transport level -> restores button, shows top error, keeps cards intact.
  nextRead = json({ error: { code: 'QUOTA_INTERNAL_ERROR', message: 'upstream-raw' } }, 502);
  fireEvent.click(screen.getByTestId('quota-retry-btn-codex-desk-A'));
  await screen.findByTestId('quota-top-error');
  expect(document.body.textContent).not.toContain('upstream-raw');
  expect((screen.getByTestId('quota-retry-btn-codex-desk-A') as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByTestId('quota-provider-section-agy-desk-A')).toBeTruthy();

  // Third retry returns revision 9 ok -> clears top error and updates codex cleanly while keeping agy intact.
  nextRead = json({
    nodeId: local,
    items: [{
      ...snapshot('codex', local, 'B', 9),
      status: 'ok',
      lowestRemainingPercent: 64,
      groups: [{ name: '5h', windows: [{ id: 'c5', label: '5h 额度', remainingPercent: 64, usedPercent: 36, resetAt: null }] }],
    }],
    queriedAt: now,
    lowestRemainingPercent: 64,
    cached: false,
  });
  fireEvent.click(screen.getByTestId('quota-retry-btn-codex-desk-A'));
  await screen.findByText('64%');
  expect(screen.queryByTestId('quota-top-error')).toBeNull();
  expect(screen.getByTestId('quota-provider-section-agy-desk-A')).toBeTruthy();
});

test.each(['codex', 'agy', 'claude'] as const)('%s switches both ways without automatic reopen or a second activation', async (provider) => {
  items = [snapshot(provider)];
  await ready();
  let revision = 7;
  for (const id of ['B', 'DeepSeek', 'A', 'DeepSeek', 'B', 'A']) {
    const row = screen.getByText(id).closest('li')!;
    mutate = () => {
      items = [snapshot(provider, local, id, ++revision)];
      return json({ ok: true, provider, nodeId: local, revision, activeAccountId: id, snapshot: items[0] });
    };
    fireEvent.click(within(row).getByRole('button', { name: '切换' }));
    await waitFor(() => expect(screen.getByText(id).closest('li')).toBeNull());
    const call = writes().at(-1)!;
    expect(call.url).toBe('/api/quota/accounts/' + id + '/activate');
    expect(JSON.parse(String(call.init.body)).expectedRevision).toBe(revision - 1);
  }
  expect(writes()).toHaveLength(6);
});

test.each([200, 422])('reopen sends only eligible keys and presents preserved binding and rollback (HTTP %s)', async (status) => {
  items = [snapshot('codex', local, 'B')];
  const summary = items[0].accountPool!.sessions;
  Object.assign(summary, { previousAccountId: 'A', pendingSwitchBanner: true, liveTotal: 4, staleCount: 4, idleReopenableCount: 1,
    busyCount: 1, draftCount: 1, nonResumableCount: 1, sessions: ['idle', 'busy', 'draft', 'locked'].map((ptyKey) => ({
      ptyKey, sessionId: 'synthetic-' + ptyKey, needsReopen: true, canReopenNow: true, busy: ptyKey === 'busy', hasDraft: ptyKey === 'draft',
      blockedReason: ptyKey === 'locked' ? 'external_locked' : null,
    })) });
  mutate = () => json({ ok: false, provider: 'codex', nodeId: local, activeAccountId: 'B', revision: 7, canRollback: true,
    rollbackAccountId: 'A', summary: { incompatible: 1, reopened: 0, failed: 0 },
    results: [{ outcome: 'incompatible', agentName: '测试员', bindingPreserved: true }] }, status);
  await ready();
  expect(writes()).toHaveLength(0);
  click('立即重开');
  click('确认重开');
  await screen.findByText(/无法续接.*已保留原绑定/);
  expect(JSON.parse(String(writes()[0].init.body)).ptyKeys).toEqual(['idle']);
  expect(writes()[0].url).toBe('/api/quota/sessions/reopen');
  click('切回 A');
  expect(screen.getByRole('dialog').textContent).toContain('「A」');
  expect(writes()).toHaveLength(1);
});

test.each(['https://other.invalid', 'https://unit.invalid:8443', 'http://unit.invalid'])(
  'changing the origin to %s requires fresh input before the edit can leave the machine',
  async (address) => {
    await ready();
    click('DeepSeek 更多操作');
    menu('编辑');
    fill('接口地址', address);
    expect(input('密钥').required).toBe(true);
    fireEvent.submit(input('名称').form!);
    expect(writes()).toHaveLength(0);
    fill('密钥', 'replacement');
    click('保存');
    await screen.findByText('请检查账号信息和接口配置');
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String(writes()[0].init.body)).apiKey === 'replacement').toBe(true);
  },
);

test('same origin with a new path keeps the stored key, invalid URL credentials or query never leave the form', async () => {
  await ready();
  click('DeepSeek 更多操作');
  menu('编辑');
  for (const url of ['https://a:b@unit.invalid', 'https://unit.invalid?k=1']) {
    fill('接口地址', url);
    fireEvent.submit(input('名称').form!);
  }
  expect(writes()).toHaveLength(0);
  fill('接口地址', 'https://UNIT.invalid:443/v2');
  expect(input('密钥').required).toBe(false);
  click('保存');
  await screen.findByRole('alert');
  expect('apiKey' in JSON.parse(String(writes()[0].init.body))).toBe(false);
});

test('older post-activation response cannot revert the visible account, malformed responses never imply success', async () => {
  await ready();
  const choose = () => {
    fireEvent.click(within(screen.getByText('B').closest('li')!).getByRole('button', { name: '切换' }));
  };
  mutate = () => json({});
  choose();
  await screen.findByText(/未能确认/);
  expect(screen.getByText('B').closest('li')).toBeTruthy();
  mutate = () => json({ ok: true, provider: 'codex', nodeId: local, activeAccountId: 'B', revision: 8,
    snapshot: snapshot('codex', local, 'B', 8) });
  choose();
  await screen.findByTestId('quota-top-error');
  expect(screen.getByText('B').closest('li')).toBeNull();
});

test('an installed Codex with no accounts exposes first login without expanding uninstalled CLIs', async () => {
  const empty = snapshot('codex');
  items = [
    { ...snapshot('agy'), installed: false, enabled: false },
    { ...snapshot('claude'), supportsAccountPool: false },
    {
      ...empty, enabled: false, status: 'unconfigured',
      accountPool: { ...empty.accountPool!, accounts: [], activeAccountId: null, activeIdentityKey: null, activeKind: null },
    },
  ];
  await ready();
  expect(screen.queryByTestId('quota-add-agy-desk-A')).toBeNull();
  expect(screen.queryByTestId('quota-add-claude-desk-A')).toBeNull();
  const grid = within(screen.getByTestId('quota-board-grid'));
  expect(grid.getByTestId('quota-add-codex-desk-A')).toBeTruthy();
  expect(grid.getByText('尚未添加账号')).toBeTruthy();
  expect(screen.getByTestId('quota-inactive-channels').hasAttribute('open')).toBe(false);
  expect(screen.getByTestId('quota-inactive-channels-list').childElementCount).toBe(1);
  click('添加');
  expect(screen.getByText('添加官方号')).toBeTruthy();
  menu('添加 API');
  expect(screen.getByRole('dialog').textContent).toContain('codex');
  click('取消');
  expect(writes()).toHaveLength(0);
});

test('account activation refreshes only the changed provider instead of forcing a full 6-provider refresh', async () => {
  items = [snapshot('codex', local, 'A', 7), snapshot('agy', local, 'A', 4), snapshot('claude', local, 'A', 2)];
  await ready();
  expect(calls.map((c) => c.url)).toEqual(['/api/quota?scope=local&fast=1']);

  const codexCard = screen.getByTestId('quota-provider-section-codex-desk-A');
  const row = within(codexCard).getByText('B').closest('li')!;
  mutate = () => {
    const updated = snapshot('codex', local, 'B', 8);
    items = [updated, items[1], items[2]];
    return json({ ok: true, provider: 'codex', nodeId: local, revision: 8, activeAccountId: 'B', snapshot: updated });
  };
  fireEvent.click(within(row).getByRole('button', { name: '切换' }));
  await waitFor(() => {
    const getUrls = calls.filter((c) => !c.init.method).map((c) => c.url);
    expect(getUrls).toEqual([
      '/api/quota?scope=local&fast=1',
      '/api/quota?scope=local&refresh=1&provider=codex',
    ]);
  });
  expect(within(codexCard).getByText('B').closest('li')).toBeNull();
});

test('in-flight background SWR response with older revision never downgrades a newly activated provider while updating sibling providers', async () => {
  let resolveLive!: (res: Response) => void;
  let getCount = 0;
  items = [snapshot('codex', local, 'A', 7), snapshot('agy', local, 'A', 4)];
  const staleSnap = {
    nodeId: local,
    items: items.map((item) => ({ ...item, stale: true })),
    queriedAt: now,
    lowestRemainingPercent: null,
    cached: true,
    stale: true,
  };
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.method) {
      return Promise.resolve(mutate(JSON.parse(String(init.body || '{}')), url, init.method));
    }
    getCount += 1;
    if (getCount === 1) return Promise.resolve(json(staleSnap));
    if (getCount === 2) return new Promise<Response>((resolve) => { resolveLive = resolve; });
    return Promise.resolve(read());
  });

  render(<QuotaBoardPanel />);
  await screen.findByTestId('quota-board-grid');
  await waitFor(() => expect(getCount).toBe(2));

  // User activates codex B (rev 8) while the silent SWR fetch (started at rev 7) is still in flight.
  const codexCard = screen.getByTestId('quota-provider-section-codex-desk-A');
  mutate = () => {
    const updated = snapshot('codex', local, 'B', 8);
    items = [updated, items[1]];
    return json({ ok: true, provider: 'codex', nodeId: local, revision: 8, activeAccountId: 'B', snapshot: updated });
  };
  fireEvent.click(within(within(codexCard).getByText('B').closest('li')!).getByRole('button', { name: '切换' }));
  await waitFor(() => expect(within(codexCard).getByText('B').closest('li')).toBeNull());

  // Now the older silent SWR full fetch resolves with codex rev 7 (stale!) and agy fresh 81%.
  await act(async () => {
    resolveLive(json({
      nodeId: local,
      queriedAt: now,
      lowestRemainingPercent: 81,
      cached: false,
      stale: false,
      items: [
        snapshot('codex', local, 'A', 7),
        {
          ...snapshot('agy', local, 'A', 4),
          status: 'ok',
          lowestRemainingPercent: 81,
          groups: [{ name: 'Gemini', windows: [{ id: 'g5', label: '5h 额度', remainingPercent: 81, usedPercent: 19, resetAt: null }] }],
        },
      ],
    }));
  });

  // Sibling agy updated to 81%, AND codex stayed on newly activated B (rev 8) with zero error!
  await screen.findByText('81%');
  expect(within(codexCard).getByText('B').closest('li')).toBeNull();
  expect(screen.queryByTestId('quota-top-error')).toBeNull();
});

test('official login opened during SWR stale refresh recovers to ready state without false busy-session message when unavailable flips false', async () => {
  const popup = { opener: window as unknown as Window | null, closed: false, location: { replace: vi.fn() }, close: vi.fn(() => { popup.closed = true; }) };
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  let resolveLive!: (res: Response) => void;
  let getCount = 0;
  const staleItem = { ...snapshot('codex', local, 'A', 7), stale: true };
  const freshItem = { ...snapshot('codex', local, 'A', 7), stale: false };
  const pendingFlow = makeLoginFlow({ provider: 'codex', nodeId: local, mode: 'browser' });

  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(pendingFlow, 201);
    if (method === 'DELETE') return json({ ok: true, flowId: pendingFlow.flowId, nodeId: local, provider: 'codex', state: 'cancelled' });
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  pollLogin = () => json(pendingFlow);
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.method) {
      return Promise.resolve(mutate(JSON.parse(String(init.body || '{}')), url, init.method));
    }
    if (pollLogin && url.includes('/api/quota/login/')) {
      return Promise.resolve(pollLogin(url, init));
    }
    getCount += 1;
    if (getCount === 1) {
      return Promise.resolve(json({
        nodeId: local, items: [staleItem], queriedAt: now, lowestRemainingPercent: null, cached: true, stale: true,
      }));
    }
    if (getCount === 2) {
      return new Promise<Response>((resolve) => { resolveLive = resolve; });
    }
    return Promise.resolve(read());
  });

  try {
    render(<QuotaBoardPanel />);
    await screen.findByTestId('quota-board-grid');
    await waitFor(() => expect(getCount).toBe(2));

    // Open official login while card is still stale (unavailable=true, blocked=false).
    click('添加');
    menu('添加官方号');
    const dialog = screen.getByRole('dialog', { name: /添加.*官方号/ });
    expect(dialog.textContent).not.toContain('有会话正在运行');
    expect(openSpy).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);

    // SWR silent refresh finishes -> unavailable flips true -> false while blocked stays false.
    await act(async () => {
      resolveLive(json({
        nodeId: local, items: [freshItem], queriedAt: now, lowestRemainingPercent: null, cached: false, stale: false,
      }));
    });

    // Must recover into ready state with primary start button and NEVER claim sessions are busy.
    await screen.findByTestId('quota-login-ready');
    expect(dialog.textContent).not.toContain('有会话正在运行');
    fireEvent.click(screen.getByTestId('quota-login-start-btn'));

    expect(openSpy).toHaveBeenCalledWith('/friday-authorizing.html', '_blank');
    expect(popup.opener).toBeNull();
    await screen.findByTestId('quota-login-pending');
    expect(popup.location.replace).toHaveBeenCalledWith(pendingFlow.authUrl);
    click('取消');
  } finally {
    openSpy.mockRestore();
  }
});

test('completed official login commits fresh snapshot directly so adding a second official account immediately never enters guard', async () => {
  const popup = { opener: window as unknown as Window | null, closed: false, location: { replace: vi.fn() }, close: vi.fn(() => { popup.closed = true; }) };
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  items = [snapshot('codex', local, 'A', 7)];
  const freshCompletedSnap = { ...snapshot('codex', local, 'B', 8), stale: false };
  const firstCompletedFlow = makeLoginFlow({
    flowId: 'flow-codex-first',
    provider: 'codex',
    nodeId: local,
    mode: 'browser',
    state: 'completed',
    account: freshCompletedSnap.accountPool!.accounts[1],
    revision: 8,
    snapshot: freshCompletedSnap,
  });
  const secondPendingFlow = makeLoginFlow({
    flowId: 'flow-codex-second',
    provider: 'codex',
    nodeId: local,
    mode: 'browser',
    state: 'pending',
    authUrl: 'https://auth.openai.com/oauth/authorize?state=second',
  });

  let startAttempts = 0;
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) {
      startAttempts += 1;
      if (startAttempts === 1) return json(firstCompletedFlow, 201);
      return json(secondPendingFlow, 201);
    }
    if (method === 'DELETE') {
      return json({ ok: true, flowId: secondPendingFlow.flowId, nodeId: local, provider: 'codex', state: 'cancelled' });
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };
  pollLogin = () => json(secondPendingFlow);

  try {
    await ready();
    const initialGetCount = calls.filter((c) => !c.init.method).length;
    expect(initialGetCount).toBe(1);

    // 1st official login completes immediately with a fresh server snapshot.
    click('添加');
    menu('添加官方号');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findByRole('status')).textContent).toContain('已添加并切换至「B」');

    // No redundant GET /api/quota?refresh=1&provider=codex was fired after fresh completion snapshot.
    expect(calls.filter((c) => !c.init.method)).toHaveLength(1);

    // Immediately add a 2nd official account -> must bypass guard and enter pending directly with revision 8.
    click('添加');
    menu('添加官方号');
    await screen.findByTestId('quota-login-pending');
    expect(screen.getByRole('dialog').textContent).not.toContain('有会话正在运行');
    const secondStart = writes().filter((c) => c.url === '/api/quota/login/start')[1]!;
    expect(JSON.parse(String(secondStart.init.body))).toEqual({ provider: 'codex', expectedRevision: 8, mode: 'auto' });
    click('取消');
  } finally {
    openSpy.mockRestore();
  }
});

test('standby compact bars support Codex/Claude/API per-account refresh while AGY official standby disables ↻ with tooltip', async () => {
  const codexSnap = snapshot('codex', local, 'A', 7);
  // Make standby DeepSeek have no cachedQuota yet so we test initial auto-query / empty hint cleanly.
  codexSnap.accountPool!.accounts[2].cachedQuota = null;

  const agySnap = snapshot('agy', local, 'A', 5);
  Object.assign(agySnap.accountPool!, { isolatedOfficialLogin: false, supportsStandbyOfficialRefresh: false });
  agySnap.accountPool!.accounts[1].cachedQuota = {
    status: 'ok',
    groups: [
      {
        name: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon',
        windows: [{ id: 'g5', label: '5h 额度', remainingPercent: 93, usedPercent: 7, resetAt: null, windowSeconds: 18000 }],
      },
      {
        name: 'Claude Models',
        windows: [{ id: 'cw', label: '周额度', remainingPercent: 48, usedPercent: 52, resetAt: null, windowSeconds: 604800 }],
      },
    ],
    balances: [],
    lowestRemainingPercent: 48,
    capturedAt: now,
  };
  // Add an AGY official standby with null cachedQuota AND verify AGY API standby (DeepSeek) CAN refresh!
  agySnap.accountPool!.accounts.push({
    ...agySnap.accountPool!.accounts[1],
    id: 'C-no-cache',
    label: 'C-no-cache',
    identityKey: 'C-no-cache',
    cachedQuota: null,
  });

  const updatedCodex = snapshot('codex', local, 'A', 7);
  updatedCodex.accountPool!.accounts[1].cachedQuota = {
    status: 'ok',
    groups: [{ name: 'Codex', windows: [{ id: 'w', label: '周额度', remainingPercent: 84, usedPercent: 16, resetAt: null, windowSeconds: 604800 }] }],
    balances: [],
    lowestRemainingPercent: 84,
    capturedAt: now,
  };
  let resolveAutoDeepSeek!: (res: Response) => void;
  mutate = (_body, url, method) => {
    if (method === 'POST' && url === '/api/quota/accounts/DeepSeek/refresh' && _body.provider === 'codex') {
      return new Promise<Response>((resolve) => { resolveAutoDeepSeek = resolve; });
    }
    if (method === 'POST' && url === '/api/quota/accounts/B/refresh') {
      return json({
        ok: true,
        nodeId: local,
        provider: 'codex',
        accountId: 'B',
        revision: 7,
        account: updatedCodex.accountPool!.accounts[1],
        snapshot: updatedCodex,
      });
    }
    if (method === 'POST' && url === '/api/quota/accounts/DeepSeek/refresh') {
      return json({ error: { code: 'QUOTA_STANDBY_REFRESH_UNSUPPORTED', message: 'AGY 官方备用号需切到该号后才能查最新额度' } }, 400);
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };

  items = [codexSnap, agySnap];
  await ready();

  // 1) AGY official standby (supportsStandbyOfficialRefresh=false) renders compact bars, disables ↻ with tooltip, and NEVER auto-refreshes C-no-cache.
  const agySection = screen.getByTestId('quota-provider-section-agy-desk-A');
  const agyStandbyB = within(agySection).getByTestId('quota-standby-item-B');
  expect(within(agyStandbyB).queryByText('Gemini Models')).toBeNull();
  expect(within(agyStandbyB).getByText('Gemini 5h')).toBeTruthy();
  expect(within(agyStandbyB).getByText('93%')).toBeTruthy();
  expect(within(agyStandbyB).getByText('Claude 周')).toBeTruthy();
  expect(within(agyStandbyB).getByText('48%')).toBeTruthy();
  const agyRefreshB = within(agySection).getByTestId('quota-standby-refresh-B') as HTMLButtonElement;
  expect(agyRefreshB.disabled).toBe(true);
  expect(agyRefreshB.title).toBe('切到这个号后才能查最新额度');
  expect(within(agySection).getByText('切到这个号后才能查额度')).toBeTruthy();
  expect(writes().some((c) => c.url.includes('C-no-cache'))).toBe(false);

  // 2) Codex API standby DeepSeek with null cachedQuota auto-queries once and displays loading hint until settled.
  const codexSection = screen.getByTestId('quota-provider-section-codex-desk-A');
  expect(within(codexSection).getByText('正在查询额度…')).toBeTruthy();
  await act(async () => {
    resolveAutoDeepSeek(json({
      ok: true,
      nodeId: local,
      provider: 'codex',
      accountId: 'DeepSeek',
      revision: 7,
      account: codexSnap.accountPool!.accounts[2],
      snapshot: codexSnap,
    }));
  });
  expect(within(codexSection).getByText('额度待刷新')).toBeTruthy();

  // 3) Clicking Codex standby B ↻ calls POST /api/quota/accounts/B/refresh and commits fresh standby bars without redundant GET.
  const codexRefreshB = within(codexSection).getByTestId('quota-standby-refresh-B') as HTMLButtonElement;
  expect(codexRefreshB.disabled).toBe(false);
  fireEvent.click(codexRefreshB);

  await within(codexSection).findByText('84%');
  const bRefreshWrite = writes().find((c) => c.url === '/api/quota/accounts/B/refresh')!;
  expect(bRefreshWrite).toBeTruthy();
  expect(new Headers(bRefreshWrite.init.headers).get('X-Friday-Target-Node')).toBe(local);
  expect(JSON.parse(String(bRefreshWrite.init.body))).toEqual({ provider: 'codex', expectedRevision: 7 });
  // Zero redundant GET /api/quota calls after standby refresh.
  expect(calls.filter((c) => !c.init.method)).toHaveLength(1);

  // 4) AGY API standby (DeepSeek) IS enabled and surfaces QUOTA_STANDBY_REFRESH_UNSUPPORTED cleanly when rejected.
  const agyApiRefresh = within(agySection).getByTestId('quota-standby-refresh-DeepSeek') as HTMLButtonElement;
  expect(agyApiRefresh.disabled).toBe(false);
  fireEvent.click(agyApiRefresh);
  expect((await within(agySection).findByRole('status')).textContent).toContain('AGY 官方备用号需切到该号后才能查最新额度');
});

test('auto-reopen shows dismissible notice without pending banner when staleCount is 0, and polls silently every 4s while busy sessions finish', async () => {
  items = [snapshot('codex', local, 'A', 7)];
  await ready();

  // 1) Switch to B with autoReopen reopened=2 and staleCount=0 -> no pending banner, crisp dismissible notice.
  const cleanSnap = snapshot('codex', local, 'B', 8);
  mutate = () => {
    items = [cleanSnap];
    return json({
      ok: true,
      provider: 'codex',
      nodeId: local,
      revision: 8,
      alreadyActive: false,
      previousAccountId: 'A',
      previousAccountLabel: 'A',
      activeAccountId: 'B',
      account: cleanSnap.accountPool!.accounts[1],
      snapshot: cleanSnap,
      sessions: cleanSnap.accountPool!.sessions,
      autoReopen: {
        ok: true,
        nodeId: local,
        provider: 'codex',
        activeAccountId: 'B',
        revision: 8,
        summary: { reopened: 2, skippedBusy: 0, skippedDraft: 0, skippedOther: 0, incompatible: 0, failed: 0 },
        results: [],
        sessions: cleanSnap.accountPool!.sessions,
        canRollback: false,
        rollbackAccountId: null,
        rollbackAccountLabel: null,
      },
    });
  };
  fireEvent.click(within(screen.getByText('B').closest('li')!).getByRole('button', { name: '切换' }));
  expect(screen.queryByTestId('quota-pending-codex-desk-A')).toBeNull();
  expect((await screen.findByRole('status')).textContent).toBe('已切至 B，已自动重开 2 位空闲员工');

  // 2) Switch back to A while 2 sessions are busy (idleReopenableCount=0, staleCount=2) -> gentle bar without 立即重开 button + 4s silent poll clears bar once staleCount=0.
  vi.useFakeTimers();
  try {
    const busySnap = snapshot('codex', local, 'A', 9);
    Object.assign(busySnap.accountPool!.sessions, {
      pendingSwitchBanner: true,
      liveTotal: 2,
      staleCount: 2,
      idleReopenableCount: 0,
      busyCount: 2,
      draftCount: 0,
      nonResumableCount: 0,
    });
    const settledSnap = snapshot('codex', local, 'A', 9);
    mutate = () => {
      items = [busySnap];
      return json({
        ok: true,
        provider: 'codex',
        nodeId: local,
        revision: 9,
        alreadyActive: false,
        previousAccountId: 'B',
        previousAccountLabel: 'B',
        activeAccountId: 'A',
        account: busySnap.accountPool!.accounts[0],
        snapshot: busySnap,
        sessions: busySnap.accountPool!.sessions,
        autoReopen: null,
      });
    };
    await act(async () => {
      fireEvent.click(within(screen.getByText('A').closest('li')!).getByRole('button', { name: '切换' }));
      await Promise.resolve();
    });
    const pendingBar = screen.getByTestId('quota-pending-codex-desk-A');
    expect(pendingBar.textContent).toContain('已切到 A · 2 位忙中（空闲后自动重开）');
    expect(within(pendingBar).queryByRole('button', { name: '立即重开' })).toBeNull();

    // After 4s, silent poll fetches lightweight cached status (NO refresh=1) so busy sessions never spam upstream APIs.
    items = [settledSnap];
    const getCountBefore = calls.filter((c) => !c.init.method).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(calls.filter((c) => !c.init.method).length).toBeGreaterThan(getCountBefore);
    expect(calls.at(-1)?.url).toBe('/api/quota?scope=local&provider=codex');
    expect(screen.queryByTestId('quota-pending-codex-desk-A')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('manual active ↻ supersedes an in-flight silent provider poll with refresh=1 and aborts the silent request', async () => {
  const busySnap = snapshot('codex', local, 'A', 7);
  Object.assign(busySnap.accountPool!.sessions, {
    pendingSwitchBanner: true,
    liveTotal: 1,
    staleCount: 1,
    idleReopenableCount: 0,
    busyCount: 1,
    draftCount: 0,
    nonResumableCount: 0,
  });
  items = [busySnap];
  let silentSignal: AbortSignal | undefined;
  let resolveManual!: (res: Response) => void;
  let getCount = 0;

  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    getCount += 1;
    if (getCount === 1) return Promise.resolve(read());
    if (getCount === 2) {
      silentSignal = init.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }
    return new Promise<Response>((resolve) => { resolveManual = resolve; });
  });

  vi.useFakeTimers();
  try {
    render(<QuotaBoardPanel />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('quota-pending-codex-desk-A')).toBeTruthy();

    // Trigger 4s silent poll (remains in-flight, no refresh=1).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(calls.at(-1)?.url).toBe('/api/quota?scope=local&provider=codex');
    expect(silentSignal?.aborted).toBe(false);

    // User clicks manual active ↻ -> aborts in-flight silent poll and fires explicit refresh=1.
    const activeRefreshBtn = screen.getByTestId('quota-active-refresh-codex-desk-A') as HTMLButtonElement;
    fireEvent.click(activeRefreshBtn);
    expect(silentSignal?.aborted).toBe(true);
    expect(calls.at(-1)?.url).toBe('/api/quota?scope=local&refresh=1&provider=codex');
    expect(activeRefreshBtn.disabled).toBe(true);

    await act(async () => {
      resolveManual(read());
      await Promise.resolve();
    });
    expect(activeRefreshBtn.disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test('switching machine aborts in-flight standby refresh and resets standby button state when returning (A → B → A)', async () => {
  selected = remote;
  items = [snapshot('codex', remote, 'A', 7)];
  let standbySignal: AbortSignal | undefined;
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/accounts/B/refresh')) {
      standbySignal = calls.at(-1)?.init.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }
    return json({ error: { code: 'QUOTA_INVALID_REQUEST' } }, 400);
  };

  const select = await ready();
  const standbyBtnBefore = screen.getByTestId('quota-standby-refresh-B') as HTMLButtonElement;
  expect(standbyBtnBefore.disabled).toBe(false);
  fireEvent.click(standbyBtnBefore);
  expect(standbyBtnBefore.disabled).toBe(true);
  expect(standbySignal?.aborted).toBe(false);

  // Switch remote -> local -> remote while standby refresh never resolves.
  items = [snapshot('codex', local, 'A', 7)];
  select(local);
  expect(standbySignal?.aborted).toBe(true);
  await screen.findByTestId('quota-provider-section-codex-desk-A');

  items = [snapshot('codex', remote, 'A', 7)];
  select(remote);
  await screen.findByTestId('quota-provider-section-codex-desk-a');
  const standbyBtnAfter = screen.getByTestId('quota-standby-refresh-B') as HTMLButtonElement;
  expect(standbyBtnAfter.disabled).toBe(false);
});

test('autoReopenActive keeps 4s silent polling alive through 2-tick idle debounce and stops cleanly once watcher completes', async () => {
  const debounceSnap = snapshot('codex', local, 'A', 10);
  Object.assign(debounceSnap.accountPool!.sessions, {
    pendingSwitchBanner: true,
    autoReopenActive: true,
    liveTotal: 1,
    staleCount: 1,
    idleReopenableCount: 1,
    busyCount: 0,
    draftCount: 0,
    nonResumableCount: 0,
  });
  const settledSnap = snapshot('codex', local, 'A', 10);
  Object.assign(settledSnap.accountPool!.sessions, {
    pendingSwitchBanner: false,
    autoReopenActive: false,
    liveTotal: 1,
    staleCount: 0,
    idleReopenableCount: 0,
    busyCount: 0,
    draftCount: 0,
    nonResumableCount: 0,
  });

  items = [debounceSnap];
  vi.useFakeTimers();
  try {
    render(<QuotaBoardPanel />);
    await act(async () => {
      await Promise.resolve();
    });

    const pendingBar = screen.getByTestId('quota-pending-codex-desk-A');
    expect(pendingBar.textContent).toContain('已切到 A · 1 位空闲（即将自动重开）');

    // Tick 1 (4s): still in 2-tick debounce -> silent poll fires (no refresh=1) and banner stays alive.
    const countAfterMount = calls.filter((c) => !c.init.method).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(calls.filter((c) => !c.init.method).length).toBe(countAfterMount + 1);
    expect(calls.at(-1)?.url).toBe('/api/quota?scope=local&provider=codex');
    expect(screen.getByTestId('quota-pending-codex-desk-A').textContent).toContain('已切到 A · 1 位空闲（即将自动重开）');

    // Tick 2 (8s): backend finishes auto-reopen -> banner disappears and polling stops.
    items = [settledSnap];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    const countAfterSettled = calls.filter((c) => !c.init.method).length;
    expect(countAfterSettled).toBe(countAfterMount + 2);
    expect(calls.at(-1)?.url).toBe('/api/quota?scope=local&provider=codex');
    expect(screen.queryByTestId('quota-pending-codex-desk-A')).toBeNull();

    // No further polling after watcher completes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(calls.filter((c) => !c.init.method).length).toBe(countAfterSettled);
  } finally {
    vi.useRealTimers();
  }
});

test('pending banner omits auto-reopen hint and does not poll when idle session has autoReopenActive=false', async () => {
  const stoppedSnap = snapshot('codex', local, 'A', 11);
  Object.assign(stoppedSnap.accountPool!.sessions, {
    pendingSwitchBanner: true,
    autoReopenActive: false,
    liveTotal: 1,
    staleCount: 1,
    idleReopenableCount: 1,
    busyCount: 0,
    draftCount: 0,
    nonResumableCount: 0,
  });
  items = [stoppedSnap];
  vi.useFakeTimers();
  try {
    render(<QuotaBoardPanel />);
    await act(async () => {
      await Promise.resolve();
    });

    const pendingBar = screen.getByTestId('quota-pending-codex-desk-A');
    expect(pendingBar.textContent).toContain('已切到 A · 1 位空闲');
    expect(pendingBar.textContent).not.toContain('即将自动重开');

    const countAfterMount = calls.filter((c) => !c.init.method).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(calls.filter((c) => !c.init.method).length).toBe(countAfterMount);
  } finally {
    vi.useRealTimers();
  }
});

test('v3.5.20 Track 3: QuotaBoardPanel aligns max-w-[1240px] without node switcher and QuotaProviderCard 官方 badge uses dark-safe contrast', async () => {
  items = [snapshot('codex', local, 'A', 1)];
  await ready();
  const main = screen.getByTestId('quota-board-panel').querySelector('main');
  expect(main?.className).toContain('max-w-[1240px]');
  expect(screen.queryByTestId('quota-board-node-switcher')).toBeNull();
  const codexCard = screen.getByTestId(`quota-provider-section-codex-${local}`);
  const officialBadges = within(codexCard).getAllByText('官方');
  expect(officialBadges.length).toBeGreaterThan(0);
  expect(officialBadges[0]?.className).toContain('dark:text-[var(--gba-blue)]');
  expect(officialBadges[0]?.className).toContain('color-mix(in_srgb,var(--gba-blue)_15%,transparent)');
});

// ─────────────────────────────────────────────────────────────────────────────
// v3.5.21 All-Platform Official Account Pool & Capability Matrix Tests
// ─────────────────────────────────────────────────────────────────────────────

function withCaps(
  snap: ProviderQuotaSnapshot,
  caps: Pick<QuotaAccountPoolCapabilities, 'isolatedOfficialLogin' | 'supportsStandbyOfficialRefresh' | 'selectionRevision'>,
): ProviderQuotaSnapshot {
  Object.assign(snap.accountPool as QuotaAccountPoolCapabilities, caps);
  return snap;
}

test.each(['codex', 'agy', 'claude'] as const)('v3.5.21 %s expired current and standby share unified 登录态已过期 + 重新登录 CTA and always use mode=auto', async (provider) => {
  const snap = withCaps(snapshot(provider), {
    isolatedOfficialLogin: provider !== 'agy',
    supportsStandbyOfficialRefresh: provider !== 'agy',
  });
  const pool = snap.accountPool!;
  snap.status = 'auth_expired';
  snap.errorMessage = 'revoked old error';
  Object.assign(pool.accounts[1].cachedQuota!, { status: 'auth_expired', errorMessage: 'prior expiry' });
  items = [snap];

  const popup = { opener: null, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
  const browser = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  const flow = makeLoginFlow({
    provider,
    nodeId: local,
    mode: provider === 'codex' ? 'browser' : 'paste_code',
    ...(provider === 'claude' ? { authUrl: 'https://claude.com/cai/oauth/authorize?client_id=c1&state=s1' } : {}),
  });
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(flow, 201);
    if (method === 'DELETE') return json({ ...flow, state: 'cancelled' });
    return json({}, 400);
  };
  pollLogin = () => json(flow);

  try {
    await ready();
    expect(screen.getAllByText('登录态已过期')).toHaveLength(2);
    expect(screen.queryByText('prior expiry')).toBeNull();
    expect(screen.queryByText('revoked old error')).toBeNull();
    expect(screen.getAllByRole('button', { name: '重新登录' })).toHaveLength(2);

    for (const id of ['B', 'A']) {
      fireEvent.click(within(screen.getByTestId(`quota-expired-${id}`)).getByRole('button', { name: '重新登录' }));
      await screen.findByTestId('quota-login-pending');
      expect(within(screen.getByRole('dialog')).getByText(id)).toBeTruthy();
      expect(browser).toHaveBeenCalledWith('/friday-authorizing.html', '_blank');
      expect(popup.location.replace).toHaveBeenCalledWith(flow.authUrl);
      // Even in paste_code mode after popup opens (not blocked), lightweight reopen link stays available in case user closes the popup tab!
      const reopenLink = screen.getByTestId('quota-login-open-link') as HTMLAnchorElement;
      expect(reopenLink.href).toBe(flow.authUrl);
      expect(reopenLink.textContent).toContain('重新打开登录页');
      if (provider !== 'codex') {
        const field = screen.getByPlaceholderText('粘贴授权码或回调地址') as HTMLInputElement;
        expect(field.type).toBe('password');
        expect((screen.getByTestId('quota-login-paste-submit') as HTMLButtonElement).disabled).toBe(true);
        fireEvent.change(field, { target: { value: 'test-code' } });
        expect((screen.getByTestId('quota-login-paste-submit') as HTMLButtonElement).disabled).toBe(false);
      }
      click('取消');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }

    const startCalls = writes().filter((c) => c.init.method === 'POST' && c.url.endsWith('/api/quota/login/start'));
    expect(startCalls).toHaveLength(2);
    // Always uses mode: 'auto' (never hard-locked by demo env vars).
    expect(startCalls.every((c) => JSON.parse(String(c.init.body)).mode === 'auto')).toBe(true);
    expect(writes().some((c) => c.url.includes('/activate'))).toBe(false);
  } finally {
    browser.mockRestore();
  }
});

test('v3.5.21 paste_code keeps lightweight 重新打开登录页 after popup closes, promotes to primary on popup block, and locks double submit', async () => {
  items = [withCaps(snapshot('claude'), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true })];
  const popup = { opener: null, closed: false, location: { replace: vi.fn() }, close: vi.fn(() => { popup.closed = true; }) };
  const browser = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  const flow = makeLoginFlow({
    provider: 'claude',
    nodeId: local,
    mode: 'paste_code',
    authUrl: 'https://claude.com/cai/oauth/authorize?client_id=c1&state=paste1',
  });
  mutate = (_body, _url, method) => json(method === 'DELETE' ? { ...flow, state: 'cancelled' } : flow);
  pollLogin = () => json(flow);

  try {
    await ready();
    click('添加');
    menu('添加官方号');
    await screen.findByTestId('quota-login-pending');
    // Simulate user closing the opened browser tab -> lightweight reopen link is still right there!
    popup.closed = true;
    const reopen = screen.getByTestId('quota-login-open-link') as HTMLAnchorElement;
    expect(reopen.href).toBe(flow.authUrl);
    expect(reopen.textContent).toContain('重新打开登录页');
    expect(reopen.className).not.toContain('friday-gba-btn-primary');

    fill('授权码或回调地址', 'code#state');
    click('提交');
    await waitFor(() => expect(writes().filter((c) => c.init.method === 'POST')).toHaveLength(2));
    expect(screen.getByText('提交中…')).toBeTruthy();
    expect((screen.getByTestId('quota-login-paste-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(input('授权码或回调地址').value).toBe('');
    click('取消');

    // Popup blocked -> link promotes to primary CTA `打开官方登录页`.
    browser.mockReturnValue(null);
    click('添加');
    menu('添加官方号');
    await screen.findByTestId('quota-login-pending');
    const blockedLink = screen.getByTestId('quota-login-open-link') as HTMLAnchorElement;
    expect(blockedLink.textContent).toContain('打开官方登录页');
    expect(blockedLink.className).toContain('friday-gba-btn-primary');
    click('取消');
  } finally {
    browser.mockRestore();
  }
});

test('v3.5.21 AGY capability matrix: macOS/Windows (false/false) blocks busy official login & disables standby refresh; Linux keyring (true/true) allows both', async () => {
  const popup = { opener: null, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
  const browser = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  const flow = makeLoginFlow({ provider: 'agy', nodeId: local, mode: 'paste_code' });

  // 1) macOS/Windows degraded AGY: isolatedOfficialLogin=false, supportsStandbyOfficialRefresh=false
  const macAgy = withCaps(snapshot('agy'), { isolatedOfficialLogin: false, supportsStandbyOfficialRefresh: false });
  macAgy.accountPool!.sessions.liveTotal = 1;
  macAgy.accountPool!.sessions.busyCount = 1;
  macAgy.accountPool!.accounts[1].cachedQuota = null;
  items = [macAgy];
  mutate = (_body, _url, method) => json(method === 'DELETE' ? { ...flow, state: 'cancelled' } : flow);
  pollLogin = () => json(flow);

  try {
    await ready();
    // Official standby refresh disabled & never auto-queried.
    expect((screen.getByTestId('quota-standby-refresh-B') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('切到这个号后才能查额度')).toBeTruthy();
    expect(writes()).toHaveLength(0);

    // Adding official account with busy session is blocked in guard without calling loginStart.
    click('添加');
    menu('添加官方号');
    expect(screen.getByRole('dialog').textContent).toContain('有会话正在运行');
    expect(browser).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);
    click('关闭引导');
    cleanup();
    resetQuotaStoreForTests();
    calls.length = 0;

    // 2) Linux private-keyring AGY: isolatedOfficialLogin=true, supportsStandbyOfficialRefresh=true
    const linuxAgy = withCaps(snapshot('agy'), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true });
    linuxAgy.accountPool!.sessions.liveTotal = 1;
    linuxAgy.accountPool!.sessions.busyCount = 1;
    linuxAgy.accountPool!.accounts[1].cachedQuota = null;
    items = [linuxAgy];
    let standbyRefreshes = 0;
    mutate = (_body, url, method) => {
      if (method === 'POST' && url.endsWith('/accounts/B/refresh')) {
        standbyRefreshes += 1;
        const after = withCaps(snapshot('agy'), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true });
        after.accountPool!.sessions.liveTotal = 1;
        after.accountPool!.sessions.busyCount = 1;
        items = [after];
        return json({ ok: true, nodeId: local, provider: 'agy', accountId: 'B', revision: 7, account: after.accountPool!.accounts[1], snapshot: after });
      }
      if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(flow, 201);
      if (method === 'DELETE') return json({ ...flow, state: 'cancelled' });
      return json({}, 400);
    };

    await ready();
    // Auto-queries newly added AGY standby once and keeps refresh button enabled!
    await waitFor(() => expect(standbyRefreshes).toBe(1));
    expect(screen.queryByText('切到这个号后才能查额度')).toBeNull();
    expect((screen.getByTestId('quota-standby-refresh-B') as HTMLButtonElement).disabled).toBe(false);

    // Adding AGY official account succeeds immediately even while busy session is running!
    click('添加');
    menu('添加官方号');
    await screen.findByTestId('quota-login-pending');
    expect(browser).toHaveBeenCalledWith('/friday-authorizing.html', '_blank');
    click('取消');
  } finally {
    browser.mockRestore();
  }
});

test('v3.5.21 switch with 0 running sessions saves immediately with 切回 rollback; switch with running sessions renders per-session impact modal', async () => {
  // 1) 0 running sessions -> direct switch + 切回 A
  items = [withCaps(snapshot('codex'), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true })];
  mutate = () => {
    items = [withCaps(snapshot('codex', local, 'B', 8), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true })];
    return json({ ok: true, revision: 8, activeAccountId: 'B', snapshot: items[0], nodeId: local, provider: 'codex' });
  };
  await ready();
  fireEvent.click(within(screen.getByTestId('quota-standby-item-B')).getByRole('button', { name: '切换' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await screen.findByText('切回 A');
  expect(writes()).toHaveLength(1);

  cleanup();
  resetQuotaStoreForTests();
  calls.length = 0;

  // 2) Running sessions -> opens per-session impact confirmation modal
  const busySnap = withCaps(snapshot('codex'), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true });
  Object.assign(busySnap.accountPool!.sessions, {
    liveTotal: 3,
    busyCount: 1,
    draftCount: 1,
    sessions: [
      { ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null, launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7, needsReopen: false, busy: true, hasDraft: false, canReopenNow: false, blockedReason: null },
      { ptyKey: 'p-draft', agentId: 'a2', agentName: '工程 2 号', taskId: null, sessionId: 's2', cwd: null, launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7, needsReopen: false, busy: false, hasDraft: true, canReopenNow: false, blockedReason: null },
      { ptyKey: 'p-idle', agentId: 'a3', agentName: '工程 3 号', taskId: null, sessionId: 's3', cwd: null, launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7, needsReopen: false, busy: false, hasDraft: false, canReopenNow: true, blockedReason: null },
    ],
  });
  items = [busySnap];
  await ready();
  fireEvent.click(within(screen.getByTestId('quota-standby-item-B')).getByRole('button', { name: '切换' }));
  const dialog = screen.getByRole('dialog', { name: '切换账号' });
  const list = within(dialog).getByTestId('quota-activate-session-list');
  expect(list.textContent).toContain('工程 1 号');
  expect(list.textContent).toContain('工作中，空闲后重开');
  expect(list.textContent).toContain('工程 2 号');
  expect(list.textContent).toContain('有草稿，延后重开');
  expect(list.textContent).toContain('工程 3 号');
  expect(list.textContent).toContain('可续接时自动重开');
  expect(writes()).toHaveLength(0);
  click('取消');
});

test('v3.5.21 removing active account explains login retention and cancel does not write', async () => {
  items = [withCaps(snapshot('codex'), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true })];
  await ready();
  click('A 更多操作');
  menu('移除账号');
  expect(screen.getByText('当前登录仍然有效，历史会话会保留。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '确认移除' })).toBeTruthy();
  click('取消');
  expect(writes()).toHaveLength(0);
});

test.each([
  { label: 'no active + 0 sessions (with standby)', active: false, busyCount: 0, draftCount: 0, liveTotal: 0, expectActivate: true },
  { label: 'no active + idle resumable session (non-blocking)', active: false, busyCount: 0, draftCount: 0, liveTotal: 1, expectActivate: true },
  { label: 'no active + busy session (blocking)', active: false, busyCount: 1, draftCount: 0, liveTotal: 1, expectActivate: false },
  { label: 'active account exists', active: true, busyCount: 0, draftCount: 0, liveTotal: 0, expectActivate: false },
])('v3.5.21 API add auto-activates only when no active account and 0 blocking sessions ($label)', async ({
  active, busyCount, draftCount, liveTotal, expectActivate,
}) => {
  const snap = withCaps(snapshot('codex'), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true });
  const pool = snap.accountPool!;
  if (!active) {
    Object.assign(pool, { activeAccountId: null, activeIdentityKey: null, activeKind: null });
    pool.accounts.forEach((a) => { a.isActive = false; });
  }
  Object.assign(pool.sessions, { liveTotal, busyCount, draftCount });
  items = [snap];

  await ready();
  click('添加');
  menu('添加 API');
  fill('名称', 'api-account');
  fill('接口地址', 'https://unit.invalid/v1');
  fill('密钥', 'test-secret-value');
  click('保存');
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(JSON.parse(String(writes()[0].init.body)).activate).toBe(expectActivate);
});

test('v3.5.21 isolated device_code flow remains fully supported without hidden env flags', async () => {
  selected = remote;
  items = [withCaps(snapshot('codex', remote), { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true })];
  const popup = { opener: window as unknown as Window | null, closed: false, location: { replace: vi.fn() }, close: vi.fn(() => { popup.closed = true; }) };
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  const deviceFlow = makeLoginFlow({
    provider: 'codex',
    nodeId: remote,
    mode: 'device_code',
    userCode: 'PROD-2026',
    authUrl: 'https://auth.openai.com/codex/device',
  });
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/login/start')) return json(deviceFlow, 201);
    if (method === 'DELETE') return json({ ...deviceFlow, state: 'cancelled' });
    return json({}, 400);
  };
  pollLogin = () => json(deviceFlow);

  try {
    await ready();
    click('添加');
    menu('添加官方号');
    expect((await screen.findByTestId('quota-login-device-code')).textContent).toBe('PROD-2026');
    expect(screen.getByTestId('quota-login-open-link').textContent).toContain('打开验证页');
    click('取消');
  } finally {
    openSpy.mockRestore();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// v3.6.0 Wave 1 Contract A: Directory Isolation, Auto-Switch, Percent Mode & Skipped Sessions
// ─────────────────────────────────────────────────────────────────────────────

test('v3.6.0 Wave 1 hides internal storage badges while preserving managed_dir standby real refresh, managed_dir removal notice, and single node switcher redline', async () => {
  const codexSnap = snapshot('codex', local, 'A', 7);
  Object.assign(codexSnap, { isolationMode: 'directory', autoSwitchOnLimit: false });
  Object.assign(codexSnap.accountPool!.accounts[0], { storageKind: 'system_default' });
  Object.assign(codexSnap.accountPool!.accounts[1], { storageKind: 'managed_dir' });

  const agySnap = withCaps(snapshot('agy', local, 'A', 7), {
    isolatedOfficialLogin: false,
    supportsStandbyOfficialRefresh: false,
  });
  Object.assign(agySnap, { isolationMode: 'native_slot', autoSwitchOnLimit: false });
  Object.assign(agySnap.accountPool!.accounts[0], { storageKind: 'native_slot' });
  Object.assign(agySnap.accountPool!.accounts[1], { storageKind: 'native_slot' });

  items = [codexSnap, agySnap];
  let refreshedManaged = false;
  mutate = (_body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/accounts/B/refresh')) {
      refreshedManaged = true;
      const updated = snapshot('codex', local, 'A', 7);
      Object.assign(updated, { isolationMode: 'directory', autoSwitchOnLimit: false });
      Object.assign(updated.accountPool!.accounts[0], { storageKind: 'system_default' });
      Object.assign(updated.accountPool!.accounts[1], {
        storageKind: 'managed_dir',
        cachedQuota: {
          status: 'ok',
          capturedAt: now,
          lowestRemainingPercent: 84,
          balances: [],
          groups: [{ name: '周', windows: [{ label: '本周', id: 'week', remainingPercent: 84, usedPercent: 16, resetAt: null }] }],
        },
      });
      return json({
        ok: true,
        nodeId: local,
        provider: 'codex',
        accountId: 'B',
        revision: 7,
        account: updated.accountPool!.accounts[1],
        snapshot: updated,
      });
    }
    return json({}, 400);
  };

  await ready();
  expect(screen.queryByTestId('quota-board-node-switcher')).toBeNull();
  expect(screen.queryByTestId(`quota-isolation-badge-codex-${local}`)).toBeNull();
  expect(screen.queryByTestId(`quota-isolation-badge-agy-${local}`)).toBeNull();

  const codexCard = screen.getByTestId(`quota-provider-section-codex-${local}`);
  expect(within(codexCard).queryByTestId('quota-storage-kind-A')).toBeNull();
  expect(within(codexCard).queryByTestId('quota-storage-kind-B')).toBeNull();
  expect(within(codexCard).getByTestId('quota-standby-time-B').textContent).toContain('实时');

  const codexStandbyBtn = within(codexCard).getByTestId('quota-standby-refresh-B') as HTMLButtonElement;
  expect(codexStandbyBtn.disabled).toBe(false);
  fireEvent.click(codexStandbyBtn);
  await waitFor(() => expect(refreshedManaged).toBe(true));
  expect(within(codexCard).getByTestId('quota-standby-B-window-pct-week').textContent).toBe('84%');

  // AGY native_slot standby official refresh remains disabled when supportsStandbyOfficialRefresh is false.
  const agyCard = screen.getByTestId(`quota-provider-section-agy-${local}`);
  expect((within(agyCard).getByTestId('quota-standby-refresh-B') as HTMLButtonElement).disabled).toBe(true);

  // Removing a managed_dir account explains isolated directory cleanup.
  fireEvent.click(within(codexCard).getByRole('button', { name: 'B 更多操作' }));
  menu('移除账号');
  expect(screen.getByText('移除后将清理该账号的独立配置目录与凭据，历史会话会保留。')).toBeTruthy();
  click('取消');
});

test('v3.6.0 Wave 1 autoSwitchOnLimit toggle calls PATCH /api/quota/settings locally and via remote proxy with X-Friday-Target-Node', async () => {
  const localSnap = snapshot('codex', local, 'A', 7);
  Object.assign(localSnap.accountPool!, { isolationMode: 'directory', autoSwitchOnLimit: false });
  items = [localSnap];

  mutate = (body, url, method) => {
    if (method === 'PATCH' && url.endsWith('/api/quota/settings')) {
      return json({
        ok: true,
        nodeId: selected,
        provider: body.provider,
        autoSwitchOnLimit: body.autoSwitchOnLimit,
        revision: selected === local ? 8 : 4,
      });
    }
    return json({}, 400);
  };

  const switchMachine = await ready();
  const localToggle = screen.getByTestId(`quota-auto-switch-codex-${local}`);
  expect(localToggle.getAttribute('aria-checked')).toBe('false');

  fireEvent.click(localToggle);
  await waitFor(() => expect(localToggle.getAttribute('aria-checked')).toBe('true'));
  const localPatch = writes().find((c) => c.init.method === 'PATCH');
  expect(localPatch?.url).toBe('/api/quota/settings');
  expect((localPatch?.init.headers as Record<string, string> | undefined)?.['X-Friday-Target-Node']).toBe(local);
  expect(JSON.parse(String(localPatch?.init.body))).toEqual({ provider: 'codex', autoSwitchOnLimit: true });

  // Switch to remote machine and verify proxy route + error rollback.
  const remoteSnap = snapshot('claude', remote, 'A', 3);
  Object.assign(remoteSnap, { isolationMode: 'directory', autoSwitchOnLimit: true });
  items = [remoteSnap];
  calls.length = 0;
  switchMachine(remote);
  const remoteToggle = await screen.findByTestId(`quota-auto-switch-claude-${remote}`);
  expect(remoteToggle.getAttribute('aria-checked')).toBe('true');

  fireEvent.click(remoteToggle);
  await waitFor(() => expect(remoteToggle.getAttribute('aria-checked')).toBe('false'));
  const remotePatch = writes().find((c) => c.init.method === 'PATCH');
  expect(remotePatch?.url).toBe(`/api/nodes/${remote}/proxy/api/quota/settings`);
  expect((remotePatch?.init.headers as Record<string, string> | undefined)?.['X-Friday-Target-Node']).toBe(remote);
  expect(JSON.parse(String(remotePatch?.init.body))).toEqual({ provider: 'claude', autoSwitchOnLimit: false });

  // Failed PATCH preserves prior state and displays sanitized error notice.
  mutate = () => json({ ok: false, error: { code: 'NODE_UNREACHABLE', message: 'offline' } }, 502);
  fireEvent.click(remoteToggle);
  await screen.findByText('目标机器已离线');
  expect(remoteToggle.getAttribute('aria-checked')).toBe('false');
});

test('v3.6.0 Wave 1 switches between 剩余 % and 已用 % across active and standby metrics while preserving remaining-based severity tone and persisting preference', async () => {
  const snap = snapshot('codex', local, 'A', 7);
  snap.status = 'ok';
  snap.groups = [
    {
      name: 'Codex Pro',
      windows: [{ id: 'codex-5h', label: '5h 额度', remainingPercent: 8, usedPercent: 92, resetAt: null }],
    },
  ];
  items = [snap];

  await ready();
  expect(screen.getByTestId('quota-window-pct-codex-5h').textContent).toBe('8%');
  expect(screen.getByTestId('quota-window-bar-codex-5h').getAttribute('data-tone')).toBe('critical');
  expect(screen.getByTestId('quota-standby-B-window-pct-week').textContent).toBe('29%');

  fireEvent.click(screen.getByTestId('quota-percent-mode-used'));
  expect(screen.getByTestId('quota-percent-mode-used').getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByTestId('quota-window-pct-codex-5h').textContent).toBe('92%');
  expect((screen.getByTestId('quota-window-bar-codex-5h') as HTMLElement).style.width).toBe('92%');
  // Tone remains critical because remaining headroom is still 8%.
  expect(screen.getByTestId('quota-window-bar-codex-5h').getAttribute('data-tone')).toBe('critical');
  expect(screen.getByTestId('quota-standby-B-window-pct-week').textContent).toBe('71%');
  expect(localStorage.getItem(QUOTA_PERCENT_DISPLAY_MODE_KEY)).toBe('used');

  // Remount preserves `used` preference cleanly.
  cleanup();
  await ready();
  expect(screen.getByTestId('quota-window-pct-codex-5h').textContent).toBe('92%');
  expect(screen.queryByTestId('quota-board-node-switcher')).toBeNull();
});

test('v3.6.0 Wave 1 renders skippedSessions (busy + shared_session), transitions busy session to idle one-click reopen on poll, and never offers reopen for shared_session', async () => {
  const beforeSwitch = snapshot('codex', local, 'A', 7);
  Object.assign(beforeSwitch, { isolationMode: 'directory' });
  Object.assign(beforeSwitch.accountPool!.sessions, {
    liveTotal: 2,
    busyCount: 1,
    sessions: [
      {
        ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: false, busy: true, hasDraft: false, canReopenNow: false, blockedReason: null,
      },
      {
        ptyKey: 'p-shared', agentId: 'a2', agentName: '工程 2 号', taskId: null, sessionId: 's2', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: false, busy: false, hasDraft: false, canReopenNow: false, blockedReason: 'shared_session',
      },
    ],
  });

  const afterSwitchBusy = snapshot('codex', local, 'B', 8);
  Object.assign(afterSwitchBusy, { isolationMode: 'directory' });
  Object.assign(afterSwitchBusy.accountPool!.sessions, {
    liveTotal: 2,
    staleCount: 2,
    busyCount: 1,
    idleReopenableCount: 0,
    nonResumableCount: 1,
    pendingSwitchBanner: true,
    skippedSessions: [
      { ptyKey: 'p-busy', sessionId: 's1', agentId: 'a1', reason: 'busy', canReopenWhenIdle: true },
      { ptyKey: 'p-shared', sessionId: 's2', agentId: 'a2', reason: 'shared_session', canReopenWhenIdle: false },
    ],
    sessions: [
      {
        ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: true, hasDraft: false, canReopenNow: false, blockedReason: 'busy',
      },
      {
        ptyKey: 'p-shared', agentId: 'a2', agentName: '工程 2 号', taskId: null, sessionId: 's2', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: false, hasDraft: false, canReopenNow: false, blockedReason: 'shared_session',
      },
    ],
  });

  const afterIdle = snapshot('codex', local, 'B', 8);
  Object.assign(afterIdle, { isolationMode: 'directory' });
  Object.assign(afterIdle.accountPool!.sessions, {
    liveTotal: 2,
    staleCount: 2,
    busyCount: 0,
    idleReopenableCount: 1,
    nonResumableCount: 1,
    pendingSwitchBanner: true,
    skippedSessions: [
      { ptyKey: 'p-shared', sessionId: 's2', agentId: 'a2', reason: 'shared_session', canReopenWhenIdle: false },
    ],
    sessions: [
      {
        ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: false, hasDraft: false, canReopenNow: true, blockedReason: null,
      },
      {
        ptyKey: 'p-shared', agentId: 'a2', agentName: '工程 2 号', taskId: null, sessionId: 's2', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: false, hasDraft: false, canReopenNow: false, blockedReason: 'shared_session',
      },
    ],
  });

  const afterReopen = snapshot('codex', local, 'B', 8);
  Object.assign(afterReopen, { isolationMode: 'directory' });
  Object.assign(afterReopen.accountPool!.sessions, {
    liveTotal: 2,
    staleCount: 1,
    busyCount: 0,
    idleReopenableCount: 0,
    nonResumableCount: 1,
    pendingSwitchBanner: true,
    skippedSessions: [
      { ptyKey: 'p-shared', sessionId: 's2', agentId: 'a2', reason: 'shared_session', canReopenWhenIdle: false },
    ],
    sessions: [
      {
        ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'B', launchedIdentityKey: 'B', launchedRevision: 8,
        needsReopen: false, busy: false, hasDraft: false, canReopenNow: false, blockedReason: null,
      },
      {
        ptyKey: 'p-shared', agentId: 'a2', agentName: '工程 2 号', taskId: null, sessionId: 's2', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: false, hasDraft: false, canReopenNow: false, blockedReason: 'shared_session',
      },
    ],
  });

  items = [beforeSwitch];
  let reopenBodies: Array<Record<string, unknown>> = [];
  mutate = (body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/accounts/B/activate')) {
      items = [afterSwitchBusy];
      return json({
        ok: true,
        nodeId: local,
        provider: 'codex',
        revision: 8,
        alreadyActive: false,
        previousAccountId: 'A',
        previousAccountLabel: 'A',
        activeAccountId: 'B',
        account: afterSwitchBusy.accountPool!.accounts[1],
        snapshot: afterSwitchBusy,
        sessions: afterSwitchBusy.accountPool!.sessions,
        skippedSessions: [
          { ptyKey: 'p-busy', sessionId: 's1', agentId: 'a1', reason: 'busy', canReopenWhenIdle: true },
          { ptyKey: 'p-shared', sessionId: 's2', agentId: 'a2', reason: 'shared_session', canReopenWhenIdle: false },
        ],
      });
    }
    if (method === 'POST' && url.endsWith('/api/quota/sessions/reopen')) {
      reopenBodies.push(body);
      items = [afterReopen];
      return json({
        ok: true,
        nodeId: local,
        provider: 'codex',
        activeAccountId: 'B',
        revision: 8,
        summary: { reopened: 1, skippedBusy: 0, skippedDraft: 0, skippedOther: 1, incompatible: 0, failed: 0 },
        results: [
          { ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', sessionId: 's1', outcome: 'reopened', bindingPreserved: true, canRollback: false, message: 'ok' },
        ],
        sessions: afterReopen.accountPool!.sessions,
        skippedSessions: [
          { ptyKey: 'p-shared', sessionId: 's2', agentId: 'a2', reason: 'shared_session', canReopenWhenIdle: false },
        ],
        canRollback: false,
        rollbackAccountId: null,
        rollbackAccountLabel: null,
      });
    }
    return json({}, 400);
  };

  await ready();
  fireEvent.click(within(screen.getByTestId('quota-standby-item-B')).getByRole('button', { name: '切换' }));
  const modal = screen.getByRole('dialog', { name: '切换账号' });
  expect(within(modal).getByTestId('quota-activate-session-list').textContent).toContain('共享会话，跳过重开');
  click('确认切换');

  // After switch, both skipped rows appear; shared_session has no reopen button.
  const skippedList = await screen.findByTestId(`quota-skipped-sessions-codex-${local}`);
  expect(within(skippedList).getByTestId('quota-skipped-item-p-busy').textContent).toContain('忙中，转闲后提醒切号');
  expect(within(skippedList).getByTestId('quota-skipped-item-p-shared').textContent).toContain('共享会话，已跳过防并发写坏');
  expect(screen.queryByTestId('quota-skipped-reopen-p-shared')).toBeNull();

  // Session p-busy finishes and becomes idle -> refresh updates it to one-click `切到新账号`!
  items = [afterIdle];
  fireEvent.click(screen.getByTestId(`quota-active-refresh-codex-${local}`));
  const readyRow = await screen.findByTestId('quota-skipped-ready-p-busy');
  expect(readyRow.textContent).toContain('已转闲，可切到新账号');
  fireEvent.click(screen.getByTestId('quota-skipped-reopen-p-busy'));

  await waitFor(() => expect(reopenBodies).toHaveLength(1));
  expect(reopenBodies[0]).toEqual({ provider: 'codex', expectedRevision: 8, ptyKeys: ['p-busy'] });
  await waitFor(() => expect(screen.queryByTestId('quota-skipped-ready-p-busy')).toBeNull());
  expect(screen.getByTestId('quota-skipped-item-p-shared').textContent).toContain('共享会话，已跳过防并发写坏');
});

test('v3.6.0 Wave 1 R2: commitProviderAutoSwitch aborts in-flight provider refresh so stale GET never reverts toggle', async () => {
  const initialSnap = snapshot('codex', local, 'A', 7);
  Object.assign(initialSnap.accountPool!, { isolationMode: 'directory', autoSwitchOnLimit: false });
  items = [initialSnap];

  await ready();
  const toggle = screen.getByTestId(`quota-auto-switch-codex-${local}`);
  expect(toggle.getAttribute('aria-checked')).toBe('false');

  // Start an in-flight provider refresh that will resolve late with stale autoSwitchOnLimit=false & same revision=7.
  let resolveStaleRefresh!: (res: Response) => void;
  let refreshAborted = false;
  const baseFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/api/quota') && url.includes('provider=codex')) {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          refreshAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
        resolveStaleRefresh = resolve;
      });
    }
    return baseFetch(input, init);
  }));

  mutate = (body, url, method) => {
    if (method === 'PATCH' && url.endsWith('/api/quota/settings')) {
      // Simulate PATCH returning without embedded snapshot and same revision=7.
      return json({
        ok: true,
        nodeId: local,
        provider: body.provider,
        autoSwitchOnLimit: body.autoSwitchOnLimit,
        revision: 7,
      });
    }
    return json({}, 400);
  };

  const silentPollPromise = fetchProviderQuota('codex', { silent: true });
  await waitFor(() => expect(typeof resolveStaleRefresh).toBe('function'));

  // Toggle auto-switch while the silent provider refresh is still in flight -> must abort it and stay true.
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  expect(refreshAborted).toBe(true);

  // Even if the stale promise settled with old false state & same revision, toggle remains true.
  resolveStaleRefresh(json({ nodeId: local, scope: 'local', queriedAt: now, stale: false, lowestRemainingPercent: 72, items: [initialSnap] }));
  await silentPollPromise;
  await act(async () => {
    await Promise.resolve();
  });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
});

test('v3.6.0 Wave 1 R2: toggling autoSwitchOnLimit (same activeAccountId, revision bump) preserves rememberedSkipped until busy session turns idle', async () => {
  const beforeSwitch = snapshot('codex', local, 'A', 7);
  Object.assign(beforeSwitch.accountPool!, { isolationMode: 'directory', autoSwitchOnLimit: false });
  Object.assign(beforeSwitch.accountPool!.sessions, {
    liveTotal: 1,
    busyCount: 1,
    sessions: [
      {
        ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: false, busy: true, hasDraft: false, canReopenNow: false, blockedReason: null,
      },
    ],
  });

  const afterSwitchBusy = snapshot('codex', local, 'B', 8);
  Object.assign(afterSwitchBusy.accountPool!, { isolationMode: 'directory', autoSwitchOnLimit: false });
  Object.assign(afterSwitchBusy.accountPool!.sessions, {
    liveTotal: 1,
    staleCount: 1,
    busyCount: 1,
    idleReopenableCount: 0,
    pendingSwitchBanner: true,
    skippedSessions: [
      { ptyKey: 'p-busy', sessionId: 's1', agentId: 'a1', reason: 'busy', canReopenWhenIdle: true },
    ],
    sessions: [
      {
        ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: true, hasDraft: false, canReopenNow: false, blockedReason: 'busy',
      },
    ],
  });

  const afterIdleRev9 = snapshot('codex', local, 'B', 9);
  Object.assign(afterIdleRev9.accountPool!, { isolationMode: 'directory', autoSwitchOnLimit: true });
  Object.assign(afterIdleRev9.accountPool!.sessions, {
    liveTotal: 1,
    staleCount: 1,
    busyCount: 0,
    idleReopenableCount: 1,
    pendingSwitchBanner: true,
    // Backend drops p-busy from skippedSessions once it turns idle; card relies on rememberedSkipped.
    skippedSessions: [],
    sessions: [
      {
        ptyKey: 'p-busy', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: false, hasDraft: false, canReopenNow: true, blockedReason: null,
      },
    ],
  });

  items = [beforeSwitch];
  mutate = (body, url, method) => {
    if (method === 'POST' && url.endsWith('/api/quota/accounts/B/activate')) {
      items = [afterSwitchBusy];
      return json({
        ok: true,
        nodeId: local,
        provider: 'codex',
        revision: 8,
        alreadyActive: false,
        previousAccountId: 'A',
        previousAccountLabel: 'A',
        activeAccountId: 'B',
        account: afterSwitchBusy.accountPool!.accounts[1],
        snapshot: afterSwitchBusy,
        sessions: afterSwitchBusy.accountPool!.sessions,
        skippedSessions: [
          { ptyKey: 'p-busy', sessionId: 's1', agentId: 'a1', reason: 'busy', canReopenWhenIdle: true },
        ],
      });
    }
    if (method === 'PATCH' && url.endsWith('/api/quota/settings')) {
      return json({
        ok: true,
        nodeId: local,
        provider: 'codex',
        autoSwitchOnLimit: body.autoSwitchOnLimit,
        revision: 9,
      });
    }
    return json({}, 400);
  };

  await ready();
  fireEvent.click(within(screen.getByTestId('quota-standby-item-B')).getByRole('button', { name: '切换' }));
  click('确认切换');
  await screen.findByTestId('quota-skipped-item-p-busy');

  // Toggle auto-switch -> bumps revision 8 -> 9 while activeAccountId stays 'B'.
  const toggle = screen.getByTestId(`quota-auto-switch-codex-${local}`);
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));

  // Busy session turns idle at revision 9 -> rememberedSkipped is preserved and prompts one-click switch!
  items = [afterIdleRev9];
  fireEvent.click(screen.getByTestId(`quota-active-refresh-codex-${local}`));
  const readyRow = await screen.findByTestId('quota-skipped-ready-p-busy');
  expect(readyRow.textContent).toContain('已转闲，可切到新账号');
});

test('v3.6.0 Wave 1 R2: idle skipped session with blockedReason / !canReopenNow is never misclassified as busy and stops silent polling', async () => {
  const lockedIdleSnap = snapshot('codex', local, 'B', 8);
  Object.assign(lockedIdleSnap.accountPool!, { isolationMode: 'directory' });
  Object.assign(lockedIdleSnap.accountPool!.sessions, {
    liveTotal: 1,
    staleCount: 1,
    busyCount: 0,
    draftCount: 0,
    idleReopenableCount: 0,
    nonResumableCount: 1,
    pendingSwitchBanner: true,
    autoReopenActive: false,
    skippedSessions: [
      { ptyKey: 'p-locked', sessionId: 's1', agentId: 'a1', reason: 'busy', canReopenWhenIdle: true },
    ],
    sessions: [
      {
        ptyKey: 'p-locked', agentId: 'a1', agentName: '工程 1 号', taskId: null, sessionId: 's1', cwd: null,
        launchedAccountId: 'A', launchedIdentityKey: 'A', launchedRevision: 7,
        needsReopen: true, busy: false, hasDraft: false, canReopenNow: false, blockedReason: 'external_locked',
      },
    ],
  });
  items = [lockedIdleSnap];
  vi.useFakeTimers();
  try {
    render(<QuotaBoardPanel />);
    await act(async () => {
      await Promise.resolve();
    });

    // Must NOT render as busy or idle_ready.
    expect(screen.queryByTestId('quota-skipped-item-p-locked')).toBeNull();
    expect(screen.queryByTestId('quota-skipped-ready-p-locked')).toBeNull();

    // Must NOT spin silent polling timers.
    const countAfterMount = calls.filter((c) => !c.init.method).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(calls.filter((c) => !c.init.method).length).toBe(countAfterMount);
  } finally {
    vi.useRealTimers();
  }
});

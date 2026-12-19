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
import { resetQuotaStoreForTests } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import { isSafeOfficialAuthUrl, OFFICIAL_LOGIN_POLL_INTERVAL_MS } from '@/modules/sidebar/utils/quotaOfficialLogin';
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
    fireEvent.click(await screen.findByTestId('quota-inactive-channels-toggle'));
    click('添加');
    expect(screen.queryByText('收录当前登录')).toBeNull();
    expect(screen.queryByText('暂无法收录')).toBeNull();
    menu('添加官方号');

    // Synchronously pre-opened popup in user gesture with opener cleared, and immediately called login/start.
    expect(openSpy).toHaveBeenCalledWith('', '_blank');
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
    click('取消登录');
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
    click('取消登录');
  } finally {
    openSpy.mockRestore();
  }
});

test.each([true, false])('currentUnmanaged (canCapture=%s) never renders capture controls or blocks official login or switch dialog', async (canCapture) => {
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const pool = items[0].accountPool!;
  pool.activeAccountId = null;
  pool.currentUnmanaged = { suggestedLabel: '本机当前号', kind: 'official', identityKey: 'live-1', canCapture };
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
    click('取消登录');

    // Switch dialog no longer mentions "先收录".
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
  menu('移除副本');
  expect(writes()).toHaveLength(1);
  mutate = () => json({ error: { code: 'QUOTA_REVISION_CONFLICT' } }, 409);
  click('移除副本');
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
    fireEvent.click(within(row).getByRole('button', { name: '切换' }));
    mutate = () => {
      items = [snapshot(provider, local, id, ++revision)];
      return json({ ok: true, provider, nodeId: local, revision, activeAccountId: id, snapshot: items[0] });
    };
    click('确认切换');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText(id).closest('li')).toBeNull();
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
    click('确认切换');
  };
  mutate = () => json({});
  choose();
  await screen.findByText(/未能确认/);
  click('取消');
  mutate = () => json({ ok: true, provider: 'codex', nodeId: local, activeAccountId: 'B', revision: 8,
    snapshot: snapshot('codex', local, 'B', 8) });
  choose();
  await screen.findByTestId('quota-top-error');
  expect(screen.getByText('B').closest('li')).toBeNull();
});

test('a missing node or non-pool engine cannot obtain an add form, installed inactive Codex can', async () => {
  items = [
    { ...snapshot('agy'), installed: false, enabled: false },
    { ...snapshot('claude'), supportsAccountPool: false },
    { ...snapshot('codex'), enabled: false, status: 'unconfigured' },
  ];
  await ready();
  expect(screen.queryByTestId('quota-add-agy-desk-A')).toBeNull();
  expect(screen.queryByTestId('quota-add-claude-desk-A')).toBeNull();
  fireEvent.click(screen.getByTestId('quota-inactive-channels-toggle'));
  click('添加');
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
  fireEvent.click(within(row).getByRole('button', { name: '切换' }));
  mutate = () => {
    const updated = snapshot('codex', local, 'B', 8);
    items = [updated, items[1], items[2]];
    return json({ ok: true, provider: 'codex', nodeId: local, revision: 8, activeAccountId: 'B', snapshot: updated });
  };
  click('确认切换');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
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
  fireEvent.click(within(within(codexCard).getByText('B').closest('li')!).getByRole('button', { name: '切换' }));
  mutate = () => {
    const updated = snapshot('codex', local, 'B', 8);
    items = [updated, items[1]];
    return json({ ok: true, provider: 'codex', nodeId: local, revision: 8, activeAccountId: 'B', snapshot: updated });
  };
  click('确认切换');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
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
    const dialog = screen.getByRole('dialog', { name: '添加官方号' });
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

    expect(openSpy).toHaveBeenCalledWith('', '_blank');
    expect(popup.opener).toBeNull();
    await screen.findByTestId('quota-login-pending');
    expect(popup.location.replace).toHaveBeenCalledWith(pendingFlow.authUrl);
    click('取消登录');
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
    click('取消登录');
  } finally {
    openSpy.mockRestore();
  }
});

test('standby compact bars support Codex/Claude/API per-account refresh while AGY official standby disables ↻ with tooltip', async () => {
  const codexSnap = snapshot('codex', local, 'A', 7);
  // Make standby DeepSeek have no cachedQuota yet so we test the empty hint too.
  codexSnap.accountPool!.accounts[2].cachedQuota = null;

  const agySnap = snapshot('agy', local, 'A', 5);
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

  items = [codexSnap, agySnap];
  await ready();

  // 1) AGY official standby B renders full compact bars without verbose group headings, and its ↻ button is disabled with exact tooltip.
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

  // 2) Codex standby with null cachedQuota displays "点击右侧刷新查询额度".
  const codexSection = screen.getByTestId('quota-provider-section-codex-desk-A');
  expect(within(codexSection).getByText('点击右侧刷新查询额度')).toBeTruthy();

  // 3) Clicking Codex standby B ↻ calls POST /api/quota/accounts/B/refresh and commits fresh standby bars without redundant GET.
  const updatedCodex = snapshot('codex', local, 'A', 7);
  updatedCodex.accountPool!.accounts[1].cachedQuota = {
    status: 'ok',
    groups: [{ name: 'Codex', windows: [{ id: 'w', label: '周额度', remainingPercent: 84, usedPercent: 16, resetAt: null, windowSeconds: 604800 }] }],
    balances: [],
    lowestRemainingPercent: 84,
    capturedAt: now,
  };
  mutate = (_body, url, method) => {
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

  const codexRefreshB = within(codexSection).getByTestId('quota-standby-refresh-B') as HTMLButtonElement;
  expect(codexRefreshB.disabled).toBe(false);
  fireEvent.click(codexRefreshB);

  await within(codexSection).findByText('84%');
  expect(writes()).toHaveLength(1);
  expect(writes()[0].url).toBe('/api/quota/accounts/B/refresh');
  expect(new Headers(writes()[0].init.headers).get('X-Friday-Target-Node')).toBe(local);
  expect(JSON.parse(String(writes()[0].init.body))).toEqual({ provider: 'codex', expectedRevision: 7 });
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
  click('确认切换');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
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
    fireEvent.click(within(screen.getByText('A').closest('li')!).getByRole('button', { name: '切换' }));
    await act(async () => {
      click('确认切换');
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

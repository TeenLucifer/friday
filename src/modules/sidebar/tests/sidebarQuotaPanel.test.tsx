import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import QuotaBoardPanel from '@/modules/sidebar/QuotaBoardPanel';
import SidebarActivityRail, { resolveActiveRailItem } from '@/modules/sidebar/SidebarActivityRail';
import { resetQuotaStoreForTests } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import {
  buildQuotaRowTooltip,
  formatBalanceMeta,
  formatCompactQuotaRowLabel,
  formatCompactResetCountdown,
  formatEndpointHost,
  formatRelativeUpdatedAt,
  formatResetClock,
  formatResetCountdown,
  getQuotaBarTone,
  getQuotaGridClassName,
  shouldDisplayQuotaCard,
  shouldShowGroupHeader,
  sortQuotaItems,
} from '@/modules/sidebar/utils/quotaFormat';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { ProviderQuotaSnapshot, QuotaResponse } from '@/shared/types';

const mockQuotaGet = vi.fn();
const mockSetActiveNodeId = vi.fn();
let mockActiveNodeId = 'local';
let mockNodes: Array<{
  id: string;
  displayName: string;
  isLocal: boolean;
  status: 'online' | 'offline';
  platform: string;
}> = [
  { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
  { id: 'win-1', displayName: 'Win 工作机', isLocal: false, status: 'online', platform: 'win32' },
  { id: 'linux-1', displayName: 'Linux 小新', isLocal: false, status: 'online', platform: 'linux' },
];

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...(actual.api as Record<string, unknown>),
      quota: {
        get: (...args: unknown[]) => mockQuotaGet(...args),
      },
    },
  };
});

vi.mock('@/modules/nodes/NodesContext', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: mockNodes,
    onlineNodes: mockNodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: mockActiveNodeId,
    activeNode: mockNodes.find((n) => n.id === mockActiveNodeId) ?? mockNodes[0],
    setActiveNodeId: (nextId: string) => {
      mockSetActiveNodeId(nextId);
      mockActiveNodeId = nextId;
    },
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === 'local') return false;
      const matched = mockNodes.find((n) => n.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    refreshNodes: vi.fn(),
  }),
  NodesProvider: ({ children }: { children: unknown }) => children,
}));

vi.mock('@/modules/nodes/NodeManagerModal', () => ({
  default: () => null,
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => null,
  };
});

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function buildSampleQuotaResponse(nowMs: number): QuotaResponse {
  const iso = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();
  return {
    queriedAt: iso(0),
    cached: false,
    lowestRemainingPercent: 15,
    items: [
      {
        provider: 'claude',
        displayName: 'Claude',
        nodeId: 'win-1',
        nodeName: 'Win 工作机',
        platform: 'win32',
        installed: true,
        status: 'unsupported',
        planLabel: 'OneAPI',
        endpoint: 'https://relay.example.com/v1?secret=should-hide',
        groups: [],
        balances: [],
        lowestRemainingPercent: null,
        fetchedAt: iso(0),
        errorMessage: '中转站未提供余额查询接口',
      },
      {
        provider: 'codex',
        displayName: 'Codex',
        nodeId: 'local',
        nodeName: 'MacBook',
        platform: 'darwin',
        installed: true,
        status: 'ok',
        planLabel: 'Pro',
        groups: [
          {
            name: 'Codex Pro',
            windows: [
              {
                id: 'codex-5h',
                label: '5h 额度',
                remainingPercent: 38,
                usedPercent: 62,
                resetAt: iso(46 * 60_000),
              },
              {
                id: 'codex-week',
                label: '周额度',
                remainingPercent: 95,
                usedPercent: 5,
                resetAt: iso((5 * 24 + 22) * 60 * 60_000),
              },
            ],
          },
        ],
        balances: [
          {
            currency: 'credits',
            amount: 37186.56,
            display: '37,186.56',
            note: 'Credits',
          },
        ],
        lowestRemainingPercent: 38,
        fetchedAt: iso(-60_000),
        stale: true,
      },
      {
        provider: 'agy',
        displayName: 'AGY',
        nodeId: 'local',
        nodeName: 'MacBook',
        platform: 'darwin',
        installed: true,
        status: 'ok',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 3 Pro',
            windows: [
              {
                id: 'agy-gemini-5h',
                label: '5h 额度',
                remainingPercent: 92,
                usedPercent: 8,
                resetAt: iso(135 * 60_000),
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus, GPT-5',
            windows: [
              {
                id: 'agy-claude-5h',
                label: '5h 额度',
                remainingPercent: 15,
                usedPercent: 85,
                resetAt: iso(30 * 1000),
              },
            ],
          },
        ],
        balances: [],
        lowestRemainingPercent: 15,
        fetchedAt: iso(0),
      },
      {
        provider: 'claude',
        displayName: 'Claude',
        nodeId: 'local',
        nodeName: 'MacBook',
        platform: 'darwin',
        installed: true,
        status: 'ok',
        planLabel: 'DeepSeek',
        groups: [],
        balances: [
          {
            currency: 'CNY',
            amount: 51.89,
            display: '¥51.89',
            note: 'deepseek-flash',
          },
        ],
        lowestRemainingPercent: null,
        fetchedAt: iso(0),
      },
    ],
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  mockQuotaGet.mockReset();
  mockSetActiveNodeId.mockReset();
  mockActiveNodeId = 'local';
  mockNodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    { id: 'win-1', displayName: 'Win 工作机', isLocal: false, status: 'online', platform: 'win32' },
    { id: 'linux-1', displayName: 'Linux 小新', isLocal: false, status: 'online', platform: 'linux' },
  ];
  resetQuotaStoreForTests();
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
  resetQuotaStoreForTests();
});

test('Quota formatting helpers handle thresholds, reset countdown/clock, deduplication, endpoint host, and sorting', () => {
  assert.equal(getQuotaBarTone(80), 'healthy');
  assert.equal(getQuotaBarTone(50), 'healthy');
  assert.equal(getQuotaBarTone(20), 'healthy');
  assert.equal(getQuotaBarTone(19.9), 'warning');
  assert.equal(getQuotaBarTone(10), 'warning');
  assert.equal(getQuotaBarTone(9.9), 'critical');
  assert.equal(getQuotaBarTone(0), 'critical');

  const now = new Date(2026, 11, 7, 12, 0, 0).getTime();
  assert.equal(formatResetCountdown(null, now), null);
  assert.equal(formatResetCountdown('invalid', now), null);
  assert.equal(formatResetCountdown(new Date(2026, 11, 7, 12, 0, 30).toISOString(), now), '即将重置');
  assert.equal(formatResetCountdown(new Date(2026, 11, 7, 11, 55, 0).toISOString(), now), '即将重置');
  assert.equal(formatResetCountdown(new Date(2026, 11, 7, 12, 46, 0).toISOString(), now), '46m 后重置');
  assert.equal(formatResetCountdown(new Date(2026, 11, 7, 14, 15, 0).toISOString(), now), '2h15m 后重置');
  assert.equal(formatResetCountdown(new Date(2026, 11, 13, 10, 0, 0).toISOString(), now), '5天22h 后重置');

  assert.equal(formatResetClock(new Date(2026, 11, 7, 14, 15, 0).toISOString(), now), '14:15');
  assert.equal(formatResetClock(new Date(2026, 11, 13, 10, 5, 0).toISOString(), now), '12/13 10:05');

  assert.equal(formatRelativeUpdatedAt(new Date(now - 25_000).toISOString(), now), '刚刚');
  assert.equal(formatRelativeUpdatedAt(new Date(now - 120_000).toISOString(), now), '2m 前');
  assert.equal(formatRelativeUpdatedAt(new Date(now - 3 * 3600_000).toISOString(), now), '3h 前');
  assert.equal(formatRelativeUpdatedAt(new Date(now - 2 * 86400_000).toISOString(), now), '2天前');

  // Deduplication rules for Codex Pro & Credits
  assert.equal(shouldShowGroupHeader('Codex Pro', { displayName: 'Codex', planLabel: 'Pro' }), false);
  assert.equal(shouldShowGroupHeader('Codex', { displayName: 'Codex', planLabel: 'Pro' }), false);
  assert.equal(shouldShowGroupHeader('Gemini Models', { displayName: 'AGY', planLabel: null }), true);

  assert.deepEqual(
    formatBalanceMeta({ currency: 'credits', amount: 37186.56, display: '37,186.56', note: 'Credits' }),
    { label: 'Credits', note: null },
  );
  assert.deepEqual(
    formatBalanceMeta({ currency: 'CNY', amount: 51.89, display: '¥51.89', note: 'deepseek-flash' }),
    { label: '余额', note: 'deepseek-flash' },
  );

  assert.equal(formatEndpointHost('https://api.deepseek.com/anthropic?token=xyz'), 'api.deepseek.com');
  assert.equal(formatEndpointHost(''), null);

  const unsorted: ProviderQuotaSnapshot[] = [
    {
      provider: 'claude',
      displayName: 'Claude',
      nodeId: 'win-1',
      nodeName: 'Win',
      installed: true,
      status: 'unsupported',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-07T12:00:00.000Z',
    },
    {
      provider: 'claude',
      displayName: 'Claude',
      nodeId: 'local',
      nodeName: 'Mac',
      installed: true,
      status: 'ok',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-07T12:00:00.000Z',
    },
    {
      provider: 'codex',
      displayName: 'Codex',
      nodeId: 'local',
      nodeName: 'Mac',
      installed: true,
      status: 'ok',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-07T12:00:00.000Z',
    },
    {
      provider: 'agy',
      displayName: 'AGY',
      nodeId: 'local',
      nodeName: 'Mac',
      installed: true,
      status: 'ok',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-07T12:00:00.000Z',
    },
  ];
  assert.deepEqual(
    sortQuotaItems(unsorted).map((item) => `${item.provider}:${item.nodeId}`),
    ['codex:local', 'agy:local', 'claude:local', 'claude:win-1'],
  );
});

test('QuotaBoardPanel renders wide-screen responsive grid, full AGY group info, deduplicated Codex/Credits, reset clocks, and manual refresh', async () => {
  const nowMs = Date.now();
  const initialPayload = buildSampleQuotaResponse(nowMs);
  const refreshedPayload: QuotaResponse = {
    ...initialPayload,
    lowestRemainingPercent: 75,
    items: initialPayload.items.map((item) =>
      item.provider === 'agy'
        ? {
            ...item,
            lowestRemainingPercent: 75,
            groups: [
              {
                name: 'Gemini Models',
                windows: [
                  {
                    id: 'agy-gemini-5h',
                    label: '5h 额度',
                    remainingPercent: 75,
                    usedPercent: 25,
                    resetAt: new Date(nowMs + 120 * 60_000).toISOString(),
                  },
                ],
              },
            ],
          }
        : item,
    ),
  };

  mockQuotaGet
    .mockResolvedValueOnce(makeJsonResponse(initialPayload))
    .mockResolvedValueOnce(makeJsonResponse(initialPayload))
    .mockResolvedValueOnce(makeJsonResponse({ ...initialPayload, items: [] }))
    .mockResolvedValueOnce(makeJsonResponse(initialPayload))
    .mockResolvedValueOnce(makeJsonResponse(refreshedPayload));

  const { rerender } = render(<QuotaBoardPanel />);

  await waitFor(() => {
    assert.ok(screen.getByTestId('quota-provider-section-agy-local'));
  });

  assert.deepEqual(mockQuotaGet.mock.calls[0]?.[0], { nodeId: 'local', scope: 'local', refresh: undefined, fast: true });
  assert.ok(screen.getByTestId('quota-machine').textContent?.includes('MacBook'));
  assert.ok(screen.getByRole('heading', { name: '额度' }).className.includes('text-[18px]'));
  assert.equal(screen.queryByTestId('quota-board-node-switcher'), null);
  const gridClassName = screen.getByTestId('quota-board-grid').className;
  assert.ok(gridClassName.includes('md:grid-cols-2'));
  assert.ok(gridClassName.includes('lg:grid-cols-3'));
  assert.equal(gridClassName.includes('md:grid-cols-3'), false);
  assert.equal(screen.getByTestId('quota-updated-at').textContent, '刚刚');
  assert.deepEqual(Array.from(screen.getByTestId('quota-board-grid').querySelectorAll('section[data-provider]'))
    .map((el) => el.getAttribute('data-provider')), ['codex', 'agy', 'claude']);
  assert.equal(screen.queryByTestId('quota-provider-section-claude-win-1'), null);

  // Verify AGY Plan B compact bars: verbose group headings & inline model lists are omitted and moved into row hover tooltips.
  const agySection = screen.getByTestId('quota-provider-section-agy-local');
  assert.equal(within(agySection).queryByText('Gemini Models'), null);
  assert.equal(within(agySection).queryByText('该分组包含模型：Gemini 4 Neon, Gemini 3 Pro'), null);
  assert.equal(within(agySection).queryByText('Claude and GPT models'), null);
  assert.equal(within(agySection).queryByText('该分组包含模型：Claude Opus, GPT-5'), null);
  assert.ok(within(agySection).getByText('Gemini 5h'));
  assert.ok(within(agySection).getByText('Claude 5h'));
  assert.ok((screen.getByTestId('quota-window-agy-gemini-5h').getAttribute('title') ?? '').includes('该分组包含模型：Gemini 4 Neon, Gemini 3 Pro'));
  assert.ok((screen.getByTestId('quota-window-agy-claude-5h').getAttribute('title') ?? '').includes('该分组包含模型：Claude Opus, GPT-5'));
  assert.equal(screen.getByTestId('quota-window-bar-agy-gemini-5h').getAttribute('data-tone'), 'healthy');
  assert.equal(screen.getByTestId('quota-window-bar-agy-claude-5h').getAttribute('data-tone'), 'warning');
  assert.ok(within(agySection).getByText('15%'));
  assert.ok((screen.getByTestId('quota-window-reset-agy-claude-5h').textContent ?? '').includes('即将重置'));

  // Verify Codex omits duplicate "Codex Pro" group title and duplicate "Credits Credits" note, while displaying compact countdown + full reset tooltip.
  const codexSection = screen.getByTestId('quota-provider-section-codex-local');
  assert.equal(within(codexSection).queryByText('Codex Pro'), null);
  assert.equal(within(codexSection).getAllByText('Credits').length, 1);
  assert.equal(screen.getByTestId('quota-window-bar-codex-5h').getAttribute('data-tone'), 'healthy');
  assert.equal(screen.getByTestId('quota-window-bar-codex-week').getAttribute('data-tone'), 'healthy');
  assert.ok(screen.getByTestId('quota-stale-badge-codex-local'));
  assert.ok(within(codexSection).getByText('37,186.56'));
  const codex5hResetEl = screen.getByTestId('quota-window-reset-codex-5h');
  const codex5hResetText = codex5hResetEl.textContent ?? '';
  assert.equal(codex5hResetText, '46m');
  assert.equal(codex5hResetText.includes('·'), false);
  assert.ok((codex5hResetEl.getAttribute('title') ?? '').includes('46m 后重置'));
  assert.ok((codex5hResetEl.getAttribute('title') ?? '').includes('·'));
  const codexWeekResetText = screen.getByTestId('quota-window-reset-codex-week').textContent ?? '';
  assert.equal(codexWeekResetText, '5d22h');

  // Verify Claude MAC balance display (redundant per-card MAC badge omitted when top switcher already scopes to single node).
  const claudeMac = screen.getByTestId('quota-provider-section-claude-local');
  assert.equal(Boolean(screen.queryByTestId('quota-platform-badge-claude-local')), false);
  assert.ok(within(claudeMac).getByText('余额'));
  assert.ok(within(claudeMac).getByText('deepseek-flash'));
  assert.ok(within(claudeMac).getByText('¥51.89'));

  mockActiveNodeId = 'win-1';
  rerender(<QuotaBoardPanel />);
  assert.equal(screen.queryByTestId('quota-provider-section-agy-local'), null);
  const claudeWin = await screen.findByTestId('quota-provider-section-claude-win-1');
  assert.ok(within(claudeWin).getByText('当前通道不支持额度查询'));
  assert.equal(within(claudeWin).getByText('relay.example.com').title, 'relay.example.com');
  assert.equal(claudeWin.textContent?.includes('should-hide'), false);
  assert.equal(mockQuotaGet.mock.calls[1][0].nodeId, 'win-1');
  mockActiveNodeId = 'linux-1';
  rerender(<QuotaBoardPanel />);
  assert.ok((await screen.findByTestId('quota-empty-state')).textContent?.includes('未检测到可用 Agent'));
  mockActiveNodeId = 'local';
  rerender(<QuotaBoardPanel />);
  await screen.findByTestId('quota-provider-section-codex-local');
  assert.equal(mockSetActiveNodeId.mock.calls.length, 0);
  await act(async () => {
    fireEvent.click(screen.getByTestId('quota-refresh-btn'));
  });
  await waitFor(() => {
    assert.ok(within(screen.getByTestId('quota-provider-section-agy-local')).getByText('75%'));
  });
  assert.deepEqual(mockQuotaGet.mock.calls.at(-1)?.[0], { nodeId: 'local', scope: 'local', refresh: true });
  assert.equal(screen.queryByTestId('quota-board-low-pill'), null);
});

test('QuotaBoardPanel renders real sanitized errorMessage with fallbacks and supports independent single-provider retry', async () => {
  const nowIso = new Date().toISOString();
  let resolveAgyRetry!: (res: Response) => void;
  let resolveClaudeRetry!: (res: Response) => void;

  mockQuotaGet
    .mockResolvedValueOnce(
      makeJsonResponse({
        nodeId: 'local',
        queriedAt: nowIso,
        cached: false,
        lowestRemainingPercent: null,
        items: [
          {
            provider: 'agy',
            displayName: 'AGY',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'auth_expired',
            groups: [],
            balances: [],
            lowestRemainingPercent: null,
            fetchedAt: nowIso,
            errorMessage: 'OAuth Token 已过期，请重新登录',
          },
          {
            provider: 'codex',
            displayName: 'Codex',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'unconfigured',
            groups: [],
            balances: [],
            lowestRemainingPercent: null,
            fetchedAt: nowIso,
          },
          {
            provider: 'claude',
            displayName: 'Claude',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'error',
            groups: [],
            balances: [],
            lowestRemainingPercent: null,
            fetchedAt: nowIso,
            errorMessage: '查询超时（20s），请检查代理或网络后重试',
          },
          {
            provider: 'gemini',
            displayName: 'Gemini',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'error',
            groups: [],
            balances: [],
            lowestRemainingPercent: null,
            fetchedAt: nowIso,
            errorMessage: '   ',
          },
          {
            provider: 'pi',
            displayName: 'Pi',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'auth_expired',
            groups: [],
            balances: [],
            lowestRemainingPercent: null,
            fetchedAt: nowIso,
          },
        ],
      }),
    )
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveAgyRetry = resolve; }))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveClaudeRetry = resolve; }));

  render(<QuotaBoardPanel />);

  await waitFor(() => {
    assert.ok(screen.getByTestId('quota-error-state-agy-local'));
  });

  // Real sanitized errorMessage is shown for both auth_expired and error; empty falls back to defaults.
  assert.ok(screen.getByText('OAuth Token 已过期，请重新登录'));
  assert.ok(screen.getByText('查询超时（20s），请检查代理或网络后重试'));
  assert.ok(within(screen.getByTestId('quota-error-state-gemini-local')).getByText('额度查询失败'));
  assert.ok(within(screen.getByTestId('quota-error-state-pi-local')).getByText('登录凭证已过期，请重新登录'));
  assert.equal(screen.queryByTestId('quota-inactive-channels'), null);
  const codexCard = within(screen.getByTestId('quota-board-grid')).getByTestId('quota-provider-section-codex-local');
  assert.ok(within(codexCard).getByText('尚未配置'));
  assert.ok(within(codexCard).getByTestId('quota-muted-state-codex-local'));

  // Clicking AGY retry only requests provider='agy' and does NOT block Claude retry.
  fireEvent.click(screen.getByTestId('quota-retry-btn-agy-local'));
  assert.deepEqual(mockQuotaGet.mock.calls[1]?.[0], {
    nodeId: 'local',
    scope: 'local',
    refresh: true,
    provider: 'agy',
  });
  assert.equal((screen.getByTestId('quota-retry-btn-agy-local') as HTMLButtonElement).disabled, true);
  assert.equal((screen.getByTestId('quota-retry-btn-claude-local') as HTMLButtonElement).disabled, false);

  // Trigger Claude retry concurrently while AGY retry is still pending.
  fireEvent.click(screen.getByTestId('quota-retry-btn-claude-local'));
  assert.deepEqual(mockQuotaGet.mock.calls[2]?.[0], {
    nodeId: 'local',
    scope: 'local',
    refresh: true,
    provider: 'claude',
  });
  assert.equal((screen.getByTestId('quota-retry-btn-claude-local') as HTMLButtonElement).disabled, true);

  await act(async () => {
    resolveAgyRetry(
      makeJsonResponse({
        nodeId: 'local',
        queriedAt: nowIso,
        cached: false,
        lowestRemainingPercent: 90,
        items: [
          {
            provider: 'agy',
            displayName: 'AGY',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'ok',
            groups: [
              {
                name: 'Gemini Models',
                windows: [
                  {
                    id: 'agy-5h',
                    label: '5h 额度',
                    remainingPercent: 90,
                    usedPercent: 10,
                    resetAt: null,
                  },
                ],
              },
            ],
            balances: [],
            lowestRemainingPercent: 90,
            fetchedAt: nowIso,
          },
        ],
      }),
    );
  });

  await waitFor(() => {
    assert.ok(screen.getByText('90%'));
  });
  // Claude card stays intact and still waiting for its own retry.
  assert.ok(screen.getByTestId('quota-error-state-claude-local'));
  assert.equal((screen.getByTestId('quota-retry-btn-claude-local') as HTMLButtonElement).disabled, true);

  await act(async () => {
    resolveClaudeRetry(
      makeJsonResponse({
        nodeId: 'local',
        queriedAt: nowIso,
        cached: false,
        lowestRemainingPercent: 55,
        items: [
          {
            provider: 'claude',
            displayName: 'Claude',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'ok',
            groups: [
              {
                name: 'Claude',
                windows: [
                  {
                    id: 'claude-5h',
                    label: '5h 额度',
                    remainingPercent: 55,
                    usedPercent: 45,
                    resetAt: null,
                  },
                ],
              },
            ],
            balances: [],
            lowestRemainingPercent: 55,
            fetchedAt: nowIso,
          },
        ],
      }),
    );
  });

  await waitFor(() => {
    assert.ok(screen.getByText('55%'));
  });
  // AGY remains merged alongside Claude.
  assert.ok(screen.getByText('90%'));
});

test('single-provider retry rejects stale A → B → A responses and survives a late silent auto-poll', async () => {
  const { fetchProviderQuota, fetchQuotaSnapshot } = await import('@/modules/sidebar/hooks/useQuotaSnapshot');
  const nowIso = new Date().toISOString();
  const initial = buildSampleQuotaResponse(Date.now());
  initial.items = initial.items.map((item) =>
    item.provider === 'codex' && item.nodeId === 'local'
      ? { ...item, status: 'error', errorMessage: '连接被重置（ECONNRESET）', groups: [], balances: [], lowestRemainingPercent: null }
      : item,
  );

  // 1) Stale single-provider retry across node switch A -> B -> A must be aborted and ignored.
  const resolvers: Array<(res: Response) => void> = [];
  mockQuotaGet
    .mockResolvedValueOnce(makeJsonResponse({ ...initial, nodeId: 'local' }))
    .mockImplementation(() => new Promise<Response>((resolve) => resolvers.push(resolve)));

  const { rerender } = render(<QuotaBoardPanel />);
  await screen.findByTestId('quota-error-state-codex-local');
  fireEvent.click(screen.getByTestId('quota-retry-btn-codex-local'));
  const retrySignal = mockQuotaGet.mock.calls[1]?.[1]?.signal as AbortSignal;
  assert.equal(retrySignal.aborted, false);

  mockActiveNodeId = 'win-1';
  rerender(<QuotaBoardPanel />);
  assert.equal(retrySignal.aborted, true);

  mockActiveNodeId = 'local';
  rerender(<QuotaBoardPanel />);
  // Resolve local reload (resolvers[2]) with initial error state, then resolve stale retry (resolvers[0]) with ok.
  await act(async () => {
    resolvers[2](makeJsonResponse({ ...initial, nodeId: 'local' }));
  });
  await screen.findByTestId('quota-error-state-codex-local');
  await act(async () => {
    resolvers[0](
      makeJsonResponse({
        nodeId: 'local',
        queriedAt: nowIso,
        cached: false,
        lowestRemainingPercent: 88,
        items: [{ ...initial.items[1], status: 'ok', errorMessage: null, lowestRemainingPercent: 88 }],
      }),
    );
  });
  // Stale retry from previous A lifecycle must NOT overwrite current A state.
  assert.ok(screen.getByTestId('quota-error-state-codex-local'));

  // 2) A late silent auto-poll started before a single-provider retry must not revert the newer card.
  let resolveSilent!: (res: Response) => void;
  let resolveFreshRetry!: (res: Response) => void;
  mockQuotaGet
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSilent = resolve; }))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFreshRetry = resolve; }));

  const silentPromise = fetchQuotaSnapshot({ silent: true });
  const retryPromise = fetchProviderQuota('codex');

  await act(async () => {
    resolveFreshRetry(
      makeJsonResponse({
        nodeId: 'local',
        queriedAt: nowIso,
        cached: false,
        lowestRemainingPercent: 77,
        items: [
          {
            provider: 'codex',
            displayName: 'Codex',
            nodeId: 'local',
            nodeName: 'MacBook',
            platform: 'darwin',
            installed: true,
            status: 'ok',
            groups: [{ name: 'Codex', windows: [{ id: 'c5', label: '5h 额度', remainingPercent: 77, usedPercent: 23, resetAt: null }] }],
            balances: [],
            lowestRemainingPercent: 77,
            fetchedAt: nowIso,
          },
        ],
      }),
    );
  });
  await retryPromise;
  await screen.findByText('77%');

  await act(async () => {
    resolveSilent(makeJsonResponse({ ...initial, nodeId: 'local' }));
  });
  await silentPromise;
  // Codex must remain at 77% rather than reverting to the older silent poll's error state.
  assert.ok(screen.getByText('77%'));
});

test('SidebarActivityRail opens QuotaBoard via onOpenQuotaBoard, highlights when activeDockPanel=quota-board, and never renders low-quota alert dot or suffix', () => {
  const onSelectMode = vi.fn();
  const onOpenQuotaBoard = vi.fn();
  const onOpenPokedexBoard = vi.fn();
  const noop = () => undefined;

  const { rerender } = render(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible={false}
      activeDockPanel={null}
      onSelectMode={onSelectMode}
      onOpenQuotaBoard={onOpenQuotaBoard}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );

  assert.equal(screen.queryByTestId('rail-quota-alert-dot'), null);
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('title'), '额度');
  assert.equal(screen.queryByTestId('rail-active-bar-quota'), null);

  fireEvent.click(screen.getByTestId('rail-mode-quota'));
  assert.equal(onOpenQuotaBoard.mock.calls.length, 1);
  assert.equal(onSelectMode.mock.calls.length, 0);

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible={false}
      activeDockPanel="groupChat"
      onSelectMode={onSelectMode}
      onOpenQuotaBoard={onOpenQuotaBoard}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  assert.equal(screen.queryByTestId('rail-quota-alert-dot'), null);
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('title'), '额度');
  assert.equal(screen.queryByTestId('rail-active-bar-quota'), null);

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible={false}
      activeDockPanel="quota-board"
      onSelectMode={onSelectMode}
      onOpenQuotaBoard={onOpenQuotaBoard}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  assert.equal(screen.queryByTestId('rail-quota-alert-dot'), null);
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('title'), '额度');
  assert.ok(screen.getByTestId('rail-active-bar-quota'));

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      activeDockPanel="quota-board"
      onSelectMode={onSelectMode}
      onOpenQuotaBoard={onOpenQuotaBoard}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  assert.equal(screen.queryByTestId('rail-quota-alert-dot'), null);
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('title'), '额度');
  assert.ok(screen.getByTestId('rail-active-bar-quota'));
  // Strict single-selection mutual exclusion: when quota-board is active, tasks/pokedex are NOT active even if drawer is expanded.
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('aria-pressed'), 'true');
  assert.equal(screen.getByTestId('rail-mode-tasks').getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByTestId('rail-mode-agents'), null);
  assert.equal(screen.getByTestId('rail-open-pokedex').getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByTestId('rail-active-bar-tasks'), null);
  assert.equal(screen.queryByTestId('rail-active-bar-pokedex'), null);

  // Clicking Pokédex delegates to onOpenPokedexBoard; activating pokedex-board exclusively highlights rail-open-pokedex.
  fireEvent.click(screen.getByTestId('rail-open-pokedex'));
  assert.equal(onOpenPokedexBoard.mock.calls.length, 1);

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      activeDockPanel="pokedex-board"
      onSelectMode={onSelectMode}
      onOpenQuotaBoard={onOpenQuotaBoard}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  assert.equal(screen.getByTestId('rail-open-pokedex').getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByTestId('rail-active-bar-pokedex'));
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByTestId('rail-active-bar-quota'), null);
  assert.equal(screen.getByTestId('rail-mode-tasks').getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByTestId('rail-active-bar-tasks'), null);

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      activeDockPanel="quota-board"
      onSelectMode={onSelectMode}
      onOpenQuotaBoard={onOpenQuotaBoard}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  assert.equal(screen.getByTestId('rail-open-pokedex').getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByTestId('rail-active-bar-pokedex'), null);
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByTestId('rail-active-bar-quota'));
});

test('resolveActiveRailItem enforces strict single active item across pokedex, quota, collapsed primary panels, and terminal/home', () => {
  // 1. Active pokedex-board takes exclusive precedence over expanded drawer modes.
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'pokedex-board', sidebarVisible: true, sidebarMode: 'chat' }),
    'pokedex',
  );
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'pokedex-board', sidebarVisible: false, sidebarMode: 'tasks' }),
    'pokedex',
  );
  // 2. Active quota-board takes exclusive precedence over expanded drawer modes.
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'quota-board', sidebarVisible: true, sidebarMode: 'chat' }),
    'quota',
  );
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'quota-board', sidebarVisible: false, sidebarMode: 'tasks' }),
    'quota',
  );
  // 3. Collapsed drawer mirrors active primary workspace panels (unified rule).
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'groupChat', sidebarVisible: false, sidebarMode: 'tasks' }),
    'chat',
  );
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'kanban', sidebarVisible: false, sidebarMode: 'chat' }),
    'tasks',
  );
  // 4. Terminal / file / home: highlights drawer mode when expanded, zero highlights when collapsed.
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'terminal', sidebarVisible: true, sidebarMode: 'chat' }),
    'chat',
  );
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'terminal', sidebarVisible: false, sidebarMode: 'chat' }),
    null,
  );
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'file', sidebarVisible: false, sidebarMode: 'tasks' }),
    null,
  );
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: 'home', sidebarVisible: false, sidebarMode: 'tasks' }),
    null,
  );
  assert.equal(
    resolveActiveRailItem({ activeDockPanel: null, sidebarVisible: false, sidebarMode: 'tasks' }),
    null,
  );
});

test('useQuotaSnapshot shares a single ref-counted poll timer and rejects stale auto-poll responses after manual refresh', async () => {
  const { fetchQuotaSnapshot } = await import('@/modules/sidebar/hooks/useQuotaSnapshot');
  const resolvers: {
    staleAuto?: (res: Response) => void;
    manual?: (res: Response) => void;
  } = {};

  mockQuotaGet
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvers.staleAuto = resolve; }))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvers.manual = resolve; }));

  const autoPromise = fetchQuotaSnapshot({ silent: true });
  const manualPromise = fetchQuotaSnapshot({ refresh: true, silent: false });

  // Manual refresh resolves first with 92%.
  resolvers.manual?.(
    new Response(
      JSON.stringify({
        ok: true,
        queriedAt: '2026-12-08T12:00:00.000Z',
        lowestRemainingPercent: 92,
        items: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  const manualResult = await manualPromise;
  assert.equal(manualResult?.lowestRemainingPercent, 92);

  // Stale earlier auto-poll resolves late with 12% -> storeEpoch guard must discard it!
  resolvers.staleAuto?.(
    new Response(
      JSON.stringify({
        ok: true,
        queriedAt: '2026-12-08T11:55:00.000Z',
        lowestRemainingPercent: 12,
        items: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  const staleResult = await autoPromise;
  assert.equal(staleResult, null);
});

test('offline, missing and reconnected selection rejects stale A → B → A responses even if fetch ignores abort', async () => {
  const pending: Array<(value: Response) => void> = [];
  mockQuotaGet.mockImplementation(() => new Promise<Response>((resolve) => pending.push(resolve)));
  const { rerender } = render(<QuotaBoardPanel />);
  const show = (id: string) => {
    mockActiveNodeId = id;
    rerender(<QuotaBoardPanel />);
  };
  show('win-1');
  show('local');
  assert.deepEqual(mockQuotaGet.mock.calls.map(([params]) => params.nodeId), ['local', 'win-1', 'local']);
  assert.equal(mockQuotaGet.mock.calls[0][1].signal.aborted, true);
  const payload = buildSampleQuotaResponse(Date.now());
  await act(async () => pending[2](makeJsonResponse(payload)));
  await act(async () => {
    pending[0](makeJsonResponse({ ...payload, items: [] }));
    pending[1](makeJsonResponse({ ...payload, items: [] }));
  });
  assert.ok(screen.getByTestId('quota-provider-section-agy-local'));
  show('unknown');
  mockNodes[1].status = 'offline';
  show('win-1');
  assert.equal(pending.length, 3);
  assert.equal(screen.queryByTestId('quota-board-grid'), null);
  assert.ok(screen.getByText(/已离线/));
  mockNodes[1].status = 'online';
  show('win-1');
  assert.equal(mockQuotaGet.mock.calls[3][0].nodeId, 'win-1');
});

test('all installed providers keep three desktop tracks regardless of login, only missing engines fold', async () => {
  const payload = buildSampleQuotaResponse(Date.now());
  const items = (['gemini', 'pi', 'opencode', 'claude', 'codex', 'agy'] as const).map((provider) => ({
    ...payload.items[0], provider, displayName: provider, nodeId: 'local', enabled: true,
  }));
  assert.ok(getQuotaGridClassName().includes('md:grid-cols-2'));
  assert.ok(getQuotaGridClassName().includes('lg:grid-cols-3'));
  assert.equal(getQuotaGridClassName().includes('md:grid-cols-3'), false);
  assert.equal(formatEndpointHost('invalid?secret'), null);
  assert.equal(shouldDisplayQuotaCard({ ...items[0], installed: false }), false);
  assert.equal(shouldDisplayQuotaCard({ ...items[1], installed: true, enabled: false, status: 'unconfigured' }), true);
  assert.equal(shouldDisplayQuotaCard(items[2]), true);
  for (const count of [1, 2, 3, 4, 5, 6, 0]) {
    resetQuotaStoreForTests();
    mockQuotaGet.mockResolvedValueOnce(makeJsonResponse({ ...payload, items: items.map((item, index) => ({
      ...item, installed: index < count, enabled: index < count && index !== 0,
    })) }));
    const { unmount } = render(<QuotaBoardPanel />);
    await screen.findByTestId('quota-updated-at');
    const grid = screen.queryByTestId('quota-board-grid');
    assert.equal(grid?.childElementCount ?? 0, count);
    if (grid) {
      assert.ok(grid.className.includes('md:grid-cols-2'));
      assert.ok(grid.className.includes('lg:grid-cols-3'));
      assert.equal(grid.className.includes('md:grid-cols-3'), false);
    }
    assert.equal(screen.queryByText('其他额度'), null);
    if (count < 6) {
      const folded = screen.getByTestId('quota-inactive-channels');
      assert.equal(screen.getByTestId('quota-inactive-channels-toggle').textContent?.trim(), `未安装 (${6 - count})`);
      assert.equal(folded.hasAttribute('open'), false);
      fireEvent.click(screen.getByTestId('quota-inactive-channels-toggle'));
      assert.equal(folded.hasAttribute('open'), true);
      assert.equal(screen.getByTestId('quota-inactive-channels-list').childElementCount, 6 - count);
    }
    unmount();
  }
});

test('cold-entry SWR fetches fast=1 first, paints stale snapshot immediately, and silently upgrades to live values', async () => {
  const nowMs = Date.now();
  const stalePayload = {
    ...buildSampleQuotaResponse(nowMs - 120_000),
    cached: true,
    stale: true,
  };
  const livePayload = {
    ...buildSampleQuotaResponse(nowMs),
    cached: false,
    stale: false,
    items: buildSampleQuotaResponse(nowMs).items.map((item) =>
      item.provider === 'agy'
        ? {
            ...item,
            lowestRemainingPercent: 93,
            groups: [
              {
                name: 'Gemini Models',
                windows: [
                  {
                    id: 'agy-gemini-5h',
                    label: '5h 额度',
                    remainingPercent: 93,
                    usedPercent: 7,
                    resetAt: new Date(nowMs + 180 * 60_000).toISOString(),
                  },
                ],
              },
            ],
          }
        : item,
    ),
  };

  let resolveLive!: (res: Response) => void;
  mockQuotaGet
    .mockResolvedValueOnce(makeJsonResponse(stalePayload))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveLive = resolve; }));

  render(<QuotaBoardPanel />);

  // Stale snapshot paints immediately with zero skeleton, shows non-blocking background refresh badge, and triggers silent full fetch.
  await screen.findByTestId('quota-provider-section-agy-local');
  assert.equal(screen.queryByTestId('quota-loading-skeleton'), null);
  assert.ok(screen.getByTestId('quota-stale-refreshing'));
  assert.equal((screen.getByTestId('quota-refresh-btn') as HTMLButtonElement).disabled, false);

  await waitFor(() => {
    assert.equal(mockQuotaGet.mock.calls.length, 2);
  });
  assert.deepEqual(mockQuotaGet.mock.calls[0]?.[0], { nodeId: 'local', scope: 'local', refresh: undefined, fast: true });
  assert.deepEqual(mockQuotaGet.mock.calls[1]?.[0], { nodeId: 'local', scope: 'local', refresh: undefined });

  // Live silent follow-up seamlessly upgrades card values and clears the background refresh hint.
  await act(async () => {
    resolveLive(makeJsonResponse(livePayload));
  });
  await screen.findByText('93%');
  assert.equal(screen.queryByTestId('quota-stale-refreshing'), null);
});

test('same-node unmount preserves cache for 0ms remount, refreshes after 60s or when stale, and still wipes on machine switch', async () => {
  let fakeNow = 1_700_000_000_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
  try {
    const initialPayload = { ...buildSampleQuotaResponse(fakeNow), cached: false, stale: false };
    const refreshedPayload = {
      ...buildSampleQuotaResponse(fakeNow + 65_000),
      cached: false,
      stale: false,
      items: buildSampleQuotaResponse(fakeNow + 65_000).items.map((item) =>
        item.provider === 'agy'
          ? {
              ...item,
              lowestRemainingPercent: 42,
              groups: [
                {
                  name: 'Gemini Models',
                  windows: [
                    {
                      id: 'agy-gemini-5h',
                      label: '5h 额度',
                      remainingPercent: 42,
                      usedPercent: 58,
                      resetAt: new Date(fakeNow + 180 * 60_000).toISOString(),
                    },
                  ],
                },
              ],
            }
          : item,
      ),
    };

    mockQuotaGet
      .mockResolvedValueOnce(makeJsonResponse(initialPayload))
      .mockResolvedValueOnce(makeJsonResponse(refreshedPayload))
      .mockResolvedValueOnce(makeJsonResponse({ ...initialPayload, nodeId: 'win-1', items: [] }));

    // 1) Initial mount loads data via fast=1.
    const first = render(<QuotaBoardPanel />);
    await screen.findByTestId('quota-provider-section-agy-local');
    assert.equal(mockQuotaGet.mock.calls.length, 1);
    first.unmount();

    // 2) Same-node remount within 60s renders synchronously (0ms, zero skeleton, zero extra fetch).
    fakeNow += 10_000;
    const second = render(<QuotaBoardPanel />);
    assert.equal(screen.queryByTestId('quota-loading-skeleton'), null);
    assert.ok(screen.getByTestId('quota-provider-section-agy-local'));
    assert.equal(mockQuotaGet.mock.calls.length, 1);
    second.unmount();

    // 3) Same-node remount after >= 60s still paints cached cards immediately AND triggers silent background refresh.
    fakeNow += 60_000;
    const third = render(<QuotaBoardPanel />);
    assert.equal(screen.queryByTestId('quota-loading-skeleton'), null);
    assert.ok(screen.getByTestId('quota-provider-section-agy-local'));
    await screen.findByText('42%');
    assert.equal(mockQuotaGet.mock.calls.length, 2);
    assert.deepEqual(mockQuotaGet.mock.calls[1]?.[0], { nodeId: 'local', scope: 'local', refresh: undefined });
    third.unmount();

    // 4) Switching to another machine while unmounted immediately wipes local cache (no cross-machine leak).
    mockActiveNodeId = 'win-1';
    const fourth = render(<QuotaBoardPanel />);
    assert.equal(screen.queryByTestId('quota-provider-section-agy-local'), null);
    await waitFor(() => {
      assert.equal(mockQuotaGet.mock.calls.length, 3);
    });
    assert.deepEqual(mockQuotaGet.mock.calls[2]?.[0], { nodeId: 'win-1', scope: 'local', refresh: undefined, fast: true });
    fourth.unmount();
  } finally {
    nowSpy.mockRestore();
  }
});

test('v3.5.10 Plan B compact label/countdown formatters and active-card per-provider refresh button work cleanly', async () => {
  const nowMs = Date.parse('2026-12-15T15:00:00.000Z');
  assert.equal(formatCompactResetCountdown(new Date(nowMs + 25 * 60_000).toISOString(), nowMs), '25m');
  assert.equal(formatCompactResetCountdown(new Date(nowMs + (4 * 60 + 47) * 60_000).toISOString(), nowMs), '4h47m');
  assert.equal(formatCompactResetCountdown(new Date(nowMs + (5 * 24 + 6) * 3600_000).toISOString(), nowMs), '5d06h');
  assert.equal(formatCompactResetCountdown(new Date(nowMs + 30_000).toISOString(), nowMs), '即将重置');

  assert.equal(
    formatCompactQuotaRowLabel('agy', { name: 'Gemini Models', windows: [{ id: 'g5', label: '5h 额度', remainingPercent: 98, usedPercent: 2, resetAt: null, windowSeconds: 18000 }] }, { id: 'g5', label: '5h 额度', windowSeconds: 18000 }),
    'Gemini 5h',
  );
  assert.equal(
    formatCompactQuotaRowLabel('agy', { name: 'Gemini Models', windows: [{ id: 'gw', label: '周额度', remainingPercent: 87, usedPercent: 13, resetAt: null, windowSeconds: 604800 }] }, { id: 'gw', label: '周额度', windowSeconds: 604800 }),
    'Gemini 周',
  );
  assert.equal(
    formatCompactQuotaRowLabel('agy', { name: 'Claude and GPT models', windows: [{ id: 'c5', label: '5h 额度', remainingPercent: 100, usedPercent: 0, resetAt: null, windowSeconds: 18000 }] }, { id: 'c5', label: '5h 额度', windowSeconds: 18000 }),
    'Claude 5h',
  );
  assert.equal(
    formatCompactQuotaRowLabel('agy', { name: 'Claude Models', windows: [{ id: 'cw', label: '周额度', remainingPercent: 100, usedPercent: 0, resetAt: null, windowSeconds: 604800 }] }, { id: 'cw', label: '周额度', windowSeconds: 604800 }),
    'Claude 周',
  );
  assert.equal(
    formatCompactQuotaRowLabel('agy', { name: 'Pro Argon', windows: [{ id: 'pro_argon_weekly', label: '周额度', remainingPercent: 100, usedPercent: 0, resetAt: null, windowSeconds: 604800 }] }, { id: 'pro_argon_weekly', label: '周额度', windowSeconds: 604800 }),
    'Pro Argon',
  );
  assert.equal(
    formatCompactQuotaRowLabel('codex', { name: 'Codex Pro', windows: [] }, { id: 'codex-5h', label: '5h 额度', windowSeconds: 18000 }),
    '5h',
  );
  assert.equal(
    formatCompactQuotaRowLabel('claude', { name: 'Claude', windows: [] }, { id: 'seven_day_opus', label: 'Opus 周额度', windowSeconds: 604800 }),
    'Opus 周',
  );
  // API channels whose group/window falls back to a bare host/IP/URL collapse to `额度` instead of duplicating host subtitle.
  assert.equal(
    formatCompactQuotaRowLabel('claude', { name: '127.0.0.1', windows: [] }, { id: '127.0.0.1', label: '127.0.0.1', windowSeconds: undefined }),
    '额度',
  );
  assert.equal(
    formatCompactQuotaRowLabel('codex', { name: '127.0.0.1:8080', windows: [] }, { id: 'relay', label: '127.0.0.1:8080 额度', windowSeconds: undefined }),
    '额度',
  );
  assert.equal(
    formatCompactQuotaRowLabel('agy', { name: 'api.deepseek.com', windows: [] }, { id: 'q', label: 'api.deepseek.com', windowSeconds: undefined }),
    '额度',
  );
  assert.equal(
    formatCompactQuotaRowLabel('agy', { name: 'localhost:3000', windows: [] }, { id: 'w5h', label: '5h 额度', windowSeconds: 18000 }),
    '5h',
  );
  assert.equal(
    formatCompactQuotaRowLabel('claude', { name: 'Relay', windows: [] }, { id: 'url', label: 'https://relay.example.com/v1', windowSeconds: undefined }),
    '额度',
  );
  assert.equal(
    formatCompactQuotaRowLabel('codex', { name: 'Relay', windows: [] }, { id: 'gpt41', label: 'GPT-4.1', windowSeconds: undefined }),
    'GPT-4.1',
  );
  const tooltip = buildQuotaRowTooltip(
    { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 3 Pro' },
    { label: '5h 额度', resetAt: new Date(nowMs + 46 * 60_000).toISOString() },
    nowMs,
  );
  assert.ok(tooltip.includes('该分组包含模型：Gemini 4 Neon, Gemini 3 Pro'));

  // Active card ↻ button triggers single-provider refresh (`provider=agy`) only, and label column widths adapt per card (`w-[32px]` vs `w-[78px]`).
  const initial = buildSampleQuotaResponse(nowMs);
  mockQuotaGet
    .mockResolvedValueOnce(makeJsonResponse(initial))
    .mockResolvedValueOnce(makeJsonResponse({
      ...initial,
      items: initial.items.filter((i) => i.provider === 'agy' && i.nodeId === 'local'),
    }));
  render(<QuotaBoardPanel />);
  await screen.findByTestId('quota-active-refresh-agy-local');

  const codexLabelSpan = screen.getByTestId('quota-window-codex-5h').querySelector('span');
  const agyLabelSpan = screen.getByTestId('quota-window-agy-gemini-5h').querySelector('span');
  assert.ok((codexLabelSpan?.className ?? '').includes('w-[32px]'));
  assert.ok(!(codexLabelSpan?.className ?? '').includes('w-[78px]'));
  assert.ok((agyLabelSpan?.className ?? '').includes('w-[78px]'));
  assert.ok(!(agyLabelSpan?.className ?? '').includes('w-[32px]'));

  fireEvent.click(screen.getByTestId('quota-active-refresh-agy-local'));
  await waitFor(() => {
    assert.equal(mockQuotaGet.mock.calls.length, 2);
  });
  assert.deepEqual(mockQuotaGet.mock.calls[1]?.[0], {
    nodeId: 'local',
    scope: 'local',
    refresh: true,
    provider: 'agy',
  });
});

test('v3.5.19: QuotaBoardPanel keeps clean header without duplicate node switcher and uses compiled color-mix surfaces', async () => {
  const nowMs = Date.now();
  const sample = buildSampleQuotaResponse(nowMs);
  const sampleWithPool: QuotaResponse = {
    ...sample,
    items: sample.items.map((item) =>
      item.provider === 'codex' && item.nodeId === 'local'
        ? {
            ...item,
            supportsAccountPool: true,
            accountPool: {
              accounts: [
                {
                  id: 'acc-active',
                  label: '官方号',
                  provider: 'codex',
                  kind: 'official',
                  isActive: true,
                  identityKey: 'id-1',
                  createdAt: new Date(nowMs).toISOString(),
                  updatedAt: new Date(nowMs).toISOString(),
                },
                {
                  id: 'acc-standby',
                  label: '备用号',
                  provider: 'codex',
                  kind: 'api',
                  baseUrl: 'https://api.example.com/v1',
                  model: 'deepseek-chat',
                  isActive: false,
                  identityKey: 'id-2',
                  createdAt: new Date(nowMs).toISOString(),
                  updatedAt: new Date(nowMs).toISOString(),
                },
              ],
              activeAccountId: 'acc-active',
              activeIdentityKey: 'id-1',
              activeKind: 'official',
              revision: 3,
              currentUnmanaged: null,
              sessions: {
                liveTotal: 1,
                staleCount: 1,
                idleReopenableCount: 1,
                busyCount: 0,
                draftCount: 0,
                nonResumableCount: 0,
                pendingSwitchBanner: true,
                sessions: [],
              },
            },
          }
        : item,
    ),
  };

  mockQuotaGet.mockResolvedValueOnce(makeJsonResponse(sampleWithPool));
  render(<QuotaBoardPanel />);
  await screen.findByTestId('quota-provider-section-codex-local');

  // Pending banner & standby card use Tailwind-compilable color-mix translucent surfaces (never dropped bg-[var(--hex)]/NN).
  assert.ok(
    screen.getByTestId('quota-pending-codex-local').className.includes('color-mix(in_srgb,var(--surface-hover)_70%,transparent)'),
  );
  assert.ok(
    screen.getByTestId('quota-standby-item-acc-standby').className.includes('color-mix(in_srgb,var(--surface-hover)_35%,transparent)'),
  );

  // Clean quota header never renders a duplicate node switcher (top-left Pokeball switcher owns machine selection).
  assert.equal(screen.queryByTestId('quota-board-node-switcher'), null);
  assert.ok(screen.getByTestId('quota-machine').textContent?.includes('MacBook'));
});

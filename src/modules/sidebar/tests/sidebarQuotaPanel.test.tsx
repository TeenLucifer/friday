import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import QuotaBoardPanel from '@/modules/sidebar/QuotaBoardPanel';
import SidebarActivityRail, { resolveActiveRailItem } from '@/modules/sidebar/SidebarActivityRail';
import { resetQuotaStoreForTests } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import {
  formatBalanceMeta,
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
    ['agy:local', 'codex:local', 'claude:local', 'claude:win-1'],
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
    .mockResolvedValueOnce(makeJsonResponse(refreshedPayload));

  const { rerender } = render(<QuotaBoardPanel />);

  await waitFor(() => {
    assert.ok(screen.getByTestId('quota-provider-section-agy-local'));
  });

  // Verify initial fetch used scope=all without refresh=1.
  assert.deepEqual(mockQuotaGet.mock.calls[0]?.[0], { scope: 'all', refresh: undefined });

  // Verify toolbar uses shared single-select NodePillSwitcher (replaces old static node badges), with local first then remote sorted by displayName.
  const panel = screen.getByTestId('quota-board-panel');
  const grid = screen.getByTestId('quota-board-grid');
  assert.ok(grid.className.includes('lg:grid-cols-2'));
  assert.equal(grid.className.includes('xl:grid-cols-3'), false);
  assert.equal(screen.getByTestId('quota-active-section-heading').textContent, '已启用');
  assert.equal(screen.queryByTestId('quota-board-node-badges'), null);
  const switcher = screen.getByTestId('quota-board-node-switcher');
  assert.equal(switcher.getAttribute('role'), 'tablist');
  const nodeTabs = within(switcher).getAllByRole('tab');
  assert.deepEqual(
    nodeTabs.map((tab) => tab.getAttribute('data-testid')),
    ['quota-node-filter-local', 'quota-node-filter-linux-1', 'quota-node-filter-win-1'],
  );
  assert.equal(screen.getByTestId('quota-node-filter-local').getAttribute('aria-selected'), 'true');
  assert.equal(screen.getByTestId('quota-node-filter-win-1').getAttribute('aria-selected'), 'false');
  assert.ok(screen.getByTestId('quota-node-filter-local').textContent?.includes('MAC'));
  assert.ok(screen.getByTestId('quota-node-filter-local').textContent?.includes('MacBook'));
  assert.ok(screen.getByTestId('quota-node-filter-linux-1').textContent?.includes('LINUX'));
  assert.ok(screen.getByTestId('quota-node-filter-win-1').textContent?.includes('WIN'));
  assert.equal(screen.queryByTestId('quota-board-low-pill'), null);
  assert.equal(screen.getByTestId('quota-updated-at').textContent, '刚刚');

  // Verify canonical card order filtered to active 'local' node: AGY -> Codex -> Claude (MAC), excluding WIN card.
  const sectionIds = Array.from(panel.querySelectorAll('section[data-provider]')).map((el) =>
    el.getAttribute('data-testid'),
  );
  assert.deepEqual(sectionIds, [
    'quota-provider-section-agy-local',
    'quota-provider-section-codex-local',
    'quota-provider-section-claude-local',
  ]);
  assert.equal(screen.queryByTestId('quota-provider-section-claude-win-1'), null);

  // Verify AGY full non-truncated group headings, localized Chinese descriptions, and color tones.
  const agySection = screen.getByTestId('quota-provider-section-agy-local');
  assert.ok(within(agySection).getByText('Gemini Models'));
  assert.ok(within(agySection).getByText('该分组包含模型：Gemini 4 Neon, Gemini 3 Pro'));
  assert.ok(within(agySection).getByText('Claude and GPT models'));
  assert.ok(within(agySection).getByText('该分组包含模型：Claude Opus, GPT-5'));
  assert.equal(screen.getByTestId('quota-window-bar-agy-gemini-5h').getAttribute('data-tone'), 'healthy');
  assert.equal(screen.getByTestId('quota-window-bar-agy-claude-5h').getAttribute('data-tone'), 'warning');
  assert.ok(within(agySection).getByText('剩 15%'));
  assert.ok((screen.getByTestId('quota-window-reset-agy-claude-5h').textContent ?? '').includes('即将重置'));

  // Verify Codex omits duplicate "Codex Pro" group title and duplicate "Credits Credits" note, while displaying concrete reset clock.
  const codexSection = screen.getByTestId('quota-provider-section-codex-local');
  assert.equal(within(codexSection).queryByText('Codex Pro'), null);
  assert.equal(within(codexSection).getAllByText('Credits').length, 1);
  assert.equal(screen.getByTestId('quota-window-bar-codex-5h').getAttribute('data-tone'), 'healthy');
  assert.equal(screen.getByTestId('quota-window-bar-codex-week').getAttribute('data-tone'), 'healthy');
  assert.ok(screen.getByTestId('quota-stale-badge-codex-local'));
  assert.ok(within(codexSection).getByText('37,186.56'));
  const codex5hResetEl = screen.getByTestId('quota-window-reset-codex-5h');
  const codex5hResetText = codex5hResetEl.textContent ?? '';
  assert.ok(codex5hResetText.includes('46m 后重置'));
  assert.equal(codex5hResetText.includes('·'), false);
  assert.ok((codex5hResetEl.getAttribute('title') ?? '').includes('·'));
  const codexWeekResetText = screen.getByTestId('quota-window-reset-codex-week').textContent ?? '';
  assert.ok(codexWeekResetText.includes('5天22h 后重置'));

  // Verify Claude MAC balance display (redundant per-card MAC badge omitted when top switcher already scopes to single node).
  const claudeMac = screen.getByTestId('quota-provider-section-claude-local');
  assert.equal(Boolean(screen.queryByTestId('quota-platform-badge-claude-local')), false);
  assert.ok(within(claudeMac).getByText('余额'));
  assert.ok(within(claudeMac).getByText('deepseek-flash'));
  assert.ok(within(claudeMac).getByText('¥51.89'));

  // Switch to WIN node via NodePillSwitcher -> filters to WIN cards only (never renders low-quota pill).
  fireEvent.click(screen.getByTestId('quota-node-filter-win-1'));
  assert.deepEqual(mockSetActiveNodeId.mock.calls.at(-1), ['win-1']);
  rerender(<QuotaBoardPanel />);

  assert.equal(screen.getByTestId('quota-node-filter-win-1').getAttribute('aria-selected'), 'true');
  assert.equal(Boolean(screen.queryByTestId('quota-provider-section-agy-local')), false);
  assert.equal(Boolean(screen.queryByTestId('quota-board-low-pill')), false);

  // Verify Claude WIN unsupported muted state is folded under「未启用通道 (1)」by default, and expanding strips query params from endpoint and omits redundant WIN badge.
  const winInactiveToggle = screen.getByTestId('quota-inactive-channels-toggle');
  assert.equal(winInactiveToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(winInactiveToggle.textContent?.includes('未启用通道 (1)'));
  assert.equal(screen.queryByTestId('quota-provider-section-claude-win-1'), null);

  fireEvent.click(winInactiveToggle);
  assert.equal(winInactiveToggle.getAttribute('aria-expanded'), 'true');
  const claudeWin = screen.getByTestId('quota-provider-section-claude-win-1');
  assert.equal(Boolean(screen.queryByTestId('quota-platform-badge-claude-win-1')), false);
  assert.ok(screen.getByTestId('quota-muted-state-claude-win-1'));
  assert.ok(within(claudeWin).getByText('中转站未提供余额查询接口'));
  const endpointEl = within(claudeWin).getByText('relay.example.com');
  assert.equal(endpointEl.getAttribute('title'), 'relay.example.com');
  assert.equal(claudeWin.textContent?.includes('should-hide'), false);

  // Switch to Linux node with zero quota items -> displays concise empty state without redundant 6-badge list.
  fireEvent.click(screen.getByTestId('quota-node-filter-linux-1'));
  rerender(<QuotaBoardPanel />);
  assert.ok(screen.getByTestId('quota-empty-state').textContent?.includes('未检测到可用 Agent'));
  assert.equal(screen.queryByTestId('quota-supported-agents'), null);

  // Switch back to local node and test manual refresh.
  fireEvent.click(screen.getByTestId('quota-node-filter-local'));
  rerender(<QuotaBoardPanel />);

  // Clicking manual refresh calls api.quota.get({ scope: 'all', refresh: true }) and updates view.
  await act(async () => {
    fireEvent.click(screen.getByTestId('quota-refresh-btn'));
  });
  await waitFor(() => {
    assert.ok(within(screen.getByTestId('quota-provider-section-agy-local')).getByText('剩 75%'));
  });
  assert.deepEqual(mockQuotaGet.mock.calls[1]?.[0], { scope: 'all', refresh: true });
  assert.equal(screen.queryByTestId('quota-board-low-pill'), null);
});

test('QuotaBoardPanel renders unconfigured, auth_expired, error states and supports inline retry', async () => {
  const nowIso = new Date().toISOString();
  mockQuotaGet
    .mockResolvedValueOnce(
      makeJsonResponse({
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
            errorMessage: '网络超时',
          },
        ],
      }),
    )
    .mockResolvedValueOnce(
      makeJsonResponse({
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

  render(<QuotaBoardPanel />);

  await waitFor(() => {
    assert.ok(screen.getByTestId('quota-error-state-agy-local'));
  });

  assert.ok(screen.getByText('OAuth Token 已过期，请重新登录'));
  assert.equal(screen.queryByTestId('quota-muted-state-codex-local'), null);
  fireEvent.click(screen.getByTestId('quota-inactive-channels-toggle'));
  assert.ok(screen.getByTestId('quota-muted-state-codex-local'));
  assert.ok(screen.getByText('未检测到本地配置'));
  assert.ok(screen.getByTestId('quota-error-state-claude-local'));
  assert.ok(screen.getByText('网络超时'));

  await act(async () => {
    fireEvent.click(screen.getByTestId('quota-retry-btn-agy-local'));
  });

  await waitFor(() => {
    assert.ok(screen.getByText('剩 90%'));
  });
  assert.deepEqual(mockQuotaGet.mock.calls[1]?.[0], { scope: 'all', refresh: true });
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

test('useQuotaSnapshot immediately filters offline remote node items, recomputes lowestRemainingPercent, and triggers refresh on onlineNodeKey change', async () => {
  const now = Date.now();
  const initialQuota = buildSampleQuotaResponse(now);
  initialQuota.items.push({
    provider: 'codex',
    displayName: 'Codex',
    nodeId: 'win-1',
    nodeName: 'Win 工作机',
    platform: 'win32',
    installed: true,
    status: 'ok',
    planLabel: 'Pro',
    groups: [
      {
        name: 'Codex Pro',
        windows: [{ id: 'win-codex-5h', label: '5h 额度', remainingPercent: 5, usedPercent: 95, resetAt: null }],
      },
    ],
    balances: [],
    lowestRemainingPercent: 5,
    fetchedAt: new Date(now).toISOString(),
  });
  initialQuota.lowestRemainingPercent = 5;

  mockQuotaGet.mockImplementation(async () => makeJsonResponse(initialQuota));

  const { useQuotaSnapshot } = await import('@/modules/sidebar/hooks/useQuotaSnapshot');
  function QuotaProbe() {
    const { data, lowestRemainingPercent } = useQuotaSnapshot({ autoFetch: true, silent: true, pollIntervalMs: 0 });
    return (
      <div>
        <span data-testid="probe-item-nodes">{(data?.items ?? []).map((i) => `${i.nodeId}:${i.provider}`).join(',')}</span>
        <span data-testid="probe-lowest">{lowestRemainingPercent === null ? 'null' : String(lowestRemainingPercent)}</span>
      </div>
    );
  }

  const { rerender } = render(<QuotaProbe />);
  await waitFor(() => {
    assert.equal(screen.getByTestId('probe-lowest').textContent, '5');
    assert.ok(screen.getByTestId('probe-item-nodes').textContent?.includes('win-1:codex'));
  });
  assert.equal(mockQuotaGet.mock.calls.length, 1);

  // Transition win-1 offline -> offline items disappear immediately and lowestRemainingPercent recomputes to local 15%, while background refresh=true fires.
  mockNodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    { id: 'win-1', displayName: 'Win 工作机', isLocal: false, status: 'offline', platform: 'win32' },
    { id: 'linux-1', displayName: 'Linux 小新', isLocal: false, status: 'online', platform: 'linux' },
  ];
  rerender(<QuotaProbe />);

  await waitFor(() => {
    assert.equal(screen.getByTestId('probe-lowest').textContent, '15');
    assert.equal(screen.getByTestId('probe-item-nodes').textContent?.includes('win-1:'), false);
    assert.equal(mockQuotaGet.mock.calls.length, 2);
  });
  assert.deepEqual(mockQuotaGet.mock.calls[1][0], { scope: 'all', refresh: true });
});

test('v3.2.1 dynamic quota visibility hides uninstalled empty cards, adapts 1/2/3+ grid layout, and renders 0-installed supported agents empty state', async () => {
  // Helper assertions (v3.4.3 C11: 2-column 612px content-fit grid, never xl:grid-cols-3)
  assert.equal(getQuotaGridClassName(1).includes('max-w-[612px]'), true);
  assert.equal(getQuotaGridClassName(1).includes('items-start'), true);
  assert.equal(getQuotaGridClassName(1).includes('lg:grid-cols-2'), false);
  assert.equal(getQuotaGridClassName(2).includes('lg:grid-cols-2'), true);
  assert.equal(getQuotaGridClassName(2).includes('items-start'), true);
  assert.equal(getQuotaGridClassName(2).includes('xl:grid-cols-3'), false);
  assert.equal(getQuotaGridClassName(3).includes('lg:grid-cols-2'), true);
  assert.equal(getQuotaGridClassName(3).includes('xl:grid-cols-3'), false);

  assert.equal(
    shouldDisplayQuotaCard({
      provider: 'opencode',
      displayName: 'OpenCode',
      nodeId: 'linux-1',
      nodeName: 'Linux 小新',
      installed: false,
      status: 'unconfigured',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-12T10:00:00.000Z',
    }),
    false,
  );
  // Even if installed === false, valid balance data keeps the card visible.
  assert.equal(
    shouldDisplayQuotaCard({
      provider: 'claude',
      displayName: 'Claude',
      nodeId: 'linux-1',
      nodeName: 'Linux 小新',
      installed: false,
      status: 'ok',
      groups: [],
      balances: [{ currency: 'CNY', amount: 25, display: '¥25.00' }],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-12T10:00:00.000Z',
    }),
    true,
  );
  // Installed but unconfigured / auth_expired / unsupported stays visible.
  assert.equal(
    shouldDisplayQuotaCard({
      provider: 'gemini',
      displayName: 'Gemini CLI',
      nodeId: 'local',
      nodeName: 'MacBook',
      installed: true,
      status: 'unconfigured',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-12T10:00:00.000Z',
    }),
    true,
  );

  // 6-provider canonical sort order
  const sixUnsorted: ProviderQuotaSnapshot[] = (['gemini', 'pi', 'opencode', 'claude', 'codex', 'agy'] as const).map(
    (provider) => ({
      provider,
      displayName: provider,
      nodeId: 'local',
      nodeName: 'MacBook',
      installed: true,
      status: 'ok',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-12T10:00:00.000Z',
    }),
  );
  assert.deepEqual(
    sortQuotaItems(sixUnsorted).map((i) => i.provider),
    ['agy', 'codex', 'claude', 'opencode', 'pi', 'gemini'],
  );

  const nowIso = new Date().toISOString();
  mockQuotaGet.mockResolvedValueOnce(
    makeJsonResponse({
      queriedAt: nowIso,
      cached: false,
      lowestRemainingPercent: null,
      items: [
        // local node: 2 installed cards (Claude ok + OpenCode unconfigured) and 4 uninstalled cards -> 2-column grid
        {
          provider: 'agy',
          displayName: 'AGY',
          nodeId: 'local',
          nodeName: 'MacBook',
          platform: 'darwin',
          installed: false,
          status: 'unconfigured',
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
        {
          provider: 'codex',
          displayName: 'Codex',
          nodeId: 'local',
          nodeName: 'MacBook',
          platform: 'darwin',
          installed: false,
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
          status: 'ok',
          planLabel: 'Moonshot / Kimi',
          groups: [],
          balances: [{ currency: 'CNY', amount: 88.5, display: '¥88.50' }],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
        {
          provider: 'opencode',
          displayName: 'OpenCode',
          nodeId: 'local',
          nodeName: 'MacBook',
          platform: 'darwin',
          installed: true,
          status: 'unconfigured',
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
          errorMessage: '未检测到 OpenCode 模型配置，请运行 opencode auth login',
        },
        {
          provider: 'pi',
          displayName: 'Pi',
          nodeId: 'local',
          nodeName: 'MacBook',
          platform: 'darwin',
          installed: false,
          status: 'unconfigured',
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
        {
          provider: 'gemini',
          displayName: 'Gemini CLI',
          nodeId: 'local',
          nodeName: 'MacBook',
          platform: 'darwin',
          installed: false,
          status: 'unconfigured',
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
        // linux-1 ("Linux 小新"): ONLY Claude installed -> 1-card max-w-lg layout
        {
          provider: 'agy',
          displayName: 'AGY',
          nodeId: 'linux-1',
          nodeName: 'Linux 小新',
          platform: 'linux',
          installed: false,
          status: 'unconfigured',
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
        {
          provider: 'claude',
          displayName: 'Claude',
          nodeId: 'linux-1',
          nodeName: 'Linux 小新',
          platform: 'linux',
          installed: true,
          status: 'ok',
          planLabel: 'DeepSeek',
          groups: [],
          balances: [{ currency: 'CNY', amount: 18.2, display: '¥18.20' }],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
        // win-1: ALL uninstalled -> 0-installed empty state listing supported agents
        {
          provider: 'agy',
          displayName: 'AGY',
          nodeId: 'win-1',
          nodeName: 'Win 工作机',
          platform: 'win32',
          installed: false,
          status: 'unconfigured',
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
        {
          provider: 'claude',
          displayName: 'Claude',
          nodeId: 'win-1',
          nodeName: 'Win 工作机',
          platform: 'win32',
          installed: false,
          status: 'unconfigured',
          groups: [],
          balances: [],
          lowestRemainingPercent: null,
          fetchedAt: nowIso,
        },
      ],
    }),
  );

  const { rerender } = render(<QuotaBoardPanel />);

  await waitFor(() => {
    assert.ok(screen.getByTestId('quota-provider-section-claude-local'));
  });

  // 1 active card on local (`claude`) + 1 unconfigured channel (`opencode`) folded into「未启用通道 (1)」; 4 uninstalled cards hidden.
  const localGrid = screen.getByTestId('quota-board-grid');
  assert.equal(localGrid.getAttribute('data-card-count'), '1');
  assert.equal(localGrid.className.includes('max-w-[612px]'), true);
  assert.equal(screen.queryByTestId('quota-provider-section-opencode-local'), null);
  const localInactiveToggle = screen.getByTestId('quota-inactive-channels-toggle');
  assert.ok(localInactiveToggle.textContent?.includes('未启用通道 (1)'));
  fireEvent.click(localInactiveToggle);
  assert.ok(screen.getByTestId('quota-provider-section-opencode-local'));
  assert.equal(screen.queryByTestId('quota-provider-section-agy-local'), null);
  assert.equal(screen.queryByTestId('quota-provider-section-codex-local'), null);
  assert.equal(screen.queryByTestId('quota-provider-section-pi-local'), null);
  assert.equal(screen.queryByTestId('quota-provider-section-gemini-local'), null);

  // Switch to Linux 小新 -> 1 installed card -> max-w-[612px] single-card content-fit layout
  fireEvent.click(screen.getByTestId('quota-node-filter-linux-1'));
  rerender(<QuotaBoardPanel />);
  const linuxGrid = screen.getByTestId('quota-board-grid');
  assert.equal(linuxGrid.getAttribute('data-card-count'), '1');
  assert.equal(linuxGrid.className.includes('max-w-[612px]'), true);
  assert.equal(linuxGrid.className.includes('lg:grid-cols-2'), false);
  assert.ok(screen.getByTestId('quota-provider-section-claude-linux-1'));
  assert.equal(screen.queryByTestId('quota-provider-section-agy-linux-1'), null);

  // Switch to Win 工作机 -> 0 installed -> concise empty state without redundant 6-badge supported list
  fireEvent.click(screen.getByTestId('quota-node-filter-win-1'));
  rerender(<QuotaBoardPanel />);
  const emptyState = screen.getByTestId('quota-empty-state');
  assert.ok(emptyState.textContent?.includes('未检测到可用 Agent'));
  assert.equal(screen.queryByTestId('quota-supported-agents'), null);
});

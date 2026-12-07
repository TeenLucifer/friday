import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import SidebarActivityRail from '@/modules/sidebar/SidebarActivityRail';
import SidebarQuotaPanel from '@/modules/sidebar/SidebarQuotaPanel';
import {
  formatEndpointHost,
  formatRelativeUpdatedAt,
  formatResetCountdown,
  getQuotaBarTone,
  sortQuotaItems,
} from '@/modules/sidebar/utils/quotaFormat';
import { resetQuotaStoreForTests } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import type { ProviderQuotaSnapshot, QuotaResponse } from '@/shared/types';

const mockQuotaGet = vi.fn();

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

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
  NodeManagerModal: () => null,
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
        status: 'ok',
        planLabel: 'Pro',
        groups: [
          {
            name: 'Codex',
            windows: [
              {
                id: 'codex-5h',
                label: '5h',
                remainingPercent: 38,
                usedPercent: 62,
                resetAt: iso(46 * 60_000),
              },
              {
                id: 'codex-week',
                label: '周',
                remainingPercent: 84,
                usedPercent: 16,
                resetAt: iso((5 * 24 + 22) * 60 * 60_000),
              },
            ],
          },
        ],
        balances: [
          {
            currency: 'credits',
            amount: 37186.6,
            display: '37,186.6',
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
        status: 'ok',
        planLabel: 'Ultra',
        groups: [
          {
            name: 'Gemini',
            windows: [
              {
                id: 'agy-gemini-5h',
                label: '5h',
                remainingPercent: 92,
                usedPercent: 8,
                resetAt: iso(135 * 60_000),
              },
            ],
          },
          {
            name: 'Claude & GPT',
            windows: [
              {
                id: 'agy-claude-5h',
                label: '5h',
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
        status: 'ok',
        planLabel: 'DeepSeek',
        groups: [],
        balances: [
          {
            currency: 'CNY',
            amount: 51.89,
            display: '¥51.89',
            note: '含赠金',
          },
        ],
        lowestRemainingPercent: null,
        fetchedAt: iso(0),
      },
    ],
  };
}

beforeEach(() => {
  mockQuotaGet.mockReset();
  resetQuotaStoreForTests();
});

afterEach(() => {
  cleanup();
  resetQuotaStoreForTests();
});

test('Quota formatting helpers handle thresholds, reset countdowns, relative time, endpoint host, and sorting', () => {
  assert.equal(getQuotaBarTone(80), 'healthy');
  assert.equal(getQuotaBarTone(51), 'healthy');
  assert.equal(getQuotaBarTone(50), 'warning');
  assert.equal(getQuotaBarTone(20), 'warning');
  assert.equal(getQuotaBarTone(19.9), 'critical');
  assert.equal(getQuotaBarTone(0), 'critical');

  const now = Date.parse('2026-12-07T12:00:00.000Z');
  assert.equal(formatResetCountdown(null, now), null);
  assert.equal(formatResetCountdown('invalid', now), null);
  assert.equal(formatResetCountdown('2026-12-07T12:00:30.000Z', now), '即将重置');
  assert.equal(formatResetCountdown('2026-12-07T11:55:00.000Z', now), '即将重置');
  assert.equal(formatResetCountdown('2026-12-07T12:46:00.000Z', now), '46m 后重置');
  assert.equal(formatResetCountdown('2026-12-07T14:15:00.000Z', now), '2h15m 后重置');
  assert.equal(formatResetCountdown('2026-12-13T10:00:00.000Z', now), '5天22h 后重置');

  assert.equal(formatRelativeUpdatedAt('2026-12-07T11:59:35.000Z', now), '刚刚');
  assert.equal(formatRelativeUpdatedAt('2026-12-07T11:58:00.000Z', now), '2m 前');
  assert.equal(formatRelativeUpdatedAt('2026-12-07T09:00:00.000Z', now), '3h 前');
  assert.equal(formatRelativeUpdatedAt('2026-12-05T12:00:00.000Z', now), '2天前');

  assert.equal(formatEndpointHost('https://api.deepseek.com/anthropic?token=xyz'), 'api.deepseek.com');
  assert.equal(formatEndpointHost(''), null);

  const unsorted: ProviderQuotaSnapshot[] = [
    {
      provider: 'claude',
      displayName: 'Claude',
      nodeId: 'win-1',
      nodeName: 'Win',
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

test('SidebarQuotaPanel renders AGY/Codex/Claude windows, color tones, balances, degraded states, and manual refresh', async () => {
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
                name: 'Gemini',
                windows: [
                  {
                    id: 'agy-gemini-5h',
                    label: '5h',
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

  render(<SidebarQuotaPanel />);

  await waitFor(() => {
    assert.ok(screen.getByTestId('quota-provider-section-agy-local'));
  });

  // Verify initial fetch used scope=all without refresh=1.
  assert.deepEqual(mockQuotaGet.mock.calls[0]?.[0], { scope: 'all', refresh: undefined });

  // Verify canonical section order: AGY -> Codex -> Claude (MAC) -> Claude (WIN).
  const panel = screen.getByTestId('sidebar-quota-panel');
  const sectionIds = Array.from(panel.querySelectorAll('section[data-provider]')).map((el) =>
    el.getAttribute('data-testid'),
  );
  assert.deepEqual(sectionIds, [
    'quota-provider-section-agy-local',
    'quota-provider-section-codex-local',
    'quota-provider-section-claude-local',
    'quota-provider-section-claude-win-1',
  ]);

  // Verify header updated time.
  assert.equal(screen.getByTestId('quota-updated-at').textContent, '刚刚');

  // Verify AGY groups & color tones (>50 healthy, <20 critical).
  const agySection = screen.getByTestId('quota-provider-section-agy-local');
  assert.ok(within(agySection).getByText('Gemini'));
  assert.ok(within(agySection).getByText('Claude & GPT'));
  assert.equal(screen.getByTestId('quota-window-bar-agy-gemini-5h').getAttribute('data-tone'), 'healthy');
  assert.equal(screen.getByTestId('quota-window-bar-agy-claude-5h').getAttribute('data-tone'), 'critical');
  assert.ok(within(agySection).getByText('剩 15%'));
  assert.ok(within(agySection).getByText('即将重置'));

  // Verify Codex warning tone (38%), healthy weekly window, stale badge, and Credits balance.
  const codexSection = screen.getByTestId('quota-provider-section-codex-local');
  assert.equal(screen.getByTestId('quota-window-bar-codex-5h').getAttribute('data-tone'), 'warning');
  assert.equal(screen.getByTestId('quota-window-bar-codex-week').getAttribute('data-tone'), 'healthy');
  assert.ok(screen.getByTestId('quota-stale-badge-codex-local'));
  assert.ok(within(codexSection).getByText('Credits'));
  assert.ok(within(codexSection).getByText('37,186.6'));
  assert.ok(within(codexSection).getByText('46m 后重置'));
  assert.ok(within(codexSection).getByText('5天22h 后重置'));

  // Verify Claude MAC balance display & platform badge.
  const claudeMac = screen.getByTestId('quota-provider-section-claude-local');
  assert.equal(screen.getByTestId('quota-platform-badge-claude-local').textContent, 'MAC');
  assert.ok(within(claudeMac).getByText('余额'));
  assert.ok(within(claudeMac).getByText('¥51.89'));
  assert.ok(within(claudeMac).getByText('含赠金'));

  // Verify Claude WIN unsupported muted state strips query params from endpoint and uses WIN badge.
  const claudeWin = screen.getByTestId('quota-provider-section-claude-win-1');
  assert.equal(screen.getByTestId('quota-platform-badge-claude-win-1').textContent, 'WIN');
  assert.ok(screen.getByTestId('quota-muted-state-claude-win-1'));
  assert.ok(within(claudeWin).getByText('中转站未提供余额查询接口'));
  assert.ok(within(claudeWin).getByText('relay.example.com'));
  assert.equal(claudeWin.textContent?.includes('should-hide'), false);

  // Clicking manual refresh calls api.quota.get({ scope: 'all', refresh: true }) and updates view.
  await act(async () => {
    fireEvent.click(screen.getByTestId('quota-refresh-btn'));
  });
  await waitFor(() => {
    assert.ok(within(screen.getByTestId('quota-provider-section-agy-local')).getByText('剩 75%'));
  });
  assert.deepEqual(mockQuotaGet.mock.calls[1]?.[0], { scope: 'all', refresh: true });
});

test('SidebarQuotaPanel renders unconfigured, auth_expired, error states and supports inline retry', async () => {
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
            status: 'ok',
            groups: [
              {
                name: 'Gemini',
                windows: [
                  {
                    id: 'agy-5h',
                    label: '5h',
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

  render(<SidebarQuotaPanel />);

  await waitFor(() => {
    assert.ok(screen.getByTestId('quota-error-state-agy-local'));
  });

  assert.ok(screen.getByText('OAuth Token 已过期，请重新登录'));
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

test('SidebarActivityRail shows low-quota warning dot only when lowestQuotaPercent <= 20', () => {
  const noop = () => undefined;
  const { rerender } = render(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      lowestQuotaPercent={null}
      onSelectMode={noop}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );

  assert.equal(screen.queryByTestId('rail-quota-alert-dot'), null);

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      lowestQuotaPercent={21}
      onSelectMode={noop}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  assert.equal(screen.queryByTestId('rail-quota-alert-dot'), null);

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      lowestQuotaPercent={20}
      onSelectMode={noop}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  const warnDot = screen.getByTestId('rail-quota-alert-dot');
  assert.equal(warnDot.getAttribute('data-severity'), 'warning');
  assert.equal(screen.getByTestId('rail-mode-quota').getAttribute('title'), '额度（最低剩余 20%）');

  rerender(
    <SidebarActivityRail
      activeMode="quota"
      sidebarVisible
      lowestQuotaPercent={8}
      onSelectMode={noop}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  const critDot = screen.getByTestId('rail-quota-alert-dot');
  assert.equal(critDot.getAttribute('data-severity'), 'critical');
  assert.ok(screen.getByTestId('rail-active-bar-quota'));
});

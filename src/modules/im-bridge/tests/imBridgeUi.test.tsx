import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  FeishuBridgeStatusResponse,
  WorkbenchNodeInfo,
} from '@/shared/types';

const mockGetStatus = vi.fn();
const mockUpdateConfig = vi.fn();
const mockTestConnection = vi.fn();
const mockResetOwner = vi.fn();

const MOCK_NODES: WorkbenchNodeInfo[] = [
  {
    id: 'node-mac',
    displayName: 'MacBook Air',
    platform: 'darwin',
    isLocal: true,
    status: 'online',
  },
  {
    id: 'node-xiaoxin',
    displayName: '小新 Linux',
    platform: 'linux',
    isLocal: false,
    status: 'online',
  },
  {
    id: 'node-win',
    displayName: 'Win 台式机',
    platform: 'win32',
    isLocal: false,
    status: 'offline',
  },
];

const MOCK_MIRRORED_NODES: WorkbenchNodeInfo[] = [
  {
    id: 'node-2hop',
    displayName: '远端 2 跳主机',
    platform: 'linux',
    isLocal: false,
    status: 'online',
  },
];

const MOCK_AGENTS = [
  {
    id: 'friday-mac',
    nodeId: 'node-mac',
    name: '阿尔宙斯',
    role: '总控',
    provider: 'agy',
    sessionId: 'sess-mac',
    avatarPokemonId: 493,
    workspaceDir: '/workbench/tasks/_friday',
    launchCwd: '/workbench',
    status: 'active' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
  {
    id: 'friday-xiaoxin',
    nodeId: 'node-xiaoxin',
    name: '骑拉帝纳',
    role: '总控',
    provider: 'claude',
    sessionId: 'sess-xx',
    avatarPokemonId: 487,
    workspaceDir: '/home/friday/tasks/_friday',
    launchCwd: '/home/friday',
    status: 'active' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
  {
    id: 'friday-win',
    nodeId: 'node-win',
    name: '固拉多',
    role: '总控',
    provider: 'codex',
    sessionId: 'sess-win',
    avatarPokemonId: 383,
    workspaceDir: 'D:/workbench/tasks/_friday',
    launchCwd: 'D:/workbench',
    status: 'active' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
  {
    id: 'friday-2hop',
    nodeId: 'node-2hop',
    name: '帕路奇亚',
    role: '总控',
    provider: 'claude',
    sessionId: 'sess-2hop',
    avatarPokemonId: 484,
    workspaceDir: '/srv/tasks/_friday',
    launchCwd: '/srv',
    status: 'active' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
  {
    id: 'friday-2hop-notask',
    nodeId: 'node-2hop-notask',
    nodeName: '无任务 2 跳主机',
    name: '帝牙卢卡',
    role: '总控',
    provider: 'claude',
    sessionId: 'sess-2hop-nt',
    avatarPokemonId: 483,
    workspaceDir: '/srv2/tasks/_friday',
    launchCwd: '/srv2',
    status: 'active' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
];

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node?: { isLocal?: boolean; status?: string } | null) =>
    Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'node-mac',
    nodes: MOCK_NODES,
    mirroredNodes: MOCK_MIRRORED_NODES,
    onlineNodes: MOCK_NODES.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: 'node-mac',
    activeNode: MOCK_NODES[0],
    setActiveNodeId: vi.fn(),
    isLoading: false,
    isLocalNodeId: (id?: string | null) => !id || id === 'node-mac',
    isNodeOffline: (id?: string | null) => id === 'node-win',
    refreshNodes: vi.fn(async () => MOCK_NODES),
    getNodeLabel: (id?: string | null) => MOCK_NODES.find((n) => n.id === id)?.displayName ?? id ?? '本机',
    getNodePlatform: (id?: string | null) => MOCK_NODES.find((n) => n.id === id)?.platform,
  }),
  NodeManagerContent: () => <div data-testid="mock-node-manager" />,
}));

vi.mock('@/modules/agents', () => ({
  isCoordinatorAgent: (agent: { id: string; role: string }) =>
    agent.id === '_friday' || agent.role.trim() === '总控',
  useAgentsOptional: () => ({
    agents: MOCK_AGENTS,
  }),
}));

vi.mock('@/shared/api', () => ({
  ApiRequestError: class ApiRequestError extends Error {
    status: number;
    details?: unknown;
    constructor(message: string, opts: { status: number; details?: unknown }) {
      super(message);
      this.status = opts.status;
      this.details = opts.details;
    }
  },
  api: {
    user: {
      preferences: vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
      savePreferences: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    },
    im: {
      feishu: {
        getStatus: (...args: unknown[]) => mockGetStatus(...args),
        updateConfig: (...args: unknown[]) => mockUpdateConfig(...args),
        testConnection: (...args: unknown[]) => mockTestConnection(...args),
        resetOwner: (...args: unknown[]) => mockResetOwner(...args),
      },
    },
  },
  readApiErrorMessage: (payload: unknown) =>
    payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error?: unknown }).error ?? '')
      : null,
  readApiJson: async (response: Response) => {
    const data = await response.json();
    if (!response.ok) {
      throw new Error((data as { error?: string })?.error || `HTTP ${response.status}`);
    }
    return data;
  },
}));

const { ImBridgeProvider } = await import('@/modules/im-bridge');
const { Settings } = await import('@/modules/settings');

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMacStatus(overrides?: Partial<FeishuBridgeStatusResponse>): FeishuBridgeStatusResponse {
  return {
    ok: true,
    config: {
      platform: 'feishu',
      enabled: true,
      mode: 'lark-cli',
      appId: '',
      hasAppSecret: false,
      appSecretMasked: null,
      ownerOpenId: 'ou_owner_mac',
      ownerName: '黄皮耗子',
      p2pChatId: 'oc_p2p_mac',
      updatedAt: '2026-12-12T08:00:00.000Z',
    },
    coordinator: {
      agentId: 'friday-mac',
      name: '阿尔宙斯',
      avatarPokemonId: 493,
      dmChannelId: 'dm:agent:node-mac:friday-mac__user:global',
    },
    runtime: {
      status: 'connected',
      mode: 'lark-cli',
      botName: '王锦涛的飞书 CLI',
      botOpenId: 'ou_bot_mac',
      connectedAt: '2026-12-12T08:00:00.000Z',
      lastError: null,
      lastEventAt: null,
    },
    ...overrides,
  };
}

function makeXiaoxinStatus(overrides?: Partial<FeishuBridgeStatusResponse>): FeishuBridgeStatusResponse {
  return {
    ok: true,
    config: {
      platform: 'feishu',
      enabled: true,
      mode: 'sdk',
      appId: 'cli_xiaoxin_123',
      hasAppSecret: true,
      appSecretMasked: '****9999',
      ownerOpenId: 'ou_owner_xx',
      ownerName: '黄皮耗子',
      p2pChatId: 'oc_p2p_xx',
      updatedAt: '2026-12-12T08:00:00.000Z',
    },
    coordinator: {
      agentId: 'friday-xiaoxin',
      name: '骑拉帝纳',
      avatarPokemonId: 487,
      dmChannelId: 'dm:agent:node-xiaoxin:friday-xiaoxin__user:global',
    },
    runtime: {
      status: 'connected',
      mode: 'sdk',
      botName: '骑拉帝纳',
      botOpenId: 'ou_bot_xx',
      connectedAt: '2026-12-12T08:00:00.000Z',
      lastError: null,
      lastEventAt: null,
    },
    ...overrides,
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('node-mac');
  mockGetStatus.mockReset();
  mockUpdateConfig.mockReset();
  mockTestConnection.mockReset();
  mockResetOwner.mockReset();

  mockGetStatus.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-xiaoxin') {
      return makeJsonResponse(makeXiaoxinStatus());
    }
    return makeJsonResponse(makeMacStatus());
  });
});

afterEach(() => {
  setCurrentSelfPeerId('');
  cleanup();
});

describe('FRIDAY v3.2.0 Multi-node Feishu Coordinator 1v1 Settings Tab', () => {
  test('renders three-state node cards (local, direct-online, offline, indirect 2-hop) with zero proxy calls for offline/2-hop and masked secrets', async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <ImBridgeProvider>
          <Settings isOpen onClose={() => undefined} initialTab="im" />
        </ImBridgeProvider>
      </I18nextProvider>,
    );

    const tab = await screen.findByTestId('im-bridge-settings-tab');
    assert.ok(tab);

    // Local Mac card & direct-online Xiaoxin card fetch status and display live bot + 1v1 target.
    const macCard = screen.getByTestId('im-feishu-node-card-node-mac');
    const xxCard = screen.getByTestId('im-feishu-node-card-node-xiaoxin');
    const winCard = screen.getByTestId('im-feishu-node-card-node-win');
    const twoHopCard = screen.getByTestId('im-feishu-node-card-node-2hop');

    await waitFor(() => {
      assert.ok(within(macCard).getByTestId('im-feishu-status-badge-node-mac').textContent?.includes('已连接 · 王锦涛的飞书 CLI'));
      assert.ok(within(xxCard).getByTestId('im-feishu-status-badge-node-xiaoxin').textContent?.includes('已连接 · 骑拉帝纳'));
    });

    assert.ok(within(macCard).getByTestId('im-feishu-binding-target-node-mac').textContent?.includes('黄皮耗子 ↔ 阿尔宙斯 1v1 私聊'));
    assert.ok(within(xxCard).getByTestId('im-feishu-binding-target-node-xiaoxin').textContent?.includes('黄皮耗子 ↔ 骑拉帝纳 1v1 私聊'));

    // App Secret input NEVER exposes plaintext; only masked placeholder.
    const xxSecretInput = within(xxCard).getByTestId('im-feishu-app-secret-input-node-xiaoxin') as HTMLInputElement;
    assert.equal(xxSecretInput.value, '');
    assert.ok(xxSecretInput.placeholder.includes('****9999'));
    assert.ok(xxSecretInput.placeholder.includes('留空保留'));

    // Offline & 2-hop cards are strictly read-only with clear badges, coordinator names, and ZERO HTTP requests / alerts.
    assert.equal(winCard.getAttribute('data-node-reachability'), 'offline');
    assert.equal(within(winCard).getByTestId('im-feishu-node-readonly-badge-node-win').textContent, '离线');
    assert.ok(within(winCard).getByTestId('im-feishu-binding-target-node-win').textContent?.includes('固拉多 1v1 私聊'));
    assert.equal(within(winCard).queryByRole('switch'), null);
    assert.equal(within(winCard).queryByRole('alert'), null);

    assert.equal(twoHopCard.getAttribute('data-node-reachability'), 'indirect');
    assert.equal(within(twoHopCard).getByTestId('im-feishu-node-readonly-badge-node-2hop').textContent, '需直连配对后配置');
    assert.ok(within(twoHopCard).getByTestId('im-feishu-binding-target-node-2hop').textContent?.includes('帕路奇亚 1v1 私聊'));
    assert.equal(within(twoHopCard).queryByRole('switch'), null);
    assert.equal(within(twoHopCard).queryByRole('alert'), null);

    // Ensure getStatus was NEVER called for offline `node-win` or 2-hop nodes (`node-2hop` / `node-2hop-notask`).
    const noTaskTwoHopCard = screen.getByTestId('im-feishu-node-card-node-2hop-notask');
    assert.equal(noTaskTwoHopCard.getAttribute('data-node-reachability'), 'indirect');
    assert.equal(
      within(noTaskTwoHopCard).getByTestId('im-feishu-node-readonly-badge-node-2hop-notask').textContent,
      '需直连配对后配置',
    );
    assert.ok(within(noTaskTwoHopCard).getByText('无任务 2 跳主机'));
    assert.ok(within(noTaskTwoHopCard).getByTestId('im-feishu-binding-target-node-2hop-notask').textContent?.includes('帝牙卢卡 1v1 私聊'));
    assert.equal(within(noTaskTwoHopCard).queryByRole('switch'), null);

    const requestedNodeIds = mockGetStatus.mock.calls.map((call) => call[0]);
    assert.equal(requestedNodeIds.includes('node-win'), false);
    assert.equal(requestedNodeIds.includes('node-2hop'), false);
    assert.equal(requestedNodeIds.includes('node-2hop-notask'), false);
    assert.equal(requestedNodeIds.includes('node-xiaoxin'), true);

    // Legacy group-binding controls are completely gone.
    assert.equal(screen.queryByTestId('im-feishu-sync-all-btn'), null);
  });

  test('proxy toggle preserves secret, blank App Secret is omitted on Test & Save, failed test blocks save, and Reset Owner works', async () => {
    let currentXiaoxin = makeXiaoxinStatus();
    mockGetStatus.mockImplementation(async (nodeId?: string) => {
      if (nodeId === 'node-xiaoxin') return makeJsonResponse(currentXiaoxin);
      return makeJsonResponse(makeMacStatus());
    });
    mockUpdateConfig.mockImplementation(async (patch: Record<string, unknown>, nodeId?: string) => {
      if (nodeId === 'node-xiaoxin') {
        currentXiaoxin = {
          ...currentXiaoxin,
          config: { ...currentXiaoxin.config, ...patch },
          runtime: {
            ...currentXiaoxin.runtime,
            status: (patch.enabled ?? currentXiaoxin.config.enabled) ? 'connected' : 'disabled',
          },
        };
        return makeJsonResponse(currentXiaoxin);
      }
      return makeJsonResponse(makeMacStatus());
    });
    mockResetOwner.mockImplementation(async (nodeId?: string) => {
      assert.equal(nodeId, 'node-xiaoxin');
      currentXiaoxin = {
        ...currentXiaoxin,
        config: {
          ...currentXiaoxin.config,
          ownerOpenId: '',
          ownerName: '',
          p2pChatId: null,
        },
      };
      return makeJsonResponse(currentXiaoxin);
    });

    const onClose = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <ImBridgeProvider>
          <Settings isOpen onClose={onClose} initialTab="im" />
        </ImBridgeProvider>
      </I18nextProvider>,
    );

    const xxCard = await screen.findByTestId('im-feishu-node-card-node-xiaoxin');
    await waitFor(() => {
      assert.equal(
        (within(xxCard).getByTestId('im-feishu-app-id-input-node-xiaoxin') as HTMLInputElement).value,
        'cli_xiaoxin_123',
      );
    });

    // 1. Toggling enabled sends ONLY `{ enabled: false }` to remote peer (never touches appSecret).
    fireEvent.click(within(xxCard).getByTestId('im-feishu-enabled-toggle-node-xiaoxin'));
    await waitFor(() => {
      assert.equal(mockUpdateConfig.mock.calls.length, 1);
    });
    assert.deepEqual(mockUpdateConfig.mock.calls[0], [{ enabled: false }, 'node-xiaoxin']);

    // 2. Failed test blocks updateConfig and displays inline alert.
    mockTestConnection.mockResolvedValueOnce(
      makeJsonResponse({ ok: false, error: '无效的 App ID' }, 400),
    );
    fireEvent.change(within(xxCard).getByTestId('im-feishu-app-id-input-node-xiaoxin'), {
      target: { value: 'cli_bad_id' },
    });
    fireEvent.click(within(xxCard).getByTestId('im-feishu-test-save-btn-node-xiaoxin'));
    await waitFor(() => {
      assert.ok(within(xxCard).getByTestId('im-feishu-error-node-xiaoxin').textContent?.includes('无效的 App ID'));
    });
    assert.equal(mockUpdateConfig.mock.calls.length, 1);

    // 3. Successful Test & Save with empty App Secret omits `appSecret` from both test & updateConfig payloads.
    mockTestConnection.mockResolvedValueOnce(
      makeJsonResponse({ ok: true, botName: '骑拉帝纳', botOpenId: 'ou_bot_xx' }),
    );
    fireEvent.change(within(xxCard).getByTestId('im-feishu-app-id-input-node-xiaoxin'), {
      target: { value: 'cli_xiaoxin_v2' },
    });
    fireEvent.click(within(xxCard).getByTestId('im-feishu-test-save-btn-node-xiaoxin'));
    await waitFor(() => {
      assert.equal(mockUpdateConfig.mock.calls.length, 2);
      assert.ok(within(xxCard).getByTestId('im-feishu-action-notice-node-xiaoxin').textContent?.includes('测试通过并已保存 · 骑拉帝纳'));
    });
    const savedPatch = mockUpdateConfig.mock.calls[1]?.[0] as Record<string, unknown>;
    assert.equal(savedPatch.mode, 'sdk');
    assert.equal(savedPatch.appId, 'cli_xiaoxin_v2');
    assert.equal('appSecret' in savedPatch, false);
    assert.equal(mockUpdateConfig.mock.calls[1]?.[1], 'node-xiaoxin');

    // 4. Reset Owner clears owner display and switches to auto-claim prompt while preserving appId & hasAppSecret.
    fireEvent.click(within(xxCard).getByTestId('im-feishu-reset-owner-btn-node-xiaoxin'));
    await waitFor(() => {
      assert.equal(mockResetOwner.mock.calls.length, 1);
      assert.ok(within(xxCard).getByTestId('im-feishu-owner-status-node-xiaoxin').textContent?.includes('启用后在飞书给机器人发一条私聊自动认主'));
    });
    assert.equal(
      (within(xxCard).getByTestId('im-feishu-app-id-input-node-xiaoxin') as HTMLInputElement).value,
      'cli_xiaoxin_v2',
    );
    assert.ok(
      (within(xxCard).getByTestId('im-feishu-app-secret-input-node-xiaoxin') as HTMLInputElement).placeholder.includes('****9999'),
    );

    // 5. Escape closes Settings dialog cleanly.
    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(onClose.mock.calls.length, 1);
  });

  test('Gate 1 fixes (P1-3, P1-4, P2-2): renders reconnecting as amber, surfaces local GET /status errors, discards stale in-flight refresh, and blocks empty SDK App ID', async () => {
    // 1. P1-3: `status: 'reconnecting', state: 'connecting'` renders amber 「重连中…」 instead of red 「连接异常」.
    mockGetStatus.mockImplementation(async (nodeId?: string) => {
      if (nodeId === 'node-xiaoxin') {
        return makeJsonResponse(
          makeXiaoxinStatus({
            runtime: {
              status: 'reconnecting',
              state: 'connecting',
              mode: 'sdk',
              botName: '骑拉帝纳',
              botOpenId: 'ou_bot_xx',
              connectedAt: null,
              lastError: null,
              lastEventAt: null,
            },
          }),
        );
      }
      // P1-4: Local GET /status failure must surface visibly as role="alert" on local card (never silently swallowed).
      return makeJsonResponse({ ok: false, error: '本机飞书服务启动失败' }, 500);
    });

    render(
      <I18nextProvider i18n={i18n}>
        <ImBridgeProvider>
          <Settings isOpen onClose={() => undefined} initialTab="im" />
        </ImBridgeProvider>
      </I18nextProvider>,
    );

    const macCard = await screen.findByTestId('im-feishu-node-card-node-mac');
    const xxCard = await screen.findByTestId('im-feishu-node-card-node-xiaoxin');

    await waitFor(() => {
      assert.ok(within(macCard).getByTestId('im-feishu-error-node-mac').textContent?.includes('本机飞书服务启动失败'));
      const xxBadge = within(xxCard).getByTestId('im-feishu-status-badge-node-xiaoxin');
      assert.ok(xxBadge.textContent?.includes('重连中…'));
      assert.equal(xxBadge.className.includes('text-destructive'), false);
      assert.ok(xxBadge.className.includes('text-amber-600'));
    });

    // 2. P2-2: Clearing SDK App ID is blocked client-side before testConnection/updateConfig.
    fireEvent.change(within(xxCard).getByTestId('im-feishu-app-id-input-node-xiaoxin'), {
      target: { value: '   ' },
    });
    fireEvent.click(within(xxCard).getByTestId('im-feishu-test-save-btn-node-xiaoxin'));
    assert.ok(within(xxCard).getByTestId('im-feishu-error-node-xiaoxin').textContent?.includes('App ID'));
    assert.equal(mockTestConnection.mock.calls.length, 0);
    assert.equal(mockUpdateConfig.mock.calls.length, 0);

    // 3. P1-4: A slow in-flight GET /status started before toggling enabled must NOT overwrite the newer toggle result.
    let resolveSlowRefresh!: (resp: Response) => void;
    mockGetStatus.mockImplementation((nodeId?: string) => {
      if (nodeId === 'node-xiaoxin') {
        return new Promise<Response>((resolve) => {
          resolveSlowRefresh = resolve;
        });
      }
      return Promise.resolve(makeJsonResponse(makeMacStatus()));
    });
    mockUpdateConfig.mockResolvedValueOnce(
      makeJsonResponse(
        makeXiaoxinStatus({
          config: { ...makeXiaoxinStatus().config, enabled: false },
          runtime: { status: 'disabled', state: 'disabled', mode: 'sdk', botName: '骑拉帝纳' },
        }),
      ),
    );

    // Trigger refresh (starts slow in-flight GET /status for node-xiaoxin)
    fireEvent.click(screen.getByTestId('im-feishu-refresh-all-btn'));
    // Immediately toggle switch OFF while slow refresh is still in-flight
    fireEvent.click(within(xxCard).getByTestId('im-feishu-enabled-toggle-node-xiaoxin'));
    await waitFor(() => {
      assert.equal(
        within(xxCard).getByTestId('im-feishu-enabled-toggle-node-xiaoxin').getAttribute('aria-checked'),
        'false',
      );
    });

    // Now resolve the stale slow GET /status with old `enabled: true`
    resolveSlowRefresh(makeJsonResponse(makeXiaoxinStatus({ config: { ...makeXiaoxinStatus().config, enabled: true } })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      within(xxCard).getByTestId('im-feishu-enabled-toggle-node-xiaoxin').getAttribute('aria-checked'),
      'false',
    );
  });
});

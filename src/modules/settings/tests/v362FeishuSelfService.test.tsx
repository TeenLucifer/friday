import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { ImBridgeProvider } from '@/modules/im-bridge';
import ImBridgeSettingsTab from '@/modules/settings/tabs/ImBridgeSettingsTab';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  FeishuBridgeStatusResponse,
  WorkbenchNodeInfo,
} from '@/shared/types';

const mockGetStatus = vi.fn();
const mockUpdateConfig = vi.fn();
const mockTestConnection = vi.fn();
const mockResetOwner = vi.fn();
const mockAuthenticatedFetch = vi.fn();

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
];

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node?: { isLocal?: boolean; status?: string } | null) =>
    Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'node-mac',
    nodes: MOCK_NODES,
    mirroredNodes: [],
    onlineNodes: MOCK_NODES,
    activeNodeId: 'node-mac',
    activeNode: MOCK_NODES[0],
    setActiveNodeId: vi.fn(),
    isLoading: false,
    isLocalNodeId: (id?: string | null) => !id || id === 'node-mac',
    isNodeOffline: () => false,
    refreshNodes: vi.fn(async () => MOCK_NODES),
    getNodeLabel: (id?: string | null) => MOCK_NODES.find((n) => n.id === id)?.displayName ?? id ?? '本机',
    getNodePlatform: (id?: string | null) => MOCK_NODES.find((n) => n.id === id)?.platform,
  }),
}));

vi.mock('@/modules/agents', () => ({
  isCoordinatorAgent: (agent: { id: string; role: string }) =>
    agent.id === '_friday' || agent.role.trim() === '总控',
  useAgentsOptional: () => ({
    agents: MOCK_AGENTS,
  }),
}));

vi.mock('@/shared/api', () => {
  class MockApiRequestError extends Error {
    readonly code?: string;
    readonly details?: unknown;
    readonly status: number;

    constructor(message: string, opts: { code?: string; details?: unknown; status: number }) {
      super(message);
      this.name = 'ApiRequestError';
      this.code = opts.code;
      this.details = opts.details;
      this.status = opts.status;
    }
  }

  return {
    ApiRequestError: MockApiRequestError,
    authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args),
    api: {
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
        throw new MockApiRequestError(
          (data as { error?: string })?.error || `HTTP ${response.status}`,
          {
            code: (data as { code?: string })?.code,
            details: (data as { details?: unknown })?.details,
            status: response.status,
          },
        );
      }
      return data;
    },
  };
});

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeStatus(overrides: {
  enabled?: boolean;
  mode?: 'sdk' | 'lark-cli';
  appId?: string;
  hasAppSecret?: boolean;
  ownerOpenId?: string;
  ownerName?: string;
  p2pChatId?: string;
  coordinatorName?: string;
  connected?: boolean;
}): FeishuBridgeStatusResponse {
  const enabled = overrides.enabled ?? false;
  return {
    ok: true,
    config: {
      platform: 'feishu',
      enabled,
      mode: overrides.mode ?? 'sdk',
      appId: overrides.appId ?? '',
      hasAppSecret: overrides.hasAppSecret ?? false,
      appSecretMasked: overrides.hasAppSecret ? 'sec••••••999' : '',
      ownerOpenId: overrides.ownerOpenId ?? '',
      ownerName: overrides.ownerName ?? '',
      p2pChatId: overrides.p2pChatId ?? '',
      updatedAt: '2026-12-29T00:00:00.000Z',
    },
    coordinator: {
      agentId: 'friday-mac',
      name: overrides.coordinatorName ?? '阿尔宙斯',
      avatarPokemonId: 493,
      dmChannelId: 'dm:agent:node-mac:friday-mac__user:global',
    },
    runtime: {
      status: enabled ? (overrides.connected ? 'connected' : 'connecting') : 'disabled',
      state: enabled ? (overrides.connected ? 'connected' : 'connecting') : 'disconnected',
      connected: Boolean(enabled && overrides.connected),
      mode: overrides.mode ?? 'sdk',
      botName: enabled ? '阿尔宙斯 Bot' : null,
      botOpenId: enabled ? 'ou_bot_1' : null,
      connectedAt: enabled && overrides.connected ? '2026-12-29T00:00:00.000Z' : null,
      lastError: null,
      lastEventAt: null,
      larkCliAvailable: true,
      larkCliBotReady: true,
      ownerOpenId: overrides.ownerOpenId || null,
      ownerName: overrides.ownerName || null,
    },
  };
}

function renderTab() {
  return render(
    <I18nextProvider i18n={i18n}>
      <ImBridgeProvider>
        <ImBridgeSettingsTab />
      </ImBridgeProvider>
    </I18nextProvider>,
  );
}

describe('FRIDAY v3.6.2 ImBridgeSettingsTab Self-Service UI', () => {
  const clipboardWriteText = vi.fn(async () => undefined);

  beforeEach(() => {
    setCurrentSelfPeerId('node-mac');
    mockGetStatus.mockReset();
    mockUpdateConfig.mockReset();
    mockTestConnection.mockReset();
    mockResetOwner.mockReset();
    mockAuthenticatedFetch.mockReset();
    clipboardWriteText.mockReset();
    clipboardWriteText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteText },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test('Self-service wizard fetches setup template, lists im.message.receive_v1, and copies minimal 1v1 permissions JSON with zero group scopes', async () => {
    mockGetStatus.mockImplementation(async (nodeId?: string) =>
      makeJsonResponse(
        nodeId === 'node-xiaoxin'
          ? makeStatus({ appId: 'cli_xiaoxin_only', coordinatorName: '骑拉帝纳' })
          : makeStatus({ appId: 'cli_mac_only', coordinatorName: '阿尔宙斯' }),
      ),
    );

    const serverTemplate = {
      schemaVersion: 'v3.6.2',
      platform: 'feishu',
      positioning: 'coordinator_1v1_only',
      summary: '严守 1v1 总控直连私聊定位',
      permissionsJson: {
        scopes: {
          tenant: [
            'im:message',
            'im:message.p2p_msg:readonly',
            'im:message:send_as_bot',
            'im:resource',
            'contact:user.base:readonly',
          ],
          user: [],
        },
      },
      permissionsJsonText: JSON.stringify(
        {
          scopes: {
            tenant: [
              'im:message',
              'im:message.p2p_msg:readonly',
              'im:message:send_as_bot',
              'im:resource',
              'contact:user.base:readonly',
            ],
            user: [],
          },
        },
        null,
        2,
      ),
      requiredEvents: [
        {
          eventType: 'im.message.receive_v1',
          title: '接收消息 v2.0',
          deliveryMode: 'websocket',
          required: true,
          description: '长连接接收单聊消息',
        },
      ],
      steps: [
        { step: 1, title: '创建独立自建应用', description: '每台机器独立 App ID' },
      ],
      notes: [],
    };

    mockAuthenticatedFetch.mockResolvedValueOnce(
      makeJsonResponse({ ok: true, template: serverTemplate }),
    );

    renderTab();

    await waitFor(() => {
      expect(screen.getByTestId('im-feishu-setup-wizard-toggle')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('im-feishu-setup-wizard-toggle'));

    await waitFor(() => {
      expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
        '/api/im/feishu/setup-template',
        expect.objectContaining({ method: 'GET' }),
      );
      expect(screen.getByTestId('im-feishu-setup-wizard')).toBeTruthy();
      expect(screen.getByTestId('im-feishu-wizard-event-im.message.receive_v1')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('im-feishu-copy-permissions-btn'));

    await waitFor(() => {
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('im-feishu-copy-permissions-btn').textContent).toContain('已复制权限 JSON');
    });

    const copiedText = String((clipboardWriteText.mock.calls[0] as unknown[] | undefined)?.[0] ?? '');
    const parsed = JSON.parse(copiedText) as { scopes: { tenant: string[]; user: string[] } };
    expect(parsed.scopes.tenant).toContain('im:message.p2p_msg:readonly');
    expect(parsed.scopes.tenant.some((s) => s.includes('group'))).toBe(false);
  });

  test('Shows real-time cross-node same-App-ID conflict banner, surfaces backend 409 FEISHU_APP_ID_CONFLICT, and supports deliberate force save', async () => {
    mockGetStatus.mockImplementation(async (nodeId?: string) =>
      makeJsonResponse(
        nodeId === 'node-xiaoxin'
          ? makeStatus({
              enabled: true,
              appId: 'cli_shared_888',
              hasAppSecret: true,
              coordinatorName: '骑拉帝纳',
              connected: true,
            })
          : makeStatus({
              enabled: false,
              appId: '',
              hasAppSecret: false,
              coordinatorName: '阿尔宙斯',
            }),
      ),
    );

    mockTestConnection.mockResolvedValueOnce(
      makeJsonResponse({ ok: true, reachable: true, botName: '阿尔宙斯 Bot' }),
    );

    // First updateConfig returns 409 conflict; second (with force: true) succeeds.
    mockUpdateConfig
      .mockResolvedValueOnce(
        makeJsonResponse(
          {
            ok: false,
            code: 'FEISHU_APP_ID_CONFLICT',
            error: '远端节点「小新 Linux」已启用并绑定相同 App ID（cli_shared_888）',
            details: {
              conflicts: [
                {
                  scope: 'remote',
                  appId: 'cli_shared_888',
                  nodeId: 'node-xiaoxin',
                  nodeName: '小新 Linux',
                  enabled: true,
                  mode: 'sdk',
                  detail: '远端节点「小新 Linux」已启用并绑定相同 App ID（cli_shared_888）',
                },
              ],
            },
          },
          409,
        ),
      )
      .mockResolvedValueOnce(
        makeJsonResponse(
          makeStatus({
            enabled: false,
            appId: 'cli_shared_888',
            hasAppSecret: true,
            coordinatorName: '阿尔宙斯',
          }),
        ),
      );

    renderTab();

    await waitFor(() => {
      const remoteInput = screen.getByTestId('im-feishu-app-id-input-node-xiaoxin') as HTMLInputElement;
      expect(remoteInput.value).toBe('cli_shared_888');
    });

    // Type conflicting App ID into local MacBook Air card (including IME composition + Safari Enter submit guard).
    const localInput = screen.getByTestId('im-feishu-app-id-input-node-mac') as HTMLInputElement;
    fireEvent.compositionStart(localInput);
    fireEvent.change(localInput, { target: { value: 'cli_shared_888' } });
    const midImeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    localInput.dispatchEvent(midImeEnter);
    expect(midImeEnter.defaultPrevented).toBe(true);
    fireEvent.compositionEnd(localInput);
    const safariPostImeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    localInput.dispatchEvent(safariPostImeEnter);
    expect(safariPostImeEnter.defaultPrevented).toBe(true);
    expect(mockTestConnection).not.toHaveBeenCalled();

    // Real-time client conflict warning appears before submitting.
    await waitFor(() => {
      const banner = screen.getByTestId('im-feishu-conflict-banner-node-mac');
      expect(banner.textContent).toContain('小新 Linux');
      expect(banner.textContent).toContain('cli_shared_888');
    });

    // Submit form -> hits backend 409 -> shows deliberate force-save button.
    fireEvent.change(screen.getByTestId('im-feishu-app-secret-input-node-mac'), {
      target: { value: 'sec_secret_for_mac' },
    });
    fireEvent.click(screen.getByTestId('im-feishu-test-save-btn-node-mac'));

    await waitFor(() => {
      expect(screen.getByTestId('im-feishu-force-save-btn-node-mac')).toBeTruthy();
    });

    // Click deliberate force-save button -> retries with force: true.
    fireEvent.click(screen.getByTestId('im-feishu-force-save-btn-node-mac'));

    await waitFor(() => {
      expect(mockUpdateConfig).toHaveBeenCalledTimes(2);
      expect(mockUpdateConfig.mock.calls[1]?.[0]).toEqual(
        expect.objectContaining({
          mode: 'sdk',
          appId: 'cli_shared_888',
          appSecret: 'sec_secret_for_mac',
          force: true,
        }),
      );
      expect(screen.getByTestId('im-feishu-action-notice-node-mac').textContent).toContain('已强制保存配置');
    });
  });

  test('Self-test message button respects 1v1 owner binding preconditions and proxies remote node calls accurately', async () => {
    mockGetStatus.mockImplementation(async (nodeId?: string) =>
      makeJsonResponse(
        nodeId === 'node-xiaoxin'
          ? makeStatus({
              enabled: true,
              appId: 'cli_xiaoxin_bound',
              hasAppSecret: true,
              ownerOpenId: 'ou_owner_xx',
              ownerName: '黄皮耗子',
              p2pChatId: 'oc_p2p_xx_9999',
              coordinatorName: '骑拉帝纳',
              connected: true,
            })
          : makeStatus({
              enabled: true,
              appId: 'cli_mac_unbound',
              hasAppSecret: true,
              ownerOpenId: '',
              p2pChatId: '',
              coordinatorName: '阿尔宙斯',
              connected: true,
            }),
      ),
    );

    mockAuthenticatedFetch.mockResolvedValueOnce(
      makeJsonResponse({
        ok: true,
        messageId: 'om_self_test_xx_1',
        sentAt: '2026-12-29T01:00:00.000Z',
        chatIdMasked: 'oc_p2p…9999',
        coordinatorName: '骑拉帝纳',
        ownerName: '黄皮耗子',
      }),
    );

    renderTab();

    await waitFor(() => {
      const localBtn = screen.getByTestId('im-feishu-test-message-btn-node-mac') as HTMLButtonElement;
      const remoteBtn = screen.getByTestId('im-feishu-test-message-btn-node-xiaoxin') as HTMLButtonElement;
      expect(localBtn.disabled).toBe(true);
      expect(remoteBtn.disabled).toBe(false);
    });

    fireEvent.click(screen.getByTestId('im-feishu-test-message-btn-node-xiaoxin'));

    await waitFor(() => {
      expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
        '/api/nodes/node-xiaoxin/proxy/api/im/feishu/test-message',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(screen.getByTestId('im-feishu-action-notice-node-xiaoxin').textContent).toContain(
        'oc_p2p…9999 · 骑拉帝纳',
      );
    });
  });

  test('Sanitized diagnostics panel renders checks, copies sanitized JSON, and triggers JSON download', async () => {
    mockGetStatus.mockImplementation(async (nodeId?: string) =>
      makeJsonResponse(
        nodeId === 'node-xiaoxin'
          ? makeStatus({ appId: 'cli_xx_diag', coordinatorName: '骑拉帝纳' })
          : makeStatus({
              enabled: true,
              appId: 'cli_mac_diag',
              hasAppSecret: true,
              ownerOpenId: 'ou_mac_owner',
              ownerName: '黄皮耗子',
              p2pChatId: 'oc_p2p_mac_1234',
              coordinatorName: '阿尔宙斯',
              connected: true,
            }),
      ),
    );

    const mockReport = {
      schemaVersion: 'v3.6.2',
      generatedAt: '2026-12-29T02:00:00.000Z',
      platform: 'feishu',
      positioning: 'coordinator_1v1_only',
      sanitized: true,
      node: {
        nodeId: 'node-mac',
        nodeLabel: 'Mac',
        osPlatform: 'darwin',
        nodeVersion: 'v22.0.0',
      },
      config: {
        enabled: true,
        mode: 'sdk',
        appId: 'cli_mac_diag',
        hasAppSecret: true,
        appSecretStatus: 'configured',
        ownerBound: true,
        ownerName: '黄皮耗子',
        ownerOpenIdMasked: 'ou_mac…wner',
        p2pChatBound: true,
        p2pChatIdMasked: 'oc_p2p…1234',
        updatedAt: '2026-12-29T00:00:00.000Z',
      },
      coordinator: {
        bound: true,
        agentId: 'friday-mac',
        name: '阿尔宙斯',
        dmChannelBound: true,
      },
      runtime: {
        status: 'connected',
        state: 'connected',
        connected: true,
        botName: '阿尔宙斯 Bot',
        botOpenIdMasked: 'ou_bot…0001',
        connectedAt: '2026-12-29T00:00:00.000Z',
        lastEventAt: null,
        lastError: null,
        larkCliAvailable: true,
        larkCliBotReady: true,
      },
      checks: [
        { id: 'bridge_enabled', label: '飞书 1v1 桥接开关', status: 'pass', detail: '已开启' },
        { id: 'credentials_ready', label: '应用凭据完整性', status: 'pass', detail: '已配置 App ID 与 App Secret' },
        { id: 'coordinator_ready', label: '本端总控绑定', status: 'pass', detail: '已定位总控「阿尔宙斯」' },
        { id: 'owner_claimed', label: '老板 1v1 认主状态', status: 'pass', detail: '已完成认主' },
        { id: 'connection_live', label: '飞书长连接运行态', status: 'pass', detail: '长连接正常' },
        { id: 'app_id_uniqueness', label: '同 App ID 重复绑定检查', status: 'pass', detail: '无冲突' },
      ],
      conflicts: [],
      recentEvents: [],
    };

    mockAuthenticatedFetch.mockResolvedValueOnce(
      makeJsonResponse({ ok: true, diagnostics: mockReport }),
    );

    const origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createObjectUrlSpy = vi.fn(() => 'blob:mock-diag');
    const revokeObjectUrlSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlSpy,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlSpy,
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    try {
      renderTab();

      await waitFor(() => {
        expect(screen.getByTestId('im-feishu-diagnostics-btn-node-mac')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('im-feishu-diagnostics-btn-node-mac'));

      await waitFor(() => {
        expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
          '/api/im/feishu/diagnostics',
          expect.objectContaining({ method: 'GET' }),
        );
        const panel = screen.getByTestId('im-feishu-diagnostics-panel-node-mac');
        expect(panel.textContent).toContain('不含明文密钥 / Token');
        expect(within(panel).getByTestId('im-feishu-diagnostic-check-app_id_uniqueness-node-mac')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('im-feishu-diagnostics-copy-btn-node-mac'));
      await waitFor(() => {
        expect(clipboardWriteText).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('im-feishu-diagnostics-copy-btn-node-mac').textContent).toContain('已复制 JSON');
      });

      const copiedDiag = String((clipboardWriteText.mock.calls[0] as unknown[] | undefined)?.[0] ?? '');
      expect(JSON.parse(copiedDiag).sanitized).toBe(true);

      fireEvent.click(screen.getByTestId('im-feishu-diagnostics-download-btn-node-mac'));
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('im-feishu-action-notice-node-mac').textContent).toContain(
        'friday-feishu-diagnostics-',
      );
      expect(revokeObjectUrlSpy).toBeDefined();
    } finally {
      if (origCreateObjectURL) {
        Object.defineProperty(URL, 'createObjectURL', origCreateObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).createObjectURL;
      }
      if (origRevokeObjectURL) {
        Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectURL);
      } else {
        delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
      }
    }
  });
});

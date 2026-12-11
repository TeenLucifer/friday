import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import type {
  FeishuBridgeStatusResponse,
  GroupChannelSummary,
  ImChannelBinding,
} from '@/shared/types';

const mockGetStatus = vi.fn();
const mockUpdateConfig = vi.fn();
const mockTestConnection = vi.fn();
const mockListChats = vi.fn();
const mockCreateBinding = vi.fn();
const mockUpdateBinding = vi.fn();
const mockDeleteBinding = vi.fn();
const mockSyncChannel = vi.fn();
const mockSyncAllProjects = vi.fn();

vi.mock('@/shared/api', () => ({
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
        listChats: (...args: unknown[]) => mockListChats(...args),
        createBinding: (...args: unknown[]) => mockCreateBinding(...args),
        updateBinding: (...args: unknown[]) => mockUpdateBinding(...args),
        deleteBinding: (...args: unknown[]) => mockDeleteBinding(...args),
        syncChannel: (...args: unknown[]) => mockSyncChannel(...args),
        syncAllProjects: (...args: unknown[]) => mockSyncAllProjects(...args),
      },
    },
  },
  readApiErrorMessage: (payload: unknown) =>
    payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error?: unknown }).error ?? '')
      : null,
  readApiJson: async (response: Response) => response.json(),
}));

const { FeishuChannelSyncButton, ImBridgeProvider } = await import('@/modules/im-bridge');
const { Settings } = await import('@/modules/settings');

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeStatus(overrides?: Partial<FeishuBridgeStatusResponse>): FeishuBridgeStatusResponse {
  return {
    ok: true,
    config: {
      platform: 'feishu',
      enabled: true,
      mode: 'lark-cli',
      appId: 'cli_existing_123',
      hasAppSecret: true,
      appSecretMasked: '****9999',
      ownerOpenId: 'ou_owner_1',
      ownerName: '测试用户',
      defaultSyncMode: 'all',
      p2pTargetChannelId: 'group',
      p2pChatId: 'oc_p2p_1',
    },
    runtime: {
      state: 'connected',
      connected: true,
      mode: 'lark-cli',
      botName: '测试用户的飞书 CLI',
      botOpenId: 'ou_bot_1',
      larkCliAvailable: true,
      larkCliBotReady: true,
      larkCliOwnerOpenId: 'ou_owner_1',
      larkCliOwnerName: '测试用户',
      lastError: null,
    },
    bindings: [],
    ...overrides,
  };
}

const SAMPLE_PROJECT_CHANNEL: GroupChannelSummary = {
  id: 'project:local:adas-development',
  kind: 'group',
  title: 'ADAS 开发 · 项目群',
  participants: [],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T12:00:00.000Z',
  lastMessageSortKey: '0000001765022400000:msg-10',
  lastMessagePreview: '进度更新',
  lastMessageAt: '2026-12-06T12:00:00.000Z',
  lastSenderName: 'ADAS PM',
  unreadCount: 0,
};

const SAMPLE_DM_CHANNEL: GroupChannelSummary = {
  id: 'dm:session:local:pet-collar:sess-ops__user:local',
  kind: 'dm',
  title: '运营 1 号',
  participants: [],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T12:00:00.000Z',
  lastMessageSortKey: '0000001765022400001:msg-11',
  lastMessagePreview: '调研完成',
  lastMessageAt: '2026-12-06T12:00:00.000Z',
  lastSenderName: '运营 1 号',
  unreadCount: 0,
};

beforeEach(() => {
  mockGetStatus.mockReset();
  mockUpdateConfig.mockReset();
  mockTestConnection.mockReset();
  mockListChats.mockReset();
  mockCreateBinding.mockReset();
  mockUpdateBinding.mockReset();
  mockDeleteBinding.mockReset();
  mockSyncChannel.mockReset();
  mockSyncAllProjects.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('Feishu IM Bridge Settings Tab', () => {
  test('renders minimalist main screen by default and reveals SDK/test/save controls inside collapsible Advanced Settings', async () => {
    const initialStatus = makeStatus();
    mockGetStatus.mockResolvedValue(makeJsonResponse(initialStatus));
    mockUpdateConfig.mockImplementation(async (patch: Record<string, unknown>) =>
      makeJsonResponse({
        ok: true,
        config: { ...initialStatus.config, ...patch },
        runtime: initialStatus.runtime,
      }),
    );
    mockTestConnection.mockResolvedValue(
      makeJsonResponse({
        ok: true,
        reachable: true,
        botName: '测试用户的飞书 CLI',
        botOpenId: 'ou_bot_1',
        ownerOpenId: 'ou_owner_1',
        ownerName: '测试用户',
      }),
    );

    const syncedBinding: ImChannelBinding = {
      id: 101,
      platform: 'feishu',
      fridayChannelId: 'project:local:adas-development',
      fridayChannelTitle: 'ADAS 开发 · 项目群',
      fridayChannelKind: 'group',
      externalChatId: 'oc_adas_999',
      externalChatName: 'ADAS 开发 · FRIDAY',
      syncMode: 'all',
      enabled: true,
    };

    mockSyncAllProjects.mockImplementation(async () => {
      mockGetStatus.mockResolvedValue(makeJsonResponse(makeStatus({ bindings: [syncedBinding] })));
      return makeJsonResponse({
        ok: true,
        synced: [syncedBinding],
        errors: [],
      });
    });

    mockUpdateBinding.mockImplementation(async (_id: unknown, patch: { syncMode?: 'all' | 'important' }) =>
      makeJsonResponse({
        ok: true,
        binding: { ...syncedBinding, syncMode: patch.syncMode ?? syncedBinding.syncMode },
      }),
    );
    mockDeleteBinding.mockResolvedValue(makeJsonResponse({ ok: true }));

    render(
      <I18nextProvider i18n={i18n}>
        <ImBridgeProvider>
          <Settings isOpen onClose={() => undefined} initialTab="im" />
        </ImBridgeProvider>
      </I18nextProvider>,
    );

    const tab = await screen.findByTestId('im-bridge-settings-tab');
    assert.ok(tab);

    // 1. Minimalist default view: status badge + sync-all button visible, while advanced technical fields stay collapsed.
    await waitFor(() => {
      assert.ok(screen.getByTestId('im-feishu-status-badge').textContent?.includes('已连接 · 测试用户的飞书 CLI'));
    });
    assert.equal(Boolean(screen.queryByTestId('im-feishu-advanced-panel')), false);
    assert.equal(Boolean(screen.queryByTestId('im-feishu-app-id-input')), false);
    assert.equal(Boolean(screen.queryByTestId('im-feishu-test-btn')), false);

    // 2. Sync all active projects populates minimalist bindings list (name + 全量/仅重要 + unbind).
    fireEvent.click(screen.getByTestId('im-feishu-sync-all-btn'));
    await waitFor(() => {
      assert.equal(mockSyncAllProjects.mock.calls.length, 1);
      assert.ok(screen.getByTestId('im-feishu-sync-all-result').textContent?.includes('已同步 1 个项目群'));
    });

    const row = await screen.findByTestId('im-binding-row-101');
    assert.ok(within(row).getByText('ADAS 开发 · 项目群'));
    assert.ok(within(row).getByText('全量'));
    assert.ok(within(row).getByText('仅重要'));

    // Toggle per-binding sync mode to `important`, wait for row busy to clear, then unbind.
    fireEvent.click(screen.getByTestId('im-binding-mode-important-101'));
    await waitFor(() => {
      assert.deepEqual(mockUpdateBinding.mock.calls[0], [101, { syncMode: 'important' }]);
      assert.equal((screen.getByTestId('im-binding-unbind-101') as HTMLButtonElement).disabled, false);
    });

    fireEvent.click(screen.getByTestId('im-binding-unbind-101'));
    await waitFor(() => {
      assert.deepEqual(mockDeleteBinding.mock.calls[0], [101]);
      assert.equal(Boolean(screen.queryByTestId('im-binding-row-101')), false);
    });

    // 3. Expand collapsible "高级设置" -> test connection, switch to SDK mode, change App ID + default sync mode, and save.
    fireEvent.click(screen.getByTestId('im-feishu-advanced-toggle'));
    assert.ok(screen.getByTestId('im-feishu-advanced-panel'));

    fireEvent.click(screen.getByTestId('im-feishu-test-btn'));
    await waitFor(() => {
      assert.equal(mockTestConnection.mock.calls.length, 1);
      assert.ok(screen.getByTestId('im-feishu-test-result').textContent?.includes('连接成功'));
    });

    fireEvent.click(screen.getByTestId('im-feishu-mode-sdk'));
    assert.ok(screen.getByTestId('im-feishu-sdk-panel'));
    fireEvent.change(screen.getByTestId('im-feishu-app-id-input'), {
      target: { value: 'cli_custom_999' },
    });
    fireEvent.click(screen.getByTestId('im-feishu-default-sync-important'));
    fireEvent.click(screen.getByTestId('im-feishu-save-btn'));

    await waitFor(() => {
      assert.equal(mockUpdateConfig.mock.calls.length, 1);
    });
    const savedPatch = mockUpdateConfig.mock.calls[0]?.[0] as Record<string, unknown>;
    assert.equal(savedPatch.mode, 'sdk');
    assert.equal(savedPatch.appId, 'cli_custom_999');
    assert.equal(savedPatch.defaultSyncMode, 'important');
    assert.equal('appSecret' in savedPatch, false);
  });
});

describe('FeishuChannelSyncButton chat header popover', () => {
  test('shows onboarding prompt and opens IM settings when bridge is disabled', async () => {
    mockGetStatus.mockResolvedValue(
      makeJsonResponse(
        makeStatus({
          config: { ...makeStatus().config, enabled: false },
          runtime: { state: 'disabled', connected: false },
        }),
      ),
    );
    const onOpenImSettings = vi.fn();

    render(
      <ImBridgeProvider>
        <FeishuChannelSyncButton channel={SAMPLE_PROJECT_CHANNEL} onOpenImSettings={onOpenImSettings} />
      </ImBridgeProvider>,
    );

    const trigger = await screen.findByTestId('feishu-sync-trigger');
    assert.equal(trigger.getAttribute('data-feishu-bound'), 'false');
    fireEvent.click(trigger);

    const settingsBtn = await screen.findByTestId('feishu-open-settings-btn');
    fireEvent.click(settingsBtn);
    assert.equal(onOpenImSettings.mock.calls.length, 1);
  });

  test('supports 1-click group creation, sync mode toggle, unbind, and binding an existing Feishu chat', async () => {
    mockGetStatus.mockResolvedValue(makeJsonResponse(makeStatus()));

    const createdBinding: ImChannelBinding = {
      id: 201,
      platform: 'feishu',
      fridayChannelId: SAMPLE_PROJECT_CHANNEL.id,
      fridayChannelTitle: SAMPLE_PROJECT_CHANNEL.title,
      fridayChannelKind: 'group',
      externalChatId: 'oc_new_adas',
      externalChatName: 'ADAS 开发 · FRIDAY',
      syncMode: 'all',
      enabled: true,
    };

    const existingBinding: ImChannelBinding = {
      id: 202,
      platform: 'feishu',
      fridayChannelId: SAMPLE_PROJECT_CHANNEL.id,
      fridayChannelTitle: SAMPLE_PROJECT_CHANNEL.title,
      fridayChannelKind: 'group',
      externalChatId: 'oc_existing_777',
      externalChatName: '已有 ADAS 群',
      syncMode: 'all',
      enabled: true,
    };

    mockSyncChannel.mockResolvedValue(
      makeJsonResponse({ ok: true, binding: createdBinding, created: true }),
    );
    mockUpdateBinding.mockResolvedValue(
      makeJsonResponse({ ok: true, binding: { ...createdBinding, syncMode: 'important' } }),
    );
    mockDeleteBinding.mockResolvedValue(makeJsonResponse({ ok: true }));
    mockListChats.mockResolvedValue(
      makeJsonResponse({
        ok: true,
        chats: [{ chatId: 'oc_existing_777', name: '已有 ADAS 群' }],
      }),
    );
    mockCreateBinding.mockResolvedValue(
      makeJsonResponse({ ok: true, binding: existingBinding }),
    );

    render(
      <ImBridgeProvider>
        <FeishuChannelSyncButton channel={SAMPLE_PROJECT_CHANNEL} />
      </ImBridgeProvider>,
    );

    // Wait for status to hydrate as enabled.
    await waitFor(() => {
      assert.equal(mockGetStatus.mock.calls.length, 1);
    });

    // 1. Open popover in unbound state -> 1-click create Feishu group.
    fireEvent.click(screen.getByTestId('feishu-sync-trigger'));
    const syncBtn = await screen.findByTestId('feishu-sync-channel-btn');
    assert.ok(syncBtn.textContent?.includes('一键创建飞书群并拉我'));
    fireEvent.click(syncBtn);

    await waitFor(() => {
      assert.deepEqual(mockSyncChannel.mock.calls[0], [
        { fridayChannelId: SAMPLE_PROJECT_CHANNEL.id, syncMode: 'all' },
      ]);
      assert.equal(screen.getByTestId('feishu-sync-trigger').getAttribute('data-feishu-bound'), 'true');
      assert.equal(screen.getByTestId('feishu-bound-chat-name').textContent, 'ADAS 开发 · FRIDAY');
    });

    // 2. Toggle sync mode to `仅重要提醒`, then unbind.
    fireEvent.click(screen.getByTestId('feishu-sync-mode-important'));
    await waitFor(() => {
      assert.deepEqual(mockUpdateBinding.mock.calls[0], [201, { syncMode: 'important' }]);
    });

    fireEvent.click(screen.getByTestId('feishu-unbind-btn'));
    await waitFor(() => {
      assert.deepEqual(mockDeleteBinding.mock.calls[0], [201]);
      assert.equal(screen.getByTestId('feishu-sync-trigger').getAttribute('data-feishu-bound'), 'false');
    });

    // 3. Bind an existing Feishu group from listChats().
    fireEvent.click(screen.getByTestId('feishu-bind-existing-toggle'));
    const existingChatBtn = await screen.findByTestId('feishu-existing-chat-oc_existing_777');
    fireEvent.click(existingChatBtn);

    await waitFor(() => {
      assert.equal(mockCreateBinding.mock.calls.length, 1);
      assert.equal(screen.getByTestId('feishu-sync-trigger').getAttribute('data-feishu-bound'), 'true');
      assert.equal(screen.getByTestId('feishu-bound-chat-name').textContent, '已有 ADAS 群');
    });
  });

  test('renders DM-specific label (同步到飞书单聊) for DM channels', async () => {
    mockGetStatus.mockResolvedValue(makeJsonResponse(makeStatus()));

    render(
      <ImBridgeProvider>
        <FeishuChannelSyncButton channel={SAMPLE_DM_CHANNEL} />
      </ImBridgeProvider>,
    );

    await waitFor(() => {
      assert.equal(mockGetStatus.mock.calls.length, 1);
    });

    fireEvent.click(screen.getByTestId('feishu-sync-trigger'));
    const syncBtn = await screen.findByTestId('feishu-sync-channel-btn');
    assert.ok(syncBtn.textContent?.includes('同步到飞书单聊'));
  });
});

import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { EMPTY_AGENT_AVATAR_INDEX } from '@/modules/group-chat/agentAvatarIndex';
import {
  isAgentToAgentDmChannel,
  resolveChannelDisplay,
} from '@/modules/group-chat/channelDisplay';
import {
  GroupChatProvider,
  useGroupChat,
} from '@/modules/group-chat/context/GroupChatContext';
import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
import { GroupChatPanel } from '@/modules/group-chat/GroupChatSidebar';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMessage } from '@/shared/types';

const mockListChannels = vi.fn();
const mockListMessages = vi.fn();
const mockListMembers = vi.fn();
const mockMarkRead = vi.fn();
const mockSendMessage = vi.fn();
const mockResumeAutoWakeup = vi.fn();
const mockEnsureDmChannel = vi.fn();
const mockAgentsList = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    groupChat: {
      listChannels: (...args: unknown[]) => mockListChannels(...args),
      listMessages: (...args: unknown[]) => mockListMessages(...args),
      listMembers: (...args: unknown[]) => mockListMembers(...args),
      markRead: (...args: unknown[]) => mockMarkRead(...args),
      sendMessage: (...args: unknown[]) => mockSendMessage(...args),
      resumeAutoWakeup: (...args: unknown[]) => mockResumeAutoWakeup(...args),
      ensureDmChannel: (...args: unknown[]) => mockEnsureDmChannel(...args),
      setChannelHidden: vi.fn().mockResolvedValue(new Response('{}', { status: 200 })),
      updateChannelAvatar: vi.fn().mockResolvedValue(new Response('{}', { status: 200 })),
    },
    agents: {
      list: (...args: unknown[]) => mockAgentsList(...args),
    },
  },
  getFreshAgentsSnapshot: () => null,
  subscribeAgentsSnapshot: () => () => undefined,
  readApiJson: async <T,>(response: Response): Promise<T> => (await response.json()) as T,
  readApiErrorMessage: (payload: unknown) =>
    payload && typeof payload === 'object' && 'error' in payload ? String((payload as { error: unknown }).error) : null,
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-jwt-token',
    user: { id: 'u1', username: 'boss' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'peer-mac',
    nodes: [
      { id: 'peer-mac', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'peer-win', name: 'WinWork', displayName: 'WinWork', status: 'online', isLocal: false, platform: 'win32' },
    ],
    onlineNodes: [
      { id: 'peer-mac', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'peer-win', name: 'WinWork', displayName: 'WinWork', status: 'online', isLocal: false, platform: 'win32' },
    ],
    activeNodeId: 'peer-mac',
    isLoading: false,
    isNodeOffline: () => false,
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => null,
    setFocusedTask: vi.fn(),
    workspaceActions: {
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      openKanban: vi.fn(),
      openSettings: vi.fn(),
    },
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
  }),
  SessionInlineRenameControl: () => <button type="button">rename</button>,
  TaskContextQuickActions: () => null,
}));

vi.mock('@/modules/im-bridge', () => ({
  FeishuChannelSyncButton: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const MAIN_GROUP: GroupChannelSummary = {
  id: 'group',
  kind: 'group',
  title: '总工作群',
  participants: [],
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-12T03:00:00.000Z',
  lastMessageSortKey: '1797045000000_0000_peer-mac:1',
  lastMessagePreview: '早安各位',
  lastMessageAt: '2026-12-12T03:00:00.000Z',
  lastSenderName: '阿尔宙斯',
  unreadCount: 2,
};

const BOSS_DM: GroupChannelSummary = {
  id: 'dm:agent:peer-mac:eng-1__user:global',
  kind: 'dm',
  title: '工程 1 号',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'peer-mac', label: '黄皮耗子' },
    { key: 'agent:peer-mac:eng-1', kind: 'session', nodeId: 'peer-mac', taskId: 'eng-1', label: '工程 1 号', avatarPokemonId: 8 },
  ],
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-12T03:05:00.000Z',
  lastMessageSortKey: '1797045100000_0000_peer-mac:2',
  lastMessagePreview: '收到老板',
  lastMessageAt: '2026-12-12T03:05:00.000Z',
  lastSenderName: '工程 1 号',
  unreadCount: 3,
};

const AGENT_COLLAB_DM: GroupChannelSummary = {
  id: 'dm:agent:peer-mac:eng-1__agent:peer-win:eng-2',
  kind: 'dm',
  title: '工程 1 号 ↔ 工程 2 号',
  participants: [
    { key: 'agent:peer-mac:eng-1', kind: 'session', nodeId: 'peer-mac', taskId: 'eng-1', label: '工程 1 号', avatarPokemonId: 8 },
    { key: 'agent:peer-win:eng-2', kind: 'session', nodeId: 'peer-win', taskId: 'eng-2', label: '工程 2 号', avatarPokemonId: 4 },
  ],
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-12T03:10:00.000Z',
  lastMessageSortKey: '1797045200000_0000_peer-win:3',
  lastMessagePreview: '契约已对齐完毕',
  lastMessageAt: '2026-12-12T03:10:00.000Z',
  lastSenderName: '工程 2 号',
  unreadCount: 9,
  autoWakePausedAt: '2026-12-12T03:11:00.000Z',
  autoWakePauseReason: '已达自动协作上限（10 分钟超过 30 轮），已暂停自动唤醒',
};

const OVERSIGHT_MESSAGE: GroupMessage = {
  msgUid: 'msg-oversight-1',
  sortKey: '1797045200000_0000_peer-win:3',
  channelId: AGENT_COLLAB_DM.id,
  senderType: 'member',
  senderName: '工程 2 号',
  nodeId: 'peer-win',
  nodeName: 'WinWork',
  taskId: 'eng-2',
  taskTitle: '工程 2 号',
  sessionId: 'sess-2',
  provider: 'codex',
  avatarPokemonId: 4,
  kind: 'chat',
  background: null,
  conclusion: null,
  content: '契约已对齐完毕，可以联调。',
  artifacts: [],
  attachments: [],
  mentions: [],
  needsUserAttention: false,
  createdAt: '2026-12-12T03:10:00.000Z',
};

function Harness() {
  const ctx = useGroupChat();
  return (
    <div className="flex h-full">
      <div data-testid="harness-total-unread">{ctx.totalUnreadCount}</div>
      <GroupChatChannelSidebar
        channels={ctx.channels}
        activeChannelId={ctx.activeChannelId}
        members={ctx.members}
        unassignedTasks={ctx.unassignedTasks}
        nodes={ctx.memberNodes}
        agentAvatarIndex={ctx.agentAvatarIndex}
        onlineMemberCount={2}
        onSelectChannel={ctx.selectChannel}
        onStartDm={ctx.startDmChannel}
      />
      <GroupChatPanel isActive />
    </div>
  );
}

describe('v3.1.0 Track 3: oversight DM grouping, unread isolation, zero markRead, read-only footer, and 30-turn circuit-breaker resume', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    window.localStorage.clear();
    setCurrentSelfPeerId('peer-mac');
    mockListChannels.mockReset();
    mockListMessages.mockReset();
    mockListMembers.mockReset();
    mockMarkRead.mockReset();
    mockSendMessage.mockReset();
    mockResumeAutoWakeup.mockReset();
    mockEnsureDmChannel.mockReset();
    mockAgentsList.mockReset();

    // Stub WebSocket so GroupChatProvider stays deterministic in JSDOM.
    globalThis.WebSocket = class MockWebSocket {
      static readonly OPEN = 1;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
    } as unknown as typeof WebSocket;

    mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: [] }));
    mockListMembers.mockResolvedValue(makeJsonResponse({ members: [], unassignedTasks: [], nodes: [] }));
    mockMarkRead.mockResolvedValue(makeJsonResponse({ channelId: 'group', unreadCount: 0, totalUnreadCount: 0 }));
    mockListChannels.mockResolvedValue(
      makeJsonResponse({
        channels: [MAIN_GROUP, BOSS_DM, AGENT_COLLAB_DM],
        totalUnreadCount: 5,
      }),
    );
    mockListMessages.mockImplementation(({ channelId }: { channelId?: string }) => {
      if (channelId === AGENT_COLLAB_DM.id) {
        return Promise.resolve(
          makeJsonResponse({
            channelId: AGENT_COLLAB_DM.id,
            messages: [OVERSIGHT_MESSAGE],
            hasMore: false,
          }),
        );
      }
      return Promise.resolve(
        makeJsonResponse({
          channelId: channelId ?? 'group',
          messages: [],
          hasMore: false,
        }),
      );
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.WebSocket = originalWebSocket;
  });

  test('channelDisplay detects agent-to-agent DMs and formats A ↔ B title + dual avatars cleanly', () => {
    assert.equal(isAgentToAgentDmChannel(MAIN_GROUP), false);
    assert.equal(isAgentToAgentDmChannel(BOSS_DM), false);
    assert.equal(isAgentToAgentDmChannel(AGENT_COLLAB_DM), true);

    // Sparse participants fallback via canonical ID
    assert.equal(
      isAgentToAgentDmChannel({
        id: 'dm:agent:peer-mac:alpha__agent:peer-win:beta',
        kind: 'dm',
        participants: [],
      }),
      true,
    );

    const display = resolveChannelDisplay(AGENT_COLLAB_DM, EMPTY_AGENT_AVATAR_INDEX);
    assert.equal(display.avatarMode, 'dual');
    assert.equal(display.title, '工程 1 号 ↔ 工程 2 号');
    assert.equal(display.badge, '旁观');
    assert.equal(display.primaryAgent?.label, '工程 1 号');
    assert.equal(display.secondaryAgent?.label, '工程 2 号');

    // Coordinator ↔ Worker DM also uses `A ↔ B` title with coordinator first.
    const coordWorkerDm: GroupChannelSummary = {
      ...AGENT_COLLAB_DM,
      id: 'dm:agent:peer-mac:friday-high__agent:peer-mac:eng-1',
      participants: [
        { key: 'agent:peer-mac:eng-1', kind: 'session', nodeId: 'peer-mac', taskId: 'eng-1', label: '工程 1 号', avatarPokemonId: 8 },
        { key: 'agent:peer-mac:friday-high', kind: 'owner', nodeId: 'peer-mac', taskId: '_friday', label: '阿尔宙斯', avatarPokemonId: 493 },
      ],
    };
    const coordDisplay = resolveChannelDisplay(coordWorkerDm, EMPTY_AGENT_AVATAR_INDEX);
    assert.equal(isAgentToAgentDmChannel(coordWorkerDm), true);
    assert.equal(coordDisplay.title, '阿尔宙斯 ↔ 工程 1 号');
    assert.equal(coordDisplay.primaryAgent?.label, '阿尔宙斯');
    assert.equal(coordDisplay.secondaryAgent?.label, '工程 1 号');
  });

  test('Redlines 7 & 8: splits My DMs vs collapsed Oversight DMs, isolates unread/markRead, renders read-only footer and resumes paused auto-wakeup', async () => {
    mockResumeAutoWakeup.mockResolvedValue(
      makeJsonResponse({
        ok: true,
        channel: {
          ...AGENT_COLLAB_DM,
          autoWakePausedAt: null,
          autoWakePauseReason: null,
        },
      }),
    );

    render(
      <GroupChatProvider>
        <Harness />
      </GroupChatProvider>,
    );

    // Wait for channels to load: totalUnreadCount MUST equal 2 (main group) + 3 (boss DM) = 5,
    // strictly excluding AGENT_COLLAB_DM's unreadCount (9)!
    await waitFor(() => {
      assert.equal(screen.getByTestId('harness-total-unread').textContent, '5');
    });

    // Boss 1v1 DM appears under "我的私聊" with its red unread badge (3).
    assert.ok(screen.getByTestId('chat-node-dms-heading-peer-mac').textContent?.includes('我的私聊'));
    const bossDmRow = screen.getByTestId(`chat-channel-item-${BOSS_DM.id}`);
    assert.ok(within(bossDmRow).getByTestId(`chat-channel-unread-${BOSS_DM.id}`).textContent?.includes('3'));

    // Oversight section exists, is collapsed by default, shows paused count, and hides oversight row until expanded.
    const oversightToggle = screen.getByTestId('chat-oversight-toggle');
    assert.equal(oversightToggle.getAttribute('aria-expanded'), 'false');
    assert.ok(oversightToggle.textContent?.includes('员工协作（旁观）'));
    assert.ok(screen.getByTestId('chat-oversight-paused-indicator').textContent?.includes('已暂停 1'));
    assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${AGENT_COLLAB_DM.id}`)), false);

    // Expand "员工协作（旁观）": shows dual pixel avatar + A ↔ B + paused badge, and NO red unread badge!
    fireEvent.click(oversightToggle);
    assert.equal(oversightToggle.getAttribute('aria-expanded'), 'true');
    const oversightRow = screen.getByTestId(`chat-channel-item-${AGENT_COLLAB_DM.id}`);
    assert.ok(oversightRow.querySelector('[data-avatar-kind="dual-pokemon"]'));
    assert.ok(oversightRow.textContent?.includes('工程 1 号 ↔ 工程 2 号'));
    assert.ok(within(oversightRow).getByTestId(`chat-channel-paused-badge-${AGENT_COLLAB_DM.id}`));
    assert.equal(Boolean(within(oversightRow).queryByTestId(`chat-channel-unread-${AGENT_COLLAB_DM.id}`)), false);

    // Clear any markRead calls recorded during initial main-group render, then open the oversight DM.
    mockMarkRead.mockClear();
    fireEvent.click(oversightRow);

    // Message loads cleanly, bottom shows pixel read-only notice banner with ZERO send input box!
    await screen.findByText('契约已对齐完毕，可以联调。');
    const readonlyBanner = screen.getByTestId('group-chat-oversight-readonly-banner');
    assert.ok(readonlyBanner.textContent?.includes('正在旁观'));
    assert.ok(readonlyBanner.textContent?.includes('工程 1 号 ↔ 工程 2 号'));
    assert.ok(readonlyBanner.textContent?.includes('只读模式，不影响双方未读状态'));
    assert.equal(Boolean(screen.queryByTestId('group-chat-composer-card')), false);
    assert.equal(Boolean(screen.queryByLabelText('发送工作群消息')), false);

    // Zero markRead requests were fired while opening/viewing the oversight DM!
    assert.equal(mockMarkRead.mock.calls.length, 0);

    // Redline 7: top header shows 30-turn circuit-breaker banner (deduplicated, never repeated twice!) + "恢复自动唤醒" button.
    const pausedBanner = screen.getByTestId('chat-auto-wake-paused-banner');
    assert.ok(pausedBanner.textContent?.includes('已达自动协作上限（10 分钟超过 30 轮），已暂停自动唤醒'));
    assert.equal(
      pausedBanner.textContent?.split('已达自动协作上限（10 分钟超过 30 轮），已暂停自动唤醒').length,
      2,
    );
    const resumeBtn = screen.getByTestId('chat-resume-auto-wakeup-button');
    fireEvent.click(resumeBtn);

    await waitFor(() => {
      assert.equal(mockResumeAutoWakeup.mock.calls.length, 1);
    });
    assert.deepEqual(mockResumeAutoWakeup.mock.calls[0], [AGENT_COLLAB_DM.id]);

    // After resume resolves, the paused banner and sidebar paused badges disappear cleanly.
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('chat-auto-wake-paused-banner')), false);
    });
    assert.equal(Boolean(screen.queryByTestId('chat-oversight-paused-indicator')), false);
  });
});

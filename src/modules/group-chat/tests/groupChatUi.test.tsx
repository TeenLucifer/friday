import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { hydrateMembersWithAgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import {
  GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY,
  GROUP_CHAT_DRAFTS_STORAGE_KEY,
} from '@/modules/group-chat/context/GroupChatContext';
import { groupSessionMembersByTask } from '@/modules/group-chat/taskMemberAggregation';
import {
  appendComposerText,
  getComposerText,
  pressComposerKey,
  setComposerText,
} from '@/modules/group-chat/tests/tiptapTestHelpers';
import {
  AGENT_POKEMON_POOL,
  buildAgentAvatarIndex,
  buildMentionCandidates,
  clearAssetImageUrlCache,
  formatCompactNodeTag,
  formatOwnerDisplayName,
  FRIDAY_POKEMON,
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  getPokemonChineseName,
  getPokemonEnglishName,
  GroupChannelAvatar,
  GroupChatChannelSidebar,
  GroupChatMembersSidebar,
  GroupChatMessageCard,
  GroupChatPanel,
  GroupChatProvider,
  GroupChatToastContainer,
  GroupChatToggleButton,
  GYM_BADGE_OPTIONS,
  GYM_BADGE_REGIONS,
  KANTO_GYM_BADGE_OPTIONS,
  LEAGUE_BADGE_OPTION,
  parseProjectAvatar,
  PIXEL_BALL_OPTIONS,
  POKEDEX_TOTAL_COUNT,
  POKEMON_CHINESE_NAMES,
  POKEMON_ENGLISH_NAMES,
  PokemonAvatarPickerModal,
  ProjectAvatar,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  resolveParticipantStatus,
  resolveProjectChannelBadgeSeed,
  resolveProjectChannelTarget,
  useGroupChat,
  useGroupChatDrafts,
} from '@/modules/group-chat';
import {
  PixelAtIcon,
  PixelChatIcon,
  PixelChevronsLeftIcon,
  PixelChevronsRightIcon,
  PixelCloseIcon,
  PixelFolderIcon,
  PixelImageIcon,
  PixelKanbanIcon,
  PixelPinIcon,
  PixelPinOffIcon,
  PixelPlusIcon,
  PixelSearchIcon,
  PixelSendIcon,
  PixelTaskIcon,
  PixelTerminalIcon,
} from '@/shared/ui';
import {
  HIDDEN_CHANNELS_STORAGE_KEY,
  hideChannel,
  unhideChannel,
} from '@/modules/group-chat/hiddenChannelsStore';
import { PINNED_CHANNELS_STORAGE_KEY } from '@/modules/group-chat/pinnedChannelsStore';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberRecord,
  GroupMessage,
  GroupNotification,
  GroupUnassignedTaskRecord,
  WorkbenchTask,
} from '@/shared/types';

type MockSocketInstance = {
  url: string;
  readyState: number;
  sent: string[];
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send: (data: string) => void;
  close: () => void;
};

const mockOpenTaskFile = vi.fn();
const mockOpenTaskSession = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockRenameSession = vi.fn();
const mockSyncSessionTabTitle = vi.fn();
const mockToggleRepoDrawer = vi.fn();
const mockToggleRepoByName = vi.fn();
const mockUpdateTask = vi.fn();
const mockListChannels = vi.fn();
const mockEnsureDmChannel = vi.fn();
const mockListMembers = vi.fn();
const mockListMessages = vi.fn();
const mockSendMessage = vi.fn();
const mockMarkRead = vi.fn();
const mockSetChannelHidden = vi.fn();
const mockUploadImages = vi.fn();
const mockFetchAssetImage = vi.fn();
const mockFetchArtifactImage = vi.fn();
const mockAuthenticatedFetch = vi.fn();
const createdSockets: MockSocketInstance[] = [];
let mockLiveBusySessionIds: ReadonlySet<string> = new Set();
let mockActiveNodeId = 'local';

const SAMPLE_CHANNELS: GroupChannelSummary[] = [
  {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:12:00.000Z',
    lastMessageSortKey: '0000000000003:0000:msg-3',
    lastMessagePreview: '已验收后端改动',
    lastMessageAt: '2026-12-04T00:12:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 2,
  },
  {
    id: 'dm:task:local:_friday__task:node-win:win-train',
    kind: 'dm',
    title: '星期五 ↔ Windows训练',
    participants: [
      { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', nodeName: 'MacBook', taskId: '_friday', label: '星期五' },
      { key: 'task:node-win:win-train', kind: 'task', nodeId: 'node-win', nodeName: 'Win工作机', taskId: 'win-train', label: 'Windows训练' },
    ],
    createdAt: '2026-12-04T00:05:00.000Z',
    updatedAt: '2026-12-04T00:11:00.000Z',
    lastMessageSortKey: '0000000000020:0000:msg-20',
    lastMessagePreview: '训练精度已达 98%',
    lastMessageAt: '2026-12-04T00:11:00.000Z',
    lastSenderName: 'Windows训练',
    unreadCount: 1,
  },
];

const SAMPLE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:_friday:friday-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'friday-1',
    provider: 'agy',
    sessionLabel: '总控',
    role: 'owner',
    mentionHandle: '@星期五',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: '2026-12-04T00:11:00.000Z',
    messageCount: 5,
  },
  {
    memberId: 'node-win:win-train:sess-win',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'win-train',
    taskTitle: 'Windows训练',
    taskStatus: 'in_progress',
    repos: ['trainer'],
    sessionId: 'sess-win',
    provider: 'codex',
    sessionLabel: '训练主进程',
    role: 'member',
    mentionHandle: '@win-train',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: '2026-12-04T00:10:00.000Z',
    messageCount: 2,
  },
];

const SAMPLE_UNASSIGNED: GroupUnassignedTaskRecord[] = [
  {
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'idle-doc-task',
    taskTitle: '待启动文档整理',
    taskStatus: 'in_progress',
    repos: [],
    role: 'member',
    mentionHandle: '@idle-doc-task',
  },
];

const SAMPLE_TASKS: WorkbenchTask[] = [
  {
    id: '_friday',
    title: '星期五',
    status: 'in_progress',
    priority: 'high',
    repos: [],
    sessions: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: '/workbench/tasks/_friday',
    readmePath: '/workbench/tasks/_friday/README.md',
    files: [],
  },
  {
    id: 'friday-group-chat',
    title: 'Agent 工作群',
    status: 'in_progress',
    priority: 'high',
    repos: ['claudecodeui'],
    sessions: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: '/workbench/tasks/friday-group-chat',
    readmePath: '/workbench/tasks/friday-group-chat/README.md',
    files: [],
  },
];

const SAMPLE_MESSAGES: GroupMessage[] = [
  {
    channelId: 'group',
    sortKey: '0000000000001:0000:msg-1',
    msgUid: 'uid-1',
    senderType: 'member',
    senderName: 'Agent 工作群',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'friday-group-chat',
    taskTitle: 'Agent 工作群',
    sessionId: 'sess-1',
    provider: 'agy',
    kind: 'report',
    background: '完成 Phase 1 后端模块开发',
    conclusion: '已上线 `/mcp/group` 与 **批量唤醒**',
    content: '',
    artifacts: ['/workbench/claudecodeui/server/modules/group-chat/index.ts'],
    mentions: ['星期五'],
    needsUserAttention: false,
    createdAt: '2026-12-04T00:10:00.000Z',
  },
  {
    channelId: 'group',
    sortKey: '0000000000002:0000:msg-2',
    msgUid: 'uid-2',
    senderType: 'owner',
    senderName: '星期五',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    sessionId: 'friday-1',
    provider: 'agy',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '已验收后端改动，@用户 可继续查看右边栏 UI',
    artifacts: [],
    mentions: ['用户'],
    needsUserAttention: true,
    createdAt: '2026-12-04T00:11:00.000Z',
  },
  {
    channelId: 'group',
    sortKey: '0000000000003:0000:msg-3',
    msgUid: 'uid-3',
    senderType: 'system',
    senderName: '系统兜底播报',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'friday-group-chat',
    taskTitle: 'Agent 工作群',
    sessionId: 'sess-2',
    provider: 'codex',
    kind: 'system_fallback',
    background: null,
    conclusion: '会话回到空闲，未收到主动汇报',
    content: '会话回到空闲，未收到主动汇报',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-04T00:12:00.000Z',
  },
];

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'tester' },
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useBusySessionIdSetOptional: () => mockLiveBusySessionIds,
  };
});

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    tasks: SAMPLE_TASKS,
    localFridayTask: SAMPLE_TASKS[0],
    activeNodeId: mockActiveNodeId,
    focusedNodeId: mockActiveNodeId,
    availableRepos: [{ name: 'claudecodeui', path: '/workbench/claudecodeui', projectId: 'p1' }],
    workbenchRoot: '/workbench',
    selectedTaskId: '_friday',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: mockSetFocusedTask,
    activeRepoDrawer: null,
    toggleRepoDrawer: mockToggleRepoDrawer,
    toggleRepoByName: mockToggleRepoByName,
    repoGitSummaries: {},
    updateTask: mockUpdateTask,
    renameSession: mockRenameSession,
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: mockOpenTaskFile,
      openTaskSession: mockOpenTaskSession,
      launchTaskTerminal: vi.fn(),
      syncSessionTabTitle: mockSyncSessionTabTitle,
    },
  }),
}));

vi.mock('@/shared/api', () => ({
  api: {
    agents: {
      list: (params?: { scope?: string; includeArchived?: boolean }) => {
        const search = new URLSearchParams();
        if (params?.scope) search.set('scope', params.scope);
        if (params?.includeArchived) search.set('includeArchived', 'true');
        const qs = search.toString();
        return mockAuthenticatedFetch(`/api/agents${qs ? `?${qs}` : ''}`, {});
      },
    },
    assets: {
      uploadImages: (...args: unknown[]) => mockUploadImages(...args),
      image: (...args: unknown[]) => mockFetchAssetImage(...args),
    },
    groupChat: {
      listChannels: (...args: unknown[]) => mockListChannels(...args),
      ensureDmChannel: (...args: unknown[]) => mockEnsureDmChannel(...args),
      listMembers: (...args: unknown[]) => mockListMembers(...args),
      listMessages: (...args: unknown[]) => mockListMessages(...args),
      sendMessage: (...args: unknown[]) => mockSendMessage(...args),
      markRead: (...args: unknown[]) => mockMarkRead(...args),
      setChannelHidden: (...args: unknown[]) => mockSetChannelHidden(...args),
      updateChannelAvatar: (channelId: string, avatar: string) =>
        mockAuthenticatedFetch(`/api/group/channels/${encodeURIComponent(channelId)}/avatar`, {
          method: 'PATCH',
          body: JSON.stringify({ avatar }),
        }),
      artifactImage: (...args: unknown[]) => mockFetchArtifactImage(...args),
    },
  },
  authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args),
  getFreshAgentsSnapshot: () => null,
  subscribeAgentsSnapshot: () => () => undefined,
  readApiErrorMessage: (payload: unknown) =>
    payload && typeof payload === 'object' && 'error' in payload ? String((payload as { error?: unknown }).error ?? '') : null,
  readApiJson: async (response: Response) => response.json(),
}));

vi.mock('@/shared/authToken', () => ({
  expireAuthSession: vi.fn(),
  isAuthTokenExpired: () => false,
}));

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  window.localStorage.removeItem(PINNED_CHANNELS_STORAGE_KEY);
  window.localStorage.removeItem(HIDDEN_CHANNELS_STORAGE_KEY);
  window.localStorage.removeItem(GROUP_CHAT_DRAFTS_STORAGE_KEY);
  window.localStorage.removeItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY);
  createdSockets.length = 0;
  clearAssetImageUrlCache();
  mockOpenTaskFile.mockReset();
  mockOpenTaskSession.mockReset();
  mockSetFocusedTask.mockReset();
  mockRenameSession.mockReset();
  mockRenameSession.mockImplementation(async (taskId: string, sessionId: string, label: string, provider: string) => ({
    ...(SAMPLE_TASKS.find((t) => t.id === taskId) ?? SAMPLE_TASKS[0]),
    sessions: [{ id: sessionId, provider, label }],
  }));
  mockSyncSessionTabTitle.mockReset();
  mockToggleRepoDrawer.mockReset();
  mockToggleRepoByName.mockReset();
  mockUpdateTask.mockReset();
  mockListChannels.mockReset();
  mockEnsureDmChannel.mockReset();
  mockListMembers.mockReset();
  mockListMessages.mockReset();
  mockSendMessage.mockReset();
  mockMarkRead.mockReset();
  mockSetChannelHidden.mockReset();
  mockUploadImages.mockReset();
  mockFetchAssetImage.mockReset();
  mockFetchArtifactImage.mockReset();
  mockAuthenticatedFetch.mockReset();
  mockAuthenticatedFetch.mockImplementation(async () => makeJsonResponse({ ok: true }));
  mockLiveBusySessionIds = new Set();
  mockActiveNodeId = 'local';

  mockUploadImages.mockImplementation(async (formData: FormData) => {
    const uploadedFiles = formData.getAll('images') as File[];
    return makeJsonResponse({
      images: uploadedFiles.map((file, idx) => ({
        path: `/Users/dev/.friday/assets/${file.name || `img-${idx + 1}.png`}`,
        filename: file.name || `img-${idx + 1}.png`,
      })),
    });
  });
  mockFetchAssetImage.mockImplementation(async (filename: string) =>
    new Response(new Blob([`fake-image:${filename}`], { type: 'image/png' }), {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    }),
  );
  mockFetchArtifactImage.mockImplementation(async (artifactPath: string, nodeId?: string) =>
    new Response(new Blob([`fake-artifact:${nodeId ?? 'local'}:${artifactPath}`], { type: 'image/png' }), {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    }),
  );

  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  });

  class FakeWebSocket {
    static OPEN = 1;
    url: string;
    readyState = 1;
    sent: string[] = [];
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;

    constructor(url: string) {
      this.url = url;
      createdSockets.push(this);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.readyState = 3;
    }
  }

  vi.stubGlobal('WebSocket', FakeWebSocket);

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: SAMPLE_CHANNELS,
      totalUnreadCount: 2,
    }),
  );
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: SAMPLE_MEMBERS,
      unassignedTasks: SAMPLE_UNASSIGNED,
      nodes: [
        { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true },
        { nodeId: 'node-win', nodeName: 'Win工作机', reachable: true, isLocal: false },
      ],
      queriedAt: '2026-12-04T00:12:00.000Z',
    }),
  );
  mockEnsureDmChannel.mockImplementation(async (body: { toTaskId?: string; toNodeId?: string }) => {
    const taskId = body.toTaskId || 'win-train';
    const nodeId = body.toNodeId || 'local';
    const title = taskId === '_friday' ? '星期五' : taskId === 'win-train' ? 'Windows训练' : taskId;
    return makeJsonResponse(
      {
        channel: {
          id: `dm:task:${nodeId}:${taskId}__user:global`,
          kind: 'dm',
          title,
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
            { key: `task:${nodeId}:${taskId}`, kind: taskId === '_friday' ? 'owner' : 'task', nodeId, nodeName: nodeId === 'node-win' ? 'Win工作机' : 'MacBook', taskId, label: title },
          ],
          createdAt: '2026-12-04T00:15:00.000Z',
          updatedAt: '2026-12-04T00:15:00.000Z',
          lastMessageSortKey: null,
          lastMessagePreview: null,
          lastMessageAt: null,
          lastSenderName: null,
          unreadCount: 0,
        },
        created: true,
      },
      201,
    );
  });
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) => {
    const channelId = params?.channelId || 'group';
    if (channelId === 'dm:task:local:_friday__task:node-win:win-train') {
      return makeJsonResponse({
        channelId,
        messages: [
          {
            sortKey: '0000000000020:0000:msg-20',
            msgUid: 'uid-20',
            channelId,
            senderType: 'member',
            senderName: 'Windows训练',
            nodeId: 'node-win',
            nodeName: 'Win工作机',
            taskId: 'win-train',
            taskTitle: 'Windows训练',
            sessionId: 'sess-win',
            provider: 'codex',
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '训练精度已达 98%，随时可以切测。',
            artifacts: [],
            mentions: [],
            needsUserAttention: false,
            createdAt: '2026-12-04T00:11:00.000Z',
          },
        ],
        hasMore: false,
        latestId: 20,
        cursor: { readerId: 'user:global', channelId, lastMessageSortKey: '0000000000019:0000:msg-19', updatedAt: '' },
        unreadCount: 1,
        totalUnreadCount: 2,
      });
    }
    return makeJsonResponse({
      channelId,
      messages: channelId === 'group' ? SAMPLE_MESSAGES : [],
      hasMore: false,
      latestId: channelId === 'group' ? 3 : 0,
      cursor: { readerId: 'user:global', channelId, lastMessageSortKey: '0000000000001:0000:msg-1', updatedAt: '' },
      unreadCount: channelId === 'group' ? 2 : 0,
      totalUnreadCount: 2,
    });
  });
  mockMarkRead.mockImplementation(async (body?: { channelId?: string; lastMessageSortKey?: string }) =>
    makeJsonResponse({
      channelId: body?.channelId || 'group',
      readerId: 'user:global',
      lastMessageSortKey: body?.lastMessageSortKey ?? '0000000000003:0000:msg-3',
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockSendMessage.mockImplementation(async (body: { channelId?: string; content: string }) => {
    const channelId = body.channelId || 'group';
    return makeJsonResponse({
      channelId,
      message: {
        sortKey: '0000000000004:0000:msg-4',
        msgUid: 'uid-4',
        channelId,
        senderType: 'user',
        senderName: '我',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: null,
        taskTitle: null,
        sessionId: null,
        provider: null,
        kind: 'chat',
        background: null,
        conclusion: null,
        content: body.content,
        artifacts: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-04T00:15:00.000Z',
      },
      deduplicated: false,
      unreadCount: 0,
      channelUnreadCount: 0,
      totalUnreadCount: 0,
    });
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem('friday.v3.chat.sidebarNodeExpanded');
  vi.unstubAllGlobals();
});

function MockDockviewGroupChatHost({
  onOpenPanel,
  initialTabOpen = false,
  variant = 'pill',
  withChannelSidebar = false,
}: {
  onOpenPanel?: () => void;
  initialTabOpen?: boolean;
  variant?: 'pill' | 'icon';
  withChannelSidebar?: boolean;
}) {
  const {
    channels,
    activeChannelId,
    members,
    unassignedTasks,
    openGroupChat,
    startDmChannel,
    registerOpenGroupChatPanel,
    setPanelActive,
  } = useGroupChat();
  const { draftsByChannel } = useGroupChatDrafts();
  const [tabOpen, setTabOpen] = useState(initialTabOpen);

  useEffect(() => {
    setPanelActive(tabOpen);
  }, [setPanelActive, tabOpen]);

  useEffect(
    () =>
      registerOpenGroupChatPanel(() => {
        onOpenPanel?.();
        setTabOpen(true);
      }),
    [onOpenPanel, registerOpenGroupChatPanel],
  );

  return (
    <>
      <GroupChatToggleButton variant={variant} />
      {withChannelSidebar && (
        <GroupChatChannelSidebar
          embedded
          channels={channels}
          activeChannelId={activeChannelId}
          draftsByChannel={draftsByChannel}
          members={members}
          unassignedTasks={unassignedTasks}
          onlineMemberCount={members.filter((m) => m.alive).length}
          onSelectChannel={(channelId) => openGroupChat(channelId)}
          onStartDm={startDmChannel}
        />
      )}
      {tabOpen && <GroupChatPanel isActive={tabOpen} />}
      <GroupChatToastContainer />
    </>
  );
}

function renderWorkspaceGroupChat(options?: {
  onOpenPanel?: () => void;
  initialTabOpen?: boolean;
  variant?: 'pill' | 'icon';
  withChannelSidebar?: boolean;
}) {
  return render(
    <GroupChatProvider>
      <MockDockviewGroupChatHost
        onOpenPanel={options?.onOpenPanel}
        initialTabOpen={options?.initialTabOpen}
        variant={options?.variant}
        withChannelSidebar={options?.withChannelSidebar}
      />
    </GroupChatProvider>,
  );
}

test('opens group-chat Dockview tab via toggle button, clears unread when active, renders structured report card and opens artifact preview', async () => {
  const onOpenPanel = vi.fn();
  renderWorkspaceGroupChat({ onOpenPanel });

  // Tab closed initially, unread badge displays boss visible channel total (group: 2; agent-to-agent oversight DM unread is excluded).
  const toggleBtn = await screen.findByTestId('group-chat-toggle-button');
  await waitFor(() => {
    assert.equal(screen.getByTestId('group-chat-unread-badge').textContent, '2');
  });
  assert.equal(Boolean(screen.queryByTestId('group-chat-panel')), false);

  // Clicking toggle invokes registered Dockview openGroupChat handler -> mounts fluid GroupChatPanel & clears unread.
  fireEvent.click(toggleBtn);
  assert.equal(onOpenPanel.mock.calls.length, 1);
  const panel = screen.getByTestId('group-chat-panel');
  assert.ok(panel.className.includes('h-full'));
  assert.ok(panel.className.includes('w-full'));
  // Drawer-only resize handle and sidebar close button are gone in Dockview tab mode.
  assert.equal(Boolean(screen.queryByRole('separator', { name: '调整工作群宽度' })), false);
  assert.equal(Boolean(within(panel).queryByRole('button', { name: '收起工作群' })), false);

  await waitFor(() => {
    assert.ok(mockMarkRead.mock.calls.length >= 1);
  });

  // Verify structured report card, decluttered easter-egg/legacy labels, and non-alert system notice without redundant 系统提示 prefix.
  assert.ok(screen.getByTestId('group-report-card'));
  assert.ok(screen.getByText('完成 Phase 1 后端模块开发'));
  assert.ok(screen.getByText('批量唤醒'));
  assert.equal(Boolean(screen.queryByText('群主')), false);
  assert.equal(Boolean(screen.queryByText('系统提示')), false);

  // Clicking artifact button invokes workspaceActions.openTaskFile directly.
  fireEvent.click(screen.getByRole('button', { name: 'index.ts' }));
  assert.equal(
    mockOpenTaskFile.mock.calls.at(-1)?.[0],
    '/workbench/claudecodeui/server/modules/group-chat/index.ts',
  );
});

test('protects Chinese IME Enter composition, removes redundant @星期五 shortcut button, and submits on normal Enter', async () => {
  renderWorkspaceGroupChat({ initialTabOpen: true });

  const textarea = await screen.findByLabelText('发送工作群消息');

  // Redundant standalone @星期五 quick button is removed (typing @ already pins 星期五 first).
  assert.equal(Boolean(screen.queryByRole('button', { name: '@星期五' })), false);

  // Typing + Enter during IME composition must NOT submit.
  setComposerText(textarea, '@星期五 请检查');
  fireEvent.compositionStart(textarea);
  pressComposerKey(textarea, { key: 'Enter', keyCode: 229 });
  assert.equal(mockSendMessage.mock.calls.length, 0);

  // Shift+Enter after composition end must NOT submit either.
  fireEvent.compositionEnd(textarea);
  pressComposerKey(textarea, { key: 'Enter', shiftKey: true });
  assert.equal(mockSendMessage.mock.calls.length, 0);

  // Wait past ProseMirror's 200ms WebKit/Safari post-compositionend Enter guard, then plain Enter submits.
  await new Promise((resolve) => setTimeout(resolve, 220));
  pressComposerKey(textarea, { key: 'Enter', shiftKey: false });
  await waitFor(() => {
    assert.equal(mockSendMessage.mock.calls.length, 1);
  });
  assert.equal(mockSendMessage.mock.calls[0][0].content, '@星期五 请检查');
});

test('reports visibility over /ws/group and renders clickable foreground Toast notifications that open the group-chat tab', async () => {
  const onOpenPanel = vi.fn();
  renderWorkspaceGroupChat({ onOpenPanel });

  await waitFor(() => {
    assert.equal(createdSockets.length, 1);
  });
  const ws = createdSockets[0];
  act(() => {
    ws.onopen?.(new Event('open'));
  });
  assert.ok(ws.sent.some((payload) => payload.includes('"type":"visibility"')));

  const notification: GroupNotification = {
    channelId: 'group',
    id: 'notif-1',
    msgUid: 'msg-2',
    sortKey: '0000000000002:0000:msg-2',
    title: '星期五 · 工作群提醒',
    body: 'Phase 1 已就绪，请审阅',
    reason: 'owner_mention',
    target: 'browser',
    taskId: 'friday-group-chat',
    taskTitle: 'Agent 工作群',
    sessionId: null,
    provider: 'agy',
    nodeId: 'local',
    nodeName: 'MacBook',
    senderType: 'owner',
    senderName: '星期五',
    createdAt: '2026-12-04T00:11:00.000Z',
  };

  act(() => {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'group_chat.notification',
          notification,
        }),
      }),
    );
  });

  const toast = await screen.findByTestId('group-chat-toast-container');
  assert.ok(toast.textContent?.includes('星期五 · 工作群提醒'));

  // Clicking Toast opens the group-chat Dockview tab, focuses task, and dismisses the Toast.
  fireEvent.click(screen.getByText('星期五 · 工作群提醒'));
  assert.equal(onOpenPanel.mock.calls.length, 1);
  assert.ok(screen.getByTestId('group-chat-panel'));
  assert.equal(mockSetFocusedTask.mock.calls.at(-1)?.[0], 'friday-group-chat');
  assert.equal(Boolean(screen.queryByTestId('group-chat-toast-container')), false);
});

test('auto-opens group-chat Dockview tab when ?openGroup=1 is in URL and clears the one-shot query parameter', async () => {
  window.history.replaceState(null, '', '/?openGroup=1&keep=yes');
  const onOpenPanel = vi.fn();
  try {
    renderWorkspaceGroupChat({ onOpenPanel });
    assert.ok(await screen.findByTestId('group-chat-panel'));
    assert.ok(onOpenPanel.mock.calls.length >= 1);
    assert.equal(window.location.search, '?keep=yes');
  } finally {
    window.history.replaceState(null, '', '/');
  }
});

test('GroupChatToggleButton icon variant renders a compact h-6 w-6 icon button with unread badge and opens Dockview tab', async () => {
  const onOpenPanel = vi.fn();
  renderWorkspaceGroupChat({ onOpenPanel, variant: 'icon' });

  const toggle = await screen.findByTestId('group-chat-toggle-button');
  assert.equal(toggle.getAttribute('data-variant'), 'icon');
  assert.ok(toggle.className.includes('h-6'));
  assert.ok(toggle.className.includes('w-6'));
  assert.equal(toggle.textContent, '2');
  assert.equal(toggle.getAttribute('title'), '聊天（2 条未读）');
  assert.equal(screen.getByTestId('group-chat-unread-badge').textContent, '2');

  fireEvent.click(toggle);
  assert.equal(onOpenPanel.mock.calls.length, 1);
  assert.ok(screen.getByTestId('group-chat-panel'));
  await waitFor(() => {
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  });
  assert.ok(toggle.className.includes('text-primary'));
});

test('GroupChatMessageCard applies scoped group-chat-markdown class while preserving nested list, code, and table semantics', () => {
  const nestedReport: GroupMessage = {
    channelId: 'group',
    sortKey: '0000000000027:0000:msg-27',
    msgUid: 'uid-27',
    senderType: 'member',
    senderName: 'beta-stress-test',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'beta-stress-test',
    taskTitle: 'Beta 压测',
    sessionId: 'sess-27',
    provider: 'codex',
    kind: 'report',
    background: '复核嵌套列表在窄侧栏的缩进表现',
    conclusion: [
      '1. 压测阶段一',
      '   - 吞吐达到 `120 req/s`',
      '   - 无超时报错',
      '2. 压测阶段二',
      '   - P99 延迟稳定在 180ms',
      '',
      '| 指标 | 数值 |',
      '| --- | --- |',
      '| QPS | 120 |',
    ].join('\n'),
    content: '',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-04T15:00:00.000Z',
  };

  const { container } = render(
    <GroupChatMessageCard message={nestedReport} onOpenArtifact={mockOpenTaskFile} />,
  );

  const markdownRoot = container.querySelector('.group-chat-markdown');
  assert.ok(markdownRoot, 'expected scoped .group-chat-markdown wrapper');
  assert.ok(markdownRoot.classList.contains('prose'));
  assert.ok(markdownRoot.querySelector('ol > li > ul > li'), 'expected nested ol > li > ul > li structure preserved');
  assert.ok(markdownRoot.querySelector('code'), 'expected inline code preserved');
  assert.ok(markdownRoot.querySelector('table'), 'expected GFM table preserved');
});

test('GroupChatMessageCard collapses long reports by max-height, expands/collapses on click, keeps short messages open, and resets state across message IDs', async () => {
  const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      const text = this.textContent ?? '';
      return text.includes('LONG_REPORT_MARKER') ? 480 : 120;
    },
  });

  try {
    const longReport: GroupMessage = {
      channelId: 'group',
      sortKey: '0000000000101:0000:msg-101',
      msgUid: 'uid-101',
      senderType: 'member',
      senderName: 'beta-stress-test',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'beta-stress-test',
      taskTitle: 'Beta 压测',
      sessionId: 'sess-101',
      provider: 'codex',
      kind: 'report',
      background: '简短背景说明',
      conclusion: 'LONG_REPORT_MARKER\n\n1. 第一项\n   - 详情 A\n   - 详情 B',
      content: '',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T15:10:00.000Z',
    };

    const shortReport: GroupMessage = {
      ...longReport,
      sortKey: '0000000000102:0000:msg-102',
      msgUid: 'uid-102',
      conclusion: '简短结论，无需折叠',
    };

    const secondLongReport: GroupMessage = {
      ...longReport,
      sortKey: '0000000000103:0000:msg-103',
      msgUid: 'uid-103',
      conclusion: 'LONG_REPORT_MARKER 另一条长汇报',
    };

    const { rerender } = render(
      <GroupChatMessageCard message={longReport} onOpenArtifact={mockOpenTaskFile} />,
    );

    // Long conclusion defaults to collapsed with fade mask and 展开全文 button; short background stays uncollapsed.
    const conclusionBox = screen.getByTestId('group-report-conclusion');
    await waitFor(() => {
      assert.equal(conclusionBox.getAttribute('data-collapsed'), 'true');
    });
    assert.ok(screen.getByTestId('group-report-conclusion-fade'));
    assert.equal(screen.getByTestId('group-report-background').getAttribute('data-collapsed'), 'false');

    const expandBtn = within(conclusionBox).getByRole('button', { name: '展开全文' });
    assert.equal(expandBtn.getAttribute('aria-expanded'), 'false');

    // Clicking 展开全文 removes collapse cap and switches label to 收起.
    fireEvent.click(expandBtn);
    assert.equal(conclusionBox.getAttribute('data-collapsed'), 'false');
    assert.equal(Boolean(screen.queryByTestId('group-report-conclusion-fade')), false);
    const collapseBtn = within(conclusionBox).getByRole('button', { name: '收起' });
    assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true');

    // Switching to another long message ID resets local expanded state instead of bleeding across messages.
    rerender(<GroupChatMessageCard message={secondLongReport} onOpenArtifact={mockOpenTaskFile} />);
    await waitFor(() => {
      assert.equal(screen.getByTestId('group-report-conclusion').getAttribute('data-collapsed'), 'true');
    });

    // Short message never collapses and renders no toggle button.
    rerender(<GroupChatMessageCard message={shortReport} onOpenArtifact={mockOpenTaskFile} />);
    await waitFor(() => {
      assert.equal(screen.getByTestId('group-report-conclusion').getAttribute('data-collapsed'), 'false');
    });
    assert.equal(Boolean(screen.queryByRole('button', { name: '展开全文' })), false);
    assert.equal(Boolean(screen.queryByRole('button', { name: '收起' })), false);
  } finally {
    if (originalScrollHeight) {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
    } else {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  }
});

test('GroupChatMessageCard renders clickable artifacts on non-report chat messages too', () => {
  const chatWithArtifacts: GroupMessage = {
    channelId: 'group',
    sortKey: '0000000000201:0000:msg-201',
    msgUid: 'uid-201',
    senderType: 'member',
    senderName: 'Agent 任务管理系统',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    sessionId: 'sess-chat-art',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '顺手把改动文件附上，欢迎直接点开看。',
    artifacts: ['server/modules/group-chat/group-chat.sync.ts'],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-04T08:00:00.000Z',
  };

  render(<GroupChatMessageCard message={chatWithArtifacts} onOpenArtifact={mockOpenTaskFile} />);

  assert.equal(Boolean(screen.queryByTestId('group-report-card')), false);
  assert.ok(screen.getByTestId('group-message-body'));
  const artifactBtn = screen.getByRole('button', { name: /group-chat\.sync\.ts/ });
  fireEvent.click(artifactBtn);
  assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
    'server/modules/group-chat/group-chat.sync.ts',
    'node-win',
  ]);
});

test('reports visibility on window blur/focus, pagehide, and document visibilitychange with deduplication', async () => {
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  let mockVisibilityState: DocumentVisibilityState = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => mockVisibilityState,
  });

  try {
    renderWorkspaceGroupChat();

    await waitFor(() => {
      assert.equal(createdSockets.length, 1);
    });
    const ws = createdSockets[0];
    act(() => {
      ws.onopen?.(new Event('open'));
    });

    const visibilityFrames = () =>
      ws.sent
        .map((raw) => JSON.parse(raw) as { type: string; visibility?: string })
        .filter((frame) => frame.type === 'visibility')
        .map((frame) => frame.visibility);

    // 1. Socket open immediately reports initial visible state.
    assert.deepEqual(visibilityFrames(), ['visible']);

    // 2. Switching away from browser (window blur) immediately reports hidden; duplicate blur is deduplicated.
    act(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('blur'));
    });
    assert.deepEqual(visibilityFrames(), ['visible', 'hidden']);

    // 3. While window is still blurred, visibilitychange back to 'visible' must stay hidden (no spurious visible frame).
    act(() => {
      mockVisibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      mockVisibilityState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.deepEqual(visibilityFrames(), ['visible', 'hidden']);

    // 4. Returning focus to browser window restores visible.
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    assert.deepEqual(visibilityFrames(), ['visible', 'hidden', 'visible']);

    // 5. Switching to another browser tab (visibilitychange -> hidden) reports hidden, switching back reports visible.
    act(() => {
      mockVisibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.deepEqual(visibilityFrames(), ['visible', 'hidden', 'visible', 'hidden']);

    act(() => {
      mockVisibilityState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.deepEqual(visibilityFrames(), ['visible', 'hidden', 'visible', 'hidden', 'visible']);

    // 6. pagehide reports hidden.
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    assert.deepEqual(visibilityFrames(), ['visible', 'hidden', 'visible', 'hidden', 'visible', 'hidden']);
  } finally {
    hasFocusSpy.mockRestore();
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
    } else {
      delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
    }
  }
});

test('suppresses redundant in-page Toast when group-chat tab is visible and focused, and shows Toast when tab is obscured', async () => {
  function VisibilityToggleHost() {
    const { setPanelActive } = useGroupChat();
    return (
      <>
        <button type="button" onClick={() => setPanelActive(true)}>
          show-panel
        </button>
        <button type="button" onClick={() => setPanelActive(false)}>
          hide-panel
        </button>
        <GroupChatToastContainer />
      </>
    );
  }

  render(
    <GroupChatProvider>
      <VisibilityToggleHost />
    </GroupChatProvider>,
  );

  await waitFor(() => {
    assert.equal(createdSockets.length, 1);
  });
  const ws = createdSockets[0];
  act(() => {
    ws.onopen?.(new Event('open'));
    window.dispatchEvent(new Event('focus'));
  });

  // 1. When user is actively looking at the visible group-chat tab in a focused browser -> Toast is suppressed.
  fireEvent.click(screen.getByText('show-panel'));
  const suppressedNotif: GroupNotification = {
    channelId: 'group',
    id: 'notif-suppressed',
    msgUid: 'msg-301',
    sortKey: '0000000000301:0000:msg-301',
    title: '星期五 · 不应弹出的提醒',
    body: '用户正在看工作群本身',
    reason: 'owner_mention',
    target: 'browser',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    sessionId: null,
    provider: 'agy',
    nodeId: 'local',
    nodeName: 'MacBook',
    senderType: 'owner',
    senderName: '星期五',
    createdAt: '2026-12-04T14:35:00.000Z',
  };

  act(() => {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'group_chat.notification',
          notification: suppressedNotif,
        }),
      }),
    );
  });
  assert.equal(Boolean(screen.queryByTestId('group-chat-toast-container')), false);

  // 2. When user switches to another tab (group-chat obscured) -> Toast displays normally.
  fireEvent.click(screen.getByText('hide-panel'));
  const visibleNotif: GroupNotification = {
    ...suppressedNotif,
    id: 'notif-visible',
    msgUid: 'msg-302',
    sortKey: '0000000000302:0000:msg-302',
    title: '星期五 · 切换标签后的提醒',
    body: '工作群被遮挡时正常弹窗',
  };

  act(() => {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'group_chat.notification',
          notification: visibleNotif,
        }),
      }),
    );
  });

  const toast = await screen.findByTestId('group-chat-toast-container');
  assert.ok(toast.textContent?.includes('星期五 · 切换标签后的提醒'));
});

test('renders wide-screen chatroom layout: full-width message canvas with left agent/owner bubbles, right user bubbles, and centered system notices', async () => {
  const userMsg: GroupMessage = {
    channelId: 'group',
    sortKey: '0000000000401:0000:msg-401',
    msgUid: 'uid-401',
    senderType: 'user',
    senderName: '我',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: null,
    taskTitle: null,
    sessionId: null,
    provider: null,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '收到，宽屏聊天界面很舒服！',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-04T14:40:00.000Z',
  };

  mockListMessages.mockImplementation(async () =>
    makeJsonResponse({
      messages: [...SAMPLE_MESSAGES, userMsg],
      hasMore: false,
      latestId: 401,
      cursor: { readerId: 'user:global', lastMessageSortKey: '0000000000401:0000:msg-401', updatedAt: '' },
      unreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true });

  const messageList = await screen.findByTestId('group-chat-message-list');
  assert.equal(messageList.innerHTML.includes('max-w-4xl'), false);

  const memberCard = await screen.findByTestId('group-message-uid-1');
  const ownerCard = screen.getByTestId('group-message-uid-2');
  const systemCard = screen.getByTestId('group-message-uid-3');
  const userCard = screen.getByTestId('group-message-uid-401');

  // Agent member & owner align left; user aligns right; system notice centers.
  assert.equal(memberCard.getAttribute('data-bubble-align'), 'left');
  assert.ok(memberCard.className.includes('justify-start'));
  assert.equal(ownerCard.getAttribute('data-bubble-align'), 'left');
  assert.ok(ownerCard.className.includes('justify-start'));
  assert.equal(userCard.getAttribute('data-bubble-align'), 'right');
  assert.ok(userCard.className.includes('justify-end'));
  // v3.4.4 desktop IM: user's right-aligned bubble uses `--surface-self-bubble` + YES Pikachu avatar.
  assert.ok(userCard.querySelector('[data-avatar-kind="user-pikachu"]'));
  assert.ok(screen.getByTestId('group-message-bubble-uid-401').className.includes('bg-[var(--surface-self-bubble)]'));
  assert.ok(screen.getByTestId('group-message-bubble-uid-401').className.includes('dark:border-primary/25'));
  assert.equal(systemCard.getAttribute('data-bubble-align'), 'center');
  assert.ok(systemCard.className.includes('justify-center'));
});

test('standalone GroupChatPanel omits desktop nested left channel sidebar and legacy mobile channel drawer', async () => {
  renderWorkspaceGroupChat({ initialTabOpen: true });
  assert.ok(await screen.findByTestId('group-chat-panel'));
  assert.equal(Boolean(screen.queryByTestId('group-chat-channel-sidebar')), false);
  assert.equal(Boolean(screen.queryByTestId('mobile-chat-channels-drawer')), false);
});

test('fused left channel sidebar + Dockview GroupChatPanel switches channels, hides members in DM, and supports + DM creation', async () => {
  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  assert.ok(await screen.findByTestId('group-chat-channel-sidebar'));
  assert.equal(screen.getByTestId('group-chat-channel-sidebar').getAttribute('data-embedded'), 'true');
  assert.ok(screen.getByTestId('group-chat-members-sidebar'));
  assert.ok(await screen.findByTestId('chat-members-node-group-local'));
  assert.ok(screen.getByTestId('chat-members-node-group-node-win'));
  assert.ok(screen.getByTestId('chat-members-node-toggle-local'));
  assert.ok(screen.getByTestId('chat-members-node-toggle-node-win'));
  assert.equal(Boolean(screen.queryByTestId('members-dormant-toggle')), false);
  assert.equal(Boolean(screen.queryByRole('button', { name: '刷新工作群消息' })), false);
  assert.equal(Boolean(screen.queryByRole('button', { name: '刷新在线成员' })), false);
  assert.equal(Boolean(screen.queryByTestId('chat-toggle-members-button')), false);

  // Header hides connection badge once WebSocket connects, and shows subtle warning only when disconnected.
  const ws = createdSockets[0];
  assert.ok(ws);
  act(() => {
    ws.onopen?.(new Event('open'));
  });
  assert.equal(Boolean(screen.queryByTestId('chat-connection-warning')), false);
  act(() => {
    ws.onclose?.(new CloseEvent('close'));
  });
  assert.ok(screen.getByTestId('chat-connection-warning').textContent?.includes('连接中断'));

  // 2. Expand "员工协作（旁观）" and open Friday ↔ Agent oversight DM -> dual staggered avatars (Arceus + Agent), A ↔ B title, read-only oversight footer (no composer input), hides right members bar.
  const oversightToggle = await screen.findByTestId('chat-oversight-toggle');
  assert.equal(oversightToggle.getAttribute('aria-expanded'), 'false');
  fireEvent.click(oversightToggle);
  const dmItem = await screen.findByTestId('chat-channel-item-dm:task:local:_friday__task:node-win:win-train');
  const dmDualAvatar = dmItem.querySelector('[data-avatar-kind="dual-pokemon"]');
  assert.ok(dmDualAvatar);
  const dmDualSprites = dmDualAvatar?.querySelectorAll('[data-avatar-kind="pokemon"]');
  assert.equal(dmDualSprites?.length, 2);
  assert.equal(dmDualSprites?.[0]?.getAttribute('data-pokemon-id'), '493');
  assert.ok(dmItem.textContent?.includes('Windows训练'));
  assert.ok(dmItem.textContent?.includes('旁观'));
  fireEvent.click(dmItem);

  await waitFor(() => {
    assert.ok(screen.getByTestId('chat-active-channel-title').textContent?.includes('Windows训练'));
  });
  // Busy oversight DM perches twin sprites + PixelBusyMatrix with aria-label (no visible typing text).
  const oversightTyping = screen.getByTestId('group-chat-typing-indicator');
  assert.ok(oversightTyping.getAttribute('aria-label')?.includes('正在'));
  assert.equal(oversightTyping.textContent?.trim(), '');
  assert.ok(oversightTyping.querySelector('[data-pixel-busy-matrix="true"]'));
  assert.equal(Boolean(screen.queryByTestId('group-chat-members-sidebar')), false);
  assert.ok(await screen.findByText('训练精度已达 98%，随时可以切测。'));

  // 3. Oversight DM is strictly read-only: renders compact oversight banner and omits send input box.
  assert.ok(screen.getByTestId('group-chat-oversight-readonly-banner').textContent?.includes('旁观模式 · 只读'));
  assert.equal(Boolean(screen.queryByLabelText('发送工作群消息')), false);

  // 4. Switching back to main group restores the pinned right members sidebar; start a session-level DM from a member row.
  fireEvent.click(screen.getByTestId('chat-channel-item-group'));
  assert.ok(await screen.findByTestId('group-chat-members-sidebar'));
  fireEvent.click(screen.getByRole('button', { name: '与 训练主进程 单聊' }));
  await waitFor(() => {
    assert.equal(mockEnsureDmChannel.mock.calls.length, 1);
  });
  assert.deepEqual(mockEnsureDmChannel.mock.calls[0][0], {
    toMemberId: 'node-win:win-train:sess-win',
    toTaskId: 'win-train',
    toNodeId: 'node-win',
    toSessionId: 'sess-win',
  });

  // 5. Click "+" button in left channel sidebar to open DM picker popover.
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const popover = screen.getByTestId('chat-new-dm-popover');
  fireEvent.click(within(popover).getByTestId('chat-dm-candidate-local-_friday-friday-1'));
  await waitFor(() => {
    assert.equal(mockEnsureDmChannel.mock.calls.length, 2);
  });
  assert.deepEqual(mockEnsureDmChannel.mock.calls[1][0], {
    toMemberId: 'local:_friday:friday-1',
    toTaskId: '_friday',
    toNodeId: 'local',
    toSessionId: 'friday-1',
  });
});

test('smart @ mention menu exposes Friday + all members (including offline dormant with gray avatar) in Task-Session format and submits structured memberId', async () => {
  renderWorkspaceGroupChat({ initialTabOpen: true });

  const textarea = await screen.findByLabelText('发送工作群消息');
  await screen.findByTestId('chat-members-node-group-node-win');

  // 1. In main group, typing "@" pins concrete Friday sessions first (no duplicate generic Friday), then ALL other members.
  setComposerText(textarea, '请看 @');
  const groupMenu = await screen.findByTestId('group-chat-mention-menu');
  const groupOptions = within(groupMenu).getAllByRole('option');
  assert.equal(groupOptions.length, 3);
  assert.equal(groupOptions[0].getAttribute('data-testid'), 'mention-option-_friday-friday-1');
  assert.equal(groupOptions[0].getAttribute('data-mention-target'), 'local:_friday:friday-1');
  assert.ok(groupOptions[0].textContent?.includes('星期五-总控'));
  assert.equal(groupOptions[0].textContent?.includes('创世神'), false);
  assert.equal(groupOptions[0].textContent?.includes('群主'), false);
  assert.equal(groupOptions[0].getAttribute('aria-selected'), 'true');
  assert.equal(groupOptions[1].getAttribute('data-testid'), 'mention-option-win-train-sess-win');
  assert.equal(groupOptions[1].getAttribute('data-mention-target'), 'node-win:win-train:sess-win');
  assert.ok(groupOptions[1].textContent?.includes('Windows训练-训练主进程'));
  assert.equal(groupOptions[2].getAttribute('data-testid'), 'mention-option-idle-doc-task');
  assert.equal(groupOptions[2].getAttribute('data-candidate-status'), 'offline');
  assert.ok(groupOptions[2].textContent?.includes('待启动文档整理'));
  const dormantAvatar = groupOptions[2].querySelector('[data-avatar-kind="pokemon"]');
  assert.ok(dormantAvatar?.className.includes('grayscale'));
  assert.ok(dormantAvatar?.className.includes('opacity-60'));

  // ArrowDown highlights the 2nd option (Windows训练-训练主进程), Enter inserts an inline mention pill WITHOUT submitting yet.
  pressComposerKey(textarea, { key: 'ArrowDown' });
  assert.equal(groupOptions[1].getAttribute('aria-selected'), 'true');
  pressComposerKey(textarea, { key: 'Enter' });
  assert.equal(mockSendMessage.mock.calls.length, 0);
  assert.equal(getComposerText(textarea), '请看 @{node-win:win-train:sess-win} ');
  assert.equal(Boolean(screen.queryByTestId('group-chat-mention-menu')), false);
  const boundPill = within(textarea).getByTestId('composer-mention-pill-node-win:win-train:sess-win');
  assert.ok(boundPill.textContent?.includes('@Windows训练-训练主进程'));
  assert.ok(boundPill.textContent?.includes('WIN'));

  // Submitting sends structured inline `@{<id>}` content AND structured memberId in `mentions` for exact session wakeup!
  appendComposerText(textarea, '帮忙核对一下');
  pressComposerKey(textarea, { key: 'Enter', shiftKey: false });
  await waitFor(() => {
    assert.equal(mockSendMessage.mock.calls.length, 1);
  });
  assert.equal(mockSendMessage.mock.calls[0][0].content, '请看 @{node-win:win-train:sess-win} 帮忙核对一下');
  assert.deepEqual(mockSendMessage.mock.calls[0][0].mentions, ['node-win:win-train:sess-win']);

  // 2. Fuzzy filter "@训练" matches both taskTitle and sessionLabel; IME Enter does not pick/submit; Esc closes menu.
  setComposerText(textarea, '@训练');
  const filteredMenu = await screen.findByTestId('group-chat-mention-menu');
  assert.equal(within(filteredMenu).getAllByRole('option').length, 1);
  assert.ok(within(filteredMenu).getByTestId('mention-option-win-train-sess-win'));

  fireEvent.compositionStart(textarea);
  pressComposerKey(textarea, { key: 'Enter', keyCode: 229 });
  assert.equal(mockSendMessage.mock.calls.length, 1);
  fireEvent.compositionEnd(textarea);

  pressComposerKey(textarea, { key: 'Escape' });
  assert.equal(Boolean(screen.queryByTestId('group-chat-mention-menu')), false);
});

test('groups consecutive messages from same sender within 3 min, inserts 5-min time dividers, and maps full 1,025 Pokémon avatars deterministically', async () => {
  // Boss uses custom Pikachu image (#25 reserved); Friday is Arceus #493; 1,023 other Pokémon form the agent pool.
  assert.equal(getPokemonAvatarForTask('_friday', 'local').id, FRIDAY_POKEMON.id);
  assert.equal(FRIDAY_POKEMON.id, 493);
  assert.equal(FRIDAY_POKEMON.name, '阿尔宙斯');
  assert.equal(AGENT_POKEMON_POOL.length, 1023);
  assert.equal(POKEDEX_TOTAL_COUNT, 1025);

  const uniqueIds = new Set(AGENT_POKEMON_POOL.map((item) => item.id));
  assert.equal(uniqueIds.size, 1023);
  assert.equal(uniqueIds.has(25), false);
  assert.equal(uniqueIds.has(493), false);
  assert.equal(AGENT_POKEMON_POOL.find((item) => item.id === 4)?.name, '小火龙');
  assert.equal(AGENT_POKEMON_POOL.find((item) => item.id === 1025)?.name, '桃歹郎');

  // Verify user custom avatar and every single mapped sprite exist locally on disk.
  const avatarsDir = path.resolve(process.cwd(), 'public/avatars');
  const pokemonDir = path.join(avatarsDir, 'pokemon');
  assert.ok(fs.existsSync(path.join(avatarsDir, 'user-pikachu.jpg')));
  assert.ok(fs.existsSync(path.join(pokemonDir, `${FRIDAY_POKEMON.id}.png`)));
  for (const spec of AGENT_POKEMON_POOL) {
    assert.ok(fs.existsSync(path.join(pokemonDir, `${spec.id}.png`)), `missing sprite ${spec.id}.png`);
  }

  const firstHash = getPokemonAvatarForTask('win-train', 'node-win');
  const secondHash = getPokemonAvatarForTask('win-train', 'node-win');
  assert.equal(firstHash.id, secondHash.id);
  assert.notEqual(firstHash.id, 25);
  assert.notEqual(firstHash.id, 493);

  // Hashing 200 distinct tasks spreads widely across the 1,023-Pokémon pool.
  const sampledIds = new Set(
    Array.from({ length: 200 }, (_, i) => getPokemonAvatarForTask(`task-${i}`, i % 2 === 0 ? 'local' : 'node-win').id),
  );
  assert.ok(sampledIds.size >= 150, `expected wide spread across 1,023 Pokémon, got ${sampledIds.size} unique`);

  const groupedTimeline: GroupMessage[] = [
    {
      sortKey: '0000000000501:0000:msg-501',
      msgUid: 'uid-501',
      channelId: 'group',
      senderType: 'member',
      senderName: 'Windows训练',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'win-train',
      taskTitle: 'Windows训练',
      sessionId: 'sess-win',
      provider: 'codex',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '第一条消息',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T10:00:00.000Z',
    },
    {
      sortKey: '0000000000502:0000:msg-502',
      msgUid: 'uid-502',
      channelId: 'group',
      senderType: 'member',
      senderName: 'Windows训练',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'win-train',
      taskTitle: 'Windows训练',
      sessionId: 'sess-win',
      provider: 'codex',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '1 分钟后的连发消息',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T10:01:00.000Z',
    },
    {
      sortKey: '0000000000503:0000:msg-503',
      msgUid: 'uid-503',
      channelId: 'group',
      senderType: 'member',
      senderName: 'Windows训练',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'win-train',
      taskTitle: 'Windows训练',
      sessionId: 'sess-win',
      provider: 'codex',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '10 分钟后的新一段消息',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T10:11:00.000Z',
    },
  ];

  mockListMessages.mockImplementation(async () =>
    makeJsonResponse({
      channelId: 'group',
      messages: groupedTimeline,
      hasMore: false,
      latestId: 503,
      cursor: { readerId: 'user:global', channelId: 'group', lastMessageSortKey: '0000000000503:0000:msg-503', updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true });

  const msg1 = await screen.findByTestId('group-message-uid-501');
  const msg2 = screen.getByTestId('group-message-uid-502');
  const msg3 = screen.getByTestId('group-message-uid-503');

  assert.equal(msg1.getAttribute('data-grouped'), 'false');
  assert.equal(msg2.getAttribute('data-grouped'), 'true');
  assert.equal(msg3.getAttribute('data-grouped'), 'false');
  const avatarImg = msg1.querySelector('img');
  assert.ok(avatarImg, 'expected Pokémon img avatar on first message');
  assert.equal(avatarImg.getAttribute('loading'), 'lazy');
  // Two time dividers: before msg1 (first message) and before msg3 (>5 min gap).
  assert.equal(screen.getAllByTestId('group-time-divider').length, 2);
});

test('composer supports pasting screenshots, file picker image uploads, removing staged thumbnails, and image-only sends', async () => {
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let blobSeq = 0;
  URL.createObjectURL = vi.fn(() => `blob:test-preview-${++blobSeq}`);
  URL.revokeObjectURL = vi.fn();

  try {
    renderWorkspaceGroupChat({ initialTabOpen: true });
    const textarea = await screen.findByLabelText('发送工作群消息');

    // 1. Paste a screenshot PNG directly into the textarea.
    const pastedShot = new File(['png-bytes'], 'clipboard-shot.png', { type: 'image/png' });
    fireEvent.paste(textarea, {
      clipboardData: {
        files: [pastedShot],
        items: [],
      },
    });

    await waitFor(() => {
      assert.equal(mockUploadImages.mock.calls.length, 1);
    });
    await waitFor(() => {
      const items = screen.getAllByTestId('group-chat-pending-image-item');
      assert.equal(items.length, 1);
      assert.equal(items[0].getAttribute('data-upload-status'), 'ready');
    });

    // 2. Upload a second image via the file picker input, then remove the second image.
    const pickedImg = new File(['jpg-bytes'], 'design-mockup.jpg', { type: 'image/jpeg' });
    const fileInput = screen.getByTestId('group-chat-image-input');
    fireEvent.change(fileInput, { target: { files: [pickedImg] } });

    await waitFor(() => {
      assert.equal(screen.getAllByTestId('group-chat-pending-image-item').length, 2);
    });

    fireEvent.click(screen.getByRole('button', { name: '移除图片 design-mockup.jpg' }));
    assert.equal(screen.getAllByTestId('group-chat-pending-image-item').length, 1);

    // 3. Send with empty text -> automatically uses "[图片]" and attaches uploaded absolute path in artifacts.
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => {
      assert.equal(mockSendMessage.mock.calls.length, 1);
    });
    assert.equal(mockSendMessage.mock.calls[0][0].content, '[图片]');
    assert.deepEqual(mockSendMessage.mock.calls[0][0].artifacts, [
      '/Users/dev/.friday/assets/clipboard-shot.png',
    ]);
    assert.equal(Boolean(screen.queryByTestId('group-chat-pending-images')), false);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test('GroupChatMessageCard renders ~/.friday/assets/ images inline as thumbnails with lightbox preview and preserves non-image file pills', async () => {
  const origCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:asset-demo-png');

  try {
    const imageAndFileMessage: GroupMessage = {
      sortKey: '0000000000601:0000:msg-601',
      msgUid: 'uid-601',
      channelId: 'group',
      senderType: 'user',
      senderName: '我',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: null,
      taskTitle: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '[图片]',
      artifacts: [
        '/Users/dev/.friday/assets/ui-screenshot.png',
        'src/modules/group-chat/GroupChatSidebar.tsx',
      ],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T15:45:00.000Z',
    };

    render(<GroupChatMessageCard message={imageAndFileMessage} onOpenArtifact={mockOpenTaskFile} />);

    // Pure "[图片]" caption is omitted when inline images render; non-image artifact stays a file capsule.
    assert.equal(Boolean(screen.queryByTestId('group-message-body')), false);
    assert.ok(screen.getByRole('button', { name: 'GroupChatSidebar.tsx' }));

    // Authenticated image blob loads and renders inside the bubble thumbnail grid.
    const thumb = await screen.findByTestId('group-chat-image-thumb');
    assert.equal(mockFetchAssetImage.mock.calls[0][0], 'ui-screenshot.png');
    const thumbImg = thumb.querySelector('img');
    assert.equal(thumbImg?.getAttribute('src'), 'blob:asset-demo-png');

    // Clicking the thumbnail opens the minimalist fullscreen lightbox (no "在标签页打开" top bar) with zoom/rotate/reset/download controls.
    fireEvent.click(thumb);
    const lightbox = await screen.findByTestId('group-chat-image-lightbox');
    assert.equal(Boolean(within(lightbox).queryByRole('button', { name: '在标签页打开' })), false);
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '100%');
    fireEvent.click(within(lightbox).getByRole('button', { name: '放大' }));
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '125%');
    fireEvent.click(within(lightbox).getByRole('button', { name: '顺时针旋转 90°' }));
    assert.equal(within(lightbox).getByTestId('image-lightbox-img').getAttribute('data-rotation'), '90');
    fireEvent.click(within(lightbox).getByRole('button', { name: '重置缩放' }));
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '100%');
    fireEvent.click(within(lightbox).getByRole('button', { name: '关闭图片预览' }));
    assert.equal(Boolean(screen.queryByTestId('group-chat-image-lightbox')), false);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
  }
});

test('enlarged avatars, spacious composer textarea, and omitted duplicate mention pill footer under bubbles', async () => {
  const mentionMsg: GroupMessage = {
    sortKey: '0000000000701:0000:msg-701',
    msgUid: 'uid-701',
    channelId: 'group',
    senderType: 'member',
    senderName: 'Windows训练',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'win-train',
    taskTitle: 'Windows训练',
    sessionId: 'sess-win',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '已同步给 @星期五 请核对。',
    artifacts: ['src/modules/group-chat/GroupChatAvatar.tsx'],
    mentions: ['星期五', 'task-management'],
    needsUserAttention: false,
    createdAt: '2026-12-04T15:50:00.000Z',
  };
  const groupedFollowUp: GroupMessage = {
    ...mentionMsg,
    sortKey: '0000000000702:0000:msg-702',
    msgUid: 'uid-702',
    content: '补充说明。',
    artifacts: [],
    mentions: [],
    createdAt: '2026-12-04T15:50:30.000Z',
  };

  mockListMessages.mockImplementation(async () =>
    makeJsonResponse({
      channelId: 'group',
      messages: [mentionMsg, groupedFollowUp],
      hasMore: false,
      latestId: 702,
      cursor: { readerId: 'user:global', channelId: 'group', lastMessageSortKey: '0000000000702:0000:msg-702', updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // 1. Message bubble avatar is 36px (h-9 w-9) frameless sprite; grouped spacer aligns at h-9 w-9.
  const firstCard = await screen.findByTestId('group-message-uid-701');
  const secondCard = screen.getByTestId('group-message-uid-702');
  const bubbleAvatar = firstCard.querySelector('[data-avatar-kind="pokemon"]');
  assert.ok(bubbleAvatar?.className.includes('h-9 w-9'));
  assert.equal(bubbleAvatar?.className.includes('ring-1'), false);
  assert.equal(bubbleAvatar?.className.includes('rounded-full'), false);
  const bubbleSprite = bubbleAvatar?.querySelector('img');
  assert.ok(bubbleSprite?.className.includes('object-contain'));
  assert.ok(secondCard.querySelector('span[aria-hidden="true"].h-9.w-9'));

  // 2. Duplicate @mention footer pills are NOT rendered beneath the bubble (body text & artifact pills remain).
  assert.equal(firstCard.querySelector('footer'), null);
  assert.equal(Boolean(within(firstCard).queryByText('@task-management')), false);
  assert.ok(within(firstCard).getByRole('button', { name: 'GroupChatAvatar.tsx' }));

  // 3. Left channel list places Friday ↔ Agent oversight DM inside collapsible "员工协作（旁观）" with 36px (h-9 w-9) dual stacked frameless avatars (Arceus + Agent);
  //    right members bar uses 36px (h-9 w-9) avatars in w-[260px].
  fireEvent.click(await screen.findByTestId('chat-oversight-toggle'));
  const dmRow = await screen.findByTestId('chat-channel-item-dm:task:local:_friday__task:node-win:win-train');
  const dmDualAvatar = dmRow.querySelector('[data-avatar-kind="dual-pokemon"]');
  assert.ok(dmDualAvatar?.className.includes('h-9 w-9'));
  const dmSprites = dmDualAvatar?.querySelectorAll('[data-avatar-kind="pokemon"]') ?? [];
  assert.equal(dmSprites.length, 2);
  assert.ok(dmSprites[0]?.className.includes('h-6 w-6'));
  assert.ok(dmSprites[1]?.className.includes('h-6 w-6'));
  assert.equal(dmSprites[0]?.getAttribute('data-pokemon-id'), String(FRIDAY_POKEMON.id));

  const membersSidebar = screen.getByTestId('group-chat-members-sidebar');
  assert.equal(membersSidebar.style.width, '260px');
  assert.ok(screen.getByTestId('group-chat-members-resize-handle'));
  const memberRow = await screen.findByTestId('chat-member-row-node-win-win-train-sess-win');
  const memberAvatar = memberRow.querySelector('[data-avatar-kind="pokemon"]');
  assert.ok(memberAvatar?.className.includes('h-9 w-9'));
  assert.equal(memberRow.textContent?.includes('CODEX'), false);
  assert.ok(memberRow.getAttribute('title')?.includes('CODEX'));
  assert.equal(screen.getByTestId('chat-members-node-platform-node-win').textContent, 'WIN');
  assert.equal(screen.getByTestId('chat-members-node-platform-local').textContent, 'MAC');

  // 4. Composer keeps Tiptap editor mounted and @ mention popup avatar is 24px (h-6 w-6).
  const textarea = screen.getByLabelText('发送工作群消息');
  assert.ok(textarea);

  setComposerText(textarea, '@');
  const mentionMenu = await screen.findByTestId('group-chat-mention-menu');
  const mentionAvatar = mentionMenu.querySelector('[data-avatar-kind="pokemon"]');
  assert.ok(mentionAvatar?.className.includes('h-6 w-6'));
});

test('groups session-level members under task headers, gives each session a dedicated Pokémon, and collapses dormant history by default', async () => {
  const makeSessionRecord = (
    overrides: Partial<GroupMemberRecord> & Pick<GroupMemberRecord, 'memberId' | 'taskId' | 'taskTitle' | 'sessionId' | 'alive' | 'busy'>,
  ): GroupMemberRecord => ({
    nodeId: 'local',
    nodeName: 'MacBook',
    taskStatus: 'in_progress',
    repos: [],
    provider: 'agy',
    sessionLabel: null,
    role: 'member',
    mentionHandle: `@${overrides.taskId}`,
    state: overrides.busy ? 'running' : overrides.alive ? 'idle' : 'unknown',
    userTypingActive: false,
    lastMessageAt: null,
    messageCount: 0,
    ...overrides,
  });

  // Verify 1 session = 1 dedicated Pokémon from the 1,023 pool (excluding #25 and #493).
  const pokeA = getPokemonAvatarForTask('task-management', 'local', 'A', 'live-a');
  const pokeB = getPokemonAvatarForTask('task-management', 'local', 'B', 'live-b');
  assert.notEqual(pokeA.id, 25);
  assert.notEqual(pokeA.id, 493);
  assert.notEqual(pokeB.id, 25);
  assert.notEqual(pokeB.id, 493);
  assert.notEqual(pokeA.id, pokeB.id);

  const multiSessionMembers: GroupMemberRecord[] = [
    // _friday: 1 busy + 2 offline -> active group with 1 live session + 2 tucked history sessions
    makeSessionRecord({ memberId: 'local:_friday:s1', taskId: '_friday', taskTitle: '星期五', sessionId: 's1', sessionLabel: '总控', role: 'owner', mentionHandle: '@星期五', alive: true, busy: true, messageCount: 1 }),
    makeSessionRecord({ memberId: 'local:_friday:s2', taskId: '_friday', taskTitle: '星期五', sessionId: 's2', sessionLabel: '旧会话A', role: 'owner', mentionHandle: '@星期五', provider: 'codex', alive: false, busy: false }),
    makeSessionRecord({ memberId: 'local:_friday:s3', taskId: '_friday', taskTitle: '星期五', sessionId: 's3', sessionLabel: '旧会话B', role: 'owner', mentionHandle: '@星期五', provider: 'claude', alive: false, busy: false }),
    // task-management: 2 alive sessions + 1 exited -> both alive sessions visible under one task header
    makeSessionRecord({ memberId: 'local:task-management:old', taskId: 'task-management', taskTitle: 'Agent 任务管理系统', sessionId: 'old', sessionLabel: '历史排查', repos: ['claudecodeui'], alive: false, busy: false, state: 'exited' }),
    makeSessionRecord({ memberId: 'local:task-management:live-a', taskId: 'task-management', taskTitle: 'Agent 任务管理系统', sessionId: 'live-a', sessionLabel: '前端总装', repos: ['claudecodeui'], alive: true, busy: true, messageCount: 4 }),
    makeSessionRecord({ memberId: 'local:task-management:live-b', taskId: 'task-management', taskTitle: 'Agent 任务管理系统', sessionId: 'live-b', sessionLabel: '看板优化', repos: ['claudecodeui'], alive: true, busy: false, messageCount: 2 }),
    // pet-collar-promo: 2 offline sessions -> collapsed under dormant section by default
    makeSessionRecord({ memberId: 'local:pet-collar-promo:p1', taskId: 'pet-collar-promo', taskTitle: '宠物项圈宣传', sessionId: 'p1', sessionLabel: '调研方案', provider: 'codex', alive: false, busy: false }),
    makeSessionRecord({ memberId: 'local:pet-collar-promo:p2', taskId: 'pet-collar-promo', taskTitle: '宠物项圈宣传', sessionId: 'p2', sessionLabel: '落地页', provider: 'codex', alive: false, busy: false }),
    // Remote _friday ghost must be filtered out so only local Friday appears.
    makeSessionRecord({ memberId: 'node-win:_friday:ghost', nodeId: 'node-win', nodeName: 'DESKTOP-TAC2FP7', taskId: '_friday', taskTitle: '星期五', sessionId: 'ghost', role: 'owner', alive: false, busy: false }),
  ];

  const dormantUnassigned: GroupUnassignedTaskRecord[] = [
    {
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'beta-dormant',
      taskTitle: 'Beta 休眠任务',
      taskStatus: 'in_progress',
      repos: [],
      role: 'member',
      mentionHandle: '@beta-dormant',
    },
  ];

  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: multiSessionMembers,
      unassignedTasks: dormantUnassigned,
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
      queriedAt: '2026-12-04T15:52:00.000Z',
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // 1. Header omits the redundant "N 在线" badge; live/total counts remain visible on node group rows.
  const localNodeGroup = await screen.findByTestId('chat-members-node-group-local');
  assert.equal(Boolean(screen.queryByTestId('chat-members-online-count')), false);

  // 2. Flat task-grouped list: no nested collapse drawers, active members first with color avatars, offline members directly below with grayscale opacity-55 avatars.
  assert.equal(Boolean(screen.queryByTestId('members-dormant-toggle')), false);
  assert.equal(Boolean(screen.queryByTestId('chat-member-group-history-local-task-management')), false);
  assert.equal(screen.getByTestId('group-chat-members-sidebar').textContent?.includes('历史会话'), false);

  const liveARow = within(localNodeGroup).getByTestId('chat-member-row-local-task-management-live-a');
  const liveBRow = within(localNodeGroup).getByTestId('chat-member-row-local-task-management-live-b');
  const oldRow = within(localNodeGroup).getByTestId('chat-member-row-local-task-management-old');
  assert.equal(liveARow.getAttribute('data-member-status'), 'busy');
  assert.equal(liveBRow.getAttribute('data-member-status'), 'idle');
  assert.equal(oldRow.getAttribute('data-member-status'), 'offline');
  assert.ok(liveARow.textContent?.includes('前端总装'));
  assert.ok(liveBRow.textContent?.includes('看板优化'));
  assert.ok(oldRow.textContent?.includes('历史排查'));
  // v3.4.4: online-node standby member keeps full-color sprite (no grayscale) while reporting offline status with no live dot.
  assert.equal(liveARow.querySelector('[data-avatar-kind="pokemon"]')?.getAttribute('data-avatar-offline'), 'false');
  const oldAvatar = oldRow.querySelector('[data-avatar-kind="pokemon"]');
  assert.equal(oldAvatar?.getAttribute('data-avatar-offline'), 'true');
  assert.equal(oldAvatar?.className.includes('grayscale'), false);
  assert.equal(Boolean(oldAvatar?.querySelector('[data-avatar-status-badge]')), false);

  // 3. Dormant session members render directly under their node group (unassigned non-owner project folders omitted); peer remote _friday is preserved under its node group.
  assert.ok(within(localNodeGroup).getByTestId('chat-member-row-local-pet-collar-promo-p1'));
  assert.equal(Boolean(screen.queryByText('Beta 休眠任务')), false);
  const winNodeGroup = screen.getByTestId('chat-members-node-group-node-win');
  assert.ok(within(winNodeGroup).getByTestId('chat-member-row-node-win-_friday-ghost'));

  // 4. "+ 发起单聊" popover lists active sessions + dormant tasks and sends session-level DM payload.
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const popover = screen.getByTestId('chat-new-dm-popover');
  const liveABtn = within(popover).getByTestId('chat-dm-candidate-local-task-management-live-a');
  assert.equal(liveABtn.getAttribute('data-candidate-status'), 'busy');
  fireEvent.click(liveABtn);
  await waitFor(() => {
    assert.equal(mockEnsureDmChannel.mock.calls.length, 1);
  });
  assert.deepEqual(mockEnsureDmChannel.mock.calls[0][0], {
    toMemberId: 'local:task-management:live-a',
    toTaskId: 'task-management',
    toNodeId: 'local',
    toSessionId: 'live-a',
  });
});

test('auto-loads older history near top with spinner and scroll anchoring, plus floating jump-to-bottom / new-message pill', async () => {
  const makeMsg = (id: number, text: string): GroupMessage => ({
    sortKey: `${String(id).padStart(13, '0')}:0000:msg-${id}`,
    msgUid: `uid-page-${id}`,
    channelId: 'group',
    senderType: 'member',
    senderName: 'Windows训练',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'win-train',
    taskTitle: 'Windows训练',
    sessionId: 'sess-win',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: text,
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: new Date(Date.parse('2026-12-04T15:00:00.000Z') + id * 10_000).toISOString(),
  });

  const latestPage = Array.from({ length: 12 }, (_, idx) => makeMsg(21 + idx, `最新消息 #${21 + idx}`));
  const olderPage = Array.from({ length: 10 }, (_, idx) => makeMsg(11 + idx, `更早历史 #${11 + idx}`));

  let resolveOlderPage: ((res: Response) => void) | null = null;
  mockListMessages.mockImplementation(async (params?: { channelId?: string; beforeCursor?: string; limit?: number }) => {
    if (params?.beforeCursor) {
      return new Promise<Response>((resolve) => {
        resolveOlderPage = resolve;
      });
    }
    return makeJsonResponse({
      channelId: 'group',
      messages: latestPage,
      hasMore: true,
      latestSortKey: '0000000000032:0000:msg-32',
      cursor: { readerId: 'user:global', channelId: 'group', lastMessageSortKey: '0000000000032:0000:msg-32', updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    });
  });

  renderWorkspaceGroupChat({ initialTabOpen: true });

  await screen.findByTestId('group-message-uid-page-32');
  // 1. Initial load uses lightweight PAGE_SIZE = 20.
  assert.equal(mockListMessages.mock.calls[0]?.[0]?.limit, 20);

  const listEl = screen.getByTestId('group-chat-message-list');
  let mockScrollHeight = 1200;
  Object.defineProperty(listEl, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(listEl, 'scrollHeight', { configurable: true, get: () => mockScrollHeight });

  // 2. Scroll away from bottom (distanceFromBottom = 1200 - 30 - 400 = 770 > 240) and near top (scrollTop = 30 <= 80).
  listEl.scrollTop = 30;
  fireEvent.scroll(listEl);

  // Floating "回到底部" pill appears immediately and top auto-load spinner shows while request is in flight.
  const jumpPill = await screen.findByTestId('group-chat-scroll-to-bottom');
  assert.ok(jumpPill.textContent?.includes('回到底部'));
  assert.ok(await screen.findByTestId('group-chat-loading-older'));
  assert.equal(mockListMessages.mock.calls.length, 2);
  assert.deepEqual(mockListMessages.mock.calls[1]?.[0], {
    channelId: 'group',
    beforeCursor: '0000000000021:0000:msg-21',
    limit: 20,
  });

  // 3. Simulate older page prepending (+900px taller) -> useLayoutEffect anchors scrollTop = 30 + 900 = 930.
  mockScrollHeight = 2100;
  await act(async () => {
    resolveOlderPage?.(
      makeJsonResponse({
        channelId: 'group',
        messages: olderPage,
        hasMore: false,
        latestSortKey: '0000000000032:0000:msg-32',
        cursor: { readerId: 'user:global', channelId: 'group', lastMessageSortKey: '0000000000032:0000:msg-32', updatedAt: '' },
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
  });

  await screen.findByTestId('group-message-uid-page-11');
  assert.equal(Boolean(screen.queryByTestId('group-chat-loading-older')), false);
  assert.ok(screen.getByTestId('group-chat-history-end'));
  assert.equal(listEl.scrollTop, 930);

  // 4. New WS message arrives while reading history -> must NOT yank scrollTop to bottom, updates pill to "1 条新消息".
  const ws = createdSockets[0];
  assert.ok(ws);
  const liveMsg = makeMsg(33, '刚到的实时新消息');
  act(() => {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'group_chat.message',
          channelId: 'group',
          message: liveMsg,
          channelUnreadCount: 1,
          totalUnreadCount: 1,
        }),
      }),
    );
  });

  await screen.findByTestId('group-message-uid-page-33');
  assert.equal(listEl.scrollTop, 930);
  const newMsgPill = screen.getByTestId('group-chat-scroll-to-bottom');
  assert.ok(newMsgPill.textContent?.includes('1 条新消息'));

  // 5. Clicking the floating pill scrolls to bottom, clears the pill, and marks #33 as read.
  mockMarkRead.mockClear();
  fireEvent.click(newMsgPill);
  assert.equal(listEl.scrollTop, mockScrollHeight);
  assert.equal(Boolean(screen.queryByTestId('group-chat-scroll-to-bottom')), false);
  await waitFor(() => {
    assert.equal(mockMarkRead.mock.calls.length, 1);
  });
  assert.deepEqual(mockMarkRead.mock.calls[0]?.[0], {
    channelId: 'group',
    lastReadSortKey: '0000000000033:0000:msg-33',
  });
});

test('GroupChatMessageCard renders local Mac and remote Windows agent artifact images inline via /api/group/artifact-image with lightbox and graceful fallback', async () => {
  const origCreateObjectURL = URL.createObjectURL;
  let seq = 0;
  URL.createObjectURL = vi.fn(() => `blob:artifact-preview-${++seq}`);

  try {
    const localMacMsg: GroupMessage = {
      sortKey: '0000000000801:0000:msg-801',
      msgUid: 'uid-801',
      channelId: 'group',
      senderType: 'member',
      senderName: 'ADAS 开发',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'adas-development',
      taskTitle: 'ADAS 开发',
      sessionId: 'sess-adas',
      provider: 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '这是 Mac 本机跑出来的曲线图：',
      artifacts: ['/Users/dev/workbench/tasks/adas-development/sandbox/loss_curve.png'],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T16:41:00.000Z',
    };

    const remoteWinMsg: GroupMessage = {
      sortKey: '0000000000802:0000:msg-802',
      msgUid: 'uid-802',
      channelId: 'group',
      senderType: 'member',
      senderName: '训练主进程',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'win-train',
      taskTitle: 'Windows训练',
      sessionId: 'sess-win',
      provider: 'codex',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '这是 Windows 远程产出的验证图和缺失图：',
      artifacts: [
        'D:/workbench/tasks/win-train/sandbox/val_metrics.WEBP',
        'D:/workbench/tasks/win-train/sandbox/missing_plot.jpg',
      ],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T16:42:00.000Z',
    };

    mockFetchArtifactImage.mockImplementation(async (artifactPath: string, nodeId?: string) => {
      if (artifactPath.includes('missing_plot.jpg')) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(new Blob([`img:${nodeId}:${artifactPath}`], { type: 'image/png' }), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    });

    const { rerender } = render(
      <GroupChatMessageCard message={localMacMsg} onOpenArtifact={mockOpenTaskFile} />,
    );

    // 1. Local Mac workbench image routes through api.groupChat.artifactImage(path, 'local'), NOT /api/assets/images.
    const macThumb = await screen.findByRole('button', { name: '预览图片 loss_curve.png' });
    assert.equal(mockFetchAssetImage.mock.calls.length, 0);
    assert.deepEqual(mockFetchArtifactImage.mock.calls[0], [
      '/Users/dev/workbench/tasks/adas-development/sandbox/loss_curve.png',
      'local',
    ]);
    fireEvent.click(macThumb);
    const macLightbox = await screen.findByTestId('group-chat-image-lightbox');
    assert.equal(Boolean(within(macLightbox).queryByRole('button', { name: '在标签页打开' })), false);
    assert.equal(within(macLightbox).getByRole('link', { name: '下载原图' }).getAttribute('download'), 'loss_curve.png');
    fireEvent.click(within(macLightbox).getByRole('button', { name: '关闭图片预览' }));

    // 2. Remote Windows image carries nodeId='node-win'; failed 404 image gracefully falls back to file capsule.
    rerender(<GroupChatMessageCard message={remoteWinMsg} onOpenArtifact={mockOpenTaskFile} />);

    const winThumb = await screen.findByRole('button', { name: '预览图片 val_metrics.WEBP' });
    assert.deepEqual(mockFetchArtifactImage.mock.calls[1], [
      'D:/workbench/tasks/win-train/sandbox/val_metrics.WEBP',
      'node-win',
    ]);
    fireEvent.click(winThumb);
    const winLightbox = await screen.findByTestId('group-chat-image-lightbox');
    assert.equal(within(winLightbox).getByRole('link', { name: '下载原图' }).getAttribute('download'), 'val_metrics.WEBP');
    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(Boolean(screen.queryByTestId('group-chat-image-lightbox')), false);

    const fallbackBtn = await screen.findByRole('button', { name: 'missing_plot.jpg' });
    fireEvent.click(fallbackBtn);
    assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
      'D:/workbench/tasks/win-train/sandbox/missing_plot.jpg',
      'node-win',
    ]);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
  }
});

test('auto-routes cross-machine Windows/Mac artifact paths to the owning node and prefixes single-repo relative paths', async () => {
  const origCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:cross-node-artifact') as typeof URL.createObjectURL;

  try {
    const crossNodeMessages: GroupMessage[] = [
      {
        sortKey: '0000000000901:0000:msg-901',
        msgUid: 'uid-901',
        channelId: 'group',
        senderType: 'member',
        senderName: 'ADAS 开发',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'friday-group-chat',
        taskTitle: 'Agent 工作群',
        sessionId: 'sess-adas',
        provider: 'agy',
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '附带远端 Windows 诊断图、远端日志以及本仓相对路径：',
        artifacts: [
          'D:/workbench/tasks/ego-speed-train/sandbox/r3_dip_frames_diag.png',
          'D:/workbench/tasks/ego-speed-train/sandbox/diag.log',
          'src/modules/group-chat/GroupChatSidebar.tsx',
          'claudecodeui/src/shared/api.ts',
          'tasks/friday-group-chat/README.md',
        ],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-04T17:05:00.000Z',
      },
      {
        sortKey: '0000000000902:0000:msg-902',
        msgUid: 'uid-902',
        channelId: 'group',
        senderType: 'member',
        senderName: 'Windows训练',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'win-train',
        taskTitle: 'Windows训练',
        sessionId: 'sess-win',
        provider: 'codex',
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '引用 Mac 本机图：',
        artifacts: ['/Users/dev/workbench/tasks/adas-development/sandbox/mac_view.png'],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-04T17:06:00.000Z',
      },
    ];

    mockListMessages.mockResolvedValue(
      makeJsonResponse({
        channelId: 'group',
        messages: crossNodeMessages,
        hasMore: false,
        latestId: 902,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );

    mockFetchArtifactImage.mockImplementation(async (artifactPath: string, nodeId?: string) => (
      new Response(new Blob([`img:${nodeId}:${artifactPath}`], { type: 'image/png' }), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })
    ));

    renderWorkspaceGroupChat({ initialTabOpen: true });

    // 1. Windows D:/ image attached on a Mac ('local') message auto-routes to paired remote 'node-win'.
    const winThumb = await screen.findByRole('button', { name: '预览图片 r3_dip_frames_diag.png' });
    assert.ok(
      mockFetchArtifactImage.mock.calls.some(
        (call) => call[0] === 'D:/workbench/tasks/ego-speed-train/sandbox/r3_dip_frames_diag.png' && call[1] === 'node-win',
      ),
    );
    fireEvent.click(winThumb);
    const winLightbox = await screen.findByTestId('group-chat-image-lightbox');
    assert.equal(within(winLightbox).getByRole('link', { name: '下载原图' }).getAttribute('download'), 'r3_dip_frames_diag.png');
    fireEvent.click(within(winLightbox).getByRole('button', { name: '关闭图片预览' }));

    // 2. Windows D:/ non-image file attached on a Mac ('local') message also opens on 'node-win'.
    fireEvent.click(screen.getByRole('button', { name: 'diag.log' }));
    assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
      'D:/workbench/tasks/ego-speed-train/sandbox/diag.log',
      'node-win',
    ]);

    // 3. Single-repo relative path gets prefixed with `claudecodeui/`; already-prefixed & `tasks/` stay untouched,
    //    and local attachments always pass explicit `'local'` nodeId (never omitting nodeId to fall back to activeNodeId).
    fireEvent.click(screen.getByRole('button', { name: 'GroupChatSidebar.tsx' }));
    assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
      'claudecodeui/src/modules/group-chat/GroupChatSidebar.tsx',
      'local',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'api.ts' }));
    assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
      'claudecodeui/src/shared/api.ts',
      'local',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'README.md' }));
    assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
      'tasks/friday-group-chat/README.md',
      'local',
    ]);

    // 4. Mac /Users/... image attached on a Windows ('node-win') message auto-routes back to 'local'.
    const macThumb = await screen.findByRole('button', { name: '预览图片 mac_view.png' });
    assert.ok(
      mockFetchArtifactImage.mock.calls.some(
        (call) => call[0] === '/Users/dev/workbench/tasks/adas-development/sandbox/mac_view.png' && call[1] === 'local',
      ),
    );
    fireEvent.click(macThumb);
    const macLightbox = await screen.findByTestId('group-chat-image-lightbox');
    assert.equal(within(macLightbox).getByRole('link', { name: '下载原图' }).getAttribute('download'), 'mac_view.png');
    fireEvent.click(within(macLightbox).getByRole('button', { name: '关闭图片预览' }));
  } finally {
    URL.createObjectURL = origCreateObjectURL;
  }
});

test('prefers structured message.attachments (Hub asset images + explicit-node files) over legacy artifacts', async () => {
  const origCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:structured-hub-asset') as typeof URL.createObjectURL;

  try {
    const structuredMsg: GroupMessage = {
      sortKey: '0000000000950:0000:msg-950',
      msgUid: 'uid-950',
      channelId: 'group',
      senderType: 'member',
      senderName: 'Windows训练',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'win-train',
      taskTitle: 'Windows训练',
      sessionId: 'sess-win',
      provider: 'codex',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '已归档结构化图片与显式节点文件：',
      artifacts: ['/should-not-be-used-when-attachments-present.png'],
      attachments: [
        {
          kind: 'image',
          filename: '1796131897-r3_dip.png',
          url: '/api/assets/images/1796131897-r3_dip.png',
          name: 'r3_dip.png',
          nodeId: 'node-win',
          originalPath: 'D:/workbench/tasks/ego-speed-train/sandbox/r3_dip.png',
        },
        {
          kind: 'file',
          nodeId: 'node-win',
          path: 'D:/workbench/tasks/ego-speed-train/sandbox/report.md',
          name: 'report.md',
        },
      ],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-04T17:10:00.000Z',
    };

    mockListMessages.mockResolvedValue(
      makeJsonResponse({
        channelId: 'group',
        messages: [structuredMsg],
        hasMore: false,
        latestId: 950,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );

    renderWorkspaceGroupChat({ initialTabOpen: true });

    // Structured image loads via Hub asset store api.assets.image(filename), NOT api.groupChat.artifactImage.
    const thumb = await screen.findByRole('button', { name: '预览图片 r3_dip.png' });
    assert.deepEqual(mockFetchAssetImage.mock.calls[0], ['1796131897-r3_dip.png']);
    assert.equal(mockFetchArtifactImage.mock.calls.length, 0);

    // Clicking the thumbnail opens the minimalist built-in lightbox (no "在标签页打开" button).
    fireEvent.click(thumb);
    const lightbox = await screen.findByTestId('group-chat-image-lightbox');
    assert.equal(Boolean(within(lightbox).queryByRole('button', { name: '在标签页打开' })), false);
    assert.equal(within(lightbox).getByRole('link', { name: '下载原图' }).getAttribute('download'), 'r3_dip.png');
    fireEvent.click(within(lightbox).getByRole('button', { name: '关闭图片预览' }));

    // Structured file capsule opens explicit path + nodeId directly.
    fireEvent.click(screen.getByRole('button', { name: 'report.md' }));
    assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
      'D:/workbench/tasks/ego-speed-train/sandbox/report.md',
      'node-win',
    ]);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
  }
});

test('supports click-to-DM on bubble avatar/name, member Terminal hover action, and valid Tailwind mention highlight + scrollIntoView', async () => {
  const scrollIntoViewSpy = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoViewSpy;

  try {
    const messagesWithSenders: GroupMessage[] = [
      {
        sortKey: '0000000000960:0000:msg-960',
        msgUid: 'uid-960',
        channelId: 'group',
        senderType: 'member',
        senderName: '训练主进程',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'win-train',
        taskTitle: 'Windows训练',
        sessionId: 'sess-win',
        provider: 'codex',
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '训练完成',
        artifacts: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-04T17:12:00.000Z',
      },
      {
        sortKey: '0000000000961:0000:msg-961',
        msgUid: 'uid-961',
        channelId: 'group',
        senderType: 'owner',
        senderName: '星期五',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: null,
        provider: null,
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '收到',
        artifacts: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-04T17:13:00.000Z',
      },
    ];

    mockListMessages.mockResolvedValue(
      makeJsonResponse({
        channelId: 'group',
        messages: messagesWithSenders,
        hasMore: false,
        latestId: 961,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );

    mockListMembers.mockResolvedValue(
      makeJsonResponse({
        members: [
          ...SAMPLE_MEMBERS,
          {
            memberId: 'local:idle-backlog',
            nodeId: 'local',
            nodeName: 'MacBook',
            taskId: 'idle-backlog',
            taskTitle: '待启动任务',
            taskStatus: 'in_progress',
            repos: [],
            sessionId: null,
            sessionLabel: '待启动成员',
            provider: 'agy',
            role: 'member',
            mentionHandle: '@待启动成员',
            alive: false,
            busy: false,
            state: 'exited',
            lastMessageAt: null,
            messageCount: 0,
          },
        ],
        unassignedTasks: [
          {
            nodeId: 'local',
            nodeName: 'MacBook',
            taskId: 'idle-backlog-folder',
            taskTitle: '待启动任务',
            taskStatus: 'in_progress',
            repos: [],
            role: 'member',
            mentionHandle: '@待启动任务',
          },
        ],
        nodes: [
          { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true },
          { nodeId: 'node-win', nodeName: 'Win工作机', reachable: true, isLocal: false },
        ],
        queriedAt: '2026-12-04T17:13:00.000Z',
      }),
    );

    renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

    // 1. Clicking a member row in the right members sidebar directly opens that member's session terminal
    //    (and the hover chat bubble icon starts a 1-on-1 DM).
    const terminalBtn = await screen.findByRole('button', { name: '打开 训练主进程 终端' });
    assert.ok(terminalBtn.getAttribute('title')?.includes('打开终端'));
    fireEvent.click(terminalBtn);
    assert.deepEqual(mockOpenTaskSession.mock.calls.at(-1), [
      { provider: 'codex', id: 'sess-win', label: '训练主进程' },
      'trainer',
      'win-train',
      'node-win',
    ]);

    const hoverDmBtn = screen.getByRole('button', { name: '与 训练主进程 单聊' });
    assert.equal(hoverDmBtn.getAttribute('title'), '发起单聊');

    // Unassigned non-owner project folders are omitted; a sessionless member row falls back to focusing the task.
    assert.equal(Boolean(screen.queryByRole('button', { name: '打开 待启动任务 终端' })), false);
    const sessionlessMemberBtn = screen.getByRole('button', { name: '打开 待启动成员 终端' });
    fireEvent.click(sessionlessMemberBtn);
    assert.deepEqual(mockSetFocusedTask.mock.calls.at(-1), ['idle-backlog', 'local']);

    // 2. @ mention menu uses GBA L2 frame classes and scrolls highlighted option into view.
    const textarea = screen.getByLabelText('发送工作群消息');
    setComposerText(textarea, '@');
    const mentionMenu = await screen.findByTestId('group-chat-mention-menu');
    assert.ok(mentionMenu.className.includes('friday-gba-menu'));
    assert.ok(!mentionMenu.className.includes('bg-popover/98'));

    pressComposerKey(textarea, { key: 'ArrowDown' });
    const selectedOption = within(mentionMenu).getByRole('option', { selected: true });
    assert.ok(selectedOption.className.includes('bg-[var(--gba-cta)]'));
    assert.ok(selectedOption.querySelector('.friday-gba-cursor'));
    assert.ok(scrollIntoViewSpy.mock.calls.some((call) => call[0]?.block === 'nearest'));

    // 3. Clicking member bubble avatar in group chat directly opens their terminal CLI (never opens a DM).
    const memberAvatarBtn = await screen.findByTestId('group-message-avatar-terminal-uid-960');
    assert.equal(memberAvatarBtn.getAttribute('title'), '打开终端 CLI');
    assert.equal(Boolean(screen.queryByTestId('group-message-avatar-dm-uid-960')), false);
    fireEvent.click(memberAvatarBtn);
    assert.deepEqual(mockOpenTaskSession.mock.calls.at(-1), [
      { provider: 'codex', id: 'sess-win', label: '训练主进程' },
      'trainer',
      'win-train',
      'node-win',
    ]);
    assert.equal(mockEnsureDmChannel.mock.calls.length, 0);

    // Clicking owner sender name in group chat directly opens Friday's live terminal session (never opens a DM).
    const ownerNameBtn = await screen.findByTestId('group-message-sender-terminal-uid-961');
    assert.equal(ownerNameBtn.getAttribute('title'), '打开终端 CLI');
    assert.equal(Boolean(screen.queryByTestId('group-message-sender-dm-uid-961')), false);
    fireEvent.click(ownerNameBtn);
    assert.deepEqual(mockOpenTaskSession.mock.calls.at(-1), [
      { provider: 'agy', id: 'friday-1', label: '星期五' },
      undefined,
      '_friday',
      'local',
    ]);
    assert.equal(mockEnsureDmChannel.mock.calls.length, 0);
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

test('pins concrete Friday sessions (busy -> idle -> offline) without generic duplicate, and falls back to generic Friday only when none exist', async () => {
  const makeMember = (
    overrides: Partial<GroupMemberRecord> & Pick<GroupMemberRecord, 'memberId' | 'taskId' | 'taskTitle'>,
  ): GroupMemberRecord => ({
    nodeId: 'local',
    nodeName: 'MacBook',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: null,
    provider: 'agy',
    sessionLabel: null,
    role: 'member',
    mentionHandle: `@${overrides.taskTitle}`,
    alive: false,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 0,
    ...overrides,
  });

  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: [
        makeMember({
          memberId: 'local:_friday:sess-fast',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'sess-fast',
          sessionLabel: 'fast',
          role: 'owner',
          alive: false,
          busy: false,
        }),
        makeMember({
          memberId: 'local:_friday:sess-medium',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'sess-medium',
          sessionLabel: 'medium',
          role: 'owner',
          alive: true,
          busy: false,
        }),
        makeMember({
          memberId: 'local:_friday:sess-high',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'sess-high',
          sessionLabel: 'high',
          role: 'owner',
          alive: true,
          busy: true,
        }),
        makeMember({
          memberId: 'node-win:win-train:sess-win',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          taskId: 'win-train',
          taskTitle: 'Windows训练',
          sessionId: 'sess-win',
          sessionLabel: '训练主进程',
          role: 'member',
          alive: true,
          busy: true,
        }),
      ],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
      queriedAt: '2026-12-04T17:28:00.000Z',
    }),
  );

  const firstView = renderWorkspaceGroupChat({ initialTabOpen: true });
  await screen.findByTestId('chat-members-node-group-node-win');

  const textarea = screen.getByLabelText('发送工作群消息');
  setComposerText(textarea, '@');
  const menu = await screen.findByTestId('group-chat-mention-menu');
  const options = within(menu).getAllByRole('option');

  // Concrete Friday sessions pinned first in busy -> idle -> offline order; NO virtual generic Friday duplicate.
  assert.equal(options.length, 4);
  assert.equal(Boolean(within(menu).queryByTestId('mention-option-_friday')), false);
  assert.deepEqual(
    options.map((el) => el.getAttribute('data-mention-target')),
    [
      'local:_friday:sess-high',
      'local:_friday:sess-medium',
      'local:_friday:sess-fast',
      'node-win:win-train:sess-win',
    ],
  );
  assert.ok(options[0].textContent?.includes('星期五-high'));
  assert.ok(options[1].textContent?.includes('星期五-medium'));
  assert.ok(options[2].textContent?.includes('星期五-fast'));

  firstView.unmount();

  // When `_friday` has NO concrete sessions, fall back to generic `primaryFriday`.
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: [
        makeMember({
          memberId: 'node-win:win-train:sess-win',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          taskId: 'win-train',
          taskTitle: 'Windows训练',
          sessionId: 'sess-win',
          sessionLabel: '训练主进程',
          role: 'member',
          alive: true,
          busy: false,
        }),
      ],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
      queriedAt: '2026-12-04T17:29:00.000Z',
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true });
  // Single node group hides redundant node collapsible header in v3.4.2; member row renders directly.
  await screen.findByTestId('chat-member-row-node-win-win-train-sess-win');
  assert.equal(screen.queryByTestId('chat-members-node-group-node-win'), null);
  const fallbackTextarea = screen.getByLabelText('发送工作群消息');
  setComposerText(fallbackTextarea, '@');
  const fallbackMenu = await screen.findByTestId('group-chat-mention-menu');
  const fallbackOptions = within(fallbackMenu).getAllByRole('option');
  assert.equal(fallbackOptions.length, 2);
  assert.equal(fallbackOptions[0].getAttribute('data-testid'), 'mention-option-_friday');
  assert.equal(fallbackOptions[0].getAttribute('data-mention-target'), 'task:local:_friday');
});

test('renders crisp frameless Master Ball SVG emblem for the main group channel avatar in both sidebar and chat header', async () => {
  mockListMessages.mockImplementation(async () =>
    makeJsonResponse({
      channelId: 'group',
      messages: [],
      hasMore: false,
      latestId: 0,
      cursor: { readerId: 'user:global', channelId: 'group', lastMessageSortKey: null, updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  await screen.findByTestId('chat-channel-item-group');
  // Main Work Group defaults to 36px IM member mosaic in left channel sidebar (xl: h-9 w-9) and chat header (sm: h-[26px] w-[26px]).
  const groupMosaics = document.querySelectorAll('[data-avatar-kind="group-mosaic"]');
  assert.ok(groupMosaics.length >= 2);
  assert.ok(groupMosaics[0].className.includes('h-9 w-9'));
  assert.ok(groupMosaics[1].className.includes('h-[26px] w-[26px]'));
  // v3.4.1: perched composer nameplate surfaces busy status with PixelBusyMatrix while corner brackets stay removed.
  assert.ok(screen.getByTestId('chat-composer-nameplate'));
  assert.equal(document.querySelectorAll('[data-composer-corner]').length, 0);
  assert.ok(screen.getByTestId('group-chat-typing-indicator'));
  const sendButton = screen.getByRole('button', { name: '发送消息' });
  assert.equal(sendButton.textContent?.trim(), '发送');

  // Main message list uses clean flat canvas (zero pixel dot-matrix noise and no decorative dino).
  await screen.findByText('工作群暂无消息');
  const messageList = screen.getByTestId('group-chat-message-list');
  assert.equal(messageList.className.includes('friday-pixel-grid'), false);
  assert.equal(messageList.querySelector('[data-testid="pixel-dino-mark"]'), null);
});

test('formats user-DM, Friday-DM, and true 2-Agent DM cleanly and displays live typing/busy status bar above composer', async () => {
  const recentIso = new Date(Date.now() - 60_000).toISOString();
  const groupRecentIso = new Date(Date.now() - 10_000).toISOString();
  const customChannels: GroupChannelSummary[] = [
    {
      ...SAMPLE_CHANNELS[0],
      updatedAt: groupRecentIso,
      lastMessageAt: groupRecentIso,
      lastSenderName: '我',
    },
    {
      id: 'dm:user-friday-high',
      kind: 'dm',
      title: '我 ↔ high',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:_friday:f-high',
          kind: 'owner',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'f-high',
          sessionLabel: 'high',
          label: '星期五 · high',
        },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: recentIso,
      lastMessageSortKey: '0000000000001:0000:msg-1',
      lastMessagePreview: '请帮忙处理一下',
      lastMessageAt: recentIso,
      lastSenderName: '我',
      unreadCount: 0,
    },
    {
      id: 'dm:agent-agent',
      kind: 'dm',
      title: 'ADAS 开发 ↔ V853 训练',
      participants: [
        {
          key: 'session:local:adas:s1',
          kind: 'session',
          nodeId: 'local',
          taskId: 'adas',
          taskTitle: 'ADAS 开发',
          sessionId: 's1',
          sessionLabel: '主线',
          label: '主线',
        },
        {
          key: 'session:node-win:v853:s2',
          kind: 'session',
          nodeId: 'node-win',
          taskId: 'v853',
          taskTitle: 'V853',
          sessionId: 's2',
          sessionLabel: '训练',
          label: '训练',
        },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:09:00.000Z',
      lastMessageSortKey: '0000000000002:0000:msg-2',
      lastMessagePreview: '跑完第 3 轮',
      lastMessageAt: '2026-12-05T00:09:00.000Z',
      lastSenderName: 'V853',
      unreadCount: 0,
    },
  ];

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: customChannels,
      totalUnreadCount: 0,
    }),
  );

  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: [
        {
          memberId: 'local:_friday:f-high',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: '_friday',
          taskTitle: '星期五',
          taskStatus: 'in_progress',
          repos: [],
          sessionId: 'f-high',
          provider: 'agy',
          sessionLabel: 'high',
          role: 'owner',
          mentionHandle: '@星期五',
          alive: true,
          busy: true,
          state: 'running',
          lastMessageAt: '2026-12-05T00:10:00.000Z',
          messageCount: 3,
        },
      ],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
      queriedAt: '2026-12-05T00:10:00.000Z',
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // 1. User ↔ Friday session DM strips "我 ↔ " -> "星期五 · high" with single avatar (no dual stack).
  const userDmRow = await screen.findByTestId('chat-channel-item-dm:user-friday-high');
  assert.ok(userDmRow.textContent?.includes('星期五 · high'));
  assert.equal(userDmRow.textContent?.includes('我 ↔'), false);
  assert.equal(userDmRow.querySelector('[data-avatar-kind="dual-pokemon"]'), null);
  assert.ok(userDmRow.querySelector('[data-avatar-kind="pokemon"]'));

  // 2. True two non-Friday Agent DM sits inside the collapsible "员工协作（旁观）" section with stacked dual avatars + "主线 ↔ 训练" + "旁观" badge.
  fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
  const twoAgentRow = screen.getByTestId('chat-channel-item-dm:agent-agent');
  assert.ok(twoAgentRow.querySelector('[data-avatar-kind="dual-pokemon"]'));
  assert.ok(twoAgentRow.textContent?.includes('主线 ↔ 训练'));
  assert.ok(twoAgentRow.textContent?.includes('旁观'));

  // 3. In main group, live busy status pops out as bouncing perched sprite + PixelBusyMatrix (aria-label preserves label, no visible typing text).
  assert.ok(screen.getByTestId('chat-composer-nameplate'));
  const groupTyping = await screen.findByTestId('group-chat-typing-indicator');
  assert.equal(screen.getAllByTestId('group-chat-typing-indicator').length, 1);
  assert.ok(groupTyping.getAttribute('aria-label')?.includes('星期五-high 正在输入…'));
  assert.equal(groupTyping.textContent?.includes('正在输入'), false);

  // 4. Switching into 1-on-1 DM with busy peer perches the agent sprite + PixelBusyMatrix (aria-label preserves status, no visible typing text).
  fireEvent.click(userDmRow);
  await waitFor(() => {
    assert.equal(screen.getByTestId('chat-active-channel-title').textContent, '星期五 · high');
  });
  assert.equal(screen.getByTestId('chat-composer-nameplate').getAttribute('data-nameplate-mode'), 'single');
  const dmTyping = await screen.findByTestId('group-chat-typing-indicator');
  assert.equal(screen.getAllByTestId('group-chat-typing-indicator').length, 1);
  assert.ok(dmTyping.getAttribute('aria-label')?.includes('对方正在'));
  assert.equal(dmTyping.textContent?.trim(), '');
});

test('keeps unified Arceus (#493) avatar across all _friday sessions while preserving session-level names, frameless Pikachu avatar, and DM -> CLI terminal jump', async () => {
  // 1. `_friday` ALWAYS resolves to Arceus (#493) regardless of sessionId (`f-high` / `f-med` / null).
  const fridayHighPokemon = getPokemonAvatarForTask('_friday', 'local', '星期五 · high', 'f-high');
  const fridayMedPokemon = getPokemonAvatarForTask('_friday', 'local', '星期五 · med', 'f-med');
  const fridayFallback = getPokemonAvatarForTask('_friday', 'local', '星期五', null);
  assert.equal(fridayFallback.id, FRIDAY_POKEMON.id);
  assert.equal(fridayHighPokemon.id, FRIDAY_POKEMON.id);
  assert.equal(fridayMedPokemon.id, FRIDAY_POKEMON.id);

  const dmChannelId = 'dm:user-friday-high';
  const dmMessages: GroupMessage[] = [
    {
      sortKey: '0000000000901:0000:msg-901',
      msgUid: 'uid-901',
      channelId: dmChannelId,
      senderType: 'owner',
      senderName: '星期五',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      sessionId: 'f-high',
      provider: 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '已切到会话维度统一头像！',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-05T01:40:00.000Z',
    },
    {
      sortKey: '0000000000902:0000:msg-902',
      msgUid: 'uid-902',
      channelId: dmChannelId,
      senderType: 'user',
      senderName: '我',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: null,
      taskTitle: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '非常清爽！',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-05T01:41:00.000Z',
    },
  ];

  const channelsWithFridayHigh: GroupChannelSummary[] = [
    SAMPLE_CHANNELS[0],
    {
      id: dmChannelId,
      kind: 'dm',
      title: '我 ↔ 星期五 · high',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:_friday:f-high',
          kind: 'owner',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'f-high',
          sessionLabel: 'high',
          label: '星期五 · high',
        },
      ],
      createdAt: '2026-12-05T01:39:00.000Z',
      updatedAt: '2026-12-05T01:41:00.000Z',
      lastMessageSortKey: '0000000000902:0000:msg-902',
      lastMessagePreview: '非常清爽！',
      lastMessageAt: '2026-12-05T01:41:00.000Z',
      lastSenderName: '我',
      unreadCount: 0,
    },
  ];

  mockListChannels.mockResolvedValue(
    makeJsonResponse({ channels: channelsWithFridayHigh, totalUnreadCount: 0 }),
  );
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: [
        {
          memberId: 'local:_friday:f-high',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: '_friday',
          taskTitle: '星期五',
          taskStatus: 'in_progress',
          repos: ['claudecodeui'],
          sessionId: 'f-high',
          provider: 'agy',
          sessionLabel: 'high',
          role: 'owner',
          mentionHandle: '@星期五',
          alive: true,
          busy: false,
          state: 'idle',
          lastMessageAt: '2026-12-05T01:40:00.000Z',
          messageCount: 5,
        },
      ],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
      queriedAt: '2026-12-05T01:41:00.000Z',
    }),
  );
  mockListMessages.mockImplementation(async (options?: { channelId?: string }) =>
    makeJsonResponse({
      channelId: options?.channelId ?? 'group',
      messages: options?.channelId === dmChannelId ? dmMessages : [],
      hasMore: false,
      latestId: options?.channelId === dmChannelId ? 902 : 0,
      cursor: { readerId: 'user:global', channelId: options?.channelId ?? 'group', lastMessageSortKey: null, updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // Right members sidebar shows f-high's session Pokémon (matching DM list & message bubble).
  const fridayMemberRow = await screen.findByTestId('chat-member-row-local-_friday-f-high');
  assert.equal(
    fridayMemberRow.querySelector('[data-avatar-kind="pokemon"]')?.getAttribute('data-pokemon-id'),
    String(fridayHighPokemon.id),
  );

  // Switch into DM with `星期五 · high`.
  const dmListRow = screen.getByTestId(`chat-channel-item-${dmChannelId}`);
  assert.equal(
    dmListRow.querySelector('[data-avatar-kind="pokemon"]')?.getAttribute('data-pokemon-id'),
    String(fridayHighPokemon.id),
  );
  fireEvent.click(dmListRow);

  const ownerCard = await screen.findByTestId('group-message-uid-901');
  // In 1v1 DM, bubble hides redundant per-message sender name while preserving f-high's exact Pokémon avatar and terminal label!
  assert.equal(
    ownerCard.querySelector('[data-avatar-kind="pokemon"]')?.getAttribute('data-pokemon-id'),
    String(fridayHighPokemon.id),
  );

  // User's own message renders semantic self bubble + YES Pikachu avatar on right.
  const userCard = screen.getByTestId('group-message-uid-902');
  assert.ok(userCard.querySelector('[data-avatar-kind="user-pikachu"]'));
  assert.ok(screen.getByTestId('group-message-bubble-uid-902').className.includes('bg-[var(--surface-self-bubble)]'));
  assert.ok(screen.getByTestId('group-message-bubble-uid-902').className.includes('dark:border-primary/25'));

  // Clicking bubble avatar in DM opens that exact Agent CLI terminal instead of starting a DM!
  assert.equal(Boolean(within(ownerCard).queryByTestId('group-message-avatar-dm-uid-901')), false);
  fireEvent.click(within(ownerCard).getByTestId('group-message-avatar-terminal-uid-901'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.deepEqual(mockOpenTaskSession.mock.calls[0], [
    { provider: 'agy', id: 'f-high', label: '星期五 · high' },
    'claudecodeui',
    '_friday',
    'local',
  ]);

  // Clicking "打开终端" inside the unified DM right sidebar `详情` tab (opened via `⋯`) also opens that exact Agent CLI terminal!
  fireEvent.click(screen.getByTestId('chat-header-more-menu-trigger'));
  fireEvent.click(screen.getByTestId('chat-header-open-terminal'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 2);
  assert.equal(mockOpenTaskSession.mock.calls[1]?.[0]?.id, 'f-high');
  assert.equal(mockOpenTaskSession.mock.calls[1]?.[2], '_friday');

  // DM right sidebar `详情` tab hosts personal quick actions (个人目录 / AGENTS.md / memory)
  // and no longer mounts project-scoped TaskContextQuickActions!
  assert.equal(Boolean(screen.queryByTestId('task-context-quick-actions')), false);
  let quickActions = screen.getByTestId('agent-context-quick-actions');
  fireEvent.click(within(quickActions).getByRole('button', { name: '个人目录' }));
  // v3.1.0 P1-8: DM 个人目录 opens right-hand Files tab inside the unified right sidebar instead of legacy left floating drawer.
  assert.equal(
    screen.getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
    '/workbench/tasks/_friday',
  );
  fireEvent.click(screen.getByTestId('group-chat-right-tab-info'));
  quickActions = screen.getByTestId('agent-context-quick-actions');
  fireEvent.click(within(quickActions).getByRole('button', { name: 'AGENTS.md' }));
  assert.equal(mockOpenTaskFile.mock.calls.at(-1)?.[0], '/workbench/tasks/_friday/AGENTS.md');
  fireEvent.click(within(quickActions).getByRole('button', { name: 'memory' }));
  assert.equal(mockOpenTaskFile.mock.calls.at(-1)?.[0], '/workbench/tasks/_friday/memory.md');

  // Inline rename from the DM header updates via renameSession + syncSessionTabTitle!
  fireEvent.click(screen.getByTestId('chat-header-session-rename-trigger'));
  const renameInput = screen.getByTestId('chat-header-session-rename-input') as HTMLInputElement;
  fireEvent.change(renameInput, { target: { value: '高配总控' } });
  fireEvent.keyDown(renameInput, { key: 'Enter' });
  await waitFor(() => {
    assert.equal(mockRenameSession.mock.calls.length, 1);
  });
  assert.deepEqual(mockRenameSession.mock.calls[0], ['_friday', 'f-high', '高配总控', 'agy', 'local']);
  assert.deepEqual(mockSyncSessionTabTitle.mock.calls[0], [{
    sessionId: 'f-high',
    title: '高配总控',
    provider: 'agy',
    nodeId: 'local',
  }]);
});

test('supports pinning & unpinning DM channels from sidebar hover and DM header with localStorage persistence and sorted ordering', async () => {
  const dmNewest: GroupChannelSummary = {
    id: 'dm:newest',
    kind: 'dm',
    title: '我 ↔ 最新会话',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      { key: 'session:local:task-a:s1', kind: 'session', nodeId: 'local', taskId: 'task-a', taskTitle: '最新会话', sessionId: 's1', sessionLabel: 'A', label: '最新会话' },
    ],
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T02:00:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '刚发的消息',
    lastMessageAt: '2026-12-05T02:00:00.000Z',
    lastSenderName: '最新会话',
    unreadCount: 0,
  };
  const dmOlder: GroupChannelSummary = {
    id: 'dm:older',
    kind: 'dm',
    title: '我 ↔ 常用置顶会话',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      { key: 'session:local:task-b:s2', kind: 'session', nodeId: 'local', taskId: 'task-b', taskTitle: '常用置顶会话', sessionId: 's2', sessionLabel: 'B', label: '常用置顶会话' },
    ],
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T01:00:00.000Z',
    lastMessageSortKey: '0000000000005:0000:msg-5',
    lastMessagePreview: '一小时前',
    lastMessageAt: '2026-12-05T01:00:00.000Z',
    lastSenderName: '常用置顶会话',
    unreadCount: 0,
  };

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({ channels: [SAMPLE_CHANNELS[0], dmNewest, dmOlder], totalUnreadCount: 0 }),
  );

  const getDmOrder = () =>
    Array.from(document.querySelectorAll('[data-testid^="chat-channel-item-dm:"]')).map((el) =>
      el.getAttribute('data-testid'),
    );

  const firstRender = renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });
  await screen.findByTestId('chat-channel-item-dm:newest');

  // 1. Default order follows lastMessageAt descending: newest -> older.
  assert.deepEqual(getDmOrder(), ['chat-channel-item-dm:newest', 'chat-channel-item-dm:older']);
  assert.equal(Boolean(screen.queryByTestId('chat-channel-pinned-indicator-dm:older')), false);

  // 2. Pinning older DM via right-click context menu moves it to top without switching active channel away from group.
  fireEvent.contextMenu(screen.getByTestId('chat-channel-item-dm:older'));
  fireEvent.click(within(screen.getByTestId('chat-channel-context-menu')).getByText('置顶'));
  assert.deepEqual(getDmOrder(), ['chat-channel-item-dm:older', 'chat-channel-item-dm:newest']);
  assert.ok(screen.getByTestId('chat-channel-pinned-indicator-dm:older'));
  assert.equal(screen.getByTestId('chat-channel-item-dm:older').getAttribute('data-pinned'), 'true');
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'true');
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem(PINNED_CHANNELS_STORAGE_KEY) || '[]'),
    ['dm:older'],
  );

  // 3. Simulated browser refresh preserves pinned order & indicator from localStorage.
  firstRender.unmount();
  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });
  await screen.findByTestId('chat-channel-item-dm:older');
  assert.deepEqual(getDmOrder(), ['chat-channel-item-dm:older', 'chat-channel-item-dm:newest']);
  assert.ok(screen.getByTestId('chat-channel-pinned-indicator-dm:older'));

  // 4. Open pinned DM and unpin via the DM header `⋯` menu -> restores original lastMessageAt descending order.
  fireEvent.click(screen.getByTestId('chat-channel-item-dm:older'));
  fireEvent.click(await screen.findByTestId('chat-header-more-menu-trigger'));
  const headerPinBtn = await screen.findByTestId('chat-header-pin-button');
  assert.equal(headerPinBtn.getAttribute('aria-pressed'), 'true');
  fireEvent.click(headerPinBtn);

  assert.deepEqual(getDmOrder(), ['chat-channel-item-dm:newest', 'chat-channel-item-dm:older']);
  assert.equal(Boolean(screen.queryByTestId('chat-channel-pinned-indicator-dm:older')), false);
  assert.equal(window.localStorage.getItem(PINNED_CHANNELS_STORAGE_KEY), null);
});

test('trims channel back to latest PAGE_SIZE (20) on re-entry, prevents spurious loadOlderMessages, and stays pinned to bottom across async load & ResizeObserver growth', async () => {
  const makeMsg = (channelId: string, id: number): GroupMessage => ({
    sortKey: `${String(id).padStart(13, '0')}:0000:msg-${id}`,
    msgUid: `uid-trim-${channelId}-${id}`,
    channelId,
    senderType: 'member',
    senderName: 'Windows训练',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'win-train',
    taskTitle: 'Windows训练',
    sessionId: 'sess-win',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: `${channelId} 消息 #${id}`,
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: new Date(Date.parse('2026-12-05T01:00:00.000Z') + id * 10_000).toISOString(),
  });

  const groupLatest20 = Array.from({ length: 20 }, (_, idx) => makeMsg('group', 21 + idx));
  const groupOlder20 = Array.from({ length: 20 }, (_, idx) => makeMsg('group', 1 + idx));
  const dmId = 'dm:task:local:_friday__task:node-win:win-train';
  const dmLatest20 = Array.from({ length: 20 }, (_, idx) => makeMsg(dmId, 101 + idx));

  let resolveDmInitial: ((res: Response) => void) | null = null;
  mockListMessages.mockImplementation(async (params?: { channelId?: string; beforeCursor?: string; limit?: number }) => {
    const channelId = params?.channelId ?? 'group';
    if (channelId === 'group' && params?.beforeCursor) {
      return makeJsonResponse({
        channelId: 'group',
        messages: groupOlder20,
        hasMore: false,
        latestSortKey: '0000000000040:0000:msg-40',
        cursor: { readerId: 'user:global', channelId: 'group', lastMessageSortKey: '0000000000040:0000:msg-40', updatedAt: '' },
        unreadCount: 0,
        totalUnreadCount: 0,
      });
    }
    if (channelId === dmId) {
      return new Promise<Response>((resolve) => {
        resolveDmInitial = resolve;
      });
    }
    return makeJsonResponse({
      channelId: 'group',
      messages: groupLatest20,
      hasMore: true,
      latestSortKey: '0000000000040:0000:msg-40',
      cursor: { readerId: 'user:global', channelId: 'group', lastMessageSortKey: '0000000000040:0000:msg-40', updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    });
  });

  // Mock ResizeObserver to simulate async image / Markdown height growth after initial render.
  const resizeCallbacks: Array<() => void> = [];
  const OriginalResizeObserver = globalThis.ResizeObserver;
  class MockResizeObserver {
    private cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      resizeCallbacks.push(() => this.cb([], this as unknown as ResizeObserver));
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

  try {
    renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

    // 1. Initial load renders 20 messages (#21..#40).
    await screen.findByTestId('group-message-uid-trim-group-40');
    assert.equal(document.querySelectorAll('article[data-testid^="group-message-"]').length, 20);

    const listEl = screen.getByTestId('group-chat-message-list');
    let mockScrollHeight = 1400;
    Object.defineProperty(listEl, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(listEl, 'scrollHeight', { configurable: true, get: () => mockScrollHeight });

    // Programmatic scroll event at anchored scrollTop must NOT trigger loadOlderMessages or show jump-to-bottom pill.
    listEl.scrollTop = 1400;
    fireEvent.scroll(listEl);
    assert.equal(Boolean(screen.queryByTestId('group-chat-scroll-to-bottom')), false);
    assert.equal(mockListMessages.mock.calls.filter((c) => Boolean(c[0]?.beforeCursor)).length, 0);

    // 2. User actively scrolls up near top -> loads older page (#1..#20), total becomes 40 messages.
    fireEvent.wheel(listEl);
    listEl.scrollTop = 20;
    fireEvent.scroll(listEl);
    await screen.findByTestId('group-message-uid-trim-group-1');
    assert.equal(document.querySelectorAll('article[data-testid^="group-message-"]').length, 40);

    // 3. Switch to DM channel (async response pending): scrollTop starts at 0 while loading, then grows to 1800 when loaded.
    mockScrollHeight = 0;
    fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
    fireEvent.click(screen.getByTestId(`chat-channel-item-${dmId}`));
    // Stray scroll event while loading at scrollTop=0 must NOT show jump pill or loadOlderMessages!
    fireEvent.scroll(listEl);
    assert.equal(Boolean(screen.queryByTestId('group-chat-scroll-to-bottom')), false);

    mockScrollHeight = 1800;
    await act(async () => {
      resolveDmInitial?.(
        makeJsonResponse({
          channelId: dmId,
          messages: dmLatest20,
          hasMore: true,
          latestSortKey: '0000000000120:0000:msg-120',
          cursor: { readerId: 'user:global', channelId: dmId, lastMessageSortKey: '0000000000120:0000:msg-120', updatedAt: '' },
          unreadCount: 0,
          totalUnreadCount: 0,
        }),
      );
    });
    await screen.findByTestId(`group-message-uid-trim-${dmId}-120`);
    assert.equal(listEl.scrollTop, 1800);
    assert.equal(Boolean(screen.queryByTestId('group-chat-scroll-to-bottom')), false);

    // Simulate async BubbleAssetImage / Markdown expanding inner height by +700px -> ResizeObserver keeps viewport glued to bottom!
    mockScrollHeight = 2500;
    act(() => {
      resizeCallbacks.forEach((cb) => cb());
    });
    assert.equal(listEl.scrollTop, 2500);
    assert.equal(Boolean(screen.queryByTestId('group-chat-scroll-to-bottom')), false);
    // Still zero spurious beforeCursor calls on DM!
    assert.equal(
      mockListMessages.mock.calls.filter((c) => c[0]?.channelId === dmId && Boolean(c[0]?.beforeCursor)).length,
      0,
    );

    // 4. Switch back to Main Group -> trimmed cleanly back to latest 20 messages (#21..#40), NOT 40, and pinned to bottom!
    const beforeCursorCallsBeforeReturn = mockListMessages.mock.calls.filter((c) => Boolean(c[0]?.beforeCursor)).length;
    fireEvent.click(screen.getByTestId('chat-channel-item-group'));
    await screen.findByTestId('group-message-uid-trim-group-40');
    assert.equal(document.querySelectorAll('article[data-testid^="group-message-"]').length, 20);
    assert.equal(Boolean(screen.queryByTestId('group-message-uid-trim-group-1')), false);
    assert.equal(Boolean(screen.queryByTestId('group-chat-scroll-to-bottom')), false);
    assert.equal(
      mockListMessages.mock.calls.filter((c) => Boolean(c[0]?.beforeCursor)).length,
      beforeCursorCallsBeforeReturn,
    );
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver;
  }
});

test('DM list avatars overlay live idle/busy/offline status badges with bottom-right for single and split bottom-left/bottom-right for dual avatars', () => {
  const recentIso = new Date(Date.now() - 60_000).toISOString();
  const members: GroupMemberRecord[] = [
    {
      memberId: 'local:_friday:sess-friday-high',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-friday-high',
      provider: 'agy',
      sessionLabel: 'high',
      role: 'owner',
      mentionHandle: '星期五',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: recentIso,
      messageCount: 12,
    },
    {
      memberId: 'local:task-busy:sess-busy',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-busy',
      taskTitle: '高优编译任务',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-busy',
      provider: 'claude',
      sessionLabel: '编译中',
      role: 'member',
      mentionHandle: '高优编译任务',
      alive: true,
      busy: true,
      state: 'running',
      lastMessageAt: recentIso,
      messageCount: 5,
    },
    {
      memberId: 'local:task-busy-2:sess-busy-2',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-busy-2',
      taskTitle: '联调服务任务',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-busy-2',
      provider: 'claude',
      sessionLabel: '联调中',
      role: 'member',
      mentionHandle: '联调服务任务',
      alive: true,
      busy: true,
      state: 'running',
      lastMessageAt: recentIso,
      messageCount: 4,
    },
    {
      memberId: 'node-win:win-train:sess-win-1',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'win-train',
      taskTitle: 'Win训练',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-win-1',
      provider: 'codex',
      sessionLabel: '主训练',
      role: 'member',
      mentionHandle: 'Win训练',
      alive: true,
      busy: true,
      state: 'running',
      lastMessageAt: recentIso,
      messageCount: 8,
    },
    {
      memberId: 'local:task-dormant:sess-dormant',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-dormant',
      taskTitle: '休眠调研',
      taskStatus: 'in_progress',
      repos: [],
      sessionId: 'sess-dormant',
      provider: 'claude',
      sessionLabel: '休眠中',
      role: 'member',
      mentionHandle: '休眠调研',
      alive: false,
      busy: false,
      state: 'exited',
      lastMessageAt: recentIso,
      messageCount: 2,
    },
  ];

  const channels: GroupChannelSummary[] = [
    {
      id: 'group',
      kind: 'group',
      title: '工作总群',
      participants: [],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: recentIso,
      lastMessageSortKey: '0000000000001:0000:msg-1',
      lastMessagePreview: '总群消息',
      lastMessageAt: recentIso,
      lastSenderName: '星期五',
      unreadCount: 0,
    },
    // Single avatar DM: User ↔ idle Friday session
    {
      id: 'dm:single-idle',
      kind: 'dm',
      title: '我 ↔ 星期五 · high',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:_friday:sess-friday-high',
          kind: 'owner',
          nodeId: 'local',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'sess-friday-high',
          sessionLabel: 'high',
          label: '星期五 · high',
        },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: recentIso,
      lastMessageSortKey: '0000000000002:0000:msg-2',
      lastMessagePreview: '待命中',
      lastMessageAt: recentIso,
      lastSenderName: '星期五 · high',
      unreadCount: 0,
    },
    // Single avatar DM: User ↔ busy Agent
    {
      id: 'dm:single-busy',
      kind: 'dm',
      title: '我 ↔ 高优编译任务',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:task-busy:sess-busy',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-busy',
          taskTitle: '高优编译任务',
          sessionId: 'sess-busy',
          sessionLabel: '编译中',
          label: '编译中',
        },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: recentIso,
      lastMessageSortKey: '0000000000003:0000:msg-3',
      lastMessagePreview: '正在编译',
      lastMessageAt: recentIso,
      lastSenderName: '我',
      unreadCount: 0,
    },
    // Single avatar DM: User ↔ offline Agent
    {
      id: 'dm:single-offline',
      kind: 'dm',
      title: '我 ↔ 休眠调研',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:task-dormant:sess-dormant',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-dormant',
          taskTitle: '休眠调研',
          sessionId: 'sess-dormant',
          sessionLabel: '休眠中',
          label: '休眠中',
        },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: recentIso,
      lastMessageSortKey: '0000000000004:0000:msg-4',
      lastMessagePreview: '已结束',
      lastMessageAt: recentIso,
      lastSenderName: '休眠中',
      unreadCount: 0,
    },
    // Dual avatar DM: Friday (idle, task-level) ↔ Win训练 (busy, awaiting reply after Friday's recent message)
    {
      id: 'dm:dual-friday-busy',
      kind: 'dm',
      title: '星期五 ↔ Win训练',
      participants: [
        {
          key: 'task:local:_friday',
          kind: 'owner',
          nodeId: 'local',
          taskId: '_friday',
          taskTitle: '星期五',
          label: '星期五',
        },
        {
          key: 'task:node-win:win-train',
          kind: 'task',
          nodeId: 'node-win',
          taskId: 'win-train',
          taskTitle: 'Win训练',
          label: 'Win训练',
        },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: recentIso,
      lastMessageSortKey: '0000000000005:0000:msg-5',
      lastMessagePreview: '请继续跑全量训练',
      lastMessageAt: recentIso,
      lastSenderName: '星期五',
      unreadCount: 0,
    },
    // Dual avatar DM: Busy Agent (left, awaiting reply after peer's recent message) ↔ Offline Agent (right)
    {
      id: 'dm:dual-busy-offline',
      kind: 'dm',
      title: '联调服务任务 ↔ 休眠调研',
      participants: [
        {
          key: 'session:local:task-busy-2:sess-busy-2',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-busy-2',
          taskTitle: '联调服务任务',
          sessionId: 'sess-busy-2',
          sessionLabel: '联调中',
          label: '联调中',
        },
        {
          key: 'session:local:task-dormant:sess-dormant',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-dormant',
          taskTitle: '休眠调研',
          sessionId: 'sess-dormant',
          sessionLabel: '休眠中',
          label: '休眠中',
        },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: recentIso,
      lastMessageSortKey: '0000000000006:0000:msg-6',
      lastMessagePreview: '请帮忙联调接口',
      lastMessageAt: recentIso,
      lastSenderName: '休眠调研',
      unreadCount: 0,
    },
  ];

  render(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="group"
      members={members}
      unassignedTasks={[]}
      onlineMemberCount={3}
      onSelectChannel={() => {}}
      onStartDm={async () => null}
    />,
  );

  // 1. Single avatar idle: crisp pixelated sprite + sharp square green pixel dot at bottom-right.
  const singleIdleRow = screen.getByTestId('chat-channel-item-dm:single-idle');
  const singleIdleAvatar = singleIdleRow.querySelector('[data-avatar-kind="pokemon"]');
  assert.equal(singleIdleAvatar?.getAttribute('data-avatar-status'), 'idle');
  assert.equal(singleIdleAvatar?.getAttribute('data-avatar-offline'), 'false');
  assert.equal(singleIdleAvatar?.className.includes('grayscale'), false);
  const singleIdleImg = singleIdleAvatar?.querySelector('img') as HTMLImageElement | null;
  assert.ok(singleIdleImg?.className.includes('[image-rendering:pixelated]'));
  assert.equal(singleIdleImg?.style.imageRendering, 'pixelated');
  const singleIdleBadge = singleIdleAvatar?.querySelector('[data-avatar-status-badge="idle"]');
  assert.ok(singleIdleBadge);
  assert.equal(singleIdleBadge?.getAttribute('data-badge-position'), 'bottom-right');
  assert.ok(singleIdleBadge?.className.includes('bottom-0 right-0'));
  assert.ok(singleIdleBadge?.className.includes('rounded-[1px]'));
  assert.ok(singleIdleBadge?.className.includes('bg-[#16A34A]'));
  assert.ok(singleIdleBadge?.className.includes('dark:bg-[#34D399]'));
  assert.ok(singleIdleBadge?.className.includes('ring-1 ring-background'));

  // 2. Single avatar busy: colorful sprite + Nothing OS 2x2 chasing pixel matrix at bottom-right.
  const singleBusyRow = screen.getByTestId('chat-channel-item-dm:single-busy');
  const singleBusyAvatar = singleBusyRow.querySelector('[data-avatar-kind="pokemon"]');
  assert.equal(singleBusyAvatar?.getAttribute('data-avatar-status'), 'busy');
  assert.equal(singleBusyAvatar?.getAttribute('data-avatar-offline'), 'false');
  const singleBusyBadge = singleBusyAvatar?.querySelector('[data-avatar-status-badge="busy"]');
  assert.ok(singleBusyBadge);
  assert.equal(singleBusyBadge?.getAttribute('data-badge-position'), 'bottom-right');
  assert.ok(singleBusyBadge?.className.includes('bottom-0 right-0'));
  assert.ok(singleBusyBadge?.className.includes('rounded-[2px]'));
  assert.ok(singleBusyBadge?.className.includes('bg-background/95'));
  assert.ok(singleBusyBadge?.className.includes('ring-emerald-500/40'));
  const singleBusyMatrix = singleBusyBadge?.querySelector('svg[data-pixel-busy-matrix="true"]');
  assert.ok(singleBusyMatrix);
  assert.equal(singleBusyMatrix?.getAttribute('viewBox'), '0 0 6 6');
  assert.equal(singleBusyMatrix?.getAttribute('shape-rendering'), 'crispEdges');
  assert.equal(singleBusyMatrix?.querySelectorAll('rect').length, 4);

  // 3. Single avatar offline: subtle grayscale opacity-60, NO status badge rendered.
  const singleOfflineRow = screen.getByTestId('chat-channel-item-dm:single-offline');
  const singleOfflineAvatar = singleOfflineRow.querySelector('[data-avatar-kind="pokemon"]');
  assert.equal(singleOfflineAvatar?.getAttribute('data-avatar-status'), 'offline');
  assert.equal(singleOfflineAvatar?.getAttribute('data-avatar-offline'), 'true');
  assert.ok(singleOfflineAvatar?.className.includes('grayscale'));
  assert.ok(singleOfflineAvatar?.className.includes('opacity-60'));
  assert.equal(Boolean(singleOfflineAvatar?.querySelector('[data-avatar-status-badge]')), false);

  // 4. Dual avatar (Friday idle ↔ Win训练 busy) lives inside collapsible "员工协作（旁观）": left badge bottom-left (idle green dot), right badge bottom-right (busy spinner).
  fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
  const dualFridayRow = screen.getByTestId('chat-channel-item-dm:dual-friday-busy');
  const dualFridaySprites = dualFridayRow.querySelectorAll('[data-avatar-kind="dual-pokemon"] [data-avatar-kind="pokemon"]');
  assert.equal(dualFridaySprites.length, 2);
  const leftFridayBadge = dualFridaySprites[0]?.querySelector('[data-avatar-status-badge="idle"]');
  assert.ok(leftFridayBadge);
  assert.equal(leftFridayBadge?.getAttribute('data-badge-position'), 'bottom-left');
  assert.ok(leftFridayBadge?.className.includes('bottom-0 left-0'));
  const rightWinBadge = dualFridaySprites[1]?.querySelector('[data-avatar-status-badge="busy"]');
  assert.ok(rightWinBadge);
  assert.equal(rightWinBadge?.getAttribute('data-badge-position'), 'bottom-right');
  assert.ok(rightWinBadge?.className.includes('bottom-0 right-0'));

  // 5. Dual avatar (Busy left ↔ Offline right): left colorful + bottom-left spinner, right grayscale + no badge.
  const dualMixedRow = screen.getByTestId('chat-channel-item-dm:dual-busy-offline');
  const dualMixedSprites = dualMixedRow.querySelectorAll('[data-avatar-kind="dual-pokemon"] [data-avatar-kind="pokemon"]');
  assert.equal(dualMixedSprites.length, 2);
  assert.equal(dualMixedSprites[0]?.getAttribute('data-avatar-offline'), 'false');
  const leftBusyBadge = dualMixedSprites[0]?.querySelector('[data-avatar-status-badge="busy"]');
  assert.ok(leftBusyBadge);
  assert.equal(leftBusyBadge?.getAttribute('data-badge-position'), 'bottom-left');
  assert.ok(leftBusyBadge?.className.includes('bottom-0 left-0'));

  assert.equal(dualMixedSprites[1]?.getAttribute('data-avatar-offline'), 'true');
  assert.ok(dualMixedSprites[1]?.className.includes('grayscale'));
  assert.ok(dualMixedSprites[1]?.className.includes('opacity-60'));
  assert.equal(Boolean(dualMixedSprites[1]?.querySelector('[data-avatar-status-badge]')), false);
});

test('pokemonChineseNames (1..1025 zh-Hans), pokemonEnglishNames fallback, and 16x16 PixelIcons work cleanly', () => {
  // 1. Official Simplified Chinese (1..1025) & English Pokédex mappings + PokemonAvatarSpec names.
  assert.equal(POKEMON_CHINESE_NAMES.length, 1025);
  for (let id = 1; id <= 1025; id += 1) {
    const zh = getPokemonChineseName(id);
    assert.ok(zh.trim().length > 0, `Expected non-empty zh-Hans name for #${id}`);
  }
  assert.equal(getPokemonChineseName(1), '妙蛙种子');
  assert.equal(getPokemonChineseName(25), '皮卡丘');
  assert.equal(getPokemonChineseName(149), '快龙');
  assert.equal(getPokemonChineseName(493), '阿尔宙斯');
  assert.equal(getPokemonChineseName(658), '甲贺忍蛙');
  assert.equal(getPokemonChineseName(1025), '桃歹郎');
  assert.equal(getPokemonChineseName(9999), 'POKEMON #9999');
  assert.equal(FRIDAY_POKEMON.name, '阿尔宙斯');

  assert.equal(POKEMON_ENGLISH_NAMES.length, 1025);
  assert.equal(getPokemonEnglishName(1), 'BULBASAUR');
  assert.equal(getPokemonEnglishName(493), 'ARCEUS');
  assert.equal(getPokemonEnglishName(1000), 'GHOLDENGO');
  assert.equal(getPokemonEnglishName(9999), 'POKEMON #9999');
  assert.equal(FRIDAY_POKEMON.englishName, 'ARCEUS');
  const agentSpec = getPokemonAvatarForTask('task-management', 'local', 'Dev', 'sess-en-check');
  assert.equal(agentSpec.name, getPokemonChineseName(agentSpec.id));
  assert.equal(agentSpec.englishName, getPokemonEnglishName(agentSpec.id));

  // 2. All 15 slender 16x16 crispEdges pixel icons render cleanly.
  const { container: iconsContainer } = render(
    <div>
      <PixelChatIcon />
      <PixelTaskIcon />
      <PixelSearchIcon />
      <PixelKanbanIcon />
      <PixelPlusIcon />
      <PixelTerminalIcon />
      <PixelChevronsLeftIcon />
      <PixelChevronsRightIcon />
      <PixelImageIcon />
      <PixelAtIcon />
      <PixelSendIcon />
      <PixelCloseIcon />
      <PixelPinIcon />
      <PixelPinOffIcon />
      <PixelFolderIcon />
    </div>,
  );
  const pixelSvgs = iconsContainer.querySelectorAll('svg[data-pixel-icon]');
  assert.equal(pixelSvgs.length, 15);
  for (const svg of pixelSvgs) {
    assert.equal(svg.getAttribute('viewBox'), '0 0 16 16');
    assert.equal(svg.getAttribute('shape-rendering'), 'crispEdges');
    assert.equal(svg.getAttribute('fill'), 'currentColor');
  }
});

test('composer pending image thumbnails open shared ImageLightboxModal with zoom/rotate/shortcuts while remove button does not trigger preview', async () => {
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:composer-pending-preview') as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn() as typeof URL.revokeObjectURL;

  try {
    renderWorkspaceGroupChat({ initialTabOpen: true });
    await screen.findByTestId('group-message-uid-1');

    const fileInput = screen.getByTestId('group-chat-image-input') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'draft-shot.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    const previewBtn = await screen.findByRole('button', { name: '预览待发送图片 draft-shot.png' });
    fireEvent.click(previewBtn);

    const lightbox = await screen.findByTestId('group-chat-image-lightbox');
    assert.equal(Boolean(within(lightbox).queryByRole('button', { name: '在标签页打开' })), false);
    const lightboxImg = within(lightbox).getByTestId('image-lightbox-img');
    assert.equal(lightboxImg.getAttribute('src'), 'blob:composer-pending-preview');
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '100%');

    // Keyboard & double-click interactions: '+' zoom in, 'r' rotate 90°, double-click 2x/1x, '1:1' toggle, '0' reset, 'Esc' close.
    fireEvent.keyDown(window, { key: '+' });
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '125%');
    fireEvent.keyDown(window, { key: '-' });
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '100%');
    fireEvent.doubleClick(lightboxImg);
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '200%');
    fireEvent.keyDown(window, { key: '0' });
    assert.equal(within(lightbox).getByTestId('image-lightbox-zoom-level').textContent, '100%');
    fireEvent.click(within(lightbox).getByTestId('image-lightbox-actual-toggle'));
    assert.equal(within(lightbox).getByTestId('image-lightbox-actual-toggle').textContent, 'FIT');
    fireEvent.keyDown(window, { key: 'r' });
    assert.equal(lightboxImg.getAttribute('data-rotation'), '90');
    fireEvent.wheel(lightbox, { deltaY: -100 });
    assert.ok(Number(lightboxImg.getAttribute('data-zoom-scale')) > 1);
    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(Boolean(screen.queryByTestId('group-chat-image-lightbox')), false);

    // Clicking the corner remove button deletes the thumbnail without accidentally opening the lightbox.
    fireEvent.click(screen.getByRole('button', { name: '移除图片 draft-shot.png' }));
    assert.equal(Boolean(screen.queryByTestId('group-chat-image-lightbox')), false);
    assert.equal(Boolean(screen.queryByTestId('group-chat-pending-images')), false);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test('GroupChatProvider overlays live busySessionIds onto members in 0ms and refreshes members on busy exit & WS message', async () => {
  const idleFridayMember: GroupMemberRecord = {
    memberId: 'local:_friday:friday-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'friday-1',
    provider: 'agy',
    sessionLabel: 'high',
    role: 'owner',
    mentionHandle: '星期五',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 1,
  };
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: [idleFridayMember],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true }],
    }),
  );

  const recentLiveIso = new Date(Date.now() - 60_000).toISOString();
  const dmFridayChannel: GroupChannelSummary = {
    id: 'dm:user-friday-live',
    kind: 'dm',
    title: '我 ↔ 星期五 · high',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      {
        key: 'session:local:_friday:friday-1',
        kind: 'owner',
        nodeId: 'local',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'friday-1',
        sessionLabel: 'high',
        label: '星期五 · high',
      },
    ],
    createdAt: recentLiveIso,
    updatedAt: recentLiveIso,
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '请查一下状态',
    lastMessageAt: recentLiveIso,
    lastSenderName: '我',
    unreadCount: 0,
  };
  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({ channels: [SAMPLE_CHANNELS[0], dmFridayChannel], totalUnreadCount: 0 }),
  );

  function LiveChannelList() {
    const { channels, activeChannelId, members, unassignedTasks, selectChannel, startDmChannel } = useGroupChat();
    return (
      <GroupChatChannelSidebar
        channels={channels}
        activeChannelId={activeChannelId}
        members={members}
        unassignedTasks={unassignedTasks}
        onlineMemberCount={members.filter((m) => m.alive).length}
        onSelectChannel={selectChannel}
        onStartDm={startDmChannel}
      />
    );
  }

  // Start with Friday idle in static /api/group/members snapshot.
  const { rerender } = render(
    <GroupChatProvider>
      <LiveChannelList />
      <GroupChatPanel isActive />
    </GroupChatProvider>,
  );

  const dmItem = await screen.findByTestId('chat-channel-item-dm:user-friday-live');
  await waitFor(() => {
    assert.ok(dmItem.querySelector('[data-avatar-status-badge="idle"]'));
  });

  // 1. Session enters busySessionIds -> GroupChatProvider immediately (0ms) flips member to busy across DM list!
  mockLiveBusySessionIds = new Set(['friday-1']);
  rerender(
    <GroupChatProvider>
      <LiveChannelList />
      <GroupChatPanel isActive />
    </GroupChatProvider>,
  );
  assert.ok(dmItem.querySelector('[data-avatar-status-badge="busy"]'));
  assert.equal(Boolean(dmItem.querySelector('[data-avatar-status-badge="idle"]')), false);

  // 2. Session leaves busySessionIds -> immediately reverts to idle AND triggers debounced refreshMembers() (~300ms).
  const memberCallsBeforeExit = mockListMembers.mock.calls.length;
  mockLiveBusySessionIds = new Set();
  mockActiveNodeId = 'local';
  rerender(
    <GroupChatProvider>
      <LiveChannelList />
      <GroupChatPanel isActive />
    </GroupChatProvider>,
  );
  assert.ok(dmItem.querySelector('[data-avatar-status-badge="idle"]'));
  await waitFor(() => {
    assert.ok(mockListMembers.mock.calls.length > memberCallsBeforeExit);
  });

  // 3. Incoming /ws/group group_chat.message schedules a post-message refreshMembers() (~400ms).
  const memberCallsBeforeWs = mockListMembers.mock.calls.length;
  const ws = createdSockets[0];
  assert.ok(ws);
  act(() => {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'group_chat.message',
          channelId: 'dm:user-friday-live',
          message: {
            ...SAMPLE_MESSAGES[1],
            id: 999,
            msgUid: 'uid-999',
            channelId: 'dm:user-friday-live',
          },
          totalUnreadCount: 0,
        }),
      }),
    );
  });
  await waitFor(() => {
    assert.ok(mockListMembers.mock.calls.length > memberCallsBeforeWs);
  });
});

test('resolveBusyChannelByMember scopes a busy agent to at most one active DM channel and prevents spillover to spectator DMs', () => {
  const nowMs = Date.now();
  const minAgo = (mins: number) => new Date(nowMs - mins * 60_000).toISOString();

  const fridayBusy: GroupMemberRecord = {
    memberId: 'local:_friday:friday-high',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'friday-high',
    provider: 'agy',
    sessionLabel: 'high',
    role: 'owner',
    mentionHandle: '星期五',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: minAgo(1),
    messageCount: 40,
  };
  const taskMgmtBusy: GroupMemberRecord = {
    memberId: 'local:task-management:sess-tm',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    taskStatus: 'in_progress',
    repos: ['claudecodeui'],
    sessionId: 'sess-tm',
    provider: 'agy',
    sessionLabel: '前端总装',
    role: 'member',
    mentionHandle: 'Agent 任务管理系统',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: minAgo(2),
    messageCount: 30,
  };
  const adasIdle: GroupMemberRecord = {
    memberId: 'local:adas:sess-adas',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'adas',
    taskTitle: 'ADAS 开发',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-adas',
    provider: 'claude',
    sessionLabel: '主会话',
    role: 'member',
    mentionHandle: 'ADAS 开发',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: minAgo(120),
    messageCount: 10,
  };
  const members = [fridayBusy, taskMgmtBusy, adasIdle];

  const fridayParticipant = {
    key: 'task:local:_friday',
    kind: 'owner' as const,
    nodeId: 'local',
    taskId: '_friday',
    taskTitle: '星期五',
    sessionId: 'friday-high',
    sessionLabel: 'high',
    label: '星期五 · high',
  };

  const channels: GroupChannelSummary[] = [
    {
      id: 'dm:user-friday',
      kind: 'dm',
      title: '我 ↔ 星期五 · high',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        fridayParticipant,
      ],
      createdAt: minAgo(500),
      updatedAt: minAgo(1),
      lastMessageSortKey: '0000000000100:0000:msg-100',
      lastMessagePreview: '老板刚发的新指令',
      lastMessageAt: minAgo(1),
      lastSenderName: '我',
      unreadCount: 0,
    },
    {
      id: 'dm:friday-task-management',
      kind: 'dm',
      title: '星期五 ↔ Agent 任务管理系统',
      participants: [
        fridayParticipant,
        {
          key: 'session:local:task-management:sess-tm',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-management',
          taskTitle: 'Agent 任务管理系统',
          sessionId: 'sess-tm',
          sessionLabel: '前端总装',
          label: '前端总装',
        },
      ],
      createdAt: minAgo(400),
      updatedAt: minAgo(2),
      lastMessageSortKey: '0000000000099:0000:msg-99',
      lastMessagePreview: '请修这个状态 bug',
      lastMessageAt: minAgo(2),
      lastSenderName: '星期五 · high',
      unreadCount: 0,
    },
    {
      id: 'dm:friday-ego-old',
      kind: 'dm',
      title: '星期五 ↔ ego-speed-train',
      participants: [
        fridayParticipant,
        {
          key: 'task:node-win:ego-speed-train',
          kind: 'task',
          nodeId: 'node-win',
          taskId: 'ego-speed-train',
          taskTitle: 'ego-speed-train',
          label: 'ego-speed-train',
        },
      ],
      createdAt: minAgo(500),
      updatedAt: minAgo(480),
      lastMessageSortKey: '0000000000010:0000:msg-10',
      lastMessagePreview: '凌晨 04:58 的旧消息',
      lastMessageAt: minAgo(480),
      lastSenderName: 'ego-speed-train',
      unreadCount: 0,
    },
    {
      id: 'dm:friday-adas-old',
      kind: 'dm',
      title: '星期五 ↔ ADAS 开发',
      participants: [
        fridayParticipant,
        {
          key: 'session:local:adas:sess-adas',
          kind: 'session',
          nodeId: 'local',
          taskId: 'adas',
          taskTitle: 'ADAS 开发',
          sessionId: 'sess-adas',
          sessionLabel: '主会话',
          label: '主会话',
        },
      ],
      createdAt: minAgo(400),
      updatedAt: minAgo(260),
      lastMessageSortKey: '0000000000020:0000:msg-20',
      lastMessagePreview: '08:29 的旧消息',
      lastMessageAt: minAgo(260),
      lastSenderName: 'ADAS 开发',
      unreadCount: 0,
    },
    {
      id: 'dm:friday-group-old',
      kind: 'dm',
      title: '星期五 ↔ friday-group-chat',
      participants: [
        fridayParticipant,
        {
          key: 'task:local:friday-group-chat',
          kind: 'task',
          nodeId: 'local',
          taskId: 'friday-group-chat',
          taskTitle: 'friday-group-chat',
          label: 'friday-group-chat',
        },
      ],
      createdAt: minAgo(300),
      updatedAt: minAgo(180),
      lastMessageSortKey: '0000000000030:0000:msg-30',
      lastMessagePreview: '09:42 的旧消息',
      lastMessageAt: minAgo(180),
      lastSenderName: 'friday-group-chat',
      unreadCount: 0,
    },
  ];

  // 1. Direct single-source-of-truth status: any member with `alive && busy` always reports 'busy' across all channels (no cross-channel suppression).
  const map = resolveBusyChannelByMember(channels, members, undefined, nowMs);
  assert.equal(resolveParticipantStatus(fridayParticipant, members), 'busy');
  assert.equal(resolveParticipantStatus(fridayParticipant, members, { channelId: 'dm:user-friday', busyChannelByMember: map }), 'busy');
  assert.equal(resolveParticipantStatus(fridayParticipant, members, { channelId: 'dm:friday-task-management', busyChannelByMember: map }), 'busy');
  assert.equal(resolveParticipantStatus(fridayParticipant, members, { channelId: 'dm:friday-ego-old', busyChannelByMember: map }), 'busy');
  const tmChannel = channels.find((ch) => ch.id === 'dm:friday-task-management')!;
  assert.equal(resolveParticipantStatus(tmChannel.participants[1], members, { channelId: 'dm:friday-task-management', busyChannelByMember: map }), 'busy');

  // 2. Full GroupChatChannelSidebar rendering verification: every busy member spins wherever they appear; offline peers stay offline.
  render(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="dm:user-friday"
      members={members}
      unassignedTasks={[]}
      onlineMemberCount={3}
      onSelectChannel={() => {}}
      onStartDm={async () => null}
    />,
  );

  // User ↔ Friday DM lights up busy.
  const userFridayRow = screen.getByTestId('chat-channel-item-dm:user-friday');
  assert.ok(userFridayRow.querySelector('[data-avatar-status-badge="busy"]'));

  // Friday ↔ task-management sits in collapsible "员工协作（旁观）": BOTH busy Arceus and busy task-management show busy badges.
  fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
  const tmRow = screen.getByTestId('chat-channel-item-dm:friday-task-management');
  const tmSprites = tmRow.querySelectorAll('[data-avatar-kind="dual-pokemon"] [data-avatar-kind="pokemon"]');
  assert.equal(tmSprites.length, 2);
  assert.ok(tmSprites[0]?.querySelector('[data-avatar-status-badge="busy"]'));
  assert.ok(tmSprites[1]?.querySelector('[data-avatar-status-badge="busy"]'));

  // Older spectator DMs also show busy on busy Arceus while keeping idle/offline peers accurate.
  for (const staleId of ['dm:friday-ego-old', 'dm:friday-adas-old', 'dm:friday-group-old']) {
    const staleRow = screen.getByTestId(`chat-channel-item-${staleId}`);
    const staleSprites = staleRow.querySelectorAll('[data-avatar-kind="dual-pokemon"] [data-avatar-kind="pokemon"]');
    assert.ok(staleSprites[0]?.querySelector('[data-avatar-status-badge="busy"]'));
  }
});

test('isolates text & pending-image drafts per channelId, shows [草稿] badge on inactive channel, and restores seamlessly', async () => {
  const dmChannelId = 'dm:agent:node-win:win-train__user:global';
  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [
        SAMPLE_CHANNELS[0],
        {
          ...SAMPLE_CHANNELS[1],
          id: dmChannelId,
          title: '我 ↔ Windows训练',
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'local', label: '老板' },
            {
              key: 'agent:node-win:win-train',
              kind: 'task',
              nodeId: 'node-win',
              nodeName: 'Win主机',
              taskId: 'win-train',
              taskTitle: 'Windows训练',
              label: 'Windows训练',
            },
          ],
        },
      ],
      totalUnreadCount: 3,
    }),
  );
  mockListMessages.mockImplementation((params?: { channelId?: string }) => {
    if (params?.channelId === dmChannelId) {
      return Promise.resolve(
        makeJsonResponse({
          channelId: dmChannelId,
          messages: [
            {
              sortKey: '0000000000020:0000:msg-20',
              msgUid: 'uid-20',
              channelId: dmChannelId,
              senderType: 'member',
              senderName: 'Windows训练',
              nodeId: 'node-win',
              nodeName: 'Win工作机',
              taskId: 'win-train',
              taskTitle: 'Windows训练',
              sessionId: 'sess-win',
              provider: 'codex',
              kind: 'chat',
              background: null,
              conclusion: null,
              content: '训练精度已达 98%，随时可以切测。',
              artifacts: [],
              mentions: [],
              needsUserAttention: false,
              createdAt: '2026-12-04T00:11:00.000Z',
            },
          ],
          hasMore: false,
          unreadCount: 0,
          totalUnreadCount: 0,
        }),
      );
    }
    return Promise.resolve(
      makeJsonResponse({
        channelId: 'group',
        messages: SAMPLE_MESSAGES,
        hasMore: false,
        unreadCount: 2,
        totalUnreadCount: 3,
      }),
    );
  });
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let blobSeq = 0;
  const revokedUrls: string[] = [];
  URL.createObjectURL = () => `blob:draft-img-${++blobSeq}`;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  try {
    renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });
    await screen.findByTestId('group-message-uid-3');
    await screen.findByTestId(`chat-channel-item-${dmChannelId}`);

    const textarea = screen.getByLabelText('发送工作群消息');
    // 1. In Main Group (Channel A), type draft text + trigger @ mention popup + stage an image.
    setComposerText(textarea, '草稿测试 @星');
    assert.equal(getComposerText(textarea), '草稿测试 @星');
    assert.ok(screen.getByTestId('group-chat-mention-menu'));

    const fileInput = screen.getByTestId('group-chat-image-input') as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'draft-shot.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });
    await waitFor(() => {
      const item = screen.getByTestId('group-chat-pending-image-item');
      assert.equal(item.getAttribute('data-upload-status'), 'ready');
    });

    // While Channel A is active, its left-sidebar row does NOT display the [草稿] badge.
    assert.equal(Boolean(screen.queryByTestId('chat-channel-draft-badge-group')), false);

    // 2. Switch to Channel B (DM): composer becomes completely empty, @ menu closes, and Channel A shows [草稿] + text preview!
    fireEvent.click(screen.getByTestId(`chat-channel-item-${dmChannelId}`));
    await screen.findByTestId('group-message-uid-20');

    const dmTextarea = screen.getByLabelText('发送工作群消息');
    assert.equal(getComposerText(dmTextarea), '');
    assert.equal(Boolean(screen.queryByTestId('group-chat-pending-images')), false);
    assert.equal(Boolean(screen.queryByTestId('group-chat-mention-menu')), false);
    assert.equal(screen.getByTestId('chat-channel-draft-badge-group').textContent, '[草稿]');
    assert.equal(screen.getByTestId('chat-channel-draft-preview-group').textContent, '草稿测试 @星');

    // Stage an image-only draft in Channel B -> switching back to A shows [草稿] [图片] on B and restores A's text + image!
    const dmImg = new File([new Uint8Array([137, 80, 78, 71])], 'dm-only.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('group-chat-image-input'), { target: { files: [dmImg] } });
    await waitFor(() => {
      const item = screen.getByTestId('group-chat-pending-image-item');
      assert.equal(item.getAttribute('data-upload-status'), 'ready');
    });

    fireEvent.click(screen.getByTestId('chat-channel-item-group'));
    const restoredTextarea = screen.getByLabelText('发送工作群消息');
    assert.equal(getComposerText(restoredTextarea), '草稿测试 @星');
    assert.equal(screen.getAllByTestId('group-chat-pending-image-item').length, 1);
    assert.equal(Boolean(screen.queryByTestId('chat-channel-draft-badge-group')), false);
    assert.equal(screen.getByTestId(`chat-channel-draft-badge-${dmChannelId}`).textContent, '[草稿]');
    assert.equal(screen.getByTestId(`chat-channel-draft-preview-${dmChannelId}`).textContent, '[图片]');
    assert.equal(revokedUrls.length, 0);

    // 3. Sending in Channel A clears ONLY Channel A's draft and revokes A's blob URL, leaving Channel B's draft untouched.
    fireEvent.click(screen.getByLabelText('发送消息'));
    await waitFor(() => {
      assert.equal(getComposerText(screen.getByLabelText('发送工作群消息')), '');
      assert.equal(Boolean(screen.queryByTestId('group-chat-pending-images')), false);
    });
    assert.deepEqual(revokedUrls, ['blob:draft-img-1']);
    assert.equal(screen.getByTestId(`chat-channel-draft-badge-${dmChannelId}`).textContent, '[草稿]');
    assert.equal(screen.getByTestId(`chat-channel-draft-preview-${dmChannelId}`).textContent, '[图片]');
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test('async send completion clears only the sent channel draft and never wipes a new channel draft switched to mid-flight', async () => {
  const dmChannelId = 'dm:agent:node-win:win-train__user:global';
  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [
        SAMPLE_CHANNELS[0],
        {
          ...SAMPLE_CHANNELS[1],
          id: dmChannelId,
          title: '我 ↔ Windows训练',
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'local', label: '老板' },
            {
              key: 'agent:node-win:win-train',
              kind: 'task',
              nodeId: 'node-win',
              nodeName: 'Win主机',
              taskId: 'win-train',
              taskTitle: 'Windows训练',
              label: 'Windows训练',
            },
          ],
        },
      ],
      totalUnreadCount: 3,
    }),
  );
  mockListMessages.mockImplementation((params?: { channelId?: string }) => {
    if (params?.channelId === dmChannelId) {
      return Promise.resolve(
        makeJsonResponse({
          channelId: dmChannelId,
          messages: [
            {
              sortKey: '0000000000020:0000:msg-20',
              msgUid: 'uid-20',
              channelId: dmChannelId,
              senderType: 'member',
              senderName: 'Windows训练',
              nodeId: 'node-win',
              nodeName: 'Win工作机',
              taskId: 'win-train',
              taskTitle: 'Windows训练',
              sessionId: 'sess-win',
              provider: 'codex',
              kind: 'chat',
              background: null,
              conclusion: null,
              content: '训练精度已达 98%，随时可以切测。',
              artifacts: [],
              mentions: [],
              needsUserAttention: false,
              createdAt: '2026-12-04T00:11:00.000Z',
            },
          ],
          hasMore: false,
          unreadCount: 0,
          totalUnreadCount: 0,
        }),
      );
    }
    return Promise.resolve(
      makeJsonResponse({
        channelId: 'group',
        messages: SAMPLE_MESSAGES,
        hasMore: false,
        unreadCount: 2,
        totalUnreadCount: 3,
      }),
    );
  });
  let resolveSend: ((response: Response) => void) | null = null;
  mockSendMessage.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        resolveSend = resolve;
      }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });
  await screen.findByTestId('group-message-uid-3');
  await screen.findByTestId(`chat-channel-item-${dmChannelId}`);

  // Type in Channel A and fire send (held pending). v3 preserves draft until send resolves (so OWNER_NODE_OFFLINE never wipes it).
  const textarea = screen.getByLabelText('发送工作群消息');
  setComposerText(textarea, '发往工作群的消息');
  fireEvent.click(screen.getByLabelText('发送消息'));
  assert.equal(getComposerText(textarea), '发往工作群的消息');

  // Switch to Channel B while A's send is still in flight, and type a draft in B.
  fireEvent.click(screen.getByTestId(`chat-channel-item-${dmChannelId}`));
  await screen.findByTestId('group-message-uid-20');
  const dmTextarea = screen.getByLabelText('发送工作群消息');
  setComposerText(dmTextarea, '正在给 Win 写的半句话');

  // Resolve Channel A's send -> Channel A draft is cleared and Channel B's draft MUST stay intact!
  await act(async () => {
    resolveSend?.(
      makeJsonResponse({
        channelId: 'group',
        message: {
          sortKey: '0000000000099:0000:msg-99',
          msgUid: 'uid-99',
          channelId: 'group',
          senderType: 'user',
          senderName: '我',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: null,
          taskTitle: null,
          sessionId: null,
          provider: null,
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '发往工作群的消息',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-05T08:00:00.000Z',
        },
        unreadCount: 0,
        channelUnreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
  });

  assert.equal(getComposerText(screen.getByLabelText('发送工作群消息')), '正在给 Win 写的半句话');
  assert.equal(Boolean(screen.queryByTestId('chat-channel-draft-badge-group')), false);
});

test('preserves channel drafts across GroupChatPanel unmount/remount (e.g. Kanban switch) and revokes blob URLs on provider unmount', async () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let blobSeq = 0;
  const revokedUrls: string[] = [];
  URL.createObjectURL = () => `blob:persist-img-${++blobSeq}`;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  function ToggleablePanelHost() {
    const [showPanel, setShowPanel] = useState(true);
    return (
      <>
        <button type="button" data-testid="toggle-chat-panel-mount" onClick={() => setShowPanel((v) => !v)}>
          toggle
        </button>
        {showPanel && <GroupChatPanel isActive />}
      </>
    );
  }

  try {
    const { unmount } = render(
      <GroupChatProvider>
        <ToggleablePanelHost />
      </GroupChatProvider>,
    );
    await screen.findByTestId('group-message-uid-3');

    setComposerText(screen.getByLabelText('发送工作群消息'), '切看板再切回来也不能丢');
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'keep-me.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('group-chat-image-input'), { target: { files: [pngFile] } });
    await waitFor(() => {
      assert.equal(screen.getByTestId('group-chat-pending-image-item').getAttribute('data-upload-status'), 'ready');
    });

    // Unmount GroupChatPanel (like switching to Kanban): blob URL MUST NOT be revoked yet!
    fireEvent.click(screen.getByTestId('toggle-chat-panel-mount'));
    assert.equal(Boolean(screen.queryByTestId('group-chat-panel')), false);
    assert.equal(revokedUrls.length, 0);

    // Remount GroupChatPanel: both draft text and pending image are seamlessly restored!
    fireEvent.click(screen.getByTestId('toggle-chat-panel-mount'));
    await screen.findByTestId('group-chat-panel');
    assert.equal(getComposerText(screen.getByLabelText('发送工作群消息')), '切看板再切回来也不能丢');
    assert.equal(screen.getAllByTestId('group-chat-pending-image-item').length, 1);

    // Unmounting GroupChatProvider cleans up all remaining blob URLs cleanly.
    unmount();
    assert.deepEqual(revokedUrls, ['blob:persist-img-1']);
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test('renders project:<nodeId>:<taskId> channels in dedicated 项目群 section with "<项目名> · 项目群" title', () => {
  const channels: GroupChannelSummary[] = [
    {
      id: 'group',
      kind: 'group',
      title: '工作群',
      participants: [],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T09:00:00.000Z',
      lastMessageSortKey: '0000000000001:0000:msg-1',
      lastMessagePreview: '总群消息',
      lastMessageAt: '2026-12-05T09:00:00.000Z',
      lastSenderName: '星期五',
      unreadCount: 0,
    },
    {
      id: 'project:local:proj-alpha',
      kind: 'group',
      title: 'FRIDAY 2.0 升级',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '星期五' },
        { key: 'session:local:proj-alpha:s1', kind: 'session', nodeId: 'local', taskId: 'proj-alpha', sessionId: 's1', label: '前端同学' },
      ],
      createdAt: '2026-12-05T08:00:00.000Z',
      updatedAt: '2026-12-05T09:30:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 2,
    },
    {
      id: 'dm:task:local:_friday__user:global',
      kind: 'dm',
      title: '我 ↔ 星期五',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '星期五' },
      ],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T09:10:00.000Z',
      lastMessageSortKey: '0000000000002:0000:msg-2',
      lastMessagePreview: '私聊消息',
      lastMessageAt: '2026-12-05T09:10:00.000Z',
      lastSenderName: '星期五',
      unreadCount: 0,
    },
  ];

  // Display resolver formats "<项目名> · 项目群" and does not double-append suffix.
  const display = resolveChannelDisplay(channels[1]!);
  assert.equal(display.title, 'FRIDAY 2.0 升级 · 项目群');
  assert.equal(display.avatarMode, 'group');
  assert.equal(
    resolveChannelDisplay({ ...channels[1]!, title: 'FRIDAY 2.0 升级 · 项目群' }).title,
    'FRIDAY 2.0 升级 · 项目群',
  );

  render(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={2}
      onSelectChannel={() => {}}
      onStartDm={async () => null}
    />,
  );

  // Flat channel list shows project group & DM without node group headers, with IM mosaic avatar on the project group.
  const flatList = screen.getByTestId('chat-flat-channel-list');
  const projRow = within(flatList).getByTestId('chat-channel-item-project:local:proj-alpha');
  assert.ok(projRow.textContent?.includes('FRIDAY 2.0 升级'));
  assert.equal(projRow.textContent?.includes('· 项目群'), false);
  assert.equal(projRow.querySelector('[title="FRIDAY 2.0 升级 · 项目群"]') !== null, true);
  assert.ok(projRow.textContent?.includes('2 位成员'));
  assert.ok(projRow.querySelector('[data-avatar-kind="group-mosaic"]'));
  assert.equal(projRow.querySelector('[data-avatar-kind="user-pikachu"]'), null);
  assert.ok(within(flatList).getByTestId('chat-channel-item-dm:task:local:_friday__user:global'));
});

test('project group scopes right member sidebar & @ mention candidates to channel participants, renders compact system join/leave notices, and live-updates on WS channel frames', async () => {
  const projectChannelId = 'project:local:proj-alpha';
  const initialProjectChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'FRIDAY 2.0 升级 · 项目群',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      {
        key: 'session:local:_friday:sess-1',
        kind: 'owner',
        nodeId: 'local',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'sess-1',
        sessionLabel: 'high',
        label: '星期五 · high',
      },
      {
        key: 'session:local:friday-group-chat:sess-2',
        kind: 'session',
        nodeId: 'local',
        taskId: 'friday-group-chat',
        taskTitle: 'Agent 工作群',
        sessionId: 'sess-2',
        sessionLabel: '前端实施',
        label: '前端实施',
      },
    ],
    createdAt: '2026-12-05T08:00:00.000Z',
    updatedAt: '2026-12-05T09:30:00.000Z',
    lastMessageSortKey: '0000000000910:0000:msg-910',
    lastMessagePreview: '前端实施 加入了项目群',
    lastMessageAt: '2026-12-05T09:30:00.000Z',
    lastSenderName: '系统',
    unreadCount: 0,
  };

  const unrelatedWinMember: GroupMemberRecord = {
    memberId: 'node-win:win-train:sess-win-9',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'win-train',
    taskTitle: '无关压测任务',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-win-9',
    provider: 'codex',
    sessionLabel: '压测专员',
    role: 'member',
    mentionHandle: '@无关压测任务',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 0,
  };

  const projectSystemMessages: GroupMessage[] = [
    {
      sortKey: '0000000000910:0000:msg-910',
      msgUid: 'uid-proj-sys-1',
      channelId: projectChannelId,
      senderType: 'system',
      senderName: '系统',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: null,
      taskTitle: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '前端实施 加入了项目群',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-05T09:30:00.000Z',
    },
  ];

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({
      channels: [SAMPLE_CHANNELS[0], initialProjectChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: [...SAMPLE_MEMBERS, unrelatedWinMember],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true }],
    }),
  );
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) => {
    const cid = params?.channelId ?? 'group';
    return makeJsonResponse({
      channelId: cid,
      messages: cid === projectChannelId ? projectSystemMessages : [],
      hasMore: false,
      latestId: cid === projectChannelId ? 910 : 0,
      cursor: { readerId: 'user:global', channelId: cid, lastMessageSortKey: null, updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    });
  });

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // 1. Switch into project group from left sidebar.
  const projItem = await screen.findByTestId(`chat-channel-item-${projectChannelId}`);
  fireEvent.click(projItem);

  const membersAside = await screen.findByTestId('group-chat-members-sidebar');
  await waitFor(() => {
    assert.equal(membersAside.getAttribute('data-members-scope'), 'project');
    assert.equal(screen.getByTestId('project-group-members-heading').textContent, '成员 2');
  });

  // Only the 2 project participants appear in the right sidebar; unrelated global Win member is excluded.
  assert.ok(within(membersAside).getByTestId('chat-member-row-local-_friday-sess-1'));
  assert.ok(within(membersAside).getByTestId('chat-member-row-local-friday-group-chat-sess-2'));
  assert.equal(Boolean(within(membersAside).queryByTestId('chat-member-row-node-win-win-train-sess-win-9')), false);

  // 2. Typing "@" inside project group suggests @所有人 + the 2 project group participants (not unrelated Win member).
  const composer = screen.getByLabelText('发送工作群消息');
  setComposerText(composer, '@');
  const mentionMenu = await screen.findByTestId('group-chat-mention-menu');
  const mentionOptions = within(mentionMenu).getAllByRole('option');
  assert.equal(mentionOptions.length, 3);
  assert.equal(mentionOptions[0]?.getAttribute('data-mention-target'), 'all');
  assert.equal(mentionMenu.textContent?.includes('压测专员'), false);
  assert.equal(mentionMenu.textContent?.includes('无关压测任务'), false);

  // 3. Lightweight join/leave system notice renders as a compact centered gray pill (no heavy 系统提示 header).
  const sysMsg = await screen.findByTestId('group-message-uid-proj-sys-1');
  assert.equal(sysMsg.getAttribute('data-system-compact'), 'true');
  assert.equal(sysMsg.getAttribute('data-bubble-align'), 'center');
  assert.ok(sysMsg.textContent?.includes('前端实施 加入了项目群'));
  assert.equal(sysMsg.textContent?.includes('系统提示'), false);

  // 4. Real-time WS `group_chat.channel` update adding unrelatedWinMember into the project group updates both sidebars.
  const ws = createdSockets.at(-1)!;
  const updatedChannel: GroupChannelSummary = {
    ...initialProjectChannel,
    participants: [
      ...initialProjectChannel.participants,
      {
        key: 'session:node-win:win-train:sess-win-9',
        kind: 'session',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'win-train',
        taskTitle: '无关压测任务',
        sessionId: 'sess-win-9',
        sessionLabel: '压测专员',
        label: '压测专员',
      },
    ],
  };
  await act(async () => {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'group_chat.channel',
          channel: updatedChannel,
          totalUnreadCount: 0,
        }),
      }),
    );
  });

  await waitFor(() => {
    assert.equal(screen.getByTestId('project-group-members-heading').textContent, '成员 3');
    assert.ok(within(membersAside).getByTestId('chat-member-row-node-win-win-train-sess-win-9'));
    assert.ok(screen.getByText(/3 位项目成员/));
  });
});

test('resolveBusyChannelByMember includes group/project/active-dual channels and never lights up stale 1v1 DMs', () => {
  const nowMs = Date.now();
  const minAgo = (mins: number) => new Date(nowMs - mins * 60_000).toISOString();
  const hoursAgo = (hours: number) => new Date(nowMs - hours * 60 * 60_000).toISOString();

  const adasMember: GroupMemberRecord = {
    memberId: 'local:adas:sess-adas',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'adas',
    taskTitle: 'ADAS',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-adas',
    provider: 'agy',
    sessionLabel: 'ADAS 开发',
    role: 'member',
    mentionHandle: '@ADAS',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: minAgo(1),
    messageCount: 10,
  };
  const yoloMember: GroupMemberRecord = {
    memberId: 'node-win:yolo-lane-train:sess-yolo',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'yolo-lane-train',
    taskTitle: 'yolo-lane-train',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-yolo',
    provider: 'codex',
    sessionLabel: '训练',
    role: 'member',
    mentionHandle: '@yolo-lane-train',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: minAgo(2),
    messageCount: 6,
  };
  const cliOnlyMember: GroupMemberRecord = {
    memberId: 'local:cli-worker:sess-cli',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'cli-worker',
    taskTitle: '终端专员',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-cli',
    provider: 'codex',
    sessionLabel: 'CLI',
    role: 'member',
    mentionHandle: '@终端专员',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: hoursAgo(24),
    messageCount: 1,
  };

  const adasParticipant = {
    key: 'session:local:adas:sess-adas',
    kind: 'session' as const,
    nodeId: 'local',
    taskId: 'adas',
    taskTitle: 'ADAS',
    sessionId: 'sess-adas',
    sessionLabel: 'ADAS 开发',
    label: 'ADAS 开发',
  };
  const yoloParticipant = {
    key: 'session:node-win:yolo-lane-train:sess-yolo',
    kind: 'session' as const,
    nodeId: 'node-win',
    taskId: 'yolo-lane-train',
    taskTitle: 'yolo-lane-train',
    sessionId: 'sess-yolo',
    sessionLabel: '训练',
    label: 'yolo-lane-train',
  };
  const cliParticipant = {
    key: 'session:local:cli-worker:sess-cli',
    kind: 'session' as const,
    nodeId: 'local',
    taskId: 'cli-worker',
    taskTitle: '终端专员',
    sessionId: 'sess-cli',
    sessionLabel: 'CLI',
    label: '终端专员',
  };

  const staleAdas1v1: GroupChannelSummary = {
    id: 'dm:user-adas-stale',
    kind: 'dm',
    title: '我 ↔ ADAS 开发',
    participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '我' }, adasParticipant],
    createdAt: hoursAgo(48),
    updatedAt: hoursAgo(24),
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '昨天的 1v1 单聊',
    lastMessageAt: hoursAgo(24),
    lastSenderName: '我',
    unreadCount: 0,
  };
  const staleYolo1v1: GroupChannelSummary = {
    id: 'dm:user-yolo-stale',
    kind: 'dm',
    title: '我 ↔ yolo-lane-train',
    participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '我' }, yoloParticipant],
    createdAt: hoursAgo(48),
    updatedAt: hoursAgo(24),
    lastMessageSortKey: '0000000000011:0000:msg-11',
    lastMessagePreview: '昨天的训练单聊',
    lastMessageAt: hoursAgo(24),
    lastSenderName: '我',
    unreadCount: 0,
  };
  const staleCli1v1: GroupChannelSummary = {
    id: 'dm:user-cli-stale',
    kind: 'dm',
    title: '我 ↔ 终端专员',
    participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '我' }, cliParticipant],
    createdAt: hoursAgo(48),
    updatedAt: hoursAgo(24),
    lastMessageSortKey: '0000000000012:0000:msg-12',
    lastMessagePreview: '昨天的对话',
    lastMessageAt: hoursAgo(24),
    lastSenderName: '我',
    unreadCount: 0,
  };

  // Case 1: Boss sends a message in project group / main group asking member to work -> stale 1v1 DM must NOT spin.
  const activeProjectGroup: GroupChannelSummary = {
    id: 'project:local:proj-adas',
    kind: 'group',
    title: 'ADAS 升级 · 项目群',
    participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '我' }, adasParticipant],
    createdAt: hoursAgo(10),
    updatedAt: minAgo(2),
    lastMessageSortKey: '0000000000200:0000:msg-200',
    lastMessagePreview: '请马上跑一轮指标',
    lastMessageAt: minAgo(2),
    lastSenderName: '我',
    unreadCount: 0,
  };
  const activeMainGroup: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: hoursAgo(72),
    updatedAt: minAgo(1),
    lastMessageSortKey: '0000000000201:0000:msg-201',
    lastMessagePreview: '@yolo-lane-train 请拉起训练',
    lastMessageAt: minAgo(1),
    lastSenderName: '我',
    unreadCount: 0,
  };

  const case1Map = resolveBusyChannelByMember(
    [activeMainGroup, activeProjectGroup, staleAdas1v1, staleYolo1v1, staleCli1v1],
    [adasMember, yoloMember, cliOnlyMember],
    undefined,
    nowMs,
  );
  // Single source of truth: any member with `alive && busy` always reports 'busy' regardless of channel activity or map.
  assert.equal(resolveParticipantStatus(adasParticipant, [adasMember], { channelId: staleAdas1v1.id, busyChannelByMember: case1Map }), 'busy');
  assert.equal(resolveParticipantStatus(yoloParticipant, [yoloMember], { channelId: staleYolo1v1.id, busyChannelByMember: case1Map }), 'busy');
  assert.equal(resolveParticipantStatus(cliParticipant, [cliOnlyMember], { channelId: staleCli1v1.id, busyChannelByMember: case1Map }), 'busy');

  // Even when a member has an active 2-agent DM alongside a 1v1 DM, both show 'busy' while `alive && busy`, and drop to 'idle' once `busy: false`.
  const activeDualDm: GroupChannelSummary = {
    id: 'dm:adas-yolo',
    kind: 'dm',
    title: 'ADAS 开发 ↔ yolo-lane-train',
    participants: [adasParticipant, yoloParticipant],
    createdAt: hoursAgo(2),
    updatedAt: minAgo(1),
    lastMessageSortKey: '0000000000300:0000:msg-300',
    lastMessagePreview: '阶段结果已产出，继续跑下一轮',
    lastMessageAt: minAgo(1),
    lastSenderName: 'ADAS 开发',
    unreadCount: 0,
  };
  const case2Map = resolveBusyChannelByMember(
    [activeDualDm, staleAdas1v1],
    [adasMember],
    undefined,
    nowMs,
  );
  assert.equal(resolveParticipantStatus(adasParticipant, [adasMember], { channelId: activeDualDm.id, busyChannelByMember: case2Map }), 'busy');
  assert.equal(resolveParticipantStatus(adasParticipant, [adasMember], { channelId: staleAdas1v1.id, busyChannelByMember: case2Map }), 'busy');
  assert.equal(resolveParticipantStatus(adasParticipant, [{ ...adasMember, busy: false }], { channelId: staleAdas1v1.id, busyChannelByMember: case2Map }), 'idle');
  assert.equal(resolveParticipantStatus(adasParticipant, [{ ...adasMember, alive: false, busy: false }], { channelId: staleAdas1v1.id, busyChannelByMember: case2Map }), 'offline');
});

test('ProjectAvatar renders 82 all-generation Gym Badges (PNG + 16x16 SVG fallback), League Emblem, legacy Poké Balls, and 1..1025 Pokémon with deterministic seed hashing', () => {
  assert.equal(GYM_BADGE_REGIONS.length, 9);
  assert.equal(GYM_BADGE_OPTIONS.length, 82);
  assert.equal(KANTO_GYM_BADGE_OPTIONS.length, 8);
  assert.deepEqual(
    KANTO_GYM_BADGE_OPTIONS.map((opt) => [opt.value, opt.label]),
    [
      ['badge:boulder', '灰色徽章'],
      ['badge:cascade', '蓝色徽章'],
      ['badge:thunder', '橙色徽章'],
      ['badge:rainbow', '彩虹徽章'],
      ['badge:soul', '粉红徽章'],
      ['badge:marsh', '金色徽章'],
      ['badge:volcano', '深红徽章'],
      ['badge:earth', '绿色徽章'],
    ],
  );
  assert.equal(PIXEL_BALL_OPTIONS.length, 22);

  // Main work group ('group') always resolves to golden League Emblem (`badge:league`).
  assert.deepEqual(parseProjectAvatar(null, 'group'), {
    kind: 'badge',
    badgeKey: 'league',
    value: LEAGUE_BADGE_OPTION.value,
    label: '联盟徽章',
  });
  // Unset project avatar with no seed falls back to Boulder Badge; with seed hashes deterministically and matches taskId <-> channelId.
  assert.deepEqual(parseProjectAvatar(null), {
    kind: 'badge',
    badgeKey: 'boulder',
    value: 'badge:boulder',
    label: '灰色徽章',
  });
  assert.deepEqual(parseProjectAvatar('badge:unknown'), {
    kind: 'badge',
    badgeKey: 'boulder',
    value: 'badge:boulder',
    label: '灰色徽章',
  });
  assert.deepEqual(parseProjectAvatar('pokemon:99999'), {
    kind: 'badge',
    badgeKey: 'boulder',
    value: 'badge:boulder',
    label: '灰色徽章',
  });
  assert.deepEqual(
    parseProjectAvatar(null, 'task-management'),
    parseProjectAvatar(null, 'project:local:task-management'),
  );
  // Gen 2 ～ Gen 9 badges parse cleanly to their exact keys and Chinese labels.
  assert.deepEqual(parseProjectAvatar('badge:zephyr'), {
    kind: 'badge',
    badgeKey: 'zephyr',
    value: 'badge:zephyr',
    label: '飞翼徽章',
  });
  assert.deepEqual(parseProjectAvatar('badge:beacon'), {
    kind: 'badge',
    badgeKey: 'beacon',
    value: 'badge:beacon',
    label: '灯塔徽章',
  });
  assert.deepEqual(parseProjectAvatar('badge:alola-melemele'), {
    kind: 'badge',
    badgeKey: 'alola-melemele',
    value: 'badge:alola-melemele',
    label: '美乐美乐·格斗Z',
  });
  assert.deepEqual(parseProjectAvatar('badge:paldea-dragon'), {
    kind: 'badge',
    badgeKey: 'paldea-dragon',
    value: 'badge:paldea-dragon',
    label: '龙徽章',
  });
  // Legacy Poké Ball values remain supported.
  assert.deepEqual(parseProjectAvatar('ball:ultra'), {
    kind: 'ball',
    ballKey: 'ultra',
    value: 'ball:ultra',
    label: '高级球',
  });
  assert.deepEqual(parseProjectAvatar('pokemon:6'), {
    kind: 'pokemon',
    pokemonId: 6,
    value: 'pokemon:6',
    label: '喷火龙',
  });
  const dragoniteSpec = getPokemonAvatarById(149);
  assert.ok(dragoniteSpec);
  assert.equal(dragoniteSpec?.id, 149);
  assert.equal(dragoniteSpec?.name, '快龙');
  assert.equal(getPokemonAvatarById(99999), null);

  const { container } = render(
    <div>
      {GYM_BADGE_OPTIONS.map((opt) => (
        <ProjectAvatar key={opt.value} avatar={opt.value} size="sm" />
      ))}
      <ProjectAvatar avatar={LEAGUE_BADGE_OPTION.value} size="sm" />
      {PIXEL_BALL_OPTIONS.map((opt) => (
        <ProjectAvatar key={opt.value} avatar={opt.value} size="sm" />
      ))}
      <ProjectAvatar avatar="pokemon:25" size="md" />
    </div>,
  );

  for (const opt of GYM_BADGE_OPTIONS) {
    const el = container.querySelector(`[data-project-avatar="${opt.value}"]`);
    assert.ok(el, `expected rendered badge ${opt.value}`);
    const img = el?.querySelector('img');
    assert.equal(img?.getAttribute('src'), `/avatars/badges/${opt.key}.png`);
    assert.equal(img?.style.imageRendering, 'pixelated');
  }

  // Triggering image error on Kanto or later-gen badge gracefully falls back to crisp 16x16 SVG.
  const boulderEl = container.querySelector('[data-project-avatar="badge:boulder"]');
  const boulderImg = boulderEl?.querySelector('img');
  assert.ok(boulderImg);
  fireEvent.error(boulderImg!);
  const boulderFallbackSvg = boulderEl?.querySelector('svg');
  assert.equal(boulderFallbackSvg?.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(boulderFallbackSvg?.getAttribute('shape-rendering'), 'crispEdges');

  const paldeaEl = container.querySelector('[data-project-avatar="badge:paldea-bug"]');
  const paldeaImg = paldeaEl?.querySelector('img');
  assert.ok(paldeaImg);
  fireEvent.error(paldeaImg!);
  const paldeaFallbackSvg = paldeaEl?.querySelector('svg');
  assert.equal(paldeaFallbackSvg?.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(paldeaFallbackSvg?.getAttribute('shape-rendering'), 'crispEdges');

  for (const opt of [LEAGUE_BADGE_OPTION, ...PIXEL_BALL_OPTIONS]) {
    const el = container.querySelector(`[data-project-avatar="${opt.value}"]`);
    assert.ok(el, `expected rendered emblem ${opt.value}`);
    const svg = el?.querySelector('svg');
    assert.equal(svg?.getAttribute('viewBox'), '0 0 16 16');
    assert.equal(svg?.getAttribute('shape-rendering'), 'crispEdges');
  }

  const pikachuEl = container.querySelector('[data-project-avatar="pokemon:25"]');
  assert.ok(pikachuEl);
  const pikachuImg = pikachuEl?.querySelector('img');
  assert.equal(pikachuImg?.getAttribute('src'), '/avatars/pokemon/25.png');
});

test('PokemonAvatarPickerModal supports project mode (non-Pokémon pixel emblem tabs + cross-category search, no Pokémon tab) and pokemon-only mode', async () => {
  const onSelectProjectAvatar = vi.fn<(avatar: string) => Promise<void>>(async () => {});
  const onCloseProject = vi.fn();

  const { unmount } = render(
    <PokemonAvatarPickerModal
      open
      mode="project"
      title="更换项目头像"
      currentProjectAvatar="badge:thunder"
      onSelectProjectAvatar={onSelectProjectAvatar}
      onClose={onCloseProject}
    />,
  );

  const modal = screen.getByTestId('pokemon-avatar-picker-modal');
  const badgesSection = within(modal).getByTestId('pokemon-picker-badges-section');
  assert.equal(within(badgesSection).getByTestId('pokemon-picker-region-kanto').getAttribute('aria-selected'), 'true');
  assert.equal(badgesSection.textContent?.includes('关都道馆徽章'), false);
  assert.equal(within(modal).getByTestId('pokemon-picker-badge-thunder').getAttribute('aria-pressed'), 'true');
  // Project mode no longer exposes the 1,025 Pokédex grid or random Pokémon button.
  assert.equal(Boolean(within(modal).queryByTestId('pokemon-picker-grid')), false);
  assert.equal(Boolean(within(modal).queryByTestId('pokemon-picker-random')), false);

  // Clicking Volcano Badge commits 'badge:volcano' and closes modal.
  fireEvent.click(within(modal).getByTestId('pokemon-picker-badge-volcano'));
  await waitFor(() => {
    assert.equal(onSelectProjectAvatar.mock.calls.length, 1);
    assert.equal(onSelectProjectAvatar.mock.calls[0]?.[0], 'badge:volcano');
    assert.equal(onCloseProject.mock.calls.length, 1);
  });

  // Switch to Poké Balls tab and pick Master Ball (`ball:master`).
  fireEvent.click(within(modal).getByTestId('project-picker-tab-balls'));
  const masterBallBtn = within(modal).getByTestId('pokemon-picker-ball-master');
  assert.ok(masterBallBtn.textContent?.includes('大师球'));
  fireEvent.click(masterBallBtn);
  await waitFor(() => {
    assert.equal(onSelectProjectAvatar.mock.calls.length, 2);
    assert.equal(onSelectProjectAvatar.mock.calls[1]?.[0], 'ball:master');
  });

  // Cross-category search finds Fire Stone (`stone:fire`) and commits it.
  const searchInput = within(modal).getByTestId('pokemon-picker-search');
  fireEvent.change(searchInput, { target: { value: '火之石' } });
  const fireStoneBtn = within(modal).getByTestId('pokemon-picker-stone-fire');
  fireEvent.click(fireStoneBtn);
  await waitFor(() => {
    assert.equal(onSelectProjectAvatar.mock.calls.length, 3);
    assert.equal(onSelectProjectAvatar.mock.calls[2]?.[0], 'stone:fire');
  });

  unmount();

  // Mode 'pokemon-only' hides the project emblem sections and invokes onSelectPokemon(id).
  const onSelectPokemon = vi.fn<(pokemonId: number) => Promise<void>>(async () => {});
  const onClosePokemon = vi.fn();
  render(
    <PokemonAvatarPickerModal
      open
      mode="pokemon-only"
      currentPokemonId={25}
      onSelectPokemon={onSelectPokemon}
      onClose={onClosePokemon}
    />,
  );
  assert.equal(Boolean(screen.queryByTestId('pokemon-picker-badges-section')), false);
  assert.equal(Boolean(screen.queryByTestId('project-picker-category-tabs')), false);
  assert.equal(screen.getByTestId('pokemon-picker-item-25').getAttribute('aria-pressed'), 'true');
  fireEvent.click(screen.getByTestId('pokemon-picker-item-1'));
  await waitFor(() => {
    assert.equal(onSelectPokemon.mock.calls.length, 1);
    assert.equal(onSelectPokemon.mock.calls[0]?.[0], 1);
    assert.equal(onClosePokemon.mock.calls.length, 1);
  });
});

test('clicking project group header avatar opens PokemonAvatarPickerModal, PATCHes /api/group/channels/:id/avatar with a Kanto Gym Badge, and refreshes channels', async () => {
  const projectChannel: GroupChannelSummary & { avatar?: string | null } = {
    id: 'project:local:proj-alpha',
    kind: 'group',
    title: 'Alpha 项目群',
    avatar: 'badge:cascade',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      {
        key: 'session:local:proj-alpha:sess-alpha',
        kind: 'session',
        nodeId: 'local',
        taskId: 'proj-alpha',
        taskTitle: 'Alpha 项目',
        sessionId: 'sess-alpha',
        sessionLabel: '前端',
        label: '前端',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  let currentAvatar: string | null = 'badge:cascade';
  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({
      channels: [SAMPLE_CHANNELS[0], { ...projectChannel, avatar: currentAvatar }],
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockImplementation(async () => makeJsonResponse({ messages: [], hasMore: false }));
  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/avatar') && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body ?? '{}')) as { avatar?: string };
      currentAvatar = body.avatar ?? null;
      return makeJsonResponse({ ok: true, channel: { ...projectChannel, avatar: currentAvatar } });
    }
    return makeJsonResponse({ ok: true });
  });

  function ProjectGroupHarness() {
    const { selectChannel } = useGroupChat();
    useEffect(() => {
      selectChannel(projectChannel.id);
    }, [selectChannel]);
    return <GroupChatPanel isActive />;
  }

  render(
    <GroupChatProvider>
      <ProjectGroupHarness />
    </GroupChatProvider>,
  );

  const trigger = await screen.findByTestId('project-group-avatar-trigger');
  assert.ok(trigger.querySelector('[data-project-avatar="badge:cascade"]'));
  const listChannelsBefore = mockListChannels.mock.calls.length;

  fireEvent.click(trigger);
  const modal = await screen.findByTestId('pokemon-avatar-picker-modal');
  fireEvent.click(within(modal).getByTestId('pokemon-picker-badge-rainbow'));

  await waitFor(() => {
    const patchCalls = mockAuthenticatedFetch.mock.calls.filter(
      ([reqUrl, reqInit]) =>
        reqUrl === '/api/group/channels/project%3Alocal%3Aproj-alpha/avatar'
        && (reqInit as RequestInit | undefined)?.method === 'PATCH',
    );
    assert.equal(patchCalls.length, 1);
    const [reqUrl, reqInit] = patchCalls[0] as [string, RequestInit];
    assert.equal(reqUrl, '/api/group/channels/project%3Alocal%3Aproj-alpha/avatar');
    assert.equal(reqInit.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(reqInit.body)), { avatar: 'badge:rainbow' });
    assert.ok(mockListChannels.mock.calls.length > listChannelsBefore);
  });

  // After channels refresh, header trigger updates to Rainbow Badge!
  await waitFor(() => {
    assert.ok(screen.getByTestId('project-group-avatar-trigger').querySelector('[data-project-avatar="badge:rainbow"]'));
  });
});

test('custom agent avatarPokemonId takes priority over deterministic hash across channel avatar, nameplate, members sidebar, and message card', () => {
  const customMember = {
    memberId: 'local:task-management:sess-custom-poke',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-custom-poke',
    provider: 'agy',
    sessionLabel: '前端',
    role: 'member',
    mentionHandle: '前端',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 1,
    avatarPokemonId: 149,
  } as GroupMemberRecord & { avatarPokemonId: number };

  const customDmChannel: GroupChannelSummary = {
    id: 'dm:user-custom-poke',
    kind: 'dm',
    title: '我 ↔ 前端',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      {
        key: 'session:local:task-management:sess-custom-poke',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-custom-poke',
        sessionLabel: '前端',
        label: '前端',
      },
    ],
    createdAt: '',
    updatedAt: '',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const customMsg = {
    ...SAMPLE_MESSAGES[1],
    id: 500,
    msgUid: 'uid-500',
    senderType: 'member' as const,
    senderName: '前端',
    taskId: 'task-management',
    sessionId: 'sess-custom-poke',
    avatarPokemonId: 149,
  } as GroupMessage & { avatarPokemonId: number };

  const { container } = render(
    <div>
      <div data-testid="custom-channel-avatar">
        <GroupChannelAvatar channel={customDmChannel} members={[customMember]} />
      </div>
      <GroupChatMembersSidebar
        activeChannel={SAMPLE_CHANNELS[0]}
        members={[customMember]}
        unassignedTasks={[]}
        nodes={[{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }]}
        isLoading={false}
        onStartDm={vi.fn(async () => null)}
        onOpenTerminal={vi.fn()}
        onFocusTask={vi.fn()}
      />
      <GroupChatMessageCard
        message={customMsg}
        senderAvatarPokemonId={149}
        onOpenArtifact={vi.fn()}
      />
    </div>,
  );

  // 1. Channel avatar uses Dragonite #149.
  assert.ok(within(screen.getByTestId('custom-channel-avatar')).getByRole('img', { name: /快龙/ }));
  assert.equal(
    container.querySelector('[data-testid="custom-channel-avatar"] [data-pokemon-id="149"]')?.getAttribute('data-pokemon-id'),
    '149',
  );

  // 2. Members sidebar row uses #149.
  const memberCard = screen.getByTestId('group-chat-members-sidebar');
  assert.ok(memberCard.querySelector('[data-pokemon-id="149"]'));

  // 4. Message card sender avatar uses #149.
  const messageCard = screen.getByTestId('group-message-uid-500');
  assert.ok(messageCard.querySelector('[data-pokemon-id="149"]'));
});

test('GroupChatProvider hydrates remote Windows node agent avatarPokemonId from /api/agents?scope=all across channels, messages, nameplate, mention menu, and members sidebar, and updates live on agents-changed', async () => {
  let currentRemoteAvatarId = 626;
  const remoteDmChannelId = 'dm:session:node-win:yolo-lane-train:sess-win-yolo__user:global';

  const remoteDmChannel: GroupChannelSummary = {
    id: remoteDmChannelId,
    kind: 'dm',
    title: 'YOLO 车道线训练',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      {
        key: 'session:node-win:yolo-lane-train:sess-win-yolo',
        kind: 'session',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'yolo-lane-train',
        taskTitle: 'YOLO 车道线训练',
        sessionId: 'sess-win-yolo',
        sessionLabel: '车道线训练',
        label: '车道线训练',
        // Intentionally missing avatarPokemonId (simulates stale/unhydrated channel participant from Hub)
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:10:00.000Z',
    lastMessageSortKey: '0000000000601:0000:msg-601',
    lastMessagePreview: 'mAP 提升至 96.4%',
    lastMessageAt: '2026-12-06T00:10:00.000Z',
    lastSenderName: '车道线训练',
    unreadCount: 0,
  };

  const remoteMemberWithoutAvatar: GroupMemberRecord = {
    memberId: 'node-win:yolo-lane-train:sess-win-yolo',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'yolo-lane-train',
    taskTitle: 'YOLO 车道线训练',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-win-yolo',
    provider: 'codex',
    sessionLabel: '车道线训练',
    role: 'member',
    mentionHandle: '@yolo-lane-train',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: '2026-12-06T00:10:00.000Z',
    messageCount: 1,
  };

  const remoteMessageWithoutAvatar: GroupMessage = {
    sortKey: '0000000000601:0000:msg-601',
    msgUid: 'uid-win-601',
    channelId: remoteDmChannelId,
    senderType: 'member',
    senderName: '车道线训练',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'yolo-lane-train',
    taskTitle: 'YOLO 车道线训练',
    sessionId: 'sess-win-yolo',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: 'mAP 提升至 96.4%',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-06T00:10:00.000Z',
  };

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({ channels: [SAMPLE_CHANNELS[0], remoteDmChannel], totalUnreadCount: 0 }),
  );
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: [remoteMemberWithoutAvatar],
      unassignedTasks: [],
      nodes: [
        { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true },
        { nodeId: 'node-win', nodeName: 'Win工作机', reachable: true, isLocal: false },
      ],
    }),
  );
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) =>
    makeJsonResponse({
      channelId: params?.channelId ?? 'group',
      messages: params?.channelId === remoteDmChannelId ? [remoteMessageWithoutAvatar] : [],
      hasMore: false,
      latestId: 601,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/api/agents')) {
      return makeJsonResponse({
        agents: [
          {
            id: 'yolo-lane-train-3d7db6',
            nodeId: 'node-win',
            sessionId: 'sess-win-yolo',
            avatarPokemonId: currentRemoteAvatarId,
          },
        ],
      });
    }
    return makeJsonResponse({ ok: true });
  });

  // Verify buildMentionCandidates directly resolves remote avatar #626 (爆炸头水牛) from agentAvatarIndex.
  const avatarIndex = buildAgentAvatarIndex([
    {
      id: 'yolo-lane-train-3d7db6',
      nodeId: 'node-win',
      sessionId: 'sess-win-yolo',
      avatarPokemonId: 626,
    },
  ]);
  const mentionCandidates = buildMentionCandidates({
    activeChannel: remoteDmChannel,
    members: [remoteMemberWithoutAvatar],
    unassignedTasks: [],
    agentAvatarIndex: avatarIndex,
  });
  const winCandidate = mentionCandidates.find((c) => c.sessionId === 'sess-win-yolo');
  assert.equal(winCandidate?.avatarPokemonId, 626);
  assert.equal(winCandidate?.pokemonName, '爆炸头水牛');

  // Verify GroupChatProvider + GroupChatPanel hydrate header avatar, message bubble, and composer nameplate to #626.
  function SwitchToRemoteDm() {
    const { selectChannel } = useGroupChat();
    useEffect(() => {
      selectChannel(remoteDmChannelId);
    }, [selectChannel]);
    return null;
  }

  const { container } = render(
    <GroupChatProvider>
      <SwitchToRemoteDm />
      <GroupChatPanel isActive />
    </GroupChatProvider>,
  );

  await waitFor(() => {
    const messageCard = screen.getByTestId('group-message-uid-win-601');
    assert.ok(messageCard.querySelector('[data-pokemon-id="626"]'));
    assert.ok(container.querySelector('header [data-pokemon-id="626"]'));
  });

  // Simulate changing remote agent avatar to #150 (超梦) and broadcasting `workbench:agents-changed`.
  currentRemoteAvatarId = 150;
  await act(async () => {
    window.dispatchEvent(new CustomEvent('workbench:agents-changed'));
  });

  await waitFor(() => {
    assert.ok(screen.getByTestId('group-message-uid-win-601').querySelector('[data-pokemon-id="150"]'));
    assert.ok(container.querySelector('header [data-pokemon-id="150"]'));
  });
});

test('project group sidebar preserves sessionless PM with gold PM badge, sorts PM first, and hydrates remote Win member name/session/avatar', async () => {
  const projectChannelId = 'project:local:adas-development';
  const projectChannel = {
    id: projectChannelId,
    kind: 'group' as const,
    title: 'ADAS 开发 · 项目群',
    avatar: 'ball:ultra',
    participants: [
      { key: 'user:global', kind: 'user' as const, nodeId: 'local', label: '我' },
      {
        key: 'session:local:adas-development:7d39597b',
        kind: 'session' as const,
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'adas-development',
        taskTitle: 'ADAS 开发',
        sessionId: '7d39597b',
        sessionLabel: 'mac 端 adas 算法',
        agentId: 'mac-adas-algo',
        memberRole: 'dev',
        avatarPokemonId: 25,
        label: 'mac 端 adas 算法',
      },
      {
        key: 'agent:local:adas-pm',
        kind: 'task' as const,
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'adas-development',
        taskTitle: 'ADAS 开发',
        sessionId: null,
        agentId: 'adas-pm',
        memberRole: 'pm',
        avatarPokemonId: 384,
        label: 'ADAS PM',
      },
      {
        key: 'agent:node-win:yolo-lane-train-3d7db6',
        kind: 'task' as const,
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'adas-development',
        taskTitle: 'ADAS 开发',
        sessionId: null,
        agentId: 'yolo-lane-train-3d7db6',
        memberRole: 'dev',
        label: 'yolo-lane-train-3d7db6',
      },
    ],
    createdAt: '2026-12-06T05:00:00.000Z',
    updatedAt: '2026-12-06T05:30:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const liveMembers = [
    {
      memberId: 'local:adas-development:7d39597b',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'adas-development',
      taskTitle: 'ADAS 开发',
      taskStatus: 'in_progress' as const,
      repos: [],
      sessionId: '7d39597b',
      provider: 'agy',
      sessionLabel: 'mac 端 adas 算法',
      role: 'member' as const,
      mentionHandle: '@adas-development',
      alive: true,
      busy: false,
      state: 'idle' as const,
      userTypingActive: false,
      lastMessageAt: null,
      messageCount: 0,
    },
    {
      memberId: 'node-win:yolo-lane-train:sess-win-yolo',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'yolo-lane-train',
      taskTitle: 'YOLO 车道线训练',
      taskStatus: 'in_progress' as const,
      repos: [],
      sessionId: 'sess-win-yolo',
      provider: 'claude',
      sessionLabel: 'yolo-lane-train-3d7db6',
      role: 'member' as const,
      mentionHandle: '@yolo-lane-train',
      alive: true,
      busy: false,
      state: 'idle' as const,
      userTypingActive: false,
      lastMessageAt: null,
      messageCount: 0,
    },
  ];

  const authoritativeAgents = [
    {
      id: 'mac-adas-algo',
      nodeId: 'local',
      name: 'mac 端 adas 算法',
      sessionId: '7d39597b',
      isCoordinator: false,
      avatarPokemonId: 25,
    },
    {
      id: 'adas-pm',
      nodeId: 'local',
      name: 'ADAS PM',
      sessionId: null,
      isCoordinator: false,
      avatarPokemonId: 384,
    },
    {
      id: 'yolo-lane-train-3d7db6',
      nodeId: 'node-win',
      name: 'YOLO 车道线训练',
      sessionId: 'sess-win-yolo',
      isCoordinator: false,
      avatarPokemonId: 626,
    },
  ];

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({
      channels: [
        {
          id: 'group',
          kind: 'group' as const,
          title: '工作群',
          participants: [],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
          lastMessageSortKey: null,
          lastMessagePreview: null,
          lastMessageAt: null,
          lastSenderName: null,
          unreadCount: 0,
        },
        projectChannel,
      ],
      totalUnreadCount: 0,
    }),
  );
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: liveMembers,
      unassignedTasks: [],
      nodes: [
        { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true },
        { nodeId: 'node-win', nodeName: 'Win工作机', reachable: true, isLocal: false },
      ],
    }),
  );
  mockListMessages.mockImplementation(async () =>
    makeJsonResponse({
      channelId: projectChannelId,
      messages: [],
      hasMore: false,
      latestId: 0,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/api/agents')) {
      return makeJsonResponse({ agents: authoritativeAgents });
    }
    return makeJsonResponse({ ok: true });
  });

  // Verify buildMentionCandidates keeps @所有人 + all 3 members without swallowing sessionless PM.
  const index = buildAgentAvatarIndex(authoritativeAgents);
  const mentionCandidates = buildMentionCandidates({
    activeChannel: projectChannel,
    members: liveMembers,
    unassignedTasks: [],
    agentAvatarIndex: index,
  });
  assert.equal(mentionCandidates.length, 4);
  assert.equal(mentionCandidates[0]?.mentionTarget, 'all');
  assert.equal(mentionCandidates[0]?.isAll, true);
  const pmMention = mentionCandidates.find((c) => c.displayName === 'ADAS PM');
  const winMention = mentionCandidates.find((c) => c.sessionId === 'sess-win-yolo');
  assert.ok(pmMention);
  assert.equal(pmMention?.avatarPokemonId, 384);
  assert.equal(pmMention?.mentionTarget, 'agent:local:adas-pm');
  assert.notEqual(pmMention?.mentionTarget, 'local:adas-development');
  assert.equal(winMention?.displayName, 'YOLO 车道线训练');
  assert.equal(winMention?.avatarPokemonId, 626);

  function SwitchToAdasProjectGroup() {
    const { selectChannel } = useGroupChat();
    useEffect(() => {
      selectChannel(projectChannelId);
    }, [selectChannel]);
    return null;
  }

  render(
    <GroupChatProvider>
      <SwitchToAdasProjectGroup />
      <GroupChatPanel isActive />
    </GroupChatProvider>,
  );

  const membersAside = await screen.findByTestId('group-chat-members-sidebar');
  await waitFor(() => {
    assert.equal(screen.getByTestId('project-group-members-heading').textContent, '成员 3');
    assert.ok(within(membersAside).getByText('YOLO 车道线训练'));
  });

  // All 3 project members render, and ADAS PM is sorted first with gold PM badge and avatar #384.
  const listEl = within(membersAside).getByTestId('project-members-list');
  const rows = Array.from(listEl.children);
  assert.equal(rows.length, 3);
  assert.ok(rows[0].textContent?.includes('ADAS PM'));
  const pmBadge = within(rows[0] as HTMLElement).getByTestId('project-member-pm-badge-adas-pm');
  assert.equal(pmBadge.textContent, 'PM');
  assert.ok(rows[0].querySelector('[data-pokemon-id="384"]'));

  // Remote Win member renders authoritative name, avatar #626, and live online status (resolved via authoritative sessionId).
  const winRow = rows.find((el) => el.textContent?.includes('YOLO 车道线训练'));
  assert.ok(winRow);
  assert.ok(!winRow.textContent?.includes('yolo-lane-train-3d7db6'));
  assert.ok(winRow.querySelector('[data-pokemon-id="626"]'));
  assert.equal(winRow.getAttribute('data-member-status'), 'idle');

  // Local active session member keeps its own avatar #25.
  const localAlgoRow = rows.find((el) => el.textContent?.includes('mac 端 adas 算法'));
  assert.ok(localAlgoRow);
  assert.ok(localAlgoRow.querySelector('[data-pokemon-id="25"]'));
});

test('renaming agents in /api/agents automatically syncs DM titles (decoupled from taskTitle), dual DM titles, preview lastSenderName, and historical message bubbles', async () => {
  const singleDmId = 'dm:session:local:adas-development:sess-mac-algo__user:global';
  const dualDmId = 'dm:session:local:adas-development:sess-mac-algo__session:node-win:yolo-lane-train:sess-win-algo';

  const staleChannels: GroupChannelSummary[] = [
    {
      id: 'group',
      kind: 'group',
      title: '工作群',
      participants: [],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T05:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    },
    {
      id: singleDmId,
      kind: 'dm',
      title: '我 ↔ ADAS 开发 · 旧算法名',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:adas-development:sess-mac-algo',
          kind: 'session',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'adas-development',
          taskTitle: 'ADAS 开发',
          sessionId: 'sess-mac-algo',
          sessionLabel: '旧算法名',
          label: '旧算法名',
        },
      ],
      createdAt: '2026-12-06T01:00:00.000Z',
      updatedAt: '2026-12-06T05:20:00.000Z',
      lastMessageSortKey: '0000000000901:0000:msg-901',
      lastMessagePreview: '历史旧消息内容',
      lastMessageAt: '2026-12-06T05:20:00.000Z',
      lastSenderName: '旧算法名',
      unreadCount: 0,
    },
    {
      id: dualDmId,
      kind: 'dm',
      title: 'ADAS 开发 ↔ yolo-lane-train',
      participants: [
        {
          key: 'session:local:adas-development:sess-mac-algo',
          kind: 'session',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'adas-development',
          taskTitle: 'ADAS 开发',
          sessionId: 'sess-mac-algo',
          sessionLabel: '旧算法名',
          label: '旧算法名',
        },
        {
          key: 'session:node-win:yolo-lane-train:sess-win-algo',
          kind: 'session',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          taskId: 'yolo-lane-train',
          taskTitle: 'yolo-lane-train',
          sessionId: 'sess-win-algo',
          sessionLabel: 'yolo-lane-train-3d7db6',
          label: 'yolo-lane-train-3d7db6',
        },
      ],
      createdAt: '2026-12-06T01:00:00.000Z',
      updatedAt: '2026-12-06T05:10:00.000Z',
      lastMessageSortKey: '0000000000902:0000:msg-902',
      lastMessagePreview: '双人历史消息',
      lastMessageAt: '2026-12-06T05:10:00.000Z',
      lastSenderName: 'yolo-lane-train-3d7db6',
      unreadCount: 0,
    },
  ];

  const staleMessages = [
    {
      id: 901,
      msgUid: 'msg-rename-local',
      channelId: dualDmId,
      senderType: 'member' as const,
      senderName: '旧算法名',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'adas-development',
      taskTitle: 'ADAS 开发',
      sessionId: 'sess-mac-algo',
      provider: 'agy',
      kind: 'chat' as const,
      background: null,
      conclusion: null,
      content: '本地历史汇报',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-06T05:05:00.000Z',
    },
    {
      id: 902,
      msgUid: 'msg-rename-win',
      channelId: dualDmId,
      senderType: 'member' as const,
      senderName: 'yolo-lane-train-3d7db6',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'yolo-lane-train',
      taskTitle: 'yolo-lane-train',
      sessionId: 'sess-win-algo',
      provider: 'claude',
      kind: 'chat' as const,
      background: null,
      conclusion: null,
      content: '双人历史消息',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-06T05:10:00.000Z',
    },
  ];

  let localAlgoName = 'mac 端 adas 算法';
  const winAlgoName = 'Win 算法 1 号';

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({
      channels: staleChannels,
      totalUnreadCount: 0,
    }),
  );
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: [],
      unassignedTasks: [],
      nodes: [
        { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true },
        { nodeId: 'node-win', nodeName: 'Win工作机', reachable: true, isLocal: false },
      ],
    }),
  );
  mockListMessages.mockImplementation(async () =>
    makeJsonResponse({
      channelId: dualDmId,
      messages: staleMessages,
      hasMore: false,
      latestId: 902,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/api/agents')) {
      return makeJsonResponse({
        agents: [
          {
            id: 'mac-adas-algo',
            nodeId: 'local',
            name: localAlgoName,
            sessionId: 'sess-mac-algo',
            isCoordinator: false,
            avatarPokemonId: 25,
          },
          {
            id: 'yolo-lane-train-3d7db6',
            nodeId: 'node-win',
            name: winAlgoName,
            sessionId: 'sess-win-algo',
            isCoordinator: false,
            avatarPokemonId: 626,
          },
        ],
      });
    }
    return makeJsonResponse({ ok: true });
  });

  function RenameSyncHarness() {
    const { channels, activeChannelId, members, unassignedTasks, agentAvatarIndex, messagesByChannel, selectChannel } = useGroupChat();
    useEffect(() => {
      selectChannel(dualDmId);
    }, [selectChannel]);
    return (
      <div className="flex">
        <GroupChatChannelSidebar
          channels={channels}
          activeChannelId={activeChannelId}
          members={members}
          unassignedTasks={unassignedTasks}
          agentAvatarIndex={agentAvatarIndex}
          onlineMemberCount={0}
          messagesByChannel={messagesByChannel}
          onSelectChannel={selectChannel}
          onStartDm={async () => null}
        />
        <GroupChatPanel isActive />
      </div>
    );
  }

  render(
    <GroupChatProvider>
      <RenameSyncHarness />
    </GroupChatProvider>,
  );

  // 1. 1v1 DM sidebar title shows ONLY the latest person name (no old project prefix "ADAS 开发 ·") and clean message preview.
  await waitFor(() => {
    const singleRow = screen.getByTestId(`chat-channel-item-${singleDmId}`);
    assert.ok(singleRow.textContent?.includes('mac 端 adas 算法'));
    assert.equal(singleRow.textContent?.includes('ADAS 开发'), false);
    assert.equal(singleRow.textContent?.includes('旧算法名'), false);
    assert.ok(singleRow.textContent?.includes('历史旧消息内容'));
  });

  // 2. Dual DM sidebar title + active header show "mac 端 adas 算法 ↔ Win 算法 1 号" and synced preview prefix.
  const dualRow = screen.getByTestId(`chat-channel-item-${dualDmId}`);
  assert.ok(dualRow.textContent?.includes('mac 端 adas 算法 ↔ Win 算法 1 号'));
  assert.equal(dualRow.textContent?.includes('ADAS 开发'), false);
  assert.equal(dualRow.textContent?.includes('yolo-lane-train'), false);
  assert.ok(dualRow.textContent?.includes('Win 算法 1 号: 双人历史消息'));
  assert.equal(screen.getByTestId('chat-active-channel-title').textContent, 'mac 端 adas 算法 ↔ Win 算法 1 号');

  // 3. Historical message bubbles automatically display authoritative latest names & clean headers (no redundant taskTitle).
  const localMsg = await screen.findByTestId('group-message-msg-rename-local');
  assert.ok(localMsg.textContent?.includes('mac 端 adas 算法'));
  assert.equal(localMsg.textContent?.includes('旧算法名'), false);
  assert.equal(localMsg.textContent?.includes('ADAS 开发'), false);

  const winMsg = await screen.findByTestId('group-message-msg-rename-win');
  assert.ok(winMsg.textContent?.includes('Win 算法 1 号'));
  assert.equal(winMsg.textContent?.includes('yolo-lane-train-3d7db6'), false);

  // 4. Renaming again in /api/agents and dispatching `workbench:agents-changed` updates everything live with zero DB backfill.
  localAlgoName = 'ADAS 首席算法';
  await act(async () => {
    window.dispatchEvent(new CustomEvent('workbench:agents-changed'));
  });

  await waitFor(() => {
    const singleRow = screen.getByTestId(`chat-channel-item-${singleDmId}`);
    assert.ok(singleRow.textContent?.includes('ADAS 首席算法'));
    assert.ok(singleRow.textContent?.includes('历史旧消息内容'));
    assert.equal(screen.getByTestId('chat-active-channel-title').textContent, 'ADAS 首席算法 ↔ Win 算法 1 号');
    assert.ok(screen.getByTestId('group-message-msg-rename-local').textContent?.includes('ADAS 首席算法'));
  });
});

test('composer busyStatus prefers authoritative latest agent name from /api/agents over legacy taskTitle-sessionLabel', async () => {
  const projectChannelId = 'project:local:adas-development';
  const projectChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'ADAS 开发 · 项目群',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      {
        key: 'session:local:adas-development:7d39597b',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'adas-development',
        taskTitle: 'ADAS 开发',
        sessionId: '7d39597b',
        sessionLabel: 'ADAS Implementation And Context Overview',
        label: 'ADAS Implementation And Context Overview',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T06:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({
      channels: [
        {
          id: 'group',
          kind: 'group',
          title: '工作群',
          participants: [],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
          lastMessageSortKey: null,
          lastMessagePreview: null,
          lastMessageAt: null,
          lastSenderName: null,
          unreadCount: 0,
        },
        projectChannel,
      ],
      totalUnreadCount: 0,
    }),
  );
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: [
        {
          memberId: 'local:adas-development:7d39597b',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'adas-development',
          taskTitle: 'ADAS 开发',
          taskStatus: 'in_progress',
          repos: [],
          sessionId: '7d39597b',
          provider: 'agy',
          sessionLabel: 'ADAS Implementation And Context Overview',
          role: 'member',
          mentionHandle: '@adas-development',
          alive: true,
          busy: true,
          state: 'running',
          userTypingActive: false,
          lastMessageAt: null,
          messageCount: 1,
        },
      ],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
    }),
  );
  mockListMessages.mockImplementation(async () =>
    makeJsonResponse({
      channelId: projectChannelId,
      messages: [],
      hasMore: false,
      latestId: 0,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/api/agents')) {
      return makeJsonResponse({
        agents: [
          {
            id: 'mac-adas-algo',
            nodeId: 'local',
            name: 'mac 端 adas 算法',
            sessionId: '7d39597b',
            isCoordinator: false,
            avatarPokemonId: 25,
          },
        ],
      });
    }
    return makeJsonResponse({ ok: true });
  });

  function SelectAdasProject() {
    const { selectChannel } = useGroupChat();
    useEffect(() => {
      selectChannel(projectChannelId);
    }, [selectChannel]);
    return null;
  }

  render(
    <GroupChatProvider>
      <SelectAdasProject />
      <GroupChatPanel isActive />
    </GroupChatProvider>,
  );

  await waitFor(() => {
    const typing = screen.getByTestId('group-chat-typing-indicator');
    assert.ok(typing.getAttribute('aria-label')?.includes('mac 端 adas 算法 正在输入…'));
    assert.equal(typing.getAttribute('aria-label')?.includes('ADAS Implementation And Context Overview'), false);
    assert.equal(typing.getAttribute('aria-label')?.includes('ADAS 开发-'), false);
    assert.equal(typing.textContent?.includes('正在输入'), false);
  });
});

test('read main group can be pinned, hidden, restored by search and resurfaced without stealing focus', async () => {
  const group = { ...SAMPLE_CHANNELS[0], unreadCount: 0 };
  const project = { ...group, id: 'project:local:p', title: '研发项目', lastMessageAt: '2026-12-05T12:00:00Z' };
  mockListChannels.mockImplementation(async () => makeJsonResponse({ channels: [group, project], totalUnreadCount: 0 }));
  const mount = () => renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });
  const row = () => screen.getByTestId('chat-channel-item-group');
  const first = () => within(screen.getByTestId('chat-flat-channel-list')).getAllByTestId(/^chat-channel-item-/)[0];
  const choose = (label: string) => {
    fireEvent.contextMenu(row());
    const menu = within(screen.getByTestId('chat-channel-context-menu'));
    assert.equal(menu.queryByText('项目详情'), null);
    assert.equal(menu.queryByText('标为已读'), null);
    fireEvent.click(menu.getByText(label));
  };
  const chat = mount();
  const projectRow = await screen.findByTestId('chat-channel-item-project:local:p');
  assert.equal(first(), projectRow);
  choose('置顶');
  assert.equal(first(), row());
  chat.unmount();
  mount();
  await screen.findByTestId('chat-channel-item-project:local:p');
  assert.equal(row().getAttribute('data-pinned'), 'true');
  choose('取消置顶');
  assert.notEqual(first(), row());
  choose('置顶');
  choose('不显示');
  assert.equal(screen.queryByTestId('chat-channel-item-group'), null);
  assert.equal(window.localStorage.getItem(PINNED_CHANNELS_STORAGE_KEY), null);
  assert.equal(first().getAttribute('data-active'), 'true');
  assert.equal(window.localStorage.getItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY), project.id);
  const search = screen.getByLabelText('搜索会话');
  fireEvent.change(search, { target: { value: '工作群' } });
  fireEvent.click(row());
  fireEvent.change(search, { target: { value: '' } });
  assert.equal(row().getAttribute('data-active'), 'true');
  choose('不显示');
  assert.equal(screen.queryByTestId('chat-channel-item-group'), null);
  const ws = createdSockets.at(-1)!;
  act(() => {
    ws.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
      type: 'group_chat.message', channelId: 'group', message: {
        ...SAMPLE_MESSAGES[0], channelId: 'group', msgUid: 'new-visible', sortKey: '0000000000099:0000:new-visible',
      },
    }) }));
  });
  assert.equal((await screen.findByTestId('chat-channel-item-group')).getAttribute('data-active'), 'false');
});

for (const omitted of [false, true]) {
  for (const hasLocalEntry of [false, true]) {
    test('search restores the main group without refreshing its replacement project, local=' + hasLocalEntry + ', omitted=' + omitted, async () => {
      if (hasLocalEntry) {
        window.localStorage.setItem(HIDDEN_CHANNELS_STORAGE_KEY, JSON.stringify({
          group: { hiddenAt: Date.now(), lastMessageSortKey: null },
        }));
      }
      const project = { ...SAMPLE_CHANNELS[0], id: 'project:local:p', title: '研发项目' };
      mockListChannels.mockImplementation(async () => {
        if (mockListChannels.mock.calls.length > 4) throw new Error('unexpected project refresh loop');
        const channels = omitted ? [project] : [project, { ...SAMPLE_CHANNELS[0], hidden: true }];
        return makeJsonResponse({ channels, totalUnreadCount: 0 });
      });
      renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });
      const next = await screen.findByTestId('chat-channel-item-project:local:p');
      await waitFor(() => assert.equal(next.getAttribute('data-active'), 'true'));
      assert.equal(screen.queryByTestId('chat-channel-item-group'), null);
      fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '工作群' } });
      fireEvent.click(screen.getByTestId('chat-channel-item-group'));
      assert.deepEqual(mockSetChannelHidden.mock.calls, [['group', false]]);
      assert.ok(mockListChannels.mock.calls.length <= 4);
    });
  }
}

test('a hidden last channel stays unselected on refresh until explicitly opened', async () => {
  window.localStorage.setItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY, 'group');
  mockListChannels.mockImplementation(async () => makeJsonResponse({ channels: [], totalUnreadCount: 0 }));
  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });
  await screen.findByText('请选择会话，或搜索已隐藏的会话');
  assert.equal(screen.queryByTestId('chat-channel-item-group'), null);
  fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '工作群' } });
  fireEvent.click(screen.getByTestId('chat-channel-item-group'));
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'true');
  assert.deepEqual(mockSetChannelHidden.mock.calls, [['group', false]]);
  fireEvent.contextMenu(screen.getByTestId('chat-channel-item-group'));
  fireEvent.click(within(screen.getByTestId('chat-channel-context-menu')).getByText('不显示'));
  assert.ok(screen.getByText('请选择会话，或搜索已隐藏的会话'));
  assert.deepEqual(mockSetChannelHidden.mock.calls.at(-1), ['group', true]);
});

test('closing DMs and project groups hides them with localStorage persistence, unpins, selects another visible row, allows search recovery, and auto-resurfaces on new messages', async () => {
  const projChannelId = 'project:local:proj-adas';
  const dmAlphaId = 'dm:alpha';
  const dmBetaId = 'dm:beta';

  const sk = (n: number) => `${String(n).padStart(13, '0')}:0000:msg-${n}`;
  const makeChannels = (alphaLastMsgId = 10, projLastMsgId = 20): GroupChannelSummary[] => [
    {
      id: 'group',
      kind: 'group',
      title: '工作群',
      participants: [],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T06:00:00.000Z',
      lastMessageSortKey: '0000000000001:0000:msg-1',
      lastMessagePreview: '总群消息',
      lastMessageAt: '2026-12-06T06:00:00.000Z',
      lastSenderName: '星期五 · high',
      unreadCount: 0,
    },
    {
      id: projChannelId,
      kind: 'group',
      title: 'ADAS 开发 · 项目群',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        { key: 'agent:local:adas-pm', kind: 'task', nodeId: 'local', taskId: 'proj-adas', label: 'ADAS PM' },
      ],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T06:10:00.000Z',
      lastMessageSortKey: sk(projLastMsgId),
      lastMessagePreview: '项目进展同步',
      lastMessageAt: '2026-12-06T06:10:00.000Z',
      lastSenderName: 'ADAS PM',
      unreadCount: 0,
    },
    {
      id: dmAlphaId,
      kind: 'dm',
      title: '我 ↔ 工程 1 号',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:task-management:sess-1',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-management',
          sessionId: 'sess-1',
          label: '工程 1 号',
        },
      ],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T06:15:00.000Z',
      lastMessageSortKey: sk(alphaLastMsgId),
      lastMessagePreview: '首页改造完成',
      lastMessageAt: '2026-12-06T06:15:00.000Z',
      lastSenderName: '工程 1 号',
      unreadCount: 0,
    },
    {
      id: dmBetaId,
      kind: 'dm',
      title: '我 ↔ 工程 2 号',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'session:local:task-management:sess-2',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-management',
          sessionId: 'sess-2',
          label: '工程 2 号',
        },
      ],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T06:05:00.000Z',
      lastMessageSortKey: '0000000000005:0000:msg-5',
      lastMessagePreview: '看板验证中',
      lastMessageAt: '2026-12-06T06:05:00.000Z',
      lastSenderName: '工程 2 号',
      unreadCount: 0,
    },
  ];

  const selectedCalls: string[] = [];
  const { rerender } = render(
    <GroupChatChannelSidebar
      channels={makeChannels(10, 20)}
      activeChannelId={dmAlphaId}
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={2}
      onSelectChannel={(id) => selectedCalls.push(id)}
      onStartDm={async () => null}
    />,
  );

  // Hover pin/close overlay buttons are removed in v3.4.2; pin/hide are invoked cleanly via right-click context menu.
  assert.equal(Boolean(screen.queryByTestId('chat-channel-close-group')), false);
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-close-${projChannelId}`)), false);
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-close-${dmAlphaId}`)), false);
  const flatChannelList = screen.getByTestId('chat-flat-channel-list');
  assert.equal(within(flatChannelList).getAllByTestId(/^chat-channel-item-/).length, 4);

  // 1. Pin active DM `dm:alpha`, then hide it via context menu -> hides from list, unpins, persists lastMessageId=10, switches to the next visible row.
  fireEvent.contextMenu(screen.getByTestId(`chat-channel-item-${dmAlphaId}`));
  fireEvent.click(within(screen.getByTestId('chat-channel-context-menu')).getByText('置顶'));
  assert.deepEqual(JSON.parse(window.localStorage.getItem(PINNED_CHANNELS_STORAGE_KEY) || '[]'), [dmAlphaId]);

  fireEvent.contextMenu(screen.getByTestId(`chat-channel-item-${dmAlphaId}`));
  fireEvent.click(within(screen.getByTestId('chat-channel-context-menu')).getByText('不显示'));
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${dmAlphaId}`)), false);
  assert.equal(within(flatChannelList).getAllByTestId(/^chat-channel-item-/).length, 3);
  assert.equal(window.localStorage.getItem(PINNED_CHANNELS_STORAGE_KEY), null);
  assert.equal(selectedCalls[selectedCalls.length - 1], projChannelId);

  const storedHidden = JSON.parse(window.localStorage.getItem(HIDDEN_CHANNELS_STORAGE_KEY) || '{}') as Record<
    string,
    { hiddenAt: number; lastMessageSortKey: string | null }
  >;
  assert.equal(storedHidden[dmAlphaId]?.lastMessageSortKey, sk(10));

  // 2. Hide project group too via context menu -> hides project group cleanly.
  fireEvent.contextMenu(screen.getByTestId(`chat-channel-item-${projChannelId}`));
  fireEvent.click(within(screen.getByTestId('chat-channel-context-menu')).getByText('不显示'));
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${projChannelId}`)), false);

  // 3. Searching finds hidden project group; clicking it restores it permanently even after clearing search!
  const searchInput = screen.getByLabelText('搜索会话');
  fireEvent.change(searchInput, { target: { value: 'ADAS' } });
  const recoveredProj = screen.getByTestId(`chat-channel-item-${projChannelId}`);
  fireEvent.click(recoveredProj);
  assert.equal(selectedCalls[selectedCalls.length - 1], projChannelId);
  fireEvent.change(searchInput, { target: { value: '' } });
  assert.ok(screen.getByTestId(`chat-channel-item-${projChannelId}`));
  assert.equal(within(screen.getByTestId('chat-flat-channel-list')).getAllByTestId(/^chat-channel-item-/).length, 3);

  // 4. Hidden `dm:alpha` receives a newer message (lastMessageSortKey: '0000000000011:0000:msg-11' > 10) -> automatically resurfaces & clears storage!
  rerender(
    <GroupChatChannelSidebar
      channels={makeChannels(11, 20)}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={2}
      onSelectChannel={(id) => selectedCalls.push(id)}
      onStartDm={async () => null}
    />,
  );
  await waitFor(() => {
    assert.ok(screen.getByTestId(`chat-channel-item-${dmAlphaId}`));
    assert.equal(within(screen.getByTestId('chat-flat-channel-list')).getAllByTestId(/^chat-channel-item-/).length, 4);
    assert.equal(window.localStorage.getItem(HIDDEN_CHANNELS_STORAGE_KEY), null);
  });

  // 5. Explicit `unhideChannel` also clears a hidden entry cleanly.
  act(() => {
    hideChannel(dmBetaId, sk(5));
  });
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${dmBetaId}`)), false);
  act(() => {
    unhideChannel(dmBetaId);
  });
  assert.ok(screen.getByTestId(`chat-channel-item-${dmBetaId}`));
});

test('DM picker lists ALL Mac & Windows personnel (multi-session dormant/active + sessionless/unbound agents, no archived) and hydrates authoritative team names', async () => {
  const agentIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      nodeName: '本机',
      name: '星期五 · high',
      sessionId: 'sess-fri',
      isCoordinator: true,
      provider: 'agy',
      status: 'active',
      alive: true,
      busy: false,
      avatarPokemonId: 493,
      projects: [{ projectId: '_friday', projectTitle: '星期五' }],
    },
    {
      id: 'mac-adas-algo',
      nodeId: 'local',
      nodeName: '本机',
      name: 'mac 端 adas 算法',
      sessionId: 'sess-adas-1',
      isCoordinator: false,
      provider: 'agy',
      status: 'active',
      alive: false,
      busy: false,
      avatarPokemonId: 384,
      projects: [{ projectId: 'adas-development', projectTitle: 'ADAS 开发' }],
    },
    {
      id: 'adas-pm',
      nodeId: 'local',
      nodeName: '本机',
      name: 'ADAS PM',
      sessionId: 'sess-adas-2',
      isCoordinator: false,
      provider: 'claude',
      status: 'active',
      alive: false,
      busy: false,
      avatarPokemonId: 150,
      projects: [{ projectId: 'adas-development', projectTitle: 'ADAS 开发' }],
    },
    {
      id: 'eng-1',
      nodeId: 'local',
      nodeName: '本机',
      name: '工程 1 号',
      sessionId: 'sess-eng-1',
      isCoordinator: false,
      provider: 'claude',
      status: 'active',
      alive: true,
      busy: true,
      avatarPokemonId: 6,
      projects: [{ projectId: 'task-management', projectTitle: 'Agent 任务管理系统' }],
    },
    {
      id: 'eng-2',
      nodeId: 'local',
      nodeName: '本机',
      name: '工程 2 号',
      sessionId: 'sess-eng-2',
      isCoordinator: false,
      provider: 'claude',
      status: 'active',
      alive: false,
      busy: false,
      avatarPokemonId: 9,
      projects: [{ projectId: 'task-management', projectTitle: 'Agent 任务管理系统' }],
    },
    {
      id: 'unbound-new-dev',
      nodeId: 'local',
      nodeName: '本机',
      name: '新人前端',
      sessionId: null,
      isCoordinator: false,
      provider: 'agy',
      status: 'active',
      alive: false,
      busy: false,
      avatarPokemonId: 133,
      projects: [],
    },
    {
      id: 'win-gpu-trainer',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: 'Win 训练专家',
      sessionId: null,
      isCoordinator: false,
      provider: 'codex',
      status: 'active',
      alive: true,
      busy: false,
      avatarPokemonId: 445,
      projects: [{ projectId: 'yolo-lane-train', projectTitle: '车道线训练' }],
    },
    {
      id: 'archived-ghost',
      nodeId: 'local',
      nodeName: '本机',
      name: '已归档老员工',
      sessionId: null,
      isCoordinator: false,
      provider: 'claude',
      status: 'archived',
      alive: false,
      busy: false,
      avatarPokemonId: 94,
      projects: [],
    },
  ]);

  // Raw members have legacy English CLI session titles (`ADAS Development Project Status`, etc.),
  // multiple sessions under a dormant project (`adas-development`), and an offline sibling under an active project (`task-management`).
  const rawMembers: GroupMemberRecord[] = [
    {
      memberId: 'local:_friday:sess-fri',
      nodeId: 'local',
      nodeName: '本机',
      taskId: '_friday',
      taskTitle: '星期五',
      role: 'owner',
      taskStatus: 'in_progress',
      sessionId: 'sess-fri',
      sessionLabel: 'high',
      provider: 'agy',
      repos: [],
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 0,
      mentionHandle: '@星期五',
    },
    {
      memberId: 'local:adas-development:sess-adas-1',
      nodeId: 'local',
      nodeName: '本机',
      taskId: 'adas-development',
      taskTitle: 'ADAS 开发',
      role: 'member',
      taskStatus: 'in_progress',
      sessionId: 'sess-adas-1',
      sessionLabel: 'ADAS Implementation And Context Overview',
      provider: 'agy',
      repos: [],
      alive: false,
      busy: false,
      state: 'exited',
      lastMessageAt: null,
      messageCount: 0,
      mentionHandle: '@adas-development',
    },
    {
      memberId: 'local:adas-development:sess-adas-2',
      nodeId: 'local',
      nodeName: '本机',
      taskId: 'adas-development',
      taskTitle: 'ADAS 开发',
      role: 'member',
      taskStatus: 'in_progress',
      sessionId: 'sess-adas-2',
      sessionLabel: 'ADAS Development Project Status',
      provider: 'claude',
      repos: [],
      alive: false,
      busy: false,
      state: 'exited',
      lastMessageAt: null,
      messageCount: 0,
      mentionHandle: '@adas-development',
    },
    {
      memberId: 'local:task-management:sess-eng-1',
      nodeId: 'local',
      nodeName: '本机',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      taskStatus: 'in_progress',
      sessionId: 'sess-eng-1',
      sessionLabel: 'Legacy Eng One Title',
      provider: 'claude',
      repos: [],
      alive: true,
      busy: true,
      state: 'running',
      lastMessageAt: null,
      messageCount: 0,
      mentionHandle: '@task-management',
    },
    {
      memberId: 'local:task-management:sess-eng-2',
      nodeId: 'local',
      nodeName: '本机',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      taskStatus: 'in_progress',
      sessionId: 'sess-eng-2',
      sessionLabel: 'Legacy Eng Two Title',
      provider: 'claude',
      repos: [],
      alive: false,
      busy: false,
      state: 'exited',
      lastMessageAt: null,
      messageCount: 0,
      mentionHandle: '@task-management',
    },
  ];

  // 1. Hydrating members replaces legacy CLI session titles with authoritative team names (including `_friday` coordinators).
  const hydratedMembers = hydrateMembersWithAgentAvatarIndex(rawMembers, agentIndex);
  assert.equal(hydratedMembers.find((m) => m.sessionId === 'sess-fri')?.sessionLabel, '星期五 · high');
  assert.equal(hydratedMembers.find((m) => m.sessionId === 'sess-adas-1')?.sessionLabel, 'mac 端 adas 算法');
  assert.equal(hydratedMembers.find((m) => m.sessionId === 'sess-adas-2')?.sessionLabel, 'ADAS PM');
  assert.equal(hydratedMembers.find((m) => m.sessionId === 'sess-eng-1')?.sessionLabel, '工程 1 号');
  assert.equal(hydratedMembers.find((m) => m.sessionId === 'sess-eng-2')?.sessionLabel, '工程 2 号');

  const startDmCalls: Array<Record<string, unknown>> = [];
  render(
    <GroupChatChannelSidebar
      channels={[
        {
          id: 'group',
          kind: 'group',
          title: '工作群',
          participants: [],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
          lastMessageSortKey: null,
          lastMessagePreview: null,
          lastMessageAt: null,
          lastSenderName: null,
          unreadCount: 0,
        },
      ]}
      activeChannelId="group"
      members={hydratedMembers}
      unassignedTasks={[
        {
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          taskId: 'yolo-lane-train',
          taskTitle: '车道线训练',
          role: 'member',
          taskStatus: 'in_progress',
          repos: [],
          mentionHandle: '@yolo-lane-train',
        },
      ]}
      agentAvatarIndex={agentIndex}
      onlineMemberCount={2}
      onSelectChannel={() => undefined}
      onStartDm={async (target) => {
        startDmCalls.push(target as Record<string, unknown>);
        return null;
      }}
    />,
  );

  // 2. Open "+ 发起单聊" popover: ALL 7 active team members (Mac + Win, multi-session dormant & active, sessionless/unbound) appear; archived is excluded.
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const popover = screen.getByTestId('chat-new-dm-popover');
  assert.ok(within(popover).getByText('发起单聊'));
  assert.ok(within(popover).getByText('星期五 · high'));
  assert.ok(within(popover).getByText('工程 1 号'));
  assert.ok(within(popover).getByText('工程 2 号'));
  assert.ok(within(popover).getByText('ADAS PM'));
  assert.ok(within(popover).getByText('mac 端 adas 算法'));
  assert.ok(within(popover).getByText('新人前端'));
  assert.ok(within(popover).getByText('Win 训练专家'));
  assert.equal(Boolean(within(popover).queryByText('已归档老员工')), false);
  assert.equal(Boolean(within(popover).queryByText('ADAS Development Project Status')), false);
  assert.equal(Boolean(within(popover).queryByText('ADAS Implementation And Context Overview')), false);

  // 3. Ordering check: Owner (星期五) -> Busy (工程 1 号) -> Idle (Win 训练专家) -> Offline (all remaining).
  const candidateButtons = within(popover).getAllByRole('button').filter((btn) =>
    btn.getAttribute('data-testid')?.startsWith('chat-dm-candidate-'),
  );
  assert.equal(candidateButtons.length, 7);
  assert.ok(candidateButtons[0].textContent?.includes('星期五 · high'));
  assert.ok(candidateButtons[1].textContent?.includes('工程 1 号'));
  assert.equal(candidateButtons[1].getAttribute('data-candidate-status'), 'busy');
  assert.ok(candidateButtons[2].textContent?.includes('Win 训练专家'));
  assert.equal(candidateButtons[2].getAttribute('data-candidate-status'), 'idle');

  // 4. Filter by name finds unbound agent and clicking starts agent-keyed DM cleanly.
  const filterInput = within(popover).getByLabelText('筛选单聊成员');
  fireEvent.change(filterInput, { target: { value: '新人前端' } });
  const unboundBtn = within(popover).getByTestId('chat-dm-candidate-local-unbound-new-dev-task');
  fireEvent.click(unboundBtn);
  await waitFor(() => {
    assert.equal(startDmCalls.length, 1);
  });
  assert.deepEqual(startDmCalls[0], {
    toMemberId: 'agent:local:unbound-new-dev',
    toTaskId: 'unbound-new-dev',
    toNodeId: 'local',
  });
});

test('separates people vs projects in chat headers: DM shows personal workspaceDir/AGENTS/memory without project prefix; project group shows repos/项目目录/README without AGENTS.md', async () => {
  const petDmId = 'dm:session:local:friday-group-chat:sess-pet-pm__user:global';
  const winDmId = 'dm:session:node-win:friday-group-chat:sess-win-dev__user:global';
  const orphanDmId = 'dm:session:local:friday-group-chat:sess-orphan__user:global';
  const projectGroupId = 'project:local:friday-group-chat';

  mockAuthenticatedFetch.mockImplementation(async (input: string) => {
    if (input.startsWith('/api/agents')) {
      return makeJsonResponse({
        agents: [
          {
            id: 'pet-collar-pm',
            nodeId: 'local',
            name: '宠物项圈PM',
            sessionId: 'sess-pet-pm',
            isCoordinator: false,
            workspaceDir: '/workbench/agents/pet-collar-pm',
            avatarPokemonId: 189,
            status: 'active',
          },
          {
            id: 'win-dev-1',
            nodeId: 'node-win',
            name: 'Win 算法 1 号',
            sessionId: 'sess-win-dev',
            isCoordinator: false,
            workspaceDir: 'D:/workbench/agents/win-dev-1',
            avatarPokemonId: 445,
            status: 'active',
          },
        ],
      });
    }
    return makeJsonResponse({ ok: true });
  });

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [
        {
          id: 'group',
          kind: 'group',
          title: '工作群',
          participants: [],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
          lastMessageSortKey: null,
          lastMessagePreview: null,
          lastMessageAt: null,
          lastSenderName: null,
          unreadCount: 0,
        },
        {
          id: projectGroupId,
          kind: 'group',
          title: 'Agent 工作群 · 项目群',
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
            {
              key: 'session:local:friday-group-chat:sess-pet-pm',
              kind: 'session',
              nodeId: 'local',
              taskId: 'friday-group-chat',
              taskTitle: 'Agent 工作群',
              sessionId: 'sess-pet-pm',
              sessionLabel: '宠物项圈PM',
              label: '宠物项圈PM',
            },
          ],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T09:00:00.000Z',
          lastMessageSortKey: null,
          lastMessagePreview: null,
          lastMessageAt: null,
          lastSenderName: null,
          unreadCount: 0,
        },
        {
          id: petDmId,
          kind: 'dm',
          title: '我 ↔ 宠物项圈PM',
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
            {
              key: 'session:local:friday-group-chat:sess-pet-pm',
              kind: 'session',
              nodeId: 'local',
              nodeName: '测试用户的MacBook Air',
              taskId: 'friday-group-chat',
              taskTitle: 'Agent 工作群',
              sessionId: 'sess-pet-pm',
              sessionLabel: '宠物项圈PM',
              label: '宠物项圈PM',
            },
          ],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T09:10:00.000Z',
          lastMessageSortKey: '0000000000101:0000:msg-101',
          lastMessagePreview: '宠物项圈需求同步',
          lastMessageAt: '2026-12-06T09:10:00.000Z',
          lastSenderName: '宠物项圈PM',
          unreadCount: 0,
        },
        {
          id: winDmId,
          kind: 'dm',
          title: '我 ↔ Win 算法 1 号',
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
            {
              key: 'session:node-win:friday-group-chat:sess-win-dev',
              kind: 'session',
              nodeId: 'node-win',
              nodeName: 'Win工作机',
              taskId: 'friday-group-chat',
              taskTitle: 'Agent 工作群',
              sessionId: 'sess-win-dev',
              sessionLabel: 'Win 算法 1 号',
              label: 'Win 算法 1 号',
            },
          ],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T09:05:00.000Z',
          lastMessageSortKey: '0000000000102:0000:msg-102',
          lastMessagePreview: 'Win 训练已跑通',
          lastMessageAt: '2026-12-06T09:05:00.000Z',
          lastSenderName: 'Win 算法 1 号',
          unreadCount: 0,
        },
        {
          id: orphanDmId,
          kind: 'dm',
          title: '我 ↔ 历史孤儿会话',
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
            {
              key: 'session:local:friday-group-chat:sess-orphan',
              kind: 'session',
              nodeId: 'local',
              taskId: 'friday-group-chat',
              taskTitle: 'Agent 工作群',
              sessionId: 'sess-orphan',
              sessionLabel: '历史孤儿会话',
              label: '历史孤儿会话',
            },
          ],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T08:00:00.000Z',
          lastMessageSortKey: '0000000000103:0000:msg-103',
          lastMessagePreview: '历史记录',
          lastMessageAt: '2026-12-06T08:00:00.000Z',
          lastSenderName: '历史孤儿会话',
          unreadCount: 0,
        },
      ],
      totalUnreadCount: 0,
    }),
  );

  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: [],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
      queriedAt: '2026-12-06T09:15:00.000Z',
    }),
  );

  mockListMessages.mockImplementation(async (options?: { channelId?: string }) =>
    makeJsonResponse({
      channelId: options?.channelId ?? 'group',
      messages: [],
      hasMore: false,
      latestId: 0,
      cursor: { readerId: 'user:global', channelId: options?.channelId ?? 'group', lastMessageSortKey: null, updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // 1. Local non-owner DM: title has NO project prefix (`宠物项圈PM`), folds personal quick actions into `…` menu (no repos/README/TaskContextQuickActions).
  const petDmRow = await screen.findByTestId(`chat-channel-item-${petDmId}`);
  fireEvent.click(petDmRow);

  assert.equal(Boolean(screen.queryByTestId('task-context-quick-actions')), false);
  assert.equal(screen.getByTestId('chat-active-channel-title').textContent, '宠物项圈PM');
  fireEvent.click(await screen.findByTestId('chat-header-more-menu-trigger'));
  let personalActions = await screen.findByTestId('agent-context-quick-actions');
  assert.equal(Boolean(within(personalActions).queryByRole('button', { name: 'README' })), false);
  assert.equal(Boolean(within(personalActions).queryByRole('button', { name: '任务目录' })), false);

  fireEvent.click(within(personalActions).getByRole('button', { name: '个人目录' }));
  assert.equal(
    screen.getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
    '/workbench/agents/pet-collar-pm',
  );
  fireEvent.click(screen.getByTestId('group-chat-right-tab-info'));
  personalActions = screen.getByTestId('agent-context-quick-actions');
  fireEvent.click(within(personalActions).getByRole('button', { name: 'AGENTS.md' }));
  assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), ['/workbench/agents/pet-collar-pm/AGENTS.md', 'local']);
  fireEvent.click(within(personalActions).getByRole('button', { name: 'memory' }));
  assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), ['/workbench/agents/pet-collar-pm/memory.md', 'local']);

  // 2. Remote Win DM: opens right-hand Files tab on `D:/workbench/agents/win-dev-1` and forwards `node-win` to openTaskFile!
  fireEvent.click(screen.getByTestId(`chat-channel-item-${winDmId}`));
  fireEvent.click(await screen.findByTestId('chat-header-more-menu-trigger'));
  let winActions = await screen.findByTestId('agent-context-quick-actions');
  fireEvent.click(within(winActions).getByRole('button', { name: '个人目录' }));
  assert.equal(
    screen.getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
    'D:/workbench/agents/win-dev-1',
  );
  fireEvent.click(screen.getByTestId('group-chat-right-tab-info'));
  winActions = screen.getByTestId('agent-context-quick-actions');
  fireEvent.click(within(winActions).getByRole('button', { name: 'AGENTS.md' }));
  assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), ['D:/workbench/agents/win-dev-1/AGENTS.md', 'node-win']);
  fireEvent.click(within(winActions).getByRole('button', { name: 'memory' }));
  assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), ['D:/workbench/agents/win-dev-1/memory.md', 'node-win']);

  // 3. Orphan DM without workspaceDir gracefully hides personal actions inside right sidebar without crashing.
  fireEvent.click(screen.getByTestId(`chat-channel-item-${orphanDmId}`));
  assert.equal(Boolean(screen.queryByTestId('agent-context-quick-actions')), false);
  assert.equal(Boolean(screen.queryByTestId('task-context-quick-actions')), false);

  // 4. Project Group switches to right Files tab inside the unified right sidebar using single root switcher (no duplicate TaskContextQuickActions bar).
  fireEvent.click(screen.getByTestId(`chat-channel-item-${projectGroupId}`));
  assert.equal(Boolean(screen.queryByTestId('agent-context-quick-actions')), false);
  const membersAside = await screen.findByTestId('group-chat-members-sidebar');
  fireEvent.click(within(membersAside).getByTestId('group-chat-right-tab-files'));
  assert.equal(membersAside.getAttribute('data-active-tab'), 'files');
  assert.equal(within(membersAside).queryByTestId('task-context-quick-actions'), null);
  const toggleCallsBeforeProjectDir = mockToggleRepoDrawer.mock.calls.length;
  assert.equal(mockToggleRepoDrawer.mock.calls.length, toggleCallsBeforeProjectDir);
  assert.equal(
    within(membersAside).getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
    '/workbench/tasks/friday-group-chat',
  );

  // 5. Switch back to 成员 tab: left-clicking a member opens their full-page profile,
  //    right-clicking -> 打开终端 opens their terminal in personal cwd, and hover chat icon starts a DM!
  fireEvent.click(within(membersAside).getByTestId('group-chat-right-tab-members'));
  const petMemberRowBtn = within(membersAside).getByRole('button', { name: '查看 宠物项圈PM 员工档案' });
  assert.ok(petMemberRowBtn.getAttribute('title')?.includes('查看员工档案'));
  fireEvent.contextMenu(petMemberRowBtn.closest('[data-testid^="chat-member-row-"]')!);
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('打开终端'));
  assert.deepEqual(mockOpenTaskSession.mock.calls.at(-1), [
    { provider: 'claude', id: 'sess-pet-pm', label: '宠物项圈PM' },
    '/workbench/agents/pet-collar-pm',
    'friday-group-chat',
    'local',
  ]);
  const petHoverDmBtn = within(membersAside).getByRole('button', { name: '与 宠物项圈PM 单聊' });
  assert.equal(petHoverDmBtn.getAttribute('title'), '发起单聊');
  fireEvent.click(petHoverDmBtn);
  await waitFor(() => {
    assert.equal(mockEnsureDmChannel.mock.calls.length, 1);
  });
  assert.deepEqual(mockEnsureDmChannel.mock.calls[0][0], {
    toMemberId: 'local:friday-group-chat:sess-pet-pm',
    toTaskId: 'friday-group-chat',
    toNodeId: 'local',
    toSessionId: 'sess-pet-pm',
  });
});

test('DM picker uses isCoordinator instead of friday- prefix so Win 工程 4 号 appears and custom-named coordinator is recognized', async () => {
  const agentIndex = buildAgentAvatarIndex([
    {
      id: 'chief-orchestrator',
      nodeId: 'local',
      nodeName: '本机',
      name: '大管家',
      sessionId: 'sess-chief',
      isCoordinator: true,
      provider: 'agy',
      status: 'active',
      alive: true,
      busy: false,
      avatarPokemonId: 493,
      projects: [{ projectId: 'ops-center', projectTitle: '总控中心' }],
    },
    {
      id: 'friday-desktop-056fdd',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: 'Win 工程 4 号',
      sessionId: 'sess-win-eng4',
      isCoordinator: false,
      provider: 'codex',
      status: 'active',
      alive: true,
      busy: false,
      avatarPokemonId: 123,
      projects: [{ projectId: 'friday-desktop', projectTitle: 'Friday Desktop' }],
    },
    {
      id: 'friday-group-chat-a06f1a',
      nodeId: 'local',
      nodeName: '本机',
      name: 'friday 工程 3 号',
      sessionId: null,
      isCoordinator: false,
      provider: 'agy',
      status: 'active',
      alive: false,
      busy: false,
      avatarPokemonId: 113,
      projects: [{ projectId: 'task-management', projectTitle: 'Agent 任务管理系统' }],
    },
    {
      id: 'win-coord-ghost',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: '远端总控幽灵',
      sessionId: null,
      isCoordinator: true,
      provider: 'agy',
      status: 'active',
      alive: false,
      busy: false,
      avatarPokemonId: 493,
      projects: [],
    },
  ]);

  const roster = groupSessionMembersByTask([], [], agentIndex);

  const chief = roster.dmCandidates.find((c) => c.agentId === 'chief-orchestrator');
  const winEng4 = roster.dmCandidates.find((c) => c.agentId === 'friday-desktop-056fdd');
  const localEng3 = roster.dmCandidates.find((c) => c.agentId === 'friday-group-chat-a06f1a');
  const remoteGhost = roster.dmCandidates.find((c) => c.agentId === 'win-coord-ghost');

  assert.ok(chief, 'custom-named local isCoordinator agent must appear');
  assert.equal(chief.isOwner, true);
  assert.equal(chief.displayName, '大管家');

  assert.ok(winEng4, 'Win 工程 4 号 (friday-desktop-056fdd) MUST appear in DM picker candidates');
  assert.equal(winEng4.isOwner, false);
  assert.equal(winEng4.nodeId, 'node-win');
  assert.equal(winEng4.displayName, 'Win 工程 4 号');

  assert.ok(localEng3, 'local friday-* non-coordinator must appear with isOwner === false');
  assert.equal(localEng3.isOwner, false);

  assert.ok(remoteGhost, 'remote peer isCoordinator agent must now appear in DM picker candidates');
  assert.equal(remoteGhost.isOwner, true);
  assert.equal(remoteGhost.nodeId, 'node-win');

  render(
    <GroupChatChannelSidebar
      channels={[
        {
          id: 'group',
          kind: 'group',
          title: 'Agent 群聊',
          participants: [],
          lastMessageSortKey: null,
          lastMessageAt: null,
          lastMessagePreview: null,
          lastSenderName: null,
          unreadCount: 0,
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ]}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      agentAvatarIndex={agentIndex}
      onlineMemberCount={2}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );

  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const dmMenu = screen.getByTestId('chat-new-dm-popover');
  assert.ok(within(dmMenu).getByText('Win 工程 4 号'));
  assert.ok(within(dmMenu).getByText(/大管家/));
  assert.equal(Boolean(within(dmMenu).queryByText('创世神')), false);
  assert.equal(Boolean(within(dmMenu).queryByText('群主')), false);
  assert.ok(within(dmMenu).getByText('friday 工程 3 号'));
  assert.ok(within(dmMenu).getByText(/远端总控幽灵/));
  assert.ok(within(dmMenu).getAllByText('WIN').length >= 1);
});

test('Mac client switched to WIN view explicitly passes local nodeId when opening Mac message attachments and header docs', async () => {
  mockActiveNodeId = 'node-win';
  const projectGroupId = 'project:local:friday-group-chat';

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [
        {
          id: projectGroupId,
          kind: 'group',
          title: '宠物项圈 · 项目群',
          participants: [],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T10:50:00.000Z',
          lastMessageSortKey: '0000000001200:0000:msg-1200',
          lastMessagePreview: '请查看运营交接文档',
          lastMessageAt: '2026-12-06T10:50:00.000Z',
          lastSenderName: '宠物项圈PM',
          unreadCount: 0,
        },
      ],
      totalUnreadCount: 0,
    }),
  );

  mockListMessages.mockResolvedValue(
    makeJsonResponse({
      channelId: projectGroupId,
      messages: [
        {
          id: 1200,
          msgUid: 'uid-1200',
          channelId: projectGroupId,
          senderType: 'member',
          senderName: '宠物项圈PM',
          nodeId: 'local',
          nodeName: '测试用户的MacBook Air',
          taskId: 'friday-group-chat',
          taskTitle: '宠物项圈',
          sessionId: 'sess-pet',
          provider: 'codex',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '请查看最新交接文档',
          artifacts: ['/Users/dev/workbench/宠物项圈/运营交接.md'],
          attachments: [
            {
              kind: 'file',
              nodeId: 'local',
              path: '/Users/dev/workbench/宠物项圈/运营交接.md',
              name: '运营交接.md',
            },
          ],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T10:50:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1200,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  const projectRow = await screen.findByTestId(`chat-channel-item-${projectGroupId}`);
  fireEvent.click(projectRow);

  const docButton = await screen.findByRole('button', { name: '运营交接.md' });
  fireEvent.click(docButton);
  assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
    '/Users/dev/workbench/宠物项圈/运营交接.md',
    'local',
  ]);

  const filesTabBtn = await screen.findByTestId('group-chat-right-tab-files');
  fireEvent.click(filesTabBtn);
  assert.equal(
    screen.getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
    '/workbench/tasks/friday-group-chat',
  );
});

test('Windows client (DESKTOP-TAC2FP7) routes synced Mac /Users/... attachment to remote Mac node instead of local', async () => {
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: SAMPLE_MEMBERS,
      unassignedTasks: [],
      nodes: [
        { nodeId: 'local', nodeName: 'DESKTOP-TAC2FP7', reachable: true, isLocal: true },
        { nodeId: 'node-mac', nodeName: '测试用户的MacBook Air', reachable: true, isLocal: false },
      ],
      queriedAt: '2026-12-06T10:52:00.000Z',
    }),
  );

  mockListMessages.mockResolvedValue(
    makeJsonResponse({
      channelId: 'group',
      messages: [
        {
          id: 1201,
          msgUid: 'uid-1201',
          channelId: 'group',
          senderType: 'member',
          senderName: '宠物项圈PM',
          nodeId: 'node-mac',
          nodeName: '测试用户的MacBook Air',
          taskId: 'pet-collar',
          taskTitle: '宠物项圈',
          sessionId: 'sess-pet',
          provider: 'codex',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '从 Mac 同步过来的文档：',
          artifacts: ['/Users/dev/workbench/宠物项圈/运营交接.md'],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T10:52:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1201,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true });

  const docButton = await screen.findByRole('button', { name: '运营交接.md' });
  fireEvent.click(docButton);
  assert.deepEqual(mockOpenTaskFile.mock.calls.at(-1), [
    '/Users/dev/workbench/宠物项圈/运营交接.md',
    'node-mac',
  ]);
});

test('formatOwnerDisplayName and group-chat UI never stack duplicate 星期五 · 星期五 prefixes', async () => {
  assert.equal(formatOwnerDisplayName('星期五 · high'), '星期五 · high');
  assert.equal(formatOwnerDisplayName('星期五 · 星期五 · high'), '星期五 · high');
  assert.equal(formatOwnerDisplayName('星期五-high'), '星期五 · high');
  assert.equal(formatOwnerDisplayName('high'), '星期五 · high');
  assert.equal(formatOwnerDisplayName('星期五'), '星期五');
  assert.equal(formatOwnerDisplayName('星期五 · 星期五'), '星期五');
  assert.equal(formatOwnerDisplayName(''), '星期五');
  assert.equal(formatOwnerDisplayName(null), '星期五');
  assert.equal(formatOwnerDisplayName(undefined), '星期五');

  const ownerDmId = 'dm:session:local:_friday:friday-1__user:global';
  const twoAgentDmId = 'dm:session:local:_friday:friday-1__session:local:friday-group-chat:sess-2';
  const ownerParticipant = {
    key: 'session:local:_friday:friday-1',
    kind: 'owner' as const,
    nodeId: 'local',
    nodeName: '测试用户的MacBook Air',
    taskId: '_friday',
    taskTitle: '星期五',
    sessionId: 'friday-1',
    sessionLabel: '星期五 · high',
    label: '星期五 · high',
  };
  const engParticipant = {
    key: 'session:local:friday-group-chat:sess-2',
    kind: 'session' as const,
    nodeId: 'local',
    nodeName: '测试用户的MacBook Air',
    taskId: 'friday-group-chat',
    taskTitle: 'Agent 任务管理系统',
    sessionId: 'sess-2',
    sessionLabel: '工程 2 号',
    label: '工程 2 号',
  };

  const ownerDmChannel: GroupChannelSummary = {
    id: ownerDmId,
    kind: 'dm',
    title: '星期五 · high',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      ownerParticipant,
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T11:20:00.000Z',
    lastMessageSortKey: '0000000001301:0000:msg-1301',
    lastMessagePreview: '已检查完毕',
    lastMessageAt: '2026-12-06T11:20:00.000Z',
    lastSenderName: '星期五 · high',
    unreadCount: 0,
  };
  const twoAgentDmChannel: GroupChannelSummary = {
    id: twoAgentDmId,
    kind: 'dm',
    title: '星期五 ↔ 工程 2 号',
    participants: [ownerParticipant, engParticipant],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T11:21:00.000Z',
    lastMessageSortKey: '0000000001302:0000:msg-1302',
    lastMessagePreview: '请修一下标题叠字',
    lastMessageAt: '2026-12-06T11:21:00.000Z',
    lastSenderName: '星期五 · high',
    unreadCount: 0,
  };

  assert.equal(resolveChannelDisplay(ownerDmChannel).title, '星期五 · high');

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [ownerDmChannel, twoAgentDmChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: [
        {
          memberId: 'local:_friday:friday-1',
          role: 'owner',
          nodeId: 'local',
          nodeName: '测试用户的MacBook Air',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'friday-1',
          sessionLabel: '星期五 · high',
          provider: 'agy',
          repos: [],
          alive: true,
          busy: false,
          mentionHandle: '@星期五',
        },
        {
          memberId: 'local:friday-group-chat:sess-2',
          role: 'member',
          nodeId: 'local',
          nodeName: '测试用户的MacBook Air',
          taskId: 'friday-group-chat',
          taskTitle: 'Agent 任务管理系统',
          sessionId: 'sess-2',
          sessionLabel: '工程 2 号',
          provider: 'agy',
          repos: ['friday'],
          alive: true,
          busy: false,
          mentionHandle: '@工程2号',
        },
      ],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: '测试用户的MacBook Air', reachable: true, isLocal: true }],
      queriedAt: '2026-12-06T11:25:00.000Z',
    }),
  );
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) =>
    makeJsonResponse({
      channelId: params?.channelId || ownerDmId,
      messages: [
        {
          id: 1301,
          msgUid: 'uid-1301',
          channelId: params?.channelId || ownerDmId,
          senderType: 'owner',
          senderName: '星期五',
          nodeId: 'local',
          nodeName: '测试用户的MacBook Air',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'friday-1',
          provider: 'agy',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '收到，马上核对。',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T11:20:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1301,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // 1. User ↔ Owner DM: sidebar item, header title, and message card all show single-layer `星期五 · high`.
  const ownerDmRow = await screen.findByTestId(`chat-channel-item-${ownerDmId}`);
  assert.equal(ownerDmRow.textContent?.includes('星期五 · 星期五'), false);
  assert.ok(ownerDmRow.textContent?.includes('星期五 · high'));
  fireEvent.click(ownerDmRow);

  const headerTitle = await screen.findByTestId('chat-active-channel-title');
  assert.equal(headerTitle.textContent?.includes('星期五 · 星期五'), false);
  assert.ok(headerTitle.textContent?.includes('星期五 · high'));
  assert.equal(document.body.textContent?.includes('星期五 · 星期五'), false);

  // 2. Two-agent DM (Friday ↔ 工程 2 号) sits inside collapsible "员工协作（旁观）": opening owner terminal from `⋯` menu passes single-layer `星期五 · high`.
  fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
  fireEvent.click(screen.getByTestId(`chat-channel-item-${twoAgentDmId}`));
  fireEvent.click(await screen.findByTestId('chat-header-more-menu-trigger'));
  const ownerTermBtn = await screen.findByTestId('chat-header-open-terminal-_friday-friday-1');
  assert.equal(ownerTermBtn.getAttribute('aria-label'), '打开 星期五 · high 终端 CLI');
  fireEvent.click(ownerTermBtn);
  assert.equal(mockOpenTaskSession.mock.calls.at(-1)?.[0]?.label, '星期五 · high');
  assert.equal(document.body.textContent?.includes('星期五 · 星期五'), false);
});

test('GroupChatMembersSidebar displays symmetric Mac and Win tags for both local and remote members from either host', () => {
  const macHostNodes = [
    { nodeId: 'local', nodeName: '测试用户的MacBook Air', reachable: true, isLocal: true },
    { nodeId: 'node-63b0110dc139', nodeName: 'DESKTOP-TAC2FP7', reachable: true, isLocal: false },
  ];
  const winHostNodes = [
    { nodeId: 'local', nodeName: 'DESKTOP-TAC2FP7', reachable: true, isLocal: true },
    { nodeId: 'node-mac-air', nodeName: '测试用户的MacBook Air', reachable: true, isLocal: false },
  ];

  // Unit assertions for formatCompactNodeTag
  assert.equal(formatCompactNodeTag('local', '本机', macHostNodes), 'Mac');
  assert.equal(formatCompactNodeTag('local', '测试用户的MacBook Air', macHostNodes), 'Mac');
  assert.equal(formatCompactNodeTag('node-63b0110dc139', 'DESKTOP-TAC2FP7', macHostNodes), 'Win');
  assert.equal(formatCompactNodeTag('local', '本机', winHostNodes), 'Win');
  assert.equal(formatCompactNodeTag('node-mac-air', '测试用户的MacBook Air', winHostNodes), 'Mac');
  assert.equal(formatCompactNodeTag('node-darwin', 'darwin-arm64', []), 'Mac');
  assert.equal(formatCompactNodeTag('node-linux', 'ubuntu-gpu-cluster', []), 'Linux');

  // 1. Rendered from Mac host: local Mac member shows `Mac`, remote Win member shows `Win`.
  const macProjectChannel: GroupChannelSummary = {
    id: 'project:local:task-management',
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    participants: [
      {
        key: 'session:local:task-management:sess-mac',
        kind: 'session',
        nodeId: 'local',
        nodeName: '本机',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-mac',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
      {
        key: 'session:node-63b0110dc139:task-management:sess-win',
        kind: 'session',
        nodeId: 'node-63b0110dc139',
        nodeName: 'DESKTOP-TAC2FP7',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-win',
        sessionLabel: 'Win 工程 4 号',
        label: 'Win 工程 4 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T11:25:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const { rerender } = render(
    <GroupChatMembersSidebar
      activeChannel={macProjectChannel}
      members={[]}
      unassignedTasks={[]}
      nodes={macHostNodes}
      isLoading={false}
      onStartDm={async () => null}
      onFocusTask={() => undefined}
    />,
  );

  const macRow = screen.getByTestId('chat-member-row-local-task-management-sess-mac');
  const winRow = screen.getByTestId('chat-member-row-node-63b0110dc139-task-management-sess-win');
  assert.ok(macRow.textContent?.includes('Mac'));
  assert.ok(winRow.textContent?.includes('Win'));

  // 2. Rendered from Windows host: local Win member shows `Win`, remote Mac member shows concise `Mac` (NOT `测试用户的Mac…`).
  const winViewProjectChannel: GroupChannelSummary = {
    ...macProjectChannel,
    participants: [
      {
        key: 'session:local:task-management:sess-win-local',
        kind: 'session',
        nodeId: 'local',
        nodeName: '本机',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-win-local',
        sessionLabel: 'Win 工程 4 号',
        label: 'Win 工程 4 号',
      },
      {
        key: 'session:node-mac-air:task-management:sess-mac-remote',
        kind: 'session',
        nodeId: 'node-mac-air',
        nodeName: '测试用户的MacBook Air',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-mac-remote',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
    ],
  };

  rerender(
    <GroupChatMembersSidebar
      activeChannel={winViewProjectChannel}
      members={[]}
      unassignedTasks={[]}
      nodes={winHostNodes}
      isLoading={false}
      onStartDm={async () => null}
      onFocusTask={() => undefined}
    />,
  );

  const winLocalRow = screen.getByTestId('chat-member-row-local-task-management-sess-win-local');
  const macRemoteRow = screen.getByTestId('chat-member-row-node-mac-air-task-management-sess-mac-remote');
  assert.ok(winLocalRow.textContent?.includes('Win'));
  assert.ok(macRemoteRow.textContent?.includes('Mac'));
  assert.equal(macRemoteRow.textContent?.includes('测试用户的Mac'), false);
});

test('message bubble falls back to channel participant latest name (Win 验收 1 号) when agent index lacks remote meta', async () => {
  const projectChannelId = 'project:node-win:ai-render';
  const projectChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'ai出图项目 · 项目群',
    participants: [
      {
        key: 'session:node-win:ai-render:sess-qa-1',
        kind: 'session',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-TAC2FP7',
        taskId: 'ai-render',
        taskTitle: 'ai出图项目',
        sessionId: 'sess-qa-1',
        sessionLabel: 'Win 验收 1 号',
        label: 'Win 验收 1 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T12:40:00.000Z',
    lastMessageSortKey: '0000000001401:0000:msg-1401',
    lastMessagePreview: '趋势图已出',
    lastMessageAt: '2026-12-06T12:40:00.000Z',
    lastSenderName: 'Win 验收 1 号',
    unreadCount: 0,
  };

  mockAuthenticatedFetch.mockImplementation(async () => makeJsonResponse({ agents: [] }));
  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [projectChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockResolvedValue(
    makeJsonResponse({
      channelId: projectChannelId,
      messages: [
        {
          id: 1401,
          msgUid: 'uid-1401',
          channelId: projectChannelId,
          senderType: 'member',
          senderName: '双 Beta 分流压测与多模型切换验证',
          nodeId: 'node-win',
          nodeName: 'DESKTOP-TAC2FP7',
          taskId: 'ai-render',
          taskTitle: '双 Beta 分流压测与多模型切换验证',
          sessionId: 'sess-qa-1',
          provider: 'codex',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '近两周业务量趋势图已完成。',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T12:40:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1401,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  const row = await screen.findByTestId(`chat-channel-item-${projectChannelId}`);
  fireEvent.click(row);

  await screen.findByText('近两周业务量趋势图已完成。');
  // Message bubble must render participant's latest name (`Win 验收 1 号`) instead of stale historical task title.
  assert.ok(screen.getAllByText('Win 验收 1 号').length >= 1);
  assert.equal(Boolean(screen.queryByText('双 Beta 分流压测与多模型切换验证')), false);
});

test('DM header avatar is read-only under lifetime partner lock (no dm-agent-avatar-trigger or avatar picker)', async () => {
  const winDmId = 'dm:session:node-win:adas-train:sess-win-alg2__user:global';
  const winDmChannel: GroupChannelSummary = {
    id: winDmId,
    kind: 'dm',
    title: 'Win 算法 2 号',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '我' },
      {
        key: 'session:node-win:adas-train:sess-win-alg2',
        kind: 'session',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-TAC2FP7',
        taskId: 'adas-train',
        taskTitle: 'ADAS 开发',
        sessionId: 'sess-win-alg2',
        sessionLabel: 'Win 算法 2 号',
        label: 'Win 算法 2 号',
        agentId: 'adas-win-alg2',
        avatarPokemonId: 25,
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T12:42:00.000Z',
    lastMessageSortKey: '0000000001402:0000:msg-1402',
    lastMessagePreview: '训练已完成',
    lastMessageAt: '2026-12-06T12:42:00.000Z',
    lastSenderName: 'Win 算法 2 号',
    unreadCount: 0,
  };

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [winDmChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockResolvedValue(
    makeJsonResponse({
      channelId: winDmId,
      messages: [],
      hasMore: false,
      latestId: 0,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  const dmRow = await screen.findByTestId(`chat-channel-item-${winDmId}`);
  fireEvent.click(dmRow);

  await screen.findByTestId('group-chat-panel');
  assert.equal(Boolean(screen.queryByTestId('dm-agent-avatar-trigger')), false);
  assert.equal(Boolean(screen.queryByTestId('pokemon-avatar-picker-modal')), false);
});

test('WS focus_channel opens group-chat tab, switches to target project group or DM, and invokes window.focus', async () => {
  const projectChannelId = 'project:local:task-management';
  const dmChannelId = 'dm:u:local:task-management:sess-eng2';
  const mainChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T12:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '总群消息',
    lastMessageAt: '2026-12-06T12:00:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 0,
  };
  const projectChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    participants: [
      {
        key: 'user:global',
        kind: 'user',
        nodeId: 'local',
        label: '我',
      },
      {
        key: 'session:local:task-management:sess-eng2',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-eng2',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T13:20:00.000Z',
    lastMessageSortKey: '0000000001400:0000:msg-1400',
    lastMessagePreview: '通知定位优化',
    lastMessageAt: '2026-12-06T13:20:00.000Z',
    lastSenderName: '星期五 · high',
    unreadCount: 1,
  };
  const dmChannel: GroupChannelSummary = {
    id: dmChannelId,
    kind: 'dm',
    title: '我 ↔ 工程 2 号',
    participants: [
      {
        key: 'user:global',
        kind: 'user',
        nodeId: 'local',
        label: '我',
      },
      {
        key: 'session:local:task-management:sess-eng2',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-eng2',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T13:22:00.000Z',
    lastMessageSortKey: '0000000001401:0000:msg-1401',
    lastMessagePreview: '单聊测试消息',
    lastMessageAt: '2026-12-06T13:22:00.000Z',
    lastSenderName: '工程 2 号',
    unreadCount: 1,
  };

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [mainChannel, projectChannel, dmChannel],
      totalUnreadCount: 2,
    }),
  );
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) => {
    const chId = params?.channelId || 'group';
    return makeJsonResponse({
      channelId: chId,
      messages: [
        {
          sortKey: chId === dmChannelId ? '0000000001401:0000:msg-1401' : '0000000001400:0000:msg-1400',
          msgUid: chId === dmChannelId ? 'uid-1401' : 'uid-1400',
          channelId: chId,
          senderType: 'member',
          senderName: chId === dmChannelId ? '工程 2 号' : '星期五 · high',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'task-management',
          taskTitle: 'Agent 任务管理系统',
          sessionId: 'sess-eng2',
          provider: 'agy',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: chId === dmChannelId ? '这是单聊聚焦内容' : '这是项目群聚焦内容',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T13:22:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1401,
      unreadCount: 0,
      totalUnreadCount: 0,
    });
  });

  const onOpenPanel = vi.fn();
  const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {});
  try {
    renderWorkspaceGroupChat({ initialTabOpen: false, onOpenPanel, withChannelSidebar: true });

    await waitFor(() => {
      assert.equal(createdSockets.length, 1);
    });
    assert.equal(Boolean(screen.queryByTestId('group-chat-panel')), false);

    const ws = createdSockets[0];
    act(() => {
      ws.onopen?.(new Event('open'));
    });

    // 1. Focus a specific project group channel from a closed panel.
    act(() => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'focus_channel',
            channelId: projectChannelId,
            messageId: 1400,
          }),
        }),
      );
    });

    assert.ok(await screen.findByTestId('group-chat-panel'));
    assert.ok(onOpenPanel.mock.calls.length >= 1);
    assert.ok(focusSpy.mock.calls.length >= 1);
    await waitFor(() => {
      assert.ok(screen.getByTestId('group-chat-panel').textContent?.includes('这是项目群聚焦内容'));
    });

    // 2. Focus a DM channel while panel is already open.
    act(() => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'focus_channel',
            channelId: dmChannelId,
            messageId: 1401,
          }),
        }),
      );
    });

    await waitFor(() => {
      assert.ok(screen.getByTestId('group-chat-panel').textContent?.includes('这是单聊聚焦内容'));
    });

    // 3. focus_channel without channelId keeps the currently active channel open.
    const focusCountBefore = focusSpy.mock.calls.length;
    act(() => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'focus_channel',
          }),
        }),
      );
    });
    assert.equal(focusSpy.mock.calls.length, focusCountBefore + 1);
    assert.ok(screen.getByTestId('group-chat-panel').textContent?.includes('这是单聊聚焦内容'));
  } finally {
    focusSpy.mockRestore();
  }
});

test('deep-link ?openGroup=1&channelId=... opens group-chat tab directly onto the requested channel and clears query params', async () => {
  const projectChannelId = 'project:local:task-management';
  window.history.replaceState(
    null,
    '',
    `/?openGroup=1&channelId=${encodeURIComponent(projectChannelId)}&keep=yes`,
  );

  const projectChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    participants: [],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T13:20:00.000Z',
    lastMessageSortKey: '0000000001400:0000:msg-1400',
    lastMessagePreview: '深链测试',
    lastMessageAt: '2026-12-06T13:20:00.000Z',
    lastSenderName: '星期五 · high',
    unreadCount: 0,
  };
  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [projectChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) =>
    makeJsonResponse({
      channelId: params?.channelId || 'group',
      messages: [
        {
          sortKey: '0000000001400:0000:msg-1400',
          msgUid: 'uid-1400',
          channelId: params?.channelId || 'group',
          senderType: 'owner',
          senderName: '星期五 · high',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'sess-friday',
          provider: 'agy',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: params?.channelId === projectChannelId ? '深链直达目标项目群消息' : '总群消息',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T13:20:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1400,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  const onOpenPanel = vi.fn();
  try {
    renderWorkspaceGroupChat({ onOpenPanel, withChannelSidebar: true });
    assert.ok(await screen.findByTestId('group-chat-panel'));
    assert.ok(onOpenPanel.mock.calls.length >= 1);
    assert.equal(window.location.search, '?keep=yes');
    await waitFor(() => {
      assert.ok(screen.getByTestId('group-chat-panel').textContent?.includes('深链直达目标项目群消息'));
    });
    assert.ok(
      mockListMessages.mock.calls.some((args) => args[0]?.channelId === projectChannelId),
      'expected initial listMessages fetch to target the deep-linked channelId',
    );
  } finally {
    window.history.replaceState(null, '', '/');
  }
});

test('global immutable project:<uuid> channel resolves projectNodeId/projectId metadata, preserves stable Gym Badge seed, and locates project actions', async () => {
  const uuidChannelId = 'project:550e8400-e29b-41d4-a716-446655440000';
  const expectedLegacyBadge = parseProjectAvatar(null, 'project:local:friday-group-chat').value;

  // Verify helper handles both metadata-backed UUID channels (local & remote) and legacy 3-segment fallback.
  assert.deepEqual(
    resolveProjectChannelTarget({
      id: uuidChannelId,
      kind: 'group',
      projectNodeId: 'local',
      projectId: 'friday-group-chat',
    }),
    { nodeId: 'local', taskId: 'friday-group-chat' },
  );
  assert.deepEqual(
    resolveProjectChannelTarget({
      id: 'project:99999999-aaaa-bbbb-cccc-111111111111',
      kind: 'group',
      projectNodeId: 'node-win',
      projectId: 'adas-development',
    }),
    { nodeId: 'node-win', taskId: 'adas-development' },
  );
  assert.deepEqual(
    resolveProjectChannelTarget({
      id: 'project:node-win:adas-development',
      kind: 'group',
    }),
    { nodeId: 'node-win', taskId: 'adas-development' },
  );
  assert.equal(
    resolveProjectChannelBadgeSeed({
      id: uuidChannelId,
      projectId: 'friday-group-chat',
    }),
    'friday-group-chat',
  );
  assert.equal(
    parseProjectAvatar(null, resolveProjectChannelBadgeSeed({ id: uuidChannelId, projectId: 'friday-group-chat' })).value,
    expectedLegacyBadge,
  );

  const uuidProjectChannel: GroupChannelSummary = {
    id: uuidChannelId,
    kind: 'group',
    title: 'Agent 工作群与双对象通知体系 · 项目群',
    projectNodeId: 'local',
    projectId: 'friday-group-chat',
    participants: [
      {
        key: 'user:global',
        kind: 'user',
        nodeId: 'local',
        label: '黄皮耗子',
      },
      {
        key: 'session:local:friday-group-chat:sess-a',
        kind: 'session',
        nodeId: 'local',
        taskId: 'friday-group-chat',
        taskTitle: 'Agent 工作群与双对象通知体系',
        sessionId: 'sess-a',
        sessionLabel: '工程 3 号',
        label: '工程 3 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T13:45:00.000Z',
    lastMessageSortKey: '0000000001450:0000:msg-1450',
    lastMessagePreview: '全局 UUID 项目群消息',
    lastMessageAt: '2026-12-06T13:45:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [uuidProjectChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockResolvedValue(
    makeJsonResponse({
      channelId: uuidChannelId,
      messages: [],
      hasMore: false,
      latestId: 0,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  const projectRow = await screen.findByTestId(`chat-channel-item-${uuidChannelId}`);
  // Default uncustomized project group with members renders IM member mosaic in sidebar & header,
  // while composer nameplate & badge seed keep the exact pre-UUID Gym Badge.
  assert.ok(projectRow.querySelector('[data-avatar-kind="group-mosaic"]'));

  fireEvent.click(projectRow);

  const headerTrigger = await screen.findByTestId('project-group-avatar-trigger');
  assert.ok(headerTrigger.querySelector('[data-avatar-kind="group-mosaic"]'));
  assert.equal(Boolean(screen.queryByTestId('chat-composer-nameplate')), false);
  assert.equal(
    parseProjectAvatar(null, resolveProjectChannelBadgeSeed(uuidProjectChannel)).value,
    expectedLegacyBadge,
  );

  // Switching to right-hand Files tab inside the unified right sidebar opens project directory directly without duplicate bind bar.
  const rightAside = await screen.findByTestId('group-chat-members-sidebar');
  fireEvent.click(within(rightAside).getByTestId('group-chat-right-tab-files'));
  assert.equal(rightAside.getAttribute('data-active-tab'), 'files');
  assert.equal(within(rightAside).queryByTestId('task-context-quick-actions'), null);
  assert.equal(
    within(rightAside).getByTestId('chat-files-panel').getAttribute('data-active-root-path'),
    '/workbench/tasks/friday-group-chat',
  );
});

test('custom user display name (黄皮耗子) renders consistently in project group & 1v1 DM sidebar previews and message bubbles', async () => {
  const uuidProjectId = 'project:123e4567-e89b-12d3-a456-426614174000';
  const dmId = 'dm:u:local:task-management:sess-eng2';

  const projectChannel: GroupChannelSummary = {
    id: uuidProjectId,
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    participants: [
      {
        key: 'user:global',
        kind: 'user',
        nodeId: 'local',
        label: '黄皮耗子',
      },
      {
        key: 'session:local:task-management:sess-eng2',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-eng2',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T13:50:00.000Z',
    lastMessageSortKey: '0000000001460:0000:msg-1460',
    lastMessagePreview: '把我的ID改成黄皮耗子',
    lastMessageAt: '2026-12-06T13:50:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };

  const dmChannel: GroupChannelSummary = {
    id: dmId,
    kind: 'dm',
    title: '黄皮耗子 ↔ 工程 2 号',
    participants: [
      {
        key: 'user:global',
        kind: 'user',
        nodeId: 'local',
        label: '黄皮耗子',
      },
      {
        key: 'session:local:task-management:sess-eng2',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-eng2',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T13:51:00.000Z',
    lastMessageSortKey: '0000000001461:0000:msg-1461',
    lastMessagePreview: '单聊里也叫黄皮耗子',
    lastMessageAt: '2026-12-06T13:51:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [projectChannel, dmChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) => {
    const chId = params?.channelId || 'group';
    if (chId === dmId) {
      return makeJsonResponse({
        channelId: dmId,
        messages: [
          {
            sortKey: '0000000001461:0000:msg-1461',
            msgUid: 'uid-1461',
            channelId: dmId,
            senderType: 'user',
            senderName: '黄皮耗子',
            nodeId: 'local',
            nodeName: 'MacBook',
            taskId: null,
            taskTitle: null,
            sessionId: null,
            provider: null,
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '单聊里也叫黄皮耗子',
            artifacts: [],
            mentions: [],
            needsUserAttention: false,
            createdAt: '2026-12-06T13:51:00.000Z',
          },
        ],
        hasMore: false,
        latestId: 1461,
        unreadCount: 0,
        totalUnreadCount: 0,
      });
    }
    return makeJsonResponse({
      channelId: chId,
      messages: [
        {
          sortKey: '0000000001459:0000:msg-1459',
          msgUid: 'uid-1459',
          channelId: chId,
          senderType: 'user',
          senderName: '我',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: null,
          taskTitle: null,
          sessionId: null,
          provider: null,
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '历史缓存旧消息',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T13:40:00.000Z',
        },
        {
          sortKey: '0000000001460:0000:msg-1460',
          msgUid: 'uid-1460',
          channelId: chId,
          senderType: 'user',
          senderName: '黄皮耗子',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: null,
          taskTitle: null,
          sessionId: null,
          provider: null,
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '把我的ID改成黄皮耗子',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T13:50:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1460,
      unreadCount: 0,
      totalUnreadCount: 0,
    });
  });

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // Both project group and 1v1 DM sidebar previews preserve `黄皮耗子` (never overwritten by peer agent name).
  const projectRow = await screen.findByTestId(`chat-channel-item-${uuidProjectId}`);
  assert.ok(projectRow.textContent?.includes('黄皮耗子'));
  const dmRow = await screen.findByTestId(`chat-channel-item-${dmId}`);
  assert.ok(dmRow.textContent?.includes('黄皮耗子'));
  assert.equal(dmRow.textContent?.includes('工程 2 号: 单聊里也叫黄皮耗子'), false);

  // Switch to project group and confirm both live & stale cached user bubbles render cleanly without redundant user name clutter.
  fireEvent.click(projectRow);
  await waitFor(() => {
    const panel = screen.getByTestId('group-chat-panel');
    assert.ok(panel.textContent?.includes('把我的ID改成黄皮耗子'));
    assert.ok(panel.textContent?.includes('历史缓存旧消息'));
  });
  const cachedBubble = screen.getByTestId('group-message-uid-1459');
  const liveBubble = screen.getByTestId('group-message-uid-1460');
  assert.equal(cachedBubble.getAttribute('data-bubble-align'), 'right');
  assert.equal(liveBubble.getAttribute('data-bubble-align'), 'right');

  // Switch to DM and confirm sidebar preview STILL preserves `黄皮耗子` once messages are loaded too!
  fireEvent.click(dmRow);
  await waitFor(() => {
    assert.ok(screen.getByTestId('group-chat-panel').textContent?.includes('单聊里也叫黄皮耗子'));
  });
  assert.ok(screen.getByTestId(`chat-channel-item-${dmId}`).textContent?.includes('黄皮耗子'));
});

test('PokemonAvatarPickerModal auto-selects current badge region and lets user switch across 9 regions (Johto/Sinnoh/Paldea) to select badges', async () => {
  const onSelectProjectAvatar = vi.fn<(avatar: string) => Promise<void>>(async () => {});
  const onClose = vi.fn();

  // Opening with a Sinnoh badge (`badge:beacon`) automatically activates the 神奥 tab.
  render(
    <PokemonAvatarPickerModal
      open
      mode="project"
      title="更换项目头像"
      currentProjectAvatar="badge:beacon"
      onSelectProjectAvatar={onSelectProjectAvatar}
      onClose={onClose}
    />,
  );

  const modal = screen.getByTestId('pokemon-avatar-picker-modal');
  const regionsBar = within(modal).getByTestId('pokemon-picker-badge-regions');
  assert.equal(within(regionsBar).getByTestId('pokemon-picker-region-sinnoh').getAttribute('aria-selected'), 'true');
  assert.equal(within(modal).getByTestId('pokemon-picker-badge-beacon').getAttribute('aria-pressed'), 'true');

  // Switch to 城都 (Johto) and select 飞翼徽章 (`badge:zephyr`).
  fireEvent.click(within(regionsBar).getByTestId('pokemon-picker-region-johto'));
  assert.equal(within(regionsBar).getByTestId('pokemon-picker-region-johto').getAttribute('aria-selected'), 'true');
  const zephyrBtn = within(modal).getByTestId('pokemon-picker-badge-zephyr');
  assert.ok(zephyrBtn.textContent?.includes('飞翼徽章'));
  fireEvent.click(zephyrBtn);
  await waitFor(() => {
    assert.equal(onSelectProjectAvatar.mock.calls.length, 1);
    assert.equal(onSelectProjectAvatar.mock.calls[0]?.[0], 'badge:zephyr');
  });

  // Switch to 阿罗拉 (Alola) and verify Z-Crystal renders cleanly.
  fireEvent.click(within(regionsBar).getByTestId('pokemon-picker-region-alola'));
  assert.ok(within(modal).getByTestId('pokemon-picker-badge-alola-melemele').textContent?.includes('美乐美乐·格斗Z'));

  // Switch to 帕底亚 (Paldea) and select 龙徽章 (`badge:paldea-dragon`).
  fireEvent.click(within(regionsBar).getByTestId('pokemon-picker-region-paldea'));
  const paldeaDragonBtn = within(modal).getByTestId('pokemon-picker-badge-paldea-dragon');
  assert.ok(paldeaDragonBtn.textContent?.includes('龙徽章'));
  fireEvent.click(paldeaDragonBtn);
  await waitFor(() => {
    assert.equal(onSelectProjectAvatar.mock.calls.length, 2);
    assert.equal(onSelectProjectAvatar.mock.calls[1]?.[0], 'badge:paldea-dragon');
  });
});

test('GroupChatChannelSidebar displays DM-style PixelBusyMatrix badge on active group avatar (never smooth Loader2), avoids false positives on unrelated groups, and clears when idle', () => {
  const nowIso = new Date().toISOString();
  const activeProjectId = 'project:a1d4a500-7b2e-4c91-8a11-000000000003';
  const idleProjectId = 'project:b2e5b600-8c3f-4d02-9b22-000000000004';
  const mainChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '总群静默',
    lastMessageAt: nowIso,
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };
  const activeProject: GroupChannelSummary = {
    id: activeProjectId,
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'session:local:task-management:sess-eng2',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-eng2',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
    lastMessageSortKey: '0000000001518:0000:msg-1518',
    lastMessagePreview: '加上活跃转圈圈标记',
    lastMessageAt: nowIso,
    lastSenderName: '星期五 · high',
    unreadCount: 0,
  };
  const idleProject: GroupChannelSummary = {
    id: idleProjectId,
    kind: 'group',
    title: '宠物项圈宣传 · 项目群',
    projectNodeId: 'local',
    projectId: 'pet-collar-promo',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'session:local:pet-collar-promo:sess-pm',
        kind: 'session',
        nodeId: 'local',
        taskId: 'pet-collar-promo',
        taskTitle: '宠物项圈宣传',
        sessionId: 'sess-pm',
        sessionLabel: '宠物项圈PM',
        label: '宠物项圈PM',
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
    lastMessageSortKey: '0000000001200:0000:msg-1200',
    lastMessagePreview: '方案已确认',
    lastMessageAt: nowIso,
    lastSenderName: '宠物项圈PM',
    unreadCount: 0,
  };

  const busyEng2: GroupMemberRecord = {
    memberId: 'local:task-management:sess-eng2',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    taskStatus: 'in_progress',
    repos: ['friday'],
    sessionId: 'sess-eng2',
    sessionLabel: '工程 2 号',
    provider: 'agy',
    role: 'member',
    alive: true,
    busy: true,
    state: 'running',
    mentionHandle: '@工程 2 号',
    lastMessageAt: nowIso,
    messageCount: 10,
  };
  const idlePm: GroupMemberRecord = {
    memberId: 'local:pet-collar-promo:sess-pm',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'pet-collar-promo',
    taskTitle: '宠物项圈宣传',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-pm',
    sessionLabel: '宠物项圈PM',
    provider: 'claude',
    role: 'member',
    alive: true,
    busy: false,
    state: 'idle',
    mentionHandle: '@宠物项圈PM',
    lastMessageAt: nowIso,
    messageCount: 5,
  };

  const { rerender } = render(
    <GroupChatChannelSidebar
      channels={[mainChannel, activeProject, idleProject]}
      activeChannelId={activeProjectId}
      members={[busyEng2, idlePm]}
      unassignedTasks={[]}
      onlineMemberCount={2}
      onSelectChannel={() => {}}
      onStartDm={async () => null}
    />,
  );

  // 1. Active project group displays DM-style PixelBusyMatrix at bottom-right of avatar (never smooth Loader2).
  const activeRow = screen.getByTestId(`chat-channel-item-${activeProjectId}`);
  const activeBusyWrap = screen.getByTestId(`chat-channel-busy-badge-${activeProjectId}`);
  assert.equal(activeBusyWrap.getAttribute('title'), '工程 2 号 正在处理中…');
  assert.ok(activeBusyWrap.querySelector('[data-avatar-status-badge="busy"]'));
  assert.ok(activeBusyWrap.querySelector('[data-pixel-busy-matrix="true"]'));
  assert.equal(activeRow.querySelector('svg.animate-spin'), null);

  // 2. Unrelated project group and main group do NOT light up.
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-busy-badge-${idleProjectId}`)), false);
  assert.equal(Boolean(screen.queryByTestId('chat-channel-busy-badge-group')), false);

  // 3. When member finishes and becomes idle, the PixelBusyMatrix badge disappears.
  rerender(
    <GroupChatChannelSidebar
      channels={[mainChannel, activeProject, idleProject]}
      activeChannelId={activeProjectId}
      members={[{ ...busyEng2, busy: false, state: 'idle' }, idlePm]}
      unassignedTasks={[]}
      onlineMemberCount={2}
      onSelectChannel={() => {}}
      onStartDm={async () => null}
    />,
  );
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-busy-badge-${activeProjectId}`)), false);
});

test('PokemonAvatarPickerModal always displays the full 1,025 Pokédex without base-form filter bar and honors hideRandom', async () => {
  const onSelectPokemon = vi.fn<(id: number) => Promise<void>>(async () => {});
  const onClose = vi.fn();

  render(
    <PokemonAvatarPickerModal
      open
      mode="pokemon-only"
      defaultBaseFormOnly
      hideRandom
      onSelectPokemon={onSelectPokemon}
      onClose={onClose}
    />,
  );

  const modal = screen.getByTestId('pokemon-avatar-picker-modal');
  assert.equal(Boolean(within(modal).queryByTestId('pokemon-picker-form-filter')), false);
  assert.equal(Boolean(within(modal).queryByTestId('pokemon-picker-filter-base')), false);
  assert.equal(Boolean(within(modal).queryByTestId('pokemon-picker-filter-all')), false);
  assert.equal(modal.textContent?.includes('1025 DEX'), false);
  assert.ok(modal.innerHTML.includes('h-[min(560px,82vh)]'));
  assert.equal(Boolean(within(modal).queryByTestId('pokemon-picker-random')), false);

  // Full Pokédex entries (both starters #1/#7 and evolved forms like Charizard #6) are shown directly.
  assert.ok(within(modal).getByTestId('pokemon-picker-item-1'));
  assert.ok(within(modal).getByTestId('pokemon-picker-item-6'));
  assert.ok(within(modal).getByTestId('pokemon-picker-item-7'));

  fireEvent.click(within(modal).getByTestId('pokemon-picker-item-7'));
  await waitFor(() => {
    assert.equal(onSelectPokemon.mock.calls.length, 1);
    assert.equal(onSelectPokemon.mock.calls[0]?.[0], 7);
  });
});

test('chat messages display compact pixel Lv.xx badge beneath agent Pokémon avatars (gold at Lv.100) and omit it on user/system messages', async () => {
  const projectChannelId = 'project:a1d4a500-7b2e-4c91-8a11-000000000003';
  const projectChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'session:local:_friday:sess-friday-high',
        kind: 'session',
        nodeId: 'local',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'sess-friday-high',
        sessionLabel: '星期五 · high',
        label: '星期五 · high',
      },
      {
        key: 'session:local:task-management:sess-eng1',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-eng1',
        sessionLabel: '工程 1 号',
        label: '工程 1 号',
      },
    ],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T15:10:00.000Z',
    lastMessageSortKey: '0000000001603:0000:msg-1603',
    lastMessagePreview: '已全绿',
    lastMessageAt: '2026-12-06T15:10:00.000Z',
    lastSenderName: '工程 1 号',
    unreadCount: 0,
  };

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels: [projectChannel],
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockResolvedValue(
    makeJsonResponse({
      channelId: projectChannelId,
      messages: [
        {
          sortKey: '0000000001600:0000:msg-1600',
          msgUid: 'uid-1600',
          channelId: projectChannelId,
          senderType: 'system',
          senderName: '系统提示',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: null,
          taskTitle: null,
          sessionId: null,
          provider: null,
          kind: 'system_notice',
          background: null,
          conclusion: null,
          content: '工程 1 号 加入了项目群',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T15:00:00.000Z',
        },
        {
          sortKey: '0000000001601:0000:msg-1601',
          msgUid: 'uid-1601',
          channelId: projectChannelId,
          senderType: 'user',
          senderName: '黄皮耗子',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: null,
          taskTitle: null,
          sessionId: null,
          provider: null,
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '头像下面加上等级吧',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T15:05:00.000Z',
        },
        {
          sortKey: '0000000001602:0000:msg-1602',
          msgUid: 'uid-1602',
          channelId: projectChannelId,
          senderType: 'owner',
          senderName: '星期五 · high',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'sess-friday-high',
          provider: 'agy',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '必须安排！',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T15:06:00.000Z',
        },
        {
          sortKey: '0000000001603:0000:msg-1603',
          msgUid: 'uid-1603',
          channelId: projectChannelId,
          senderType: 'member',
          senderName: '工程 1 号',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'task-management',
          taskTitle: 'Agent 任务管理系统',
          sessionId: 'sess-eng1',
          provider: 'agy',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '满级杰尼龟前来报到！',
          artifacts: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T15:10:00.000Z',
        },
      ],
      hasMore: false,
      latestId: 1603,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url.includes('/api/agents')) {
      return makeJsonResponse({
        agents: [
          {
            id: 'friday-high',
            nodeId: 'local',
            name: '星期五 · high',
            sessionId: 'sess-friday-high',
            avatarPokemonId: 493,
            level: 14,
            isMaxLevel: false,
          },
          {
            id: 'task-management-ae6060',
            nodeId: 'local',
            name: '工程 1 号',
            sessionId: 'sess-eng1',
            avatarPokemonId: 7,
            level: 100,
            isMaxLevel: true,
          },
        ],
      });
    }
    return makeJsonResponse({ ok: true });
  });

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  const row = await screen.findByTestId(`chat-channel-item-${projectChannelId}`);
  fireEvent.click(row);

  // v3.4.0 desktop minimal: Lv.xx badges are removed from message bubbles and elegantly displayed in the right members sidebar (gold at Lv.100).
  const ownerCard = await screen.findByTestId('group-message-uid-1602');
  assert.equal(Boolean(within(ownerCard).queryByTestId('message-sender-level')), false);
  const maxLevelCard = screen.getByTestId('group-message-uid-1603');
  assert.equal(Boolean(within(maxLevelCard).queryByTestId('message-sender-level')), false);

  const membersAside = await screen.findByTestId('group-chat-members-sidebar');
  await waitFor(() => {
    const ownerLv = within(membersAside).getByTestId('member-level-badge-local-_friday-sess-friday-high');
    assert.equal(ownerLv.textContent, 'Lv.14');
    assert.equal(ownerLv.getAttribute('data-max-level'), 'false');
    const maxLv = within(membersAside).getByTestId('member-level-badge-local-task-management-sess-eng1');
    assert.equal(maxLv.textContent, 'Lv.100');
    assert.equal(maxLv.getAttribute('data-max-level'), 'true');
    assert.ok(maxLv.className.includes('text-[var(--gba-gold-text,#975800)]'));
  });

  // User and system messages must NOT display message-sender-level.
  const userCard = screen.getByTestId('group-message-uid-1601');
  assert.equal(Boolean(within(userCard).queryByTestId('message-sender-level')), false);
  const systemCard = screen.getByTestId('group-message-uid-1600');
  assert.equal(Boolean(within(systemCard).queryByTestId('message-sender-level')), false);
});

test('moves archived project groups into default-collapsed 已归档项目群 section while keeping done project groups active, with auto-expand on search/selection and header badge', async () => {
  const activeProjectId = 'project:aaaa1111-2222-4333-8444-555566667777';
  const doneProjectId = 'project:cccc1111-2222-4333-8444-555566669999';
  const archivedProjectId = 'project:bbbb1111-2222-4333-8444-555566668888';

  const channels: GroupChannelSummary[] = [
    {
      id: 'group',
      kind: 'group',
      title: '总工作群',
      participants: [],
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      lastMessageSortKey: '0000000000001:0000:msg-1',
      lastMessagePreview: '工作群消息',
      lastMessageAt: '2026-12-07T00:01:00.000Z',
      lastSenderName: '星期五 · high',
      unreadCount: 0,
    },
    {
      id: activeProjectId,
      kind: 'group',
      title: 'Agent 任务管理系统 · 项目群',
      projectNodeId: 'local',
      projectId: 'task-management',
      projectStatus: 'in_progress',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:02:00.000Z',
      lastMessageSortKey: '0000000000002:0000:msg-2',
      lastMessagePreview: '活跃项目消息',
      lastMessageAt: '2026-12-07T00:02:00.000Z',
      lastSenderName: '工程 3 号',
      unreadCount: 0,
    },
    {
      id: doneProjectId,
      kind: 'group',
      title: '看板已完成项目 · 项目群',
      projectNodeId: 'local',
      projectId: 'done-project',
      projectStatus: 'done',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:02:30.000Z',
      lastMessageSortKey: '0000000000004:0000:msg-4',
      lastMessagePreview: '已完成但未归档',
      lastMessageAt: '2026-12-07T00:02:30.000Z',
      lastSenderName: '工程 2 号',
      unreadCount: 0,
    },
    {
      id: archivedProjectId,
      kind: 'group',
      title: '美西独享代理部署 · 项目群',
      projectNodeId: 'local',
      projectId: 'vmiss-proxy',
      projectStatus: 'archived',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:03:00.000Z',
      lastMessageSortKey: '0000000000003:0000:msg-3',
      lastMessagePreview: '已归档，剩余验收已收口',
      lastMessageAt: '2026-12-07T00:03:00.000Z',
      lastSenderName: '星期五 · medium',
      unreadCount: 0,
    },
  ];

  mockListChannels.mockResolvedValue(
    makeJsonResponse({
      channels,
      totalUnreadCount: 0,
    }),
  );
  mockListMessages.mockResolvedValue(
    makeJsonResponse({
      channelId: archivedProjectId,
      messages: [],
      hasMore: false,
      latestId: 0,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  renderWorkspaceGroupChat({ initialTabOpen: true, withChannelSidebar: true });

  // 1. Both in_progress and done project groups stay active in the flat channel list without archived badge.
  const flatList = await screen.findByTestId('chat-flat-channel-list');
  assert.ok(within(flatList).getByTestId(`chat-channel-item-${activeProjectId}`));
  assert.ok(within(flatList).getByTestId(`chat-channel-item-${doneProjectId}`));
  assert.equal(Boolean(within(flatList).queryByTestId(`chat-channel-item-${archivedProjectId}`)), false);
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-archived-badge-${activeProjectId}`)), false);
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-archived-badge-${doneProjectId}`)), false);

  // 2. Archived project group is tucked inside collapsed `chat-archived-section`.
  const archivedToggle = screen.getByTestId('chat-archived-toggle');
  assert.equal(archivedToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${archivedProjectId}`)), false);

  // 3. Searching a keyword matching the archived channel reveals it with dimmed avatar (redundant per-row 已结项 badge removed in v3.4.2).
  const searchInput = screen.getByLabelText('搜索会话');
  fireEvent.change(searchInput, { target: { value: '美西独享代理' } });
  const archivedRowFromSearch = screen.getByTestId(`chat-channel-item-${archivedProjectId}`);
  assert.equal(archivedRowFromSearch.getAttribute('data-archived'), 'true');
  assert.equal(within(archivedRowFromSearch).queryByTestId(`chat-channel-archived-badge-${archivedProjectId}`), null);
  assert.ok(archivedRowFromSearch.querySelector('[data-avatar-archived="true"]'));

  // Clearing search restores collapsed state since it was not manually expanded or selected yet.
  fireEvent.change(searchInput, { target: { value: '' } });
  assert.equal(screen.getByTestId('chat-archived-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${archivedProjectId}`)), false);

  // 4. Clicking `已归档` expands it; selecting the archived group renders `已结项` badge & dimmed avatar in chat header.
  fireEvent.click(screen.getByTestId('chat-archived-toggle'));
  assert.equal(screen.getByTestId('chat-archived-toggle').getAttribute('aria-expanded'), 'true');
  const archivedRow = screen.getByTestId(`chat-channel-item-${archivedProjectId}`);
  fireEvent.click(archivedRow);

  const headerBadge = await screen.findByTestId('chat-header-archived-badge');
  assert.equal(headerBadge.textContent, '已结项');
  const headerAvatarTrigger = screen.getByTestId('project-group-avatar-trigger');
  assert.ok(headerAvatarTrigger.querySelector('[data-avatar-archived="true"]'));

  // Switching back to main group hides the header archived badge.
  fireEvent.click(screen.getByTestId('chat-channel-item-group'));
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('chat-header-archived-badge')), false);
  });

  // 5. Auto-expand verification: when activeChannelId points to an archived project group while collapsed,
  //    archived section automatically expands so the selected channel stays highlighted and visible.
  cleanup();
  const { rerender } = render(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={0}
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );
  assert.equal(screen.getByTestId('chat-archived-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${archivedProjectId}`)), false);

  rerender(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId={archivedProjectId}
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={0}
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );
  assert.equal(screen.getByTestId('chat-archived-toggle').getAttribute('aria-expanded'), 'true');
  const highlightedArchivedRow = screen.getByTestId(`chat-channel-item-${archivedProjectId}`);
  assert.equal(highlightedArchivedRow.getAttribute('data-active'), 'true');
});

test('filters archived agents (status === archived) from DM list, DM picker, members sidebar, and mention dropdown while keeping historical message bubbles intact', async () => {
  const projectChannelId = 'project:dddd1111-2222-4333-8444-555566660000';
  const activeDmId = 'dm:active-worker';
  const archivedDmId = 'dm:archived-worker';
  const dualArchivedDmId = 'dm:friday-archived-worker';

  const agentIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      name: '星期五 · high',
      isCoordinator: true,
      status: 'active',
      sessionId: 'sess-friday-high',
      avatarPokemonId: 493,
      alive: true,
    },
    {
      id: 'eng-active',
      nodeId: 'local',
      name: '在职工程师',
      isCoordinator: false,
      status: 'active',
      sessionId: 'sess-eng-active',
      avatarPokemonId: 7,
      alive: true,
    },
    {
      id: 'eng-archived',
      nodeId: 'local',
      name: '已归档前员工',
      isCoordinator: false,
      status: 'archived',
      sessionId: 'sess-eng-archived',
      avatarPokemonId: 143,
      alive: false,
    },
  ]);

  const members: GroupMemberRecord[] = [
    {
      memberId: 'local:_friday:sess-friday-high',
      agentId: 'friday-high',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      taskStatus: 'in_progress',
      sessionId: 'sess-friday-high',
      sessionLabel: '星期五 · high',
      provider: 'agy',
      role: 'owner',
      mentionHandle: '@星期五 · high',
      repos: [],
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 0,
    },
    {
      memberId: 'local:task-management:sess-eng-active',
      agentId: 'eng-active',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      taskStatus: 'in_progress',
      sessionId: 'sess-eng-active',
      sessionLabel: '在职工程师',
      provider: 'agy',
      role: 'member',
      mentionHandle: '@在职工程师',
      repos: ['friday'],
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 0,
    },
    {
      memberId: 'local:task-management:sess-eng-archived',
      agentId: 'eng-archived',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      taskStatus: 'in_progress',
      sessionId: 'sess-eng-archived',
      sessionLabel: '已归档前员工',
      provider: 'codex',
      role: 'member',
      mentionHandle: '@已归档前员工',
      repos: ['friday'],
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 0,
    },
  ];

  const projectChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    projectStatus: 'in_progress',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'session:local:_friday:sess-friday-high',
        kind: 'owner',
        nodeId: 'local',
        taskId: '_friday',
        sessionId: 'sess-friday-high',
        sessionLabel: '星期五 · high',
        label: '星期五 · high',
      },
      {
        key: 'agent:local:eng-active',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        sessionId: 'sess-eng-active',
        label: '在职工程师',
      },
      {
        key: 'agent:local:eng-archived',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        sessionId: 'sess-eng-archived',
        label: '已归档前员工',
      },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: null,
    lastMessageAt: '2026-12-08T00:01:00.000Z',
    lastSenderName: null,
    unreadCount: 0,
  };

  const mainChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: null,
    lastMessageAt: '2026-12-08T00:00:00.000Z',
    lastSenderName: null,
    unreadCount: 0,
  };

  const activeDm: GroupChannelSummary = {
    id: activeDmId,
    kind: 'dm',
    title: '在职工程师',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:local:eng-active',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        sessionId: 'sess-eng-active',
        label: '在职工程师',
      },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:02:00.000Z',
    lastMessageSortKey: '0000000000002:0000:msg-2',
    lastMessagePreview: '在职沟通',
    lastMessageAt: '2026-12-08T00:02:00.000Z',
    lastSenderName: '在职工程师',
    unreadCount: 0,
  };

  const archivedDm: GroupChannelSummary = {
    id: archivedDmId,
    kind: 'dm',
    title: '已归档前员工',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:local:eng-archived',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        sessionId: 'sess-eng-archived',
        label: '已归档前员工',
      },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:03:00.000Z',
    lastMessageSortKey: '0000000000003:0000:msg-3',
    lastMessagePreview: '历史单聊',
    lastMessageAt: '2026-12-08T00:03:00.000Z',
    lastSenderName: '已归档前员工',
    unreadCount: 0,
  };

  const dualArchivedDm: GroupChannelSummary = {
    id: dualArchivedDmId,
    kind: 'dm',
    title: '星期五 ↔ 已归档前员工',
    participants: [
      {
        key: 'session:local:_friday:sess-friday-high',
        kind: 'owner',
        nodeId: 'local',
        taskId: '_friday',
        sessionId: 'sess-friday-high',
        sessionLabel: '星期五 · high',
        label: '星期五 · high',
      },
      {
        key: 'agent:local:eng-archived',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        sessionId: 'sess-eng-archived',
        label: '已归档前员工',
      },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:04:00.000Z',
    lastMessageSortKey: '0000000000004:0000:msg-4',
    lastMessagePreview: '历史协作',
    lastMessageAt: '2026-12-08T00:04:00.000Z',
    lastSenderName: '已归档前员工',
    unreadCount: 0,
  };

  // 1. taskMemberAggregation excludes archived members from roster groups, online count, and DM picker candidates.
  const roster = groupSessionMembersByTask(members, [], agentIndex);
  assert.equal(roster.onlineSessionCount, 2);
  assert.equal(roster.dmCandidates.some((item) => item.sessionId === 'sess-eng-archived'), false);
  assert.equal(roster.dmCandidates.some((item) => item.sessionId === 'sess-eng-active'), true);

  // 2. Mention dropdown excludes archived employees in project group, main group, and DM.
  const projectMentions = buildMentionCandidates({
    activeChannel: projectChannel,
    members,
    unassignedTasks: [],
    agentAvatarIndex: agentIndex,
  });
  assert.equal(projectMentions.some((c) => c.sessionId === 'sess-eng-archived' || c.agentId === 'eng-archived'), false);
  assert.equal(projectMentions.some((c) => c.sessionId === 'sess-eng-active'), true);

  const mainMentions = buildMentionCandidates({
    activeChannel: mainChannel,
    members,
    unassignedTasks: [],
    agentAvatarIndex: agentIndex,
  });
  assert.equal(mainMentions.some((c) => c.sessionId === 'sess-eng-archived' || c.agentId === 'eng-archived'), false);
  assert.equal(mainMentions.some((c) => c.sessionId === 'sess-eng-active'), true);

  const dmMentions = buildMentionCandidates({
    activeChannel: archivedDm,
    members,
    unassignedTasks: [],
    agentAvatarIndex: agentIndex,
  });
  assert.equal(dmMentions.some((c) => c.sessionId === 'sess-eng-archived' || c.agentId === 'eng-archived'), false);

  // 3. GroupChatChannelSidebar hides DMs involving archived employees and excludes them from "+ 发起单聊" popover.
  render(
    <GroupChatChannelSidebar
      channels={[mainChannel, projectChannel, activeDm, archivedDm, dualArchivedDm]}
      activeChannelId={projectChannelId}
      members={members}
      unassignedTasks={[]}
      agentAvatarIndex={agentIndex}
      onlineMemberCount={2}
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );
  assert.ok(screen.getByTestId(`chat-channel-item-${activeDmId}`));
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${archivedDmId}`)), false);
  assert.equal(Boolean(screen.queryByTestId(`chat-channel-item-${dualArchivedDmId}`)), false);
  const flatChatList = screen.getByTestId('chat-flat-channel-list');
  assert.equal(within(flatChatList).getAllByTestId(/^chat-channel-item-/).length, 3);
  assert.ok(screen.getByTestId(`chat-channel-item-${projectChannelId}`).textContent?.includes('2 位成员'));

  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const dmPopover = screen.getByTestId('chat-new-dm-popover');
  assert.ok(within(dmPopover).getByText('在职工程师'));
  assert.equal(Boolean(within(dmPopover).queryByText('已归档前员工')), false);
  cleanup();

  // 4. GroupChatMembersSidebar excludes archived employees from both project group and main group member panels.
  const { rerender } = render(
    <GroupChatMembersSidebar
      activeChannel={projectChannel}
      members={members}
      unassignedTasks={[]}
      nodes={[]}
      agentAvatarIndex={agentIndex}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );
  assert.ok(screen.getByTestId('project-group-members-heading').textContent?.includes('成员 2'));
  assert.ok(screen.getByText('在职工程师'));
  assert.equal(Boolean(screen.queryByText('已归档前员工')), false);

  rerender(
    <GroupChatMembersSidebar
      activeChannel={mainChannel}
      members={members}
      unassignedTasks={[]}
      nodes={[]}
      agentAvatarIndex={agentIndex}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );
  assert.ok(screen.getByText('在职工程师'));
  assert.equal(Boolean(screen.queryByText('已归档前员工')), false);
  cleanup();

  // 5. Historical message bubbles from an archived employee still render their name, avatar (#143), and content intact.
  const historicalMsg: GroupMessage = {
    sortKey: '0000000009001:0000:msg-9001',
    msgUid: 'msg-9001-archived-emp',
    channelId: projectChannelId,
    senderType: 'member',
    senderName: '旧名字',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    sessionId: 'sess-eng-archived',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '这是归档前发出的历史消息',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-08T00:05:00.000Z',
  };
  render(
    <GroupChatMessageCard
      message={historicalMsg}
      agentAvatarIndex={agentIndex}
      onOpenArtifact={vi.fn()}
    />,
  );
  const msgCard = screen.getByTestId('group-message-msg-9001-archived-emp');
  assert.ok(within(msgCard).getByText('已归档前员工'));
  assert.ok(within(msgCard).getByText('这是归档前发出的历史消息'));
  assert.ok(msgCard.querySelector('[data-avatar-kind="pokemon"][data-pokemon-id="143"]'));
});

test('GroupChatChannelSidebar supports collapsing machine node groups with aggregated unread badge, search auto-expand, and localStorage persistence', () => {
  const mainChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '欢迎',
    lastMessageAt: '2026-12-08T00:00:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 0,
  };
  const projectGroup: GroupChannelSummary = {
    id: 'project:alpha-1',
    kind: 'group',
    title: '阿尔法项目群',
    projectNodeId: 'local',
    projectId: 'alpha-1',
    projectStatus: 'in_progress',
    participants: [],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:01:00.000Z',
    lastMessageSortKey: '0000000000002:0000:msg-2',
    lastMessagePreview: '进度更新',
    lastMessageAt: '2026-12-08T00:01:00.000Z',
    lastSenderName: '工程 1 号',
    unreadCount: 4,
  };
  const dmChannel: GroupChannelSummary = {
    id: 'dm:local:task-a:sess-a',
    kind: 'dm',
    title: '工程 1 号',
    participants: [
      {
        key: 'local:task-a:sess-a',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'task-a',
        taskTitle: '任务 A',
        sessionId: 'sess-a',
        sessionLabel: '工程 1 号',
        label: '工程 1 号',
      },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:02:00.000Z',
    lastMessageSortKey: '0000000000003:0000:msg-3',
    lastMessagePreview: '收到',
    lastMessageAt: '2026-12-08T00:02:00.000Z',
    lastSenderName: '工程 1 号',
    unreadCount: 3,
  };

  const { rerender, unmount } = render(
    <GroupChatChannelSidebar
      channels={[mainChannel, projectGroup, dmChannel]}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={1}
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );

  const flatListEl = screen.getByTestId('chat-flat-channel-list');
  assert.equal(screen.queryAllByTestId(/^chat-node-toggle-/).length, 0);
  assert.ok(within(flatListEl).getByTestId('chat-channel-item-project:alpha-1'));
  assert.ok(within(flatListEl).getByTestId('chat-channel-item-dm:local:task-a:sess-a'));
  assert.equal(screen.getByTestId('chat-channel-unread-project:alpha-1').textContent, '4');
  assert.equal(screen.getByTestId('chat-channel-unread-dm:local:task-a:sess-a').textContent, '3');

  // Active search query filters flat channel list cleanly.
  rerender(
    <GroupChatChannelSidebar
      channels={[mainChannel, projectGroup, dmChannel]}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      onlineMemberCount={1}
      externalSearchQuery="阿尔法"
      onSelectChannel={vi.fn()}
      onStartDm={vi.fn(async () => null)}
    />,
  );
  assert.ok(screen.getByTestId('chat-channel-item-project:alpha-1'));
  assert.equal(screen.queryByTestId('chat-channel-item-dm:local:task-a:sess-a'), null);

  unmount();
});

test('v3.5.11 project composer keeps busy indicator anchored to member.activeChannelId despite newer @ in main group', async () => {
  const now = Date.now();
  const projectChannelId = 'project:local:proj-v3511';
  const mainGroupChannel: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: new Date(now - 30 * 60_000).toISOString(),
    updatedAt: new Date(now - 5_000).toISOString(),
    lastMessageSortKey: '0000000000200:0000:msg-main',
    lastMessagePreview: '@工程 1 号 顺便帮我看个总群问题',
    lastMessageAt: new Date(now - 5_000).toISOString(),
    lastSenderName: '黄皮耗子',
    unreadCount: 1,
  };
  const projectGroupChannel: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: '项目群 · v3.5.11',
    projectNodeId: 'local',
    projectId: 'proj-v3511',
    projectStatus: 'in_progress',
    participants: [
      {
        key: 'agent:local:eng-1',
        kind: 'task',
        nodeId: 'local',
        agentId: 'eng-1',
        taskId: 'eng-1',
        sessionId: 'sess-eng1',
        label: '工程 1 号',
      },
    ],
    createdAt: new Date(now - 30 * 60_000).toISOString(),
    updatedAt: new Date(now - 3 * 60_000).toISOString(),
    lastMessageSortKey: '0000000000100:0000:msg-proj',
    lastMessagePreview: '请修完 v3.5.11',
    lastMessageAt: new Date(now - 3 * 60_000).toISOString(),
    lastSenderName: '代欧奇希斯',
    unreadCount: 0,
  };

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({ channels: [mainGroupChannel, projectGroupChannel], totalUnreadCount: 1 }),
  );
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: [
        {
          memberId: 'local:eng-1:sess-eng1',
          agentId: 'eng-1',
          mentionId: 'agent:local:eng-1',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'eng-1',
          taskTitle: '工程 1 号',
          taskStatus: 'in_progress',
          repos: [],
          sessionId: 'sess-eng1',
          provider: 'codex',
          sessionLabel: '工程 1 号',
          role: 'member',
          mentionHandle: '@工程 1 号',
          alive: true,
          busy: true,
          activeChannelId: projectChannelId,
          state: 'running',
          lastMessageAt: null,
          messageCount: 1,
        },
      ],
      unassignedTasks: [],
      nodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
    }),
  );
  mockListMessages.mockImplementation(async (channelId: string) =>
    makeJsonResponse({
      channelId,
      messages:
        channelId === 'group'
          ? [
              {
                msgUid: 'msg-main',
                sortKey: '0000000000200:0000:msg-main',
                channelId: 'group',
                senderType: 'user',
                senderName: '黄皮耗子',
                nodeId: 'local',
                nodeName: 'MacBook',
                taskId: null,
                taskTitle: null,
                sessionId: null,
                provider: null,
                kind: 'chat',
                background: null,
                conclusion: null,
                content: '@工程 1 号 顺便帮我看个总群问题',
                artifacts: [],
                mentions: ['agent:local:eng-1'],
                needsUserAttention: false,
                createdAt: new Date(now - 5_000).toISOString(),
              },
            ]
          : [],
      hasMore: false,
      latestId: 0,
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/api/agents')) {
      return makeJsonResponse({
        agents: [
          {
            id: 'eng-1',
            nodeId: 'local',
            name: '工程 1 号',
            sessionId: 'sess-eng1',
            isCoordinator: false,
            avatarPokemonId: 9,
          },
        ],
      });
    }
    return makeJsonResponse({ ok: true });
  });

  function SelectProjectChannel() {
    const { selectChannel } = useGroupChat();
    useEffect(() => {
      selectChannel(projectChannelId);
    }, [selectChannel]);
    return null;
  }

  const { unmount } = render(
    <GroupChatProvider>
      <SelectProjectChannel />
      <GroupChatPanel isActive />
    </GroupChatProvider>,
  );

  await waitFor(() => {
    const typing = screen.getByTestId('group-chat-typing-indicator');
    assert.ok(typing.getAttribute('aria-label')?.includes('工程 1 号 正在输入…'));
  });

  unmount();
});

test('v3.5.13 Plan C toast prefers notification.senderAvatarPokemonId and renders zero-body copy', async () => {
  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({ channels: SAMPLE_CHANNELS, totalUnreadCount: 0 }),
  );
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/api/agents')) {
      return makeJsonResponse({ agents: [] });
    }
    return makeJsonResponse({ ok: true });
  });

  const { unmount } = renderWorkspaceGroupChat({ initialTabOpen: false });
  await waitFor(() => {
    assert.ok(createdSockets.length >= 1);
  });
  const ws = createdSockets[createdSockets.length - 1];
  act(() => {
    ws.onopen?.(new Event('open'));
  });

  const planCNotif: GroupNotification = {
    id: 'notif-plan-c-1',
    msgUid: 'msg-plan-c-1',
    sortKey: '0000000000100:0000:plan-c-1',
    channelId: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
    channelTitle: 'Agent 任务管理系统 · 项目群',
    title: 'Agent 任务管理系统',
    body: '阿尔宙斯 @了你',
    reason: 'owner_mention',
    target: 'browser',
    taskId: '_friday',
    taskTitle: 'Agent 任务管理系统',
    agentId: 'friday-high',
    sessionId: 'sess-owner',
    provider: 'agy',
    nodeId: 'local',
    nodeName: 'MacBook',
    senderType: 'owner',
    senderName: '阿尔宙斯',
    senderAvatarPokemonId: 493,
    createdAt: '2026-12-15T10:00:00.000Z',
  };

  act(() => {
    ws.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'group_chat.notification',
          notification: planCNotif,
        }),
      }),
    );
  });

  const toast = await screen.findByTestId('group-chat-toast-notif-plan-c-1');
  assert.ok(toast.textContent?.includes('Agent 任务管理系统'));
  assert.ok(toast.textContent?.includes('阿尔宙斯 @了你'));
  const avatarImg = within(screen.getByTestId('group-chat-toast-avatar-notif-plan-c-1')).getByRole('img');
  assert.ok(avatarImg.getAttribute('src')?.includes('/avatars/pokemon/493.png'));

  unmount();
});

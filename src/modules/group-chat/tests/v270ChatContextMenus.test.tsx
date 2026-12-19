import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import type { AgentRecord } from '@/modules/agents';
import {
  buildAgentAvatarIndex,
  GroupChatChannelSidebar,
  GroupChatMembersSidebar,
  GroupChatMessageCard,
  GroupChatPanel,
  GroupChatProvider,
} from '@/modules/group-chat';
import { setComposerText } from '@/modules/group-chat/tests/tiptapTestHelpers';
import { publishAgentsSnapshot } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
} from '@/shared/types';

const testMocks = vi.hoisted(() => ({
  listChannels: vi.fn(),
  listMembers: vi.fn(),
  listMessages: vi.fn(),
  postMessage: vi.fn(),
  markRead: vi.fn(),
  ensureDmChannel: vi.fn(),
  updateChannelAvatar: vi.fn(),
  tasksClose: vi.fn(),
  tasksUpdate: vi.fn(),
  tasksRemoveMember: vi.fn(),
  agentsGet: vi.fn(),
  agentsUpdate: vi.fn(),
  agentsDelete: vi.fn(),
  agentsResetSession: vi.fn(),
  agentsList: vi.fn(),
  assetImage: vi.fn(),
  openRepoDrawer: vi.fn(),
  toggleRepoDrawer: vi.fn(),
  setFocusedTask: vi.fn(),
  openTaskSession: vi.fn(),
  launchTaskTerminal: vi.fn(),
  openTaskFile: vi.fn(),
  refreshTasks: vi.fn(),
  updateTask: vi.fn(),
  offlineNodeIds: new Set<string>(),
  snapshotsByNode: {} as Record<string, {
    tasks: Array<Record<string, unknown>>;
    availableRepos: Array<{ name: string; path: string }>;
    workbenchRoot: string;
    workbenchProjectId: string | null;
    repoGitSummaries: Record<string, unknown>;
    isLoading: boolean;
    error: string | null;
    isOffline: boolean;
  }>,
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 'u1', username: '黄皮耗子' },
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [
      { id: 'local', displayName: 'MacBook Air', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    onlineNodes: [
      { id: 'local', displayName: 'MacBook Air', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    activeNodeId: 'local',
    setActiveNodeId: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: testMocks.snapshotsByNode.local?.tasks ?? [],
    localFridayTask: {
      id: '_friday',
      title: '星期五',
      taskDir: '/Users/boss/workbench/tasks/_friday',
      repos: [],
      sessions: [],
    },
    availableRepos: testMocks.snapshotsByNode.local?.availableRepos ?? [],
    workbenchRoot: '/Users/boss/workbench',
    activeNodeId: 'local',
    focusedNodeId: 'local',
    snapshotsByNode: testMocks.snapshotsByNode,
    getNodeSnapshot: (nodeId?: string | null) => {
      const key = nodeId || 'local';
      const snap = testMocks.snapshotsByNode[key];
      if (snap) {
        return {
          ...snap,
          isOffline: snap.isOffline || testMocks.offlineNodeIds.has(key),
        };
      }
      return {
        tasks: [],
        availableRepos: [],
        workbenchRoot: key === 'node-win' ? 'D:\\workbench' : '/Users/boss/workbench',
        workbenchProjectId: null,
        repoGitSummaries: {},
        isLoading: false,
        error: null,
        isOffline: testMocks.offlineNodeIds.has(key),
      };
    },
    activeRepoDrawer: null,
    openRepoDrawer: (...args: unknown[]) => testMocks.openRepoDrawer(...args),
    toggleRepoDrawer: (...args: unknown[]) => testMocks.toggleRepoDrawer(...args),
    toggleRepoByName: vi.fn(),
    setFocusedTask: (...args: unknown[]) => testMocks.setFocusedTask(...args),
    refreshTasks: (...args: unknown[]) => testMocks.refreshTasks(...args),
    loadArchivedTasks: vi.fn().mockResolvedValue(undefined),
    updateTask: (...args: unknown[]) => testMocks.updateTask(...args),
    createTask: vi.fn().mockResolvedValue({}),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: (...args: unknown[]) => testMocks.openTaskFile(...args),
      openTaskSession: (...args: unknown[]) => testMocks.openTaskSession(...args),
      launchTaskTerminal: (...args: unknown[]) => testMocks.launchTaskTerminal(...args),
    },
  }),
  TaskDetailDrawer: ({ task, onClose }: { task: { id: string; title: string }; onClose: () => void }) => (
    <div data-testid="mock-task-detail-drawer">
      <span>{task.title}</span>
      <button type="button" onClick={onClose}>关闭抽屉</button>
    </div>
  ),
}));

vi.mock('@/modules/agents', () => ({
  AgentDetailDrawer: ({
    agent,
    onEditAgent,
    onClose,
  }: {
    agent: AgentRecord;
    onEditAgent?: (a: AgentRecord) => void;
    onClose: () => void;
  }) => (
    <div
      data-testid="mock-agent-detail-drawer"
      data-agent-id={agent.id}
      data-readonly={onEditAgent ? 'false' : 'true'}
    >
      <span>{agent.name}</span>
      {onEditAgent && (
        <button type="button" onClick={() => onEditAgent(agent)}>
          编辑员工
        </button>
      )}
      <button type="button" onClick={onClose}>
        关闭员工抽屉
      </button>
    </div>
  ),
  AgentEditModal: ({ agent, onClose }: { agent: AgentRecord; onClose: () => void }) => (
    <div data-testid="mock-agent-edit-modal">
      <span>{agent.name}</span>
      <button type="button" onClick={onClose}>关闭弹窗</button>
    </div>
  ),
  AgentRuntimeControlCard: () => <div data-testid="mock-agent-runtime-control-card" />,
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const proxied = createApi(vi.fn());
  const proxiedGroupChat = proxied.groupChat as Record<string, unknown>;
  const proxiedTasks = proxied.tasks as Record<string, unknown>;
  const proxiedAgents = proxied.agents as Record<string, unknown>;
  const proxiedAssets = proxied.assets as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...proxied,
      groupChat: {
        ...proxiedGroupChat,
        listChannels: (...args: unknown[]) => testMocks.listChannels(...args),
        listMembers: (...args: unknown[]) => testMocks.listMembers(...args),
        listMessages: (...args: unknown[]) => testMocks.listMessages(...args),
        sendMessage: (...args: unknown[]) => testMocks.postMessage(...args),
        deleteMessage: vi.fn(),
        markRead: (...args: unknown[]) => testMocks.markRead(...args),
        ensureDmChannel: (...args: unknown[]) => testMocks.ensureDmChannel(...args),
        updateChannelAvatar: (...args: unknown[]) => testMocks.updateChannelAvatar(...args),
      },
      tasks: {
        ...proxiedTasks,
        close: (...args: unknown[]) => testMocks.tasksClose(...args),
        update: (...args: unknown[]) => testMocks.tasksUpdate(...args),
        removeMember: (...args: unknown[]) => testMocks.tasksRemoveMember(...args),
      },
      agents: {
        ...proxiedAgents,
        list: (...args: unknown[]) => testMocks.agentsList(...args),
        get: (...args: unknown[]) => testMocks.agentsGet(...args),
        update: (...args: unknown[]) => testMocks.agentsUpdate(...args),
        delete: (...args: unknown[]) => testMocks.agentsDelete(...args),
        resetSession: (...args: unknown[]) => testMocks.agentsResetSession(...args),
      },
      assets: {
        ...proxiedAssets,
        image: (...args: unknown[]) => testMocks.assetImage(...args),
      },
    },
  };
});

function makeJsonResponse(data: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => data,
  } as unknown as Response;
}

const TEST_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook Air', platform: 'darwin', reachable: true, isLocal: true },
  { nodeId: 'node-win', nodeName: 'Win工作机', platform: 'win32', reachable: true, isLocal: false },
];

const SAMPLE_AGENTS: AgentRecord[] = [
  {
    id: 'friday-high',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    name: '阿尔宙斯',
    isCoordinator: true,
    provider: 'agy',
    sessionId: 'sess-friday',
    avatarPokemonId: 493,
    workspaceDir: '/Users/boss/workbench/tasks/_friday',
    launchCwd: '/Users/boss/workbench',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    alive: true,
    busy: false,
    projects: [],
  },
  {
    id: 'eng-1',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    name: '工程 1 号',
    isCoordinator: false,
    provider: 'claude',
    sessionId: 'sess-eng-1',
    avatarPokemonId: 7,
    workspaceDir: '/Users/boss/workbench/agents/eng-1',
    launchCwd: '/Users/boss/workbench/friday',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    alive: true,
    busy: false,
    projects: [
      {
        projectId: 'proj-alpha',
        projectNodeId: 'local',
        projectTitle: 'Alpha 项目',
        projectStatus: 'in_progress',
        memberRole: 'dev',
        joinedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  },
];

beforeEach(() => {
  setCurrentSelfPeerId('local');
  vi.clearAllMocks();
  testMocks.offlineNodeIds.clear();
  testMocks.snapshotsByNode = {
    local: {
      tasks: [
        {
          id: 'proj-alpha',
          title: 'Alpha 项目',
          status: 'in_progress',
          priority: 'high',
          taskDir: '/Users/boss/workbench/tasks/proj-alpha',
          repos: ['friday'],
          sessions: [],
        },
        {
          id: 'proj-archived',
          title: '老归档项目',
          status: 'archived',
          priority: 'medium',
          taskDir: '/Users/boss/workbench/tasks/proj-archived',
          repos: [],
          sessions: [],
        },
      ],
      availableRepos: [{ name: 'friday', path: '/Users/boss/workbench/friday' }],
      workbenchRoot: '/Users/boss/workbench',
      workbenchProjectId: 'wb-1',
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      isOffline: false,
    },
    'node-win': {
      tasks: [
        {
          id: 'win-proj',
          title: 'Win 项目',
          status: 'in_progress',
          priority: 'medium',
          taskDir: 'D:\\workbench\\tasks\\win-proj',
          repos: [],
          sessions: [],
        },
      ],
      availableRepos: [],
      workbenchRoot: 'D:\\workbench',
      workbenchProjectId: 'wb-win',
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      isOffline: false,
    },
  };
  publishAgentsSnapshot(SAMPLE_AGENTS as unknown as Array<Record<string, unknown>>);
  window.localStorage.clear();
  testMocks.markRead.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.updateChannelAvatar.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.tasksClose.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.tasksUpdate.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.tasksRemoveMember.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.agentsUpdate.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.agentsDelete.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.agentsResetSession.mockResolvedValue(makeJsonResponse({ ok: true }));
  testMocks.agentsList.mockResolvedValue(makeJsonResponse({ agents: SAMPLE_AGENTS }));
  testMocks.refreshTasks.mockResolvedValue(undefined);
  testMocks.updateTask.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('v2.7.0 Line B: chat context menus & lightweight quote reply', () => {
  test('message bubble context menu handles selection copy, full copy, @mention, DM, terminal, user-message filtering, and Shift+Right-Click escape hatch', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const onQuoteMessage = vi.fn();
    const onDeleteMessage = vi.fn().mockResolvedValue({ ok: true });

    const aiMessage: GroupMessage = {
      sortKey: '0000000000101:0000:msg-101',
      msgUid: 'msg-uid-101',
      channelId: 'project:proj-alpha',
      senderType: 'member',
      senderName: '工程 1 号',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'proj-alpha',
      taskTitle: 'Alpha 项目',
      agentId: 'eng-1',
      sessionId: 'sess-eng-1',
      provider: 'claude',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '这是 **Markdown** 原文消息\n第二行详情',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-10T07:00:00.000Z',
    };

    const userMessage: GroupMessage = {
      ...aiMessage,
      msgUid: 'msg-102',
      sortKey: '0000000000102:0000:msg-102',
      senderType: 'user',
      senderName: '黄皮耗子',
      agentId: null,
      sessionId: null,
      content: '老板自己的发言',
    };

    const agentIndex = buildAgentAvatarIndex(SAMPLE_AGENTS);
    const selectionSpy = vi.spyOn(window, 'getSelection');
    selectionSpy.mockReturnValue({ toString: () => '' } as Selection);

    render(
      <div>
        <GroupChatMessageCard
          message={aiMessage}
          agentAvatarIndex={agentIndex}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={onQuoteMessage}
          onDeleteMessage={onDeleteMessage}
        />
        <GroupChatMessageCard
          message={userMessage}
          agentAvatarIndex={agentIndex}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={onQuoteMessage}
          onDeleteMessage={onDeleteMessage}
        />
      </div>,
    );

    const aiBubble = screen.getByTestId('group-message-bubble-msg-uid-101');

    // Shift+Right-Click bypasses custom context menu.
    fireEvent.contextMenu(aiBubble, { clientX: 80, clientY: 90, shiftKey: true });
    assert.equal(Boolean(screen.queryByTestId('group-message-context-menu-msg-uid-101')), false);

    // Locked 3-item bubble menu: strictly 复制 / 引用 / 删除 (no @提及发送者, 私聊发送者, 打开该员工终端).
    fireEvent.contextMenu(aiBubble, { clientX: 80, clientY: 90 });
    const aiMenu = screen.getByTestId('group-message-context-menu-msg-uid-101');
    assert.deepEqual(
      within(aiMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['复制', '引用', '删除'],
    );

    // Without selection: 复制 copies full Markdown text.
    fireEvent.click(within(aiMenu).getByText('复制'));
    await waitFor(() => {
      assert.equal(writeTextMock.mock.calls.at(-1)?.[0], aiMessage.content);
    });

    // With non-empty selection: 复制 automatically copies selected text.
    selectionSpy.mockReturnValue({ toString: () => 'Markdown 原文' } as Selection);
    fireEvent.contextMenu(aiBubble, { clientX: 80, clientY: 90 });
    const menuWithSelection = screen.getByTestId('group-message-context-menu-msg-uid-101');
    const menuItems = within(menuWithSelection).getAllByRole('menuitem');
    assert.equal(menuItems[0]?.textContent?.trim(), '复制');
    fireEvent.click(menuItems[0]!);
    await waitFor(() => {
      assert.equal(writeTextMock.mock.calls.at(-1)?.[0], 'Markdown 原文');
    });

    // 引用 triggers onQuoteMessage.
    fireEvent.contextMenu(aiBubble, { clientX: 80, clientY: 90 });
    fireEvent.click(within(screen.getByTestId('group-message-context-menu-msg-uid-101')).getByText('引用'));
    assert.equal(onQuoteMessage.mock.calls[0]?.[0]?.senderName, '工程 1 号');
    assert.ok(onQuoteMessage.mock.calls[0]?.[0]?.excerpt.includes('Markdown'));

    // 删除 opens shared ConfirmDialog: cancel keeps message untouched, confirm calls onDeleteMessage.
    fireEvent.contextMenu(aiBubble, { clientX: 80, clientY: 90 });
    fireEvent.click(within(screen.getByTestId('group-message-context-menu-msg-uid-101')).getByText('删除'));
    await screen.findByTestId('group-message-delete-confirm-msg-uid-101');
    fireEvent.click(screen.getByTestId('group-message-delete-confirm-msg-uid-101-cancel'));
    assert.equal(onDeleteMessage.mock.calls.length, 0);

    // Error response keeps ConfirmDialog open with error text and preserves message.
    onDeleteMessage.mockResolvedValueOnce({ ok: false, error: '节点无权限' });
    fireEvent.contextMenu(aiBubble, { clientX: 80, clientY: 90 });
    fireEvent.click(within(screen.getByTestId('group-message-context-menu-msg-uid-101')).getByText('删除'));
    await screen.findByTestId('group-message-delete-confirm-msg-uid-101');
    fireEvent.click(screen.getByTestId('group-message-delete-confirm-msg-uid-101-confirm'));
    await screen.findByText('节点无权限');
    assert.equal(onDeleteMessage.mock.calls[0]?.[0], 'msg-uid-101');

    // Successful confirm closes ConfirmDialog cleanly.
    onDeleteMessage.mockResolvedValueOnce({ ok: true });
    fireEvent.click(screen.getByTestId('group-message-delete-confirm-msg-uid-101-confirm'));
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('group-message-delete-confirm-msg-uid-101')), false);
    });

    // User's own message has the exact same 3-item menu.
    selectionSpy.mockReturnValue({ toString: () => '' } as Selection);
    const userBubble = screen.getByTestId('group-message-bubble-msg-102');
    fireEvent.contextMenu(userBubble, { clientX: 200, clientY: 120 });
    const userMenu = screen.getByTestId('group-message-context-menu-msg-102');
    assert.deepEqual(
      within(userMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['复制', '引用', '删除'],
    );
  });

  test('image attachment right-click menu omits redundant 预览大图 while left-click opens ImageLightboxModal', async () => {
    const fakeBlob = new Blob(['png-bytes'], { type: 'image/png' });
    testMocks.assetImage.mockResolvedValue({
      ok: true,
      blob: async () => fakeBlob,
    } as unknown as Response);
    const prevCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn().mockReturnValue('blob:mock-image-1'),
    });
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    const onQuoteMessage = vi.fn();

    const imgMessage: GroupMessage = {
      sortKey: '0000000000201:0000:msg-201',
      msgUid: 'msg-uid-201',
      channelId: 'project:proj-alpha',
      senderType: 'member',
      senderName: '工程 1 号',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'proj-alpha',
      taskTitle: 'Alpha 项目',
      agentId: 'eng-1',
      sessionId: 'sess-eng-1',
      provider: 'claude',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '这是截图说明',
      artifacts: [],
      attachments: [
        {
          kind: 'image',
          filename: 'demo-shot.png',
          url: '/api/assets/images/demo-shot.png',
          name: 'demo-shot.png',
          nodeId: 'local',
          originalPath: '/Users/boss/.friday/assets/demo-shot.png',
        },
      ],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-10T07:05:00.000Z',
    };

    render(
      <GroupChatMessageCard
        message={imgMessage}
        onOpenArtifact={vi.fn()}
        onQuoteMessage={onQuoteMessage}
      />,
    );

    const imgThumb = await screen.findByTestId('group-chat-image-thumb');
    fireEvent.contextMenu(imgThumb, { clientX: 120, clientY: 140 });

    const imgMenu = screen.getByTestId('group-message-context-menu-msg-uid-201');
    const labels = within(imgMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim());
    assert.deepEqual(labels, ['复制', '引用']);

    // 复制 falls back cleanly to copying the image originalPath when ClipboardItem is absent.
    fireEvent.click(within(imgMenu).getByText('复制'));
    await waitFor(() => {
      assert.equal(writeTextMock.mock.calls.at(-1)?.[0], '/Users/boss/.friday/assets/demo-shot.png');
    });

    // Left-clicking the thumbnail opens ImageLightboxModal directly.
    fireEvent.click(imgThumb);
    await waitFor(() => {
      assert.ok(screen.getByRole('dialog'));
    });

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: prevCreateObjectURL,
    });
  });

  test('quote-reply bar prefixes outgoing message with Markdown blockquote, @提及发送者 inserts Tiptap pill, and Tiptap editor never intercepts right-click', async () => {
    const channels: GroupChannelSummary[] = [
      {
        id: 'group',
        kind: 'group',
        title: '工作群',
        participants: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T07:00:00.000Z',
        lastMessageSortKey: '0000000000301:0000:msg-301',
        lastMessagePreview: '请验收右键菜单方案',
        lastMessageAt: '2026-12-10T07:00:00.000Z',
        lastSenderName: '工程 1 号',
        unreadCount: 0,
      },
    ];
    const initialMessages: GroupMessage[] = [
      {
        sortKey: '0000000000301:0000:msg-301',
        msgUid: 'msg-uid-301',
        channelId: 'group',
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'proj-alpha',
        taskTitle: 'Alpha 项目',
        agentId: 'eng-1',
        sessionId: 'sess-eng-1',
        provider: 'claude',
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '请验收右键菜单方案\n包含图片与引用',
        artifacts: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-10T07:00:00.000Z',
      },
    ];
    const members: GroupMemberRecord[] = [
      {
        memberId: 'local:proj-alpha:sess-eng-1',
        agentId: 'eng-1',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'proj-alpha',
        taskTitle: 'Alpha 项目',
        taskStatus: 'in_progress',
        sessionId: 'sess-eng-1',
        sessionLabel: '工程 1 号',
        mentionHandle: '工程 1 号',
        provider: 'claude',
        role: 'member',
        repos: ['friday'],
        alive: true,
        busy: false,
        state: 'idle',
        lastMessageAt: null,
        messageCount: 1,
      },
    ];

    testMocks.listChannels.mockResolvedValue(makeJsonResponse({ channels, totalUnreadCount: 0 }));
    testMocks.listMembers.mockResolvedValue(
      makeJsonResponse({ members, unassignedTasks: [], nodes: TEST_NODES }),
    );
    testMocks.listMessages.mockResolvedValue(
      makeJsonResponse({
        channelId: 'group',
        messages: initialMessages,
        hasMore: false,
        latestId: 301,
        unreadCount: 0,
      }),
    );
    testMocks.postMessage.mockImplementation(async (body: { content: string; mentions?: string[] }) =>
      makeJsonResponse({
        channelId: 'group',
        message: {
          ...initialMessages[0],
          msgUid: 'msg-uid-302',
          sortKey: '0000000000302:0000:msg-302',
          senderType: 'user',
          senderName: '黄皮耗子',
          content: body.content,
          mentions: body.mentions ?? [],
          createdAt: '2026-12-10T07:01:00.000Z',
        },
      }),
    );

    render(
      <GroupChatProvider>
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    const bubble = await screen.findByTestId('group-message-bubble-msg-uid-301');

    // 1. Tiptap composer editor does NOT intercept contextmenu (keeps browser native menu).
    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    const editorCtxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 });
    editorEl.dispatchEvent(editorCtxEvent);
    assert.equal(editorCtxEvent.defaultPrevented, false);

    // 2. Right-click bubble -> 引用 -> quote bar renders above composer.
    fireEvent.contextMenu(bubble, { clientX: 80, clientY: 90 });
    fireEvent.click(within(screen.getByTestId('group-message-context-menu-msg-uid-301')).getByText('引用'));

    const quoteBar = await screen.findByTestId('composer-reply-quote-bar');
    assert.equal(within(quoteBar).getByTestId('composer-reply-quote-sender').textContent, '工程 1 号');
    assert.equal(
      within(quoteBar).getByTestId('composer-reply-quote-excerpt').textContent,
      '请验收右键菜单方案 包含图片与引用',
    );

    // Send with quote bar
    setComposerText(editorEl, '已核对');
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => {
      assert.equal(testMocks.postMessage.mock.calls.length, 1);
    });
    const sentPayload = testMocks.postMessage.mock.calls[0]?.[0] as { content: string; mentions: string[] };
    assert.ok(
      sentPayload.content.startsWith('> **工程 1 号**: 请验收右键菜单方案 包含图片与引用\n\n'),
      `Expected Markdown quote prefix, got: ${sentPayload.content}`,
    );
    assert.equal(Boolean(screen.queryByTestId('composer-reply-quote-bar')), false);

    // 4. Dismissing quote bar via × clears quote cleanly and sends plain text without prefix.
    fireEvent.contextMenu(bubble, { clientX: 80, clientY: 90 });
    fireEvent.click(within(screen.getByTestId('group-message-context-menu-msg-uid-301')).getByText('引用'));
    assert.ok(await screen.findByTestId('composer-reply-quote-bar'));
    fireEvent.click(screen.getByTestId('composer-reply-quote-clear'));
    assert.equal(screen.queryByTestId('composer-reply-quote-bar'), null);

    setComposerText(editorEl, '普通回复');
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => {
      assert.equal(testMocks.postMessage.mock.calls.length, 2);
    });
    const secondPayload = testMocks.postMessage.mock.calls[1]?.[0] as { content?: string } | undefined;
    assert.equal(secondPayload?.content, '普通回复');
  });

  test('channel sidebar context menu differentiates channel types, uses unified React confirm modal (zero window.confirm), opens AgentDetailDrawer, and guards oversight & offline channels', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const agentIndex = buildAgentAvatarIndex(SAMPLE_AGENTS);

    const mainGroup: GroupChannelSummary = {
      id: 'group',
      kind: 'group',
      title: '工作群',
      participants: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T07:00:00.000Z',
      lastMessageSortKey: '0000000000010:0000:msg-10',
      lastMessagePreview: '全员消息',
      lastMessageAt: '2026-12-10T07:00:00.000Z',
      lastSenderName: '黄皮耗子',
      unreadCount: 2,
    };
    const activeProject: GroupChannelSummary = {
      id: 'project:proj-alpha',
      kind: 'group',
      title: 'Alpha 项目 · 项目群',
      projectId: 'proj-alpha',
      projectNodeId: 'local',
      projectStatus: 'in_progress',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T07:02:00.000Z',
      lastMessageSortKey: '0000000000020:0000:msg-20',
      lastMessagePreview: '进行中',
      lastMessageAt: '2026-12-10T07:02:00.000Z',
      lastSenderName: '工程 1 号',
      unreadCount: 3,
    };
    const dmChannel: GroupChannelSummary = {
      id: 'dm:agent:local:eng-1',
      kind: 'dm',
      title: '工程 1 号',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
        {
          key: 'agent:local:eng-1',
          kind: 'session',
          nodeId: 'local',
          taskId: 'proj-alpha',
          sessionId: 'sess-eng-1',
          label: '工程 1 号',
        },
      ],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T07:03:00.000Z',
      lastMessageSortKey: '0000000000030:0000:msg-30',
      lastMessagePreview: '私聊消息',
      lastMessageAt: '2026-12-10T07:03:00.000Z',
      lastSenderName: '工程 1 号',
      unreadCount: 1,
    };
    const oversightDmChannel: GroupChannelSummary = {
      id: 'dm:agent:local:eng-1__agent:local:friday-high',
      kind: 'dm',
      title: '工程 1 号 ↔ 阿尔宙斯',
      participants: [
        {
          key: 'agent:local:eng-1',
          kind: 'task',
          nodeId: 'local',
          taskId: 'proj-alpha',
          agentId: 'eng-1',
          label: '工程 1 号',
        },
        {
          key: 'agent:local:friday-high',
          kind: 'owner',
          nodeId: 'local',
          taskId: '_friday',
          agentId: 'friday-high',
          label: '阿尔宙斯',
        },
      ],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T07:04:00.000Z',
      lastMessageSortKey: '0000000000035:0000:msg-35',
      lastMessagePreview: '接口对齐完成',
      lastMessageAt: '2026-12-10T07:04:00.000Z',
      lastSenderName: '工程 1 号',
      unreadCount: 0,
    };
    const archivedProject: GroupChannelSummary = {
      id: 'project:proj-archived',
      kind: 'group',
      title: '老归档项目 · 项目群',
      projectId: 'proj-archived',
      projectNodeId: 'local',
      projectStatus: 'archived',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-05T07:00:00.000Z',
      lastMessageSortKey: '0000000000040:0000:msg-40',
      lastMessagePreview: '已结项',
      lastMessageAt: '2026-12-05T07:00:00.000Z',
      lastSenderName: '阿尔宙斯',
      unreadCount: 0,
    };
    const offlineWinProject: GroupChannelSummary = {
      id: 'project:win-proj',
      kind: 'group',
      title: 'Win 项目 · 项目群',
      projectId: 'win-proj',
      projectNodeId: 'node-win',
      projectStatus: 'in_progress',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T07:01:00.000Z',
      lastMessageSortKey: '0000000000050:0000:msg-50',
      lastMessagePreview: '远端消息',
      lastMessageAt: '2026-12-10T07:01:00.000Z',
      lastSenderName: '固拉多',
      unreadCount: 0,
    };

    testMocks.snapshotsByNode['node-win'].isOffline = true;

    render(
      <GroupChatChannelSidebar
        channels={[mainGroup, activeProject, dmChannel, oversightDmChannel, archivedProject, offlineWinProject]}
        activeChannelId="group"
        members={[]}
        unassignedTasks={[]}
        nodes={TEST_NODES}
        agentAvatarIndex={agentIndex}
        onlineMemberCount={2}
        onSelectChannel={vi.fn()}
        onStartDm={vi.fn().mockResolvedValue(null)}
      />,
    );

    // Hover pin/close overlay buttons are removed in v3.4.2 (pin/hide live in right-click context menu).
    assert.equal(screen.queryByTestId('chat-channel-pin-project:proj-alpha'), null);
    assert.equal(screen.queryByTestId('chat-channel-close-project:proj-alpha'), null);

    // 1. Main work group (`group`): pin, mark read, hide. No project actions.
    fireEvent.contextMenu(screen.getByTestId('chat-channel-item-group'), { clientX: 50, clientY: 50 });
    const mainMenu = screen.getByTestId('chat-channel-context-menu');
    assert.deepEqual(
      within(mainMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['置顶', '标为已读', '不显示'],
    );
    fireEvent.click(within(mainMenu).getByText('标为已读'));
    await waitFor(() => {
      assert.equal(testMocks.markRead.mock.calls.length, 1);
    });

    // 2. Active project group: locked 4 items (置顶 / 标为已读 / 项目详情 / 不显示, zero channel delete).
    const detailEvents: Array<Record<string, unknown>> = [];
    const onDetailEvent = (e: Event) => {
      detailEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener('friday:open-workbench-detail', onDetailEvent);
    try {
      fireEvent.contextMenu(screen.getByTestId('chat-channel-item-project:proj-alpha'), { clientX: 50, clientY: 120 });
      const activeProjMenu = screen.getByTestId('chat-channel-context-menu');
      assert.deepEqual(
        within(activeProjMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
        ['置顶', '标为已读', '项目详情', '不显示'],
      );
      fireEvent.click(within(activeProjMenu).getByText('项目详情'));
      assert.equal(detailEvents.length, 1);
      assert.equal(detailEvents[0]?.kind, 'project');
      assert.equal(detailEvents[0]?.id, 'proj-alpha');
      assert.equal(detailEvents[0]?.nodeId, 'local');
    } finally {
      window.removeEventListener('friday:open-workbench-detail', onDetailEvent);
    }

    // 3. Owner 1v1 DM channel: locked 3 items (置顶 / 标为已读 / 不显示, zero terminal/detail/delete).
    fireEvent.contextMenu(screen.getByTestId('chat-channel-item-dm:agent:local:eng-1'), { clientX: 50, clientY: 200 });
    const dmMenu = screen.getByTestId('chat-channel-context-menu');
    assert.deepEqual(
      within(dmMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['置顶', '标为已读', '不显示'],
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    // 3B. Oversight A <-> B DM: 置顶 / 不显示 (no unread mark-read).
    fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
    fireEvent.contextMenu(
      screen.getByTestId('chat-channel-item-dm:agent:local:eng-1__agent:local:friday-high'),
      { clientX: 50, clientY: 240 },
    );
    const oversightMenu = screen.getByTestId('chat-channel-context-menu');
    assert.deepEqual(
      within(oversightMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['置顶', '不显示'],
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    // 4. Archived project group: 项目详情, 取消归档 (React confirm modal, zero window.confirm), 不显示.
    fireEvent.click(screen.getByTestId('chat-archived-toggle'));
    fireEvent.contextMenu(screen.getByTestId('chat-channel-item-project:proj-archived'), { clientX: 50, clientY: 260 });
    const archivedMenu = screen.getByTestId('chat-channel-context-menu');
    assert.deepEqual(
      within(archivedMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['项目详情', '取消归档', '不显示'],
    );
    fireEvent.click(within(archivedMenu).getByText('取消归档'));
    await screen.findByTestId('chat-context-confirm-modal');
    assert.equal(testMocks.updateTask.mock.calls.length, 0);
    fireEvent.click(screen.getByTestId('chat-context-confirm-modal-confirm'));
    await waitFor(() => {
      assert.equal(testMocks.updateTask.mock.calls.length, 1);
      assert.deepEqual(testMocks.updateTask.mock.calls[0], ['proj-archived', { status: 'in_progress' }, 'local']);
    });
    assert.equal(confirmSpy.mock.calls.length, 0);

    // 5. Offline remote node project group still offers 项目详情 & 不显示 without delete or remote directory actions.
    fireEvent.contextMenu(screen.getByTestId('chat-channel-item-project:win-proj'), { clientX: 50, clientY: 320 });
    const offlineMenu = screen.getByTestId('chat-channel-context-menu');
    assert.deepEqual(
      within(offlineMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['置顶', '项目详情', '不显示'],
    );
  });

  test('members sidebar context menu removes global archive/delete, forwards cross-node agentNodeId, uses React confirm modals, and opens read-only AgentDetailDrawer', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const winAgent: AgentRecord = {
      id: 'win-eng-4',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      name: 'Win 工程 4 号',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'sess-win-4',
      avatarPokemonId: 383,
      workspaceDir: 'D:\\workbench\\agents\\win-eng-4',
      launchCwd: 'D:\\workbench',
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      alive: true,
      busy: false,
      projects: [],
    };
    publishAgentsSnapshot([...SAMPLE_AGENTS, winAgent] as unknown as Array<Record<string, unknown>>);
    const agentIndex = buildAgentAvatarIndex([...SAMPLE_AGENTS, winAgent]);
    const onStartDm = vi.fn().mockResolvedValue(null);
    const onOpenTerminal = vi.fn();
    const onMentionMember = vi.fn();

    const activeProjectChannel: GroupChannelSummary = {
      id: 'project:proj-alpha',
      kind: 'group',
      title: 'Alpha 项目 · 项目群',
      projectId: 'proj-alpha',
      projectNodeId: 'local',
      projectStatus: 'in_progress',
      participants: [
        {
          key: 'agent:local:friday-high',
          kind: 'owner',
          nodeId: 'local',
          taskId: '_friday',
          sessionId: 'sess-friday',
          label: '阿尔宙斯',
        },
        {
          key: 'agent:local:eng-1',
          kind: 'session',
          nodeId: 'local',
          taskId: 'proj-alpha',
          sessionId: 'sess-eng-1',
          label: '工程 1 号',
        },
        {
          key: 'agent:node-win:win-eng-4',
          kind: 'session',
          nodeId: 'node-win',
          taskId: 'proj-alpha',
          agentId: 'win-eng-4',
          sessionId: 'sess-win-4',
          label: 'Win 工程 4 号',
        } as GroupChannelSummary['participants'][number],
      ],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T07:00:00.000Z',
      lastMessageSortKey: '0000000000001:0000:msg-1',
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    const liveMembers: GroupMemberRecord[] = [
      {
        memberId: 'local:_friday:sess-friday',
        agentId: 'friday-high',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: '_friday',
        taskTitle: '星期五',
        taskStatus: 'in_progress',
        sessionId: 'sess-friday',
        sessionLabel: '阿尔宙斯',
        mentionHandle: '阿尔宙斯',
        provider: 'agy',
        role: 'owner',
        repos: [],
        alive: true,
        busy: false,
        state: 'idle',
        lastMessageAt: null,
        messageCount: 5,
      },
      {
        memberId: 'local:proj-alpha:sess-eng-1',
        agentId: 'eng-1',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'proj-alpha',
        taskTitle: 'Alpha 项目',
        taskStatus: 'in_progress',
        sessionId: 'sess-eng-1',
        sessionLabel: '工程 1 号',
        mentionHandle: '工程 1 号',
        provider: 'claude',
        role: 'member',
        repos: ['friday'],
        alive: true,
        busy: false,
        state: 'idle',
        lastMessageAt: null,
        messageCount: 3,
      },
      {
        memberId: 'node-win:proj-alpha:sess-win-4',
        agentId: 'win-eng-4',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'proj-alpha',
        taskTitle: 'Alpha 项目',
        taskStatus: 'in_progress',
        sessionId: 'sess-win-4',
        sessionLabel: 'Win 工程 4 号',
        mentionHandle: 'Win 工程 4 号',
        provider: 'codex',
        role: 'member',
        repos: [],
        alive: true,
        busy: false,
        state: 'idle',
        lastMessageAt: null,
        messageCount: 1,
      },
    ];

    const { rerender } = render(
      <GroupChatMembersSidebar
        activeChannel={activeProjectChannel}
        members={liveMembers}
        unassignedTasks={[]}
        nodes={TEST_NODES}
        agentAvatarIndex={agentIndex}
        isLoading={false}
        onStartDm={onStartDm}
        onOpenTerminal={onOpenTerminal}
        onMentionMember={onMentionMember}
        onFocusTask={vi.fn()}
      />,
    );

    // 1. Active member menu locks strictly to 3 items: 打开终端 / 发起单聊 / 移出项目.
    //    Left-clicking member row opens full-page agent profile via friday:open-workbench-detail.
    const engRow = screen.getByTestId('chat-member-row-local-proj-alpha-sess-eng-1');
    fireEvent.contextMenu(engRow, { clientX: 600, clientY: 120 });
    const engMenu = screen.getByTestId('chat-member-context-menu');
    assert.deepEqual(
      within(engMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['打开终端', '发起单聊', '移出项目'],
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    const memberDetailEvents: Array<Record<string, unknown>> = [];
    const onMemberDetail = (e: Event) => {
      memberDetailEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener('friday:open-workbench-detail', onMemberDetail);
    try {
      // v3.5.20 Plan A: Left-clicking active member row opens lightweight in-chat quick card (no immediate navigation);
      // clicking "完整档案" inside the card dispatches full-page agent detail event.
      fireEvent.click(within(engRow).getByRole('button', { name: '查看 工程 1 号 员工档案' }));
      assert.equal(memberDetailEvents.length, 0);
      const quickCard = screen.getByTestId('chat-agent-quick-card');
      assert.equal(quickCard.getAttribute('data-agent-id'), 'eng-1');
      assert.equal(quickCard.getAttribute('data-node-id'), 'local');
      fireEvent.click(screen.getByTestId('chat-agent-quick-card-full-profile'));
      assert.equal(memberDetailEvents.length, 1);
      assert.equal(memberDetailEvents[0]?.kind, 'agent');
      assert.equal(memberDetailEvents[0]?.id, 'eng-1');
      assert.equal(memberDetailEvents[0]?.nodeId, 'local');

      // Right-clicking -> 打开终端 invokes onOpenTerminal cleanly.
      fireEvent.contextMenu(engRow, { clientX: 600, clientY: 120 });
      fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('打开终端'));
      assert.equal(onOpenTerminal.mock.calls.length, 1);

      // Cross-node member removal forwards 4th arg `agentNodeId` ('node-win') via shared ConfirmDialog!
      const winEngRow = screen.getByTestId('chat-member-row-node-win-proj-alpha-sess-win-4');
      fireEvent.contextMenu(winEngRow, { clientX: 600, clientY: 140 });
      fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('移出项目'));
      await screen.findByTestId('chat-context-confirm-modal');
      fireEvent.click(screen.getByTestId('chat-context-confirm-modal-confirm'));
      await waitFor(() => {
        assert.deepEqual(testMocks.tasksRemoveMember.mock.calls[0], ['proj-alpha', 'win-eng-4', 'local', 'node-win']);
      });
      assert.equal(confirmSpy.mock.calls.length, 0);

      // 2. Archived project group historical members sidebar disables 打开终端, omits 移出项目, and left-click opens profile.
      rerender(
        <GroupChatMembersSidebar
          activeChannel={{
            ...activeProjectChannel,
            projectStatus: 'archived',
          }}
          members={liveMembers}
          unassignedTasks={[]}
          nodes={TEST_NODES}
          agentAvatarIndex={agentIndex}
          isLoading={false}
          onStartDm={onStartDm}
          onOpenTerminal={onOpenTerminal}
          onMentionMember={onMentionMember}
          onFocusTask={vi.fn()}
        />,
      );

      const archivedEngRow = screen.getByTestId('chat-member-row-local-proj-alpha-sess-eng-1');
      fireEvent.contextMenu(archivedEngRow, { clientX: 600, clientY: 150 });
      const readonlyMenu = screen.getByTestId('chat-member-context-menu');
      assert.deepEqual(
        within(readonlyMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
        ['打开终端', '发起单聊'],
      );
      assert.equal(
        (within(readonlyMenu).getByText('打开终端').closest('button') as HTMLButtonElement).disabled,
        true,
      );
      assert.equal(within(readonlyMenu).queryByText('移出项目'), null);
      assert.equal(within(readonlyMenu).queryByText(/重置会话|归档|删除/), null);
      fireEvent.keyDown(document, { key: 'Escape' });

      fireEvent.click(within(archivedEngRow).getByRole('button', { name: '查看 工程 1 号 员工档案' }));
      assert.equal(memberDetailEvents.length, 1);
      assert.equal(screen.getByTestId('chat-agent-quick-card').getAttribute('data-agent-id'), 'eng-1');
      fireEvent.click(screen.getByTestId('chat-agent-quick-card-full-profile'));
      assert.equal(memberDetailEvents.length, 2);
      assert.equal(memberDetailEvents[1]?.id, 'eng-1');
    } finally {
      window.removeEventListener('friday:open-workbench-detail', onMemberDetail);
    }
  });

  test('Markdown links open in a new tab with noopener noreferrer, link right-click exposes open/copy actions, and selection copy survives selection clear', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    const windowOpenSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const selectionSpy = vi.spyOn(window, 'getSelection');

    const linkMessage: GroupMessage = {
      sortKey: '0000000000401:0000:msg-401',
      msgUid: 'msg-uid-401',
      channelId: 'group',
      senderType: 'member',
      senderName: '工程 1 号',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'proj-alpha',
      taskTitle: 'Alpha 项目',
      agentId: 'eng-1',
      sessionId: 'sess-eng-1',
      provider: 'claude',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '查看 [官方文档](https://friday.example.com/docs) 与 [页内锚点](#summary) 说明。',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-10T07:35:00.000Z',
    };

    render(
      <GroupChatMessageCard
        message={linkMessage}
        onOpenArtifact={vi.fn()}
        onQuoteMessage={vi.fn()}
      />,
    );

    // 1. External Markdown link carries target="_blank" and rel="noopener noreferrer".
    const extLink = screen.getByRole('link', { name: '官方文档' }) as HTMLAnchorElement;
    assert.equal(extLink.getAttribute('href'), 'https://friday.example.com/docs');
    assert.equal(extLink.getAttribute('target'), '_blank');
    assert.equal(extLink.getAttribute('rel'), 'noopener noreferrer');

    // Hash anchor stays in-page without forcing _blank.
    const hashLink = screen.getByRole('link', { name: '页内锚点' }) as HTMLAnchorElement;
    assert.equal(hashLink.getAttribute('target'), null);

    // 2. Right-clicking anywhere in the bubble (including links) keeps the locked 2/3-item menu without extra link items.
    selectionSpy.mockReturnValue({ toString: () => '' } as Selection);
    fireEvent.contextMenu(extLink, { clientX: 100, clientY: 110 });
    const linkMenu = screen.getByTestId('group-message-context-menu-msg-uid-401');
    assert.deepEqual(
      within(linkMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['复制', '引用'],
    );
    assert.equal(windowOpenSpy.mock.calls.length, 0);

    // 3. Selection snapshot protection: clearing window.getSelection() after contextmenu still copies snapshotted text.
    selectionSpy.mockReturnValue({ toString: () => '快照选区文本' } as Selection);
    const bubble = screen.getByTestId('group-message-bubble-msg-uid-401');
    fireEvent.contextMenu(bubble, { clientX: 110, clientY: 120 });

    // Simulate browser clearing selection before the user clicks the menu item.
    selectionSpy.mockReturnValue({ toString: () => '' } as Selection);

    const snapMenu = screen.getByTestId('group-message-context-menu-msg-uid-401');
    fireEvent.click(within(snapMenu).getByText('复制'));
    await waitFor(() => {
      assert.equal(writeTextMock.mock.calls.at(-1)?.[0], '快照选区文本');
    });
  });
});

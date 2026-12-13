import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { forwardRef } from 'react';
import { afterEach, describe, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  GroupChatMembersSidebar,
  GroupChatMessageCard,
} from '@/modules/group-chat';
import { GroupChatComposer } from '@/modules/group-chat/GroupChatComposer';
import { GroupChatHeader } from '@/modules/group-chat/GroupChatHeader';
import { GroupChatMentionMenu } from '@/modules/group-chat/GroupChatMentionMenu';
import { GroupChatSearchPanel } from '@/modules/group-chat/GroupChatSearchPanel';
import type { GroupChannelSummary, GroupMemberRecord, GroupMessage } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'peer-mac-real', name: 'MacBook', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    ],
    onlineNodes: [
      { id: 'peer-mac-real', name: 'MacBook', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    ],
    selfPeerId: 'peer-mac-real',
    activeNodeId: 'peer-mac-real',
    setActiveNodeId: vi.fn(),
    isNodeOffline: () => false,
  }),
}));

vi.mock('@/modules/tasks', () => ({
  SessionInlineRenameControl: ({ currentLabel }: { currentLabel: string }) => <span>{currentLabel}</span>,
  TaskContextQuickActions: ({ taskId }: { taskId: string }) => (
    <div data-testid="task-context-quick-actions" data-task-id={taskId}>
      <button type="button" aria-label="关联目录">
        关联目录
      </button>
    </div>
  ),
  getRepoDisplayLabel: (repo: string) => repo,
  resolveRepoPath: (repo: string) => `/workbench/${repo}`,
}));

vi.mock('@/modules/group-chat/GroupChatProjectFilesPanel', () => ({
  GroupChatProjectFilesPanel: ({ projectNodeId }: { projectNodeId: string }) => (
    <div data-testid="mock-project-files-panel" data-project-node-id={projectNodeId}>
      Files Panel
    </div>
  ),
}));

vi.mock('@/modules/group-chat/tiptap/GroupChatTiptapEditor', () => ({
  GroupChatTiptapEditor: forwardRef<
    unknown,
    { placeholder: string; disabled?: boolean }
  >(function MockGroupChatTiptapEditor({ placeholder, disabled }, _ref) {
    return (
      <div
        role="textbox"
        aria-label="发送工作群消息"
        data-testid="group-chat-tiptap-editor"
        data-placeholder={placeholder}
        aria-disabled={disabled ? 'true' : 'false'}
      />
    );
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_PROJECT_CHANNEL: GroupChannelSummary = {
  id: 'project:local:task-management',
  kind: 'group',
  title: 'Agent 任务管理系统 · 项目群',
  projectId: 'task-management',
  projectNodeId: 'local',
  projectStatus: 'in_progress',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
    {
      key: 'agent:local:friday-high',
      kind: 'owner',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      sessionId: 'sess-arceus',
      label: '阿尔宙斯',
      avatarPokemonId: 493,
      memberRole: 'pm',
    } as GroupChannelSummary['participants'][number],
    {
      key: 'agent:local:eng-2',
      kind: 'session',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-management',
      sessionId: 'sess-eng-2',
      label: '工程 2 号',
      avatarPokemonId: 4,
    },
  ],
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T13:50:00.000Z',
  lastMessageSortKey: '0000000000010:0000:msg-10',
  lastMessagePreview: '进展已同步',
  lastMessageAt: '2026-12-12T13:50:00.000Z',
  lastSenderName: '阿尔宙斯',
  unreadCount: 0,
};

const SAMPLE_AGENT_INDEX = buildAgentAvatarIndex([
  {
    id: 'friday-high',
    nodeId: 'local',
    name: '阿尔宙斯',
    isCoordinator: true,
    sessionId: 'sess-arceus',
    avatarPokemonId: 493,
    level: 24,
    isMaxLevel: false,
  },
  {
    id: 'eng-2',
    nodeId: 'local',
    name: '工程 2 号',
    isCoordinator: false,
    sessionId: 'sess-eng-2',
    avatarPokemonId: 4,
    level: 100,
    isMaxLevel: true,
  },
]);

const SAMPLE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:_friday:sess-arceus',
    agentId: 'friday-high',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-arceus',
    provider: 'agy',
    sessionLabel: '阿尔宙斯',
    role: 'owner',
    mentionHandle: '@阿尔宙斯',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 10,
  },
  {
    memberId: 'local:task-management:sess-eng-2',
    agentId: 'eng-2',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    taskStatus: 'in_progress',
    repos: ['friday'],
    sessionId: 'sess-eng-2',
    provider: 'agy',
    sessionLabel: '工程 2 号',
    role: 'member',
    mentionHandle: '@工程 2 号',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: null,
    messageCount: 8,
  },
];

describe('FRIDAY v3.4.0 Desktop Track B Minimal IM Chat UI', () => {
  test('GroupChatHeader renders ultra-minimal topbar with single ⋯ toggle and no redundant search/files/members icons or floating popover', () => {
    const onToggleMembersSidebar = vi.fn();
    const onOpenProjectAvatarPicker = vi.fn();

    render(
      <GroupChatHeader
        activeChannel={SAMPLE_PROJECT_CHANNEL}
        activeChannelId={SAMPLE_PROJECT_CHANNEL.id}
        channelDisplay={{
          title: 'Agent 任务管理系统 · 项目群',
          badge: null,
          avatarMode: 'group',
          primaryAgent: null,
          secondaryAgent: null,
          focusAgent: null,
        }}
        headerSubtitle="2 位项目成员 · 项目专属群聊"
        groupMemberCount={2}
        members={SAMPLE_MEMBERS}
        nodes={[]}
        agentAvatarIndex={SAMPLE_AGENT_INDEX}
        busyChannelByMember={new Map()}
        isProjectGroup
        isArchivedProjectGroup={false}
        isOwnerOffline={false}
        isGroupChannel
        isTransparentAgentDm={false}
        membersSidebarOpen
        connectionStatus="connected"
        primaryDmTarget={null}
        onOpenProjectAvatarPicker={onOpenProjectAvatarPicker}
        onRefreshMembersAndChannels={vi.fn()}
        onToggleMembersSidebar={onToggleMembersSidebar}
      />,
    );

    // Header stays clean: no pulsing typing indicator beneath title, shows concise headerSubtitle instead.
    // v3.5.1: project group hides redundant bare member count after title (only main work group shows it).
    assert.equal(screen.queryByTestId('group-chat-typing-indicator'), null);
    assert.ok(screen.getByText('2 位项目成员 · 项目专属群聊'));
    assert.equal(screen.queryByTestId('chat-header-member-count'), null);

    // No rectangular bordered `task-context-quick-actions` and no duplicate search/files/members icons in top header.
    assert.equal(screen.queryByTestId('task-context-quick-actions'), null);
    assert.equal(screen.queryByTestId('chat-header-search-button'), null);
    assert.equal(screen.queryByTestId('chat-header-files-button'), null);
    assert.equal(screen.queryByTestId('group-chat-toggle-members-sidebar'), null);

    // Single `⋯` toggle directly controls unified right sidebar without opening a floating popover menu.
    const moreBtn = screen.getByTestId('chat-header-more-menu-trigger');
    assert.equal(moreBtn.className.includes('border '), false);
    assert.equal(moreBtn.getAttribute('aria-pressed'), 'true');
    fireEvent.click(moreBtn);
    assert.equal(onToggleMembersSidebar.mock.calls.length, 1);
    assert.equal(screen.queryByTestId('chat-header-more-menu'), null);

    // Main work group (non-project group) still displays the member count after title.
    cleanup();
    render(
      <GroupChatHeader
        activeChannel={{ ...SAMPLE_PROJECT_CHANNEL, id: 'group', projectId: null, title: '总工作群' }}
        activeChannelId="group"
        channelDisplay={{
          title: '总工作群',
          badge: null,
          avatarMode: 'group',
          primaryAgent: null,
          secondaryAgent: null,
          focusAgent: null,
        }}
        headerSubtitle="2 位成员"
        groupMemberCount={2}
        members={SAMPLE_MEMBERS}
        nodes={[]}
        agentAvatarIndex={SAMPLE_AGENT_INDEX}
        busyChannelByMember={new Map()}
        isProjectGroup={false}
        isArchivedProjectGroup={false}
        isOwnerOffline={false}
        isGroupChannel
        isTransparentAgentDm={false}
        membersSidebarOpen={false}
        connectionStatus="connected"
        primaryDmTarget={null}
        onOpenProjectAvatarPicker={onOpenProjectAvatarPicker}
        onRefreshMembersAndChannels={vi.fn()}
        onToggleMembersSidebar={onToggleMembersSidebar}
      />,
    );
    assert.equal(screen.getByTestId('chat-header-member-count').textContent, '2');
  });

  test('GroupChatMessageCard restores soft translucent user bubble + YES Pikachu avatar (deduped when grouped), removes floating hover bar, and preserves right-click context menu', () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const onQuoteMessage = vi.fn();
    const onMentionSender = vi.fn();

    const userMsg: GroupMessage = {
      sortKey: '0000000000001:0000:u-1',
      msgUid: 'u-1',
      channelId: SAMPLE_PROJECT_CHANNEL.id,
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
      content: '参考手机端设计统一一下桌面端',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-12T13:46:00.000Z',
    };

    const groupedUserMsg: GroupMessage = {
      ...userMsg,
      sortKey: '0000000000001b:0000:u-2',
      msgUid: 'u-2',
      content: '3 分钟内连发第二条自动隐藏重复皮卡丘头像',
      createdAt: '2026-12-12T13:46:30.000Z',
    };

    const ownerMsg: GroupMessage = {
      sortKey: '0000000000002:0000:a-1',
      msgUid: 'a-1',
      channelId: SAMPLE_PROJECT_CHANNEL.id,
      senderType: 'owner',
      senderName: '阿尔宙斯',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      agentId: 'friday-high',
      sessionId: 'sess-arceus',
      provider: 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '已对齐 4 处极简细节：\n\n| 列1 | 列2 |\n| --- | --- |\n| A | B |',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-12T13:47:00.000Z',
    };

    const dmMsg: GroupMessage = {
      ...ownerMsg,
      msgUid: 'a-dm-1',
      sortKey: '0000000000003:0000:a-dm-1',
      content: '单聊里不重复展示发送者名字',
    };

    render(
      <div>
        <GroupChatMessageCard
          message={userMsg}
          agentAvatarIndex={SAMPLE_AGENT_INDEX}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={onQuoteMessage}
          onMentionSender={onMentionSender}
        />
        <GroupChatMessageCard
          message={groupedUserMsg}
          grouped
          agentAvatarIndex={SAMPLE_AGENT_INDEX}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={onQuoteMessage}
          onMentionSender={onMentionSender}
        />
        <GroupChatMessageCard
          message={ownerMsg}
          senderLevel={24}
          agentAvatarIndex={SAMPLE_AGENT_INDEX}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={onQuoteMessage}
          onMentionSender={onMentionSender}
        />
        <GroupChatMessageCard
          message={dmMsg}
          hideSenderName
          senderLevel={24}
          agentAvatarIndex={SAMPLE_AGENT_INDEX}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={onQuoteMessage}
        />
      </div>,
    );

    // 1. User message: semantic self bubble (`--surface-self-bubble`) + YES Pikachu avatar on right (hidden when grouped), zero name/皮神 clutter, and NO redundant hover action bar.
    const userCard = screen.getByTestId('group-message-u-1');
    const userBubble = screen.getByTestId('group-message-bubble-u-1');
    assert.ok(userBubble.className.includes('bg-[var(--surface-self-bubble)]'));
    assert.ok(userBubble.className.includes('dark:border-primary/25'));
    assert.equal(userBubble.className.includes('bg-[#2563EB]'), false);
    const userPikachu = userCard.querySelector('[data-avatar-kind="user-pikachu"]');
    assert.ok(userPikachu);
    assert.equal(userCard.textContent?.includes('黄皮耗子'), false);
    assert.equal(userCard.textContent?.includes('皮神'), false);
    assert.equal(screen.queryByTestId('group-message-hover-actions-u-1'), null);

    // Grouped consecutive user message within 3 minutes hides duplicate Pikachu avatar.
    const groupedUserCard = screen.getByTestId('group-message-u-2');
    assert.equal(groupedUserCard.querySelector('[data-avatar-kind="user-pikachu"]'), null);

    // 2. Owner/Agent message in group: 36px avatar + quiet gray name, --surface-bubble fill, zero Lv/创世神/MAC clutter, NO floating hover bar, wide table wrapped.
    const ownerCard = screen.getByTestId('group-message-a-1');
    const ownerBubble = screen.getByTestId('group-message-bubble-a-1');
    assert.ok(ownerBubble.className.includes('bg-[var(--surface-peer-bubble,var(--surface-bubble))]'));
    assert.ok(ownerBubble.className.includes('border-[var(--surface-hairline)]'));
    assert.ok(ownerBubble.className.includes('dark:border-transparent'));
    assert.equal(screen.queryByTestId('group-message-hover-actions-a-1'), null);
    assert.ok(ownerCard.querySelector('[data-avatar-kind="pokemon"]')?.className.includes('h-9 w-9'));
    assert.ok(within(ownerCard).getByText('阿尔宙斯'));
    assert.equal(within(ownerCard).queryByTestId('message-sender-level'), null);
    assert.equal(within(ownerCard).queryByTestId('pokemon-easter-egg-badge-a-1'), null);
    assert.ok(within(ownerBubble).getByTestId('group-chat-markdown-table-wrap'));

    // Right-click context menu locks to 复制 / 引用 (plus 删除 when onDeleteMessage is supplied).
    fireEvent.contextMenu(ownerBubble, { clientX: 120, clientY: 160 });
    const ctxMenu = screen.getByTestId('group-message-context-menu-a-1');
    assert.deepEqual(
      within(ctxMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['复制', '引用'],
    );
    fireEvent.click(within(ctxMenu).getByRole('menuitem', { name: '引用' }));
    assert.equal(onQuoteMessage.mock.calls.length, 1);
    assert.equal(onQuoteMessage.mock.calls[0]?.[0]?.msgUid, 'a-1');

    fireEvent.contextMenu(ownerBubble, { clientX: 120, clientY: 160 });
    fireEvent.click(within(screen.getByTestId('group-message-context-menu-a-1')).getByRole('menuitem', { name: '复制' }));
    assert.equal(writeText.mock.calls.length, 1);
    assert.equal(onMentionSender.mock.calls.length, 0);

    // 3. 1v1 DM message hides repeated sender name above bubble.
    const dmCard = screen.getByTestId('group-message-a-dm-1');
    assert.equal(within(dmCard).queryByText('阿尔宙斯'), null);
  });

  test('GroupChatComposer restores perched nameplate + PixelBusyMatrix while keeping spacious two-row card without @ button or shortcut hint', () => {
    const onSend = vi.fn();
    const baseProps = {
      activeChannel: SAMPLE_PROJECT_CHANNEL,
      channelDisplay: {
        title: 'Agent 任务管理系统 · 项目群',
        badge: null,
        avatarMode: 'group' as const,
        primaryAgent: null,
        secondaryAgent: null,
        focusAgent: null,
      },
      members: SAMPLE_MEMBERS,
      agentAvatarIndex: SAMPLE_AGENT_INDEX,
      busyChannelByMember: new Map<string, string>(),
      busyStatus: null,
      isTransparentAgentDm: false,
      errorBannerMessage: null,
      activeDraft: { text: 'hello', doc: null, mentions: [], pendingImages: [] },
      pendingImages: [],
      isDraggingImages: false,
      isSending: false,
      canSendMessage: true,
      allMentionCandidates: [],
      mentionMenuOpen: false,
      visibleMentionCandidates: [],
      safeMentionIndex: 0,
      editorSyncVersion: 0,
      editorRef: { current: null },
      fileInputRef: { current: null },
      extractImageFiles: () => [],
      onDocChange: vi.fn(),
      onSuggestionStateChange: vi.fn(),
      onHighlightMention: vi.fn(),
      onSelectMention: vi.fn(),
      onPasteImages: vi.fn(),
      onDropImages: vi.fn(),
      onComposerDragOver: vi.fn(),
      onComposerDragLeave: vi.fn(),
      onComposerDrop: vi.fn(),
      onFileInputChange: vi.fn(),
      onPreviewPendingImage: vi.fn(),
      onRemovePendingImage: vi.fn(),
      onSend,
    };

    const { rerender } = render(<GroupChatComposer {...baseProps} />);

    // Idle group keeps composer top border clean (nameplate pops out only when busy).
    assert.equal(screen.queryByTestId('chat-composer-nameplate'), null);
    assert.equal(document.querySelectorAll('[data-composer-corner]').length, 0);
    assert.equal(screen.queryByRole('button', { name: '插入 @' }), null);
    assert.equal(screen.queryByText(/Enter 发送/), null);

    const editor = screen.getByTestId('group-chat-tiptap-editor');
    assert.equal(editor.getAttribute('data-placeholder'), '发消息…');
    assert.ok(screen.getByRole('button', { name: '上传图片' }));

    const sendBtn = screen.getByRole('button', { name: '发送消息' });
    assert.ok(sendBtn.className.includes('friday-gba-btn-primary'));
    assert.equal(sendBtn.textContent?.trim(), '发送');
    fireEvent.click(sendBtn);
    assert.equal(onSend.mock.calls.length, 1);

    // L1 GBA dialogue frame dims when @ mention menu is open.
    const composerCard = screen.getByTestId('group-chat-composer-card');
    assert.ok(composerCard.className.includes('friday-gba-dialogue'));
    assert.equal(composerCard.getAttribute('data-dimmed'), 'false');

    // Busy group surfaces bouncing 32px perched sprites (clickable with preventDefault + friday:open-companion-terminal focus:false) + PixelBusyMatrix spinner.
    const peekEvents: Array<Record<string, unknown>> = [];
    const onPeekEvent = (e: Event) => {
      peekEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener('friday:open-companion-terminal', onPeekEvent);
    try {
      rerender(
        <GroupChatComposer
          {...baseProps}
          mentionMenuOpen
          activePeekingActorKey="local:task-management:sess-eng-2"
          busyStatus={{
            items: [
              {
                key: 'local:task-management:sess-eng-2',
                taskId: 'task-management',
                nodeId: 'local',
                agentId: 'eng-2',
                sessionId: 'sess-eng-2',
                avatarPokemonId: 4,
                isOwner: false,
                displayName: '工程 2 号',
              },
              {
                key: 'local:task-management:sess-eng-1',
                taskId: 'task-management',
                nodeId: 'local',
                sessionId: 'sess-eng-1',
                avatarPokemonId: 8,
                isOwner: false,
                displayName: '工程 1 号',
              },
              {
                key: 'local:task-management:sess-eng-3',
                taskId: 'task-management',
                nodeId: 'local',
                sessionId: 'sess-eng-3',
                avatarPokemonId: 1,
                isOwner: false,
                displayName: '工程 3 号',
              },
              {
                key: 'local:task-management:sess-pm',
                taskId: 'task-management',
                nodeId: 'local',
                sessionId: 'sess-pm',
                avatarPokemonId: 151,
                isOwner: false,
                displayName: '验收1号',
              },
              {
                key: 'local:task-management:sess-owner',
                taskId: '_friday',
                nodeId: 'local',
                sessionId: 'sess-owner',
                avatarPokemonId: 493,
                isOwner: true,
                displayName: '阿尔宙斯',
              },
              {
                key: 'local:task-management:sess-extra',
                taskId: 'task-management',
                nodeId: 'local',
                sessionId: 'sess-extra',
                avatarPokemonId: 386,
                isOwner: false,
                displayName: '代欧奇希斯',
              },
            ],
            label: '工程 2 号 等 6 位正在输入…',
          }}
        />,
      );
      assert.equal(screen.getByTestId('group-chat-composer-card').getAttribute('data-dimmed'), 'true');
      const groupNameplate = screen.getByTestId('chat-composer-nameplate');
      assert.equal(groupNameplate.getAttribute('data-nameplate-mode'), 'group');
      assert.equal(groupNameplate.querySelector('[data-avatar-kind="project"]'), null);
      const groupTyping = within(groupNameplate).getByTestId('group-chat-typing-indicator');
      assert.equal(groupTyping.getAttribute('aria-label'), '工程 2 号 等 6 位正在输入…');
      assert.equal(groupTyping.textContent?.includes('正在输入'), false);
      const busySprites = within(groupNameplate).getAllByTestId('chat-composer-nameplate-sprite');
      assert.equal(busySprites.length, 5);
      assert.ok(busySprites[0].className.includes('h-8'));
      assert.ok(busySprites[0].className.includes('w-8'));
      assert.ok(busySprites[0].className.includes('friday-pixel-perch-busy'));
      assert.equal(busySprites[0].getAttribute('title'), '工程 2 号');
      assert.equal(within(groupNameplate).getByTestId('chat-composer-busy-overflow').textContent, '+1');
      assert.ok(groupTyping.querySelector('[data-pixel-busy-matrix="true"]'));

      // Active peeking actor renders golden bottom bar; mousedown prevents blur and click dispatches focus:false companion event.
      const spriteBtns = within(groupNameplate).getAllByTestId('chat-composer-nameplate-sprite-btn');
      assert.equal(spriteBtns[0].getAttribute('data-peeking'), 'true');
      assert.ok(within(spriteBtns[0]).getByTestId('chat-composer-nameplate-peek-bar'));
      const mouseDownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      spriteBtns[0].dispatchEvent(mouseDownEvent);
      assert.equal(mouseDownEvent.defaultPrevented, true);
      fireEvent.click(spriteBtns[0]);
      assert.equal(peekEvents.length, 1);
      assert.equal(peekEvents[0].focus, false);
      assert.equal(peekEvents[0].agentId, 'eng-2');
      assert.equal(peekEvents[0].sessionId, 'sess-eng-2');
    } finally {
      window.removeEventListener('friday:open-companion-terminal', onPeekEvent);
    }

    // 1v1 DM collapses nameplate when idle and perches hopping 32px sprite + PixelBusyMatrix when busy.
    const dmChannel: GroupChannelSummary = {
      ...SAMPLE_PROJECT_CHANNEL,
      id: 'dm:agent:local:eng-2__user:global',
      kind: 'dm',
      title: '工程 2 号',
      projectId: undefined,
      participants: [
        SAMPLE_PROJECT_CHANNEL.participants[0]!,
        SAMPLE_PROJECT_CHANNEL.participants[2]!,
      ],
    };
    rerender(
      <GroupChatComposer
        {...baseProps}
        activeChannel={dmChannel}
        members={SAMPLE_MEMBERS.map((m) => ({ ...m, busy: false }))}
        channelDisplay={{
          title: '工程 2 号',
          badge: null,
          avatarMode: 'single',
          primaryAgent: dmChannel.participants[1]!,
          secondaryAgent: null,
          focusAgent: dmChannel.participants[1]!,
        }}
        busyStatus={null}
      />,
    );
    assert.equal(screen.queryByTestId('chat-composer-nameplate'), null);

    rerender(
      <GroupChatComposer
        {...baseProps}
        activeChannel={dmChannel}
        members={SAMPLE_MEMBERS}
        channelDisplay={{
          title: '工程 2 号',
          badge: null,
          avatarMode: 'single',
          primaryAgent: dmChannel.participants[1]!,
          secondaryAgent: null,
          focusAgent: dmChannel.participants[1]!,
        }}
        busyStatus={null}
      />,
    );
    const dmNameplate = screen.getByTestId('chat-composer-nameplate');
    assert.equal(dmNameplate.getAttribute('data-nameplate-mode'), 'single');
    const dmSprite = within(dmNameplate).getByTestId('chat-composer-nameplate-sprite');
    assert.equal(dmSprite.getAttribute('data-perch-busy'), 'true');
    assert.ok(dmSprite.className.includes('h-8'));
    assert.ok(dmSprite.className.includes('friday-pixel-perch-busy'));
    const dmTyping = within(dmNameplate).getByTestId('group-chat-typing-indicator');
    assert.equal(dmTyping.textContent?.trim(), '');
    assert.ok(dmTyping.getAttribute('aria-label')?.includes('正在处理'));
    assert.ok(dmTyping.querySelector('[data-pixel-busy-matrix="true"]'));
  });

  test('GroupChatMembersSidebar showcases Lv.xx cleanly (decluttered easter-egg & idle text) and unifies Files tab without duplicate bind bar', () => {
    render(
      <GroupChatMembersSidebar
        activeChannel={SAMPLE_PROJECT_CHANNEL}
        members={SAMPLE_MEMBERS}
        unassignedTasks={[]}
        nodes={[{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' }]}
        agentAvatarIndex={SAMPLE_AGENT_INDEX}
        isLoading={false}
        onStartDm={vi.fn(async () => null)}
        onFocusTask={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    // Default right members sidebar width is 260px so 4-6 char nicknames render untruncated.
    assert.equal(screen.getByTestId('group-chat-members-sidebar').style.width, '260px');

    // Borderless pill tabs show `成员 2` & `文件`, with duplicate × button & bottom avatar bar removed.
    assert.equal(screen.getByTestId('project-group-members-heading').textContent, '成员 2');
    assert.ok(screen.getByTestId('group-chat-right-tab-files'));
    assert.equal(screen.queryByTestId('group-chat-members-sidebar-collapse'), null);
    assert.equal(screen.queryByTestId('chat-header-more-change-avatar'), null);

    // Member rows showcase Lv.xx (gold at Lv.100) + C14 golden Easter-egg title by avatarPokemonId without `· 空闲` suffix.
    const arceusLv = screen.getByTestId('member-level-badge-local-_friday-sess-arceus');
    assert.equal(arceusLv.textContent, 'Lv.24');
    const arceusEgg = screen.getByTestId('member-easter-egg-badge-local-_friday-sess-arceus');
    assert.equal(arceusEgg.textContent, '创世神');
    assert.ok(arceusEgg.className.includes('text-[var(--gba-gold-text,#975800)]'));
    const arceusRow = screen.getByTestId('chat-member-row-local-_friday-sess-arceus');
    assert.equal(arceusRow.textContent?.includes('空闲'), false);

    const eng2Lv = screen.getByTestId('member-level-badge-local-task-management-sess-eng-2');
    assert.equal(eng2Lv.textContent, 'Lv.100');
    assert.equal(eng2Lv.getAttribute('data-max-level'), 'true');
    assert.ok(eng2Lv.className.includes('text-[var(--gba-gold-text,#975800)]'));

    // Switching to `文件` tab renders the single unified ProjectFilesPanel without duplicate bind bar.
    fireEvent.click(screen.getByTestId('group-chat-right-tab-files'));
    assert.equal(screen.queryByTestId('group-chat-files-bind-bar'), null);
    assert.ok(screen.getByTestId('mock-project-files-panel'));
  });

  test('GroupChatMembersSidebar uses selfPeerId fallback instead of hardcoded local when opening files (D-P1-4)', () => {
    const channelWithoutProjectNode: GroupChannelSummary = {
      ...SAMPLE_PROJECT_CHANNEL,
      projectNodeId: undefined,
      projectId: 'task-management',
    };
    render(
      <GroupChatMembersSidebar
        activeChannel={channelWithoutProjectNode}
        members={SAMPLE_MEMBERS}
        unassignedTasks={[]}
        nodes={[{ nodeId: 'peer-mac-real', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' }]}
        agentAvatarIndex={SAMPLE_AGENT_INDEX}
        isLoading={false}
        activeTab="files"
        onStartDm={vi.fn(async () => null)}
        onFocusTask={vi.fn()}
        onCollapse={vi.fn()}
        adHocFilesRoot={{
          id: 'personal-dir:peer-mac-real:/w',
          kind: 'project-dir',
          label: '个人目录',
          path: '/w',
          nodeId: 'peer-mac-real',
        }}
      />,
    );
    const filesPanel = screen.getByTestId('mock-project-files-panel');
    assert.equal(filesPanel.getAttribute('data-project-node-id'), 'peer-mac-real');
  });

  test('Oversight (agent-to-agent) DM keeps GroupChatHeader clean and perches twin nameplate + PixelBusyMatrix on read-only composer banner', () => {
    const oversightChannel: GroupChannelSummary = {
      id: 'dm:agent:local:friday-high__agent:local:eng-2',
      kind: 'dm',
      title: '阿尔宙斯 ↔ 工程 2 号',
      participants: [
        { key: 'agent:local:friday-high', kind: 'owner', nodeId: 'local', taskId: '_friday', sessionId: 'sess-arceus', label: '阿尔宙斯' },
        { key: 'agent:local:eng-2', kind: 'task', nodeId: 'local', taskId: 'task-management', sessionId: 'sess-eng-2', label: '工程 2 号' },
      ],
      createdAt: '2026-12-12T10:00:00.000Z',
      updatedAt: '2026-12-12T12:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    const channelDisplay = {
      title: '阿尔宙斯 ↔ 工程 2 号',
      badge: null,
      avatarMode: 'dual' as const,
      primaryAgent: oversightChannel.participants[0]!,
      secondaryAgent: oversightChannel.participants[1]!,
      focusAgent: oversightChannel.participants[0]!,
    };

    render(
      <div>
        <GroupChatHeader
          activeChannel={oversightChannel}
          activeChannelId={oversightChannel.id}
          channelDisplay={channelDisplay}
          headerSubtitle="员工协作旁观 · 只读模式"
          members={SAMPLE_MEMBERS}
          nodes={[{ nodeId: 'peer-mac-real', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' }]}
          agentAvatarIndex={SAMPLE_AGENT_INDEX}
          busyChannelByMember={new Map()}
          agentParticipants={oversightChannel.participants}
          isProjectGroup={false}
          isArchivedProjectGroup={false}
          isOwnerOffline={false}
          isGroupChannel={false}
          isTransparentAgentDm
          isActiveDmPinned={false}
          membersSidebarOpen={false}
          rightSidebarTab="members"
          mobileChannelsOpen={false}
          connectionStatus="connected"
          projectGroupTarget={null}
          primaryDmTarget={null}
          dmPersonalContext={null}
          isDmPersonalDirActive={false}
          onToggleMobileChannels={vi.fn()}
          onOpenProjectAvatarPicker={vi.fn()}
          onRefreshMembersAndChannels={vi.fn()}
          onToggleRepoDrawer={vi.fn()}
          onOpenTaskFile={vi.fn()}
          onToggleMembersSidebar={vi.fn()}
          onToggleFilesSidebar={vi.fn()}
          onToggleChannelPin={vi.fn()}
          onOpenMessageTerminal={vi.fn()}
          onResumeAutoWakeup={vi.fn()}
          searchPanelOpen={false}
          onToggleSearchPanel={vi.fn()}
        />
        <GroupChatComposer
          activeChannel={oversightChannel}
          channelDisplay={channelDisplay}
          members={SAMPLE_MEMBERS}
          agentAvatarIndex={SAMPLE_AGENT_INDEX}
          busyChannelByMember={new Map()}
          busyStatus={null}
          isTransparentAgentDm
          isReadOnly
          readOnlyReason="oversight"
          errorBannerMessage={null}
          activeDraft={{ text: '', doc: null, mentions: [], pendingImages: [] }}
          pendingImages={[]}
          isDraggingImages={false}
          isSending={false}
          canSendMessage={false}
          allMentionCandidates={[]}
          mentionMenuOpen={false}
          visibleMentionCandidates={[]}
          safeMentionIndex={0}
          editorSyncVersion={0}
          editorRef={{ current: null }}
          fileInputRef={{ current: null }}
          extractImageFiles={() => []}
          onDocChange={vi.fn()}
          onSuggestionStateChange={vi.fn()}
          onHighlightMention={vi.fn()}
          onSelectMention={vi.fn()}
          onPasteImages={vi.fn()}
          onDropImages={vi.fn()}
          onComposerDragOver={vi.fn()}
          onComposerDragLeave={vi.fn()}
          onComposerDrop={vi.fn()}
          onFileInputChange={vi.fn()}
          onPreviewPendingImage={vi.fn()}
          onRemovePendingImage={vi.fn()}
          onSend={vi.fn()}
        />
      </div>,
    );

    // Header stays clean without live typing indicator.
    assert.ok(screen.getByText('员工协作旁观 · 只读模式'));

    // Oversight footer perches busy sprite + PixelBusyMatrix on top of the compact read-only banner.
    const oversightFooter = screen.getByTestId('group-chat-oversight-readonly-footer');
    const nameplate = within(oversightFooter).getByTestId('chat-composer-nameplate');
    assert.equal(nameplate.getAttribute('data-nameplate-mode'), 'dual');
    const sprites = within(nameplate).getAllByTestId('chat-composer-nameplate-sprite');
    assert.equal(sprites.length, 1);
    assert.equal(sprites[0]?.getAttribute('data-perch-busy'), 'true');
    const typing = within(nameplate).getByTestId('group-chat-typing-indicator');
    assert.ok(typing.getAttribute('aria-label')?.includes('正在'));
    assert.equal(typing.textContent?.trim(), '');
    assert.ok(typing.querySelector('[data-pixel-busy-matrix="true"]'));
  });

  test('v3.4.2 GroupChatMentionMenu uses L2 GBA menu with golden cursor and strips header bar, 全员 pill, and easter-egg noise', () => {
    render(
      <GroupChatMentionMenu
        candidates={[
          {
            key: 'all',
            mentionTarget: 'all',
            insertToken: '所有人',
            displayName: '所有人',
            taskId: 'all',
            taskTitle: '所有人',
            sessionId: null,
            sessionLabel: null,
            nodeId: 'local',
            nodeName: '项目群',
            nodeTag: null,
            mentionHandle: '@所有人',
            pokemonName: '阿尔宙斯',
            isOwner: false,
            isAll: true,
            status: 'idle',
          },
          {
            key: 'local:_friday:sess-arceus',
            mentionTarget: 'agent:local:friday-high',
            insertToken: '阿尔宙斯',
            displayName: '阿尔宙斯',
            taskId: '_friday',
            taskTitle: '星期五',
            sessionId: 'sess-arceus',
            sessionLabel: '阿尔宙斯',
            nodeId: 'local',
            nodeName: 'MacBook',
            nodeTag: 'MAC',
            mentionHandle: '@阿尔宙斯',
            pokemonName: '阿尔宙斯',
            pokemonId: 493,
            avatarPokemonId: 493,
            easterEggTitle: '创世神',
            isOwner: true,
            status: 'idle',
          },
        ]}
        highlightedIndex={0}
        onHighlight={vi.fn()}
        onSelect={vi.fn()}
      />,
    );

    const menu = screen.getByTestId('group-chat-mention-menu');
    assert.ok(menu.className.includes('friday-gba-menu'));
    assert.equal(within(menu).queryByText('选择要 @ 的成员'), null);
    assert.equal(within(menu).queryByText('全员'), null);
    assert.equal(within(menu).queryByText('创世神'), null);
    const allOpt = within(menu).getByTestId('mention-option-all');
    assert.equal(allOpt.getAttribute('aria-selected'), 'true');
    assert.ok(allOpt.querySelector('.friday-gba-cursor'));
  });

  test('v3.4.2 GroupChatSearchPanel omits 全部/全部时间 pills, toggles active filter off on re-click, and hides sender select in 1v1 DM', () => {
    const { rerender } = render(
      <GroupChatSearchPanel
        embedded
        open
        channelId="dm:agent:local:eng-2__user:global"
        channelTitle="工程 2 号"
        senderOptions={[
          { value: 'agent:local:eng-2', label: '工程 2 号' },
          { value: 'user:global', label: '黄皮耗子' },
        ]}
        onJumpToMessage={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    assert.equal(screen.queryByTestId('chat-search-kind-all'), null);
    assert.equal(screen.queryByTestId('chat-search-range-all'), null);
    assert.equal(screen.queryByTestId('chat-search-sender-select'), null);
    assert.equal(screen.getByTestId('chat-search-input').getAttribute('placeholder'), '搜索记录…');

    const imgPill = screen.getByTestId('chat-search-kind-image');
    assert.equal(imgPill.getAttribute('aria-pressed'), 'false');
    fireEvent.click(imgPill);
    assert.equal(imgPill.getAttribute('aria-pressed'), 'true');
    fireEvent.click(imgPill);
    assert.equal(imgPill.getAttribute('aria-pressed'), 'false');

    const range7d = screen.getByTestId('chat-search-range-7d');
    fireEvent.click(range7d);
    assert.equal(range7d.getAttribute('aria-pressed'), 'true');
    fireEvent.click(range7d);
    assert.equal(range7d.getAttribute('aria-pressed'), 'false');

    // Group channel shows sender select.
    rerender(
      <GroupChatSearchPanel
        embedded
        open
        channelId="project:task-management"
        channelTitle="Agent 任务管理系统"
        senderOptions={[
          { value: 'agent:local:eng-2', label: '工程 2 号' },
          { value: 'user:global', label: '黄皮耗子' },
        ]}
        onJumpToMessage={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    assert.ok(screen.getByTestId('chat-search-sender-select'));
  });
});

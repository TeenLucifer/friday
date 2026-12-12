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
    role: '总控',
    sessionId: 'sess-arceus',
    avatarPokemonId: 493,
    level: 24,
    isMaxLevel: false,
  },
  {
    id: 'eng-2',
    nodeId: 'local',
    name: '工程 2 号',
    role: '前端主程',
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
  test('GroupChatHeader surfaces inline typing indicator under title and renders borderless monochrome icons with ⋯ popover', () => {
    const onToggleSearchPanel = vi.fn();
    const onToggleFilesSidebar = vi.fn();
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
        busyStatus={{
          items: [
            {
              key: 'local:task-management:sess-eng-2',
              taskId: 'task-management',
              nodeId: 'local',
              sessionId: 'sess-eng-2',
              avatarPokemonId: 4,
              isOwner: false,
              displayName: '工程 2 号',
            },
          ],
          label: '工程 2 号 正在输入…',
        }}
        groupMemberCount={2}
        members={SAMPLE_MEMBERS}
        nodes={[]}
        agentAvatarIndex={SAMPLE_AGENT_INDEX}
        busyChannelByMember={new Map()}
        agentParticipants={SAMPLE_PROJECT_CHANNEL.participants.filter((p) => p.kind !== 'user')}
        isProjectGroup
        isArchivedProjectGroup={false}
        isOwnerOffline={false}
        isGroupChannel
        isTransparentAgentDm={false}
        isActiveDmPinned={false}
        membersSidebarOpen
        rightSidebarTab="members"
        mobileChannelsOpen={false}
        connectionStatus="connected"
        projectGroupTarget={{ taskId: 'task-management', nodeId: 'local' }}
        primaryDmTarget={null}
        dmPersonalContext={null}
        isDmPersonalDirActive={false}
        onToggleMobileChannels={vi.fn()}
        onOpenProjectAvatarPicker={onOpenProjectAvatarPicker}
        onRefreshMembersAndChannels={vi.fn()}
        onToggleRepoDrawer={vi.fn()}
        onOpenTaskFile={vi.fn()}
        onToggleMembersSidebar={onToggleMembersSidebar}
        onToggleFilesSidebar={onToggleFilesSidebar}
        onToggleChannelPin={vi.fn()}
        onOpenMessageTerminal={vi.fn()}
        onToggleSearchPanel={onToggleSearchPanel}
      />,
    );

    // Inline typing indicator renders inside header beneath title.
    const typing = screen.getByTestId('group-chat-typing-indicator');
    assert.ok(typing.textContent?.includes('工程 2 号 正在输入…'));
    assert.equal(screen.getByTestId('chat-header-member-count').textContent, '2');

    // No rectangular bordered `task-context-quick-actions` in top header (moved into Files tab).
    assert.equal(screen.queryByTestId('task-context-quick-actions'), null);

    // Borderless icons work cleanly.
    const searchBtn = screen.getByTestId('chat-header-search-button');
    const filesBtn = screen.getByTestId('chat-header-files-button');
    const membersBtn = screen.getByTestId('group-chat-toggle-members-sidebar');
    assert.equal(searchBtn.className.includes('border '), false);
    assert.equal(filesBtn.className.includes('border '), false);
    assert.equal(membersBtn.className.includes('border '), false);
    fireEvent.click(searchBtn);
    fireEvent.click(filesBtn);
    fireEvent.click(membersBtn);
    assert.equal(onToggleSearchPanel.mock.calls.length, 1);
    assert.equal(onToggleFilesSidebar.mock.calls.length, 1);
    assert.equal(onToggleMembersSidebar.mock.calls.length, 1);

    // `⋯ 更多` menu exposes project files & avatar edit actions.
    fireEvent.click(screen.getByTestId('chat-header-more-menu-trigger'));
    const moreMenu = screen.getByTestId('chat-header-more-menu');
    fireEvent.click(within(moreMenu).getByTestId('chat-header-more-change-avatar'));
    assert.equal(onOpenProjectAvatarPicker.mock.calls.length, 1);
  });

  test('GroupChatMessageCard renders borderless bubbles, omits user avatar/name and agent Lv/easter-egg clutter, hides 1v1 DM names, and provides hover 引用|复制|@TA capsule', () => {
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

    // 1. User message: pure solid blue bubble, zero avatar, zero name, zero 皮神 pill, hover capsule omits @TA & anchors right-2 w-max whitespace-nowrap.
    const userCard = screen.getByTestId('group-message-u-1');
    const userBubble = screen.getByTestId('group-message-bubble-u-1');
    assert.ok(userBubble.className.includes('bg-[#2563EB]'));
    assert.equal(userBubble.className.includes('border '), false);
    assert.equal(userCard.querySelector('[data-avatar-kind="user-pikachu"]'), null);
    assert.equal(userCard.textContent?.includes('黄皮耗子'), false);
    assert.equal(userCard.textContent?.includes('皮神'), false);
    assert.equal(screen.queryByTestId('group-message-hover-mention-u-1'), null);
    const userHoverCapsule = screen.getByTestId('group-message-hover-actions-u-1');
    assert.ok(userHoverCapsule.className.includes('w-max'));
    assert.ok(userHoverCapsule.className.includes('whitespace-nowrap'));
    assert.ok(userHoverCapsule.className.includes('right-2'));

    // 2. Owner/Agent message in group: 36px avatar + quiet gray name, --surface-bubble fill, zero Lv/创世神/MAC clutter, left-2 hover capsule, wide table wrapped.
    const ownerCard = screen.getByTestId('group-message-a-1');
    const ownerBubble = screen.getByTestId('group-message-bubble-a-1');
    assert.ok(ownerBubble.className.includes('bg-[var(--surface-bubble)]'));
    assert.equal(ownerBubble.className.includes('border '), false);
    const ownerHoverCapsule = screen.getByTestId('group-message-hover-actions-a-1');
    assert.ok(ownerHoverCapsule.className.includes('w-max'));
    assert.ok(ownerHoverCapsule.className.includes('whitespace-nowrap'));
    assert.ok(ownerHoverCapsule.className.includes('left-2'));
    assert.ok(ownerCard.querySelector('[data-avatar-kind="pokemon"]')?.className.includes('h-9 w-9'));
    assert.ok(within(ownerCard).getByText('阿尔宙斯'));
    assert.equal(within(ownerCard).queryByTestId('message-sender-level'), null);
    assert.equal(within(ownerCard).queryByTestId('pokemon-easter-egg-badge-a-1'), null);
    assert.ok(within(ownerBubble).getByTestId('group-chat-markdown-table-wrap'));

    // Hover action capsule: 引用 | 复制 | @TA all trigger exact callbacks.
    fireEvent.click(screen.getByTestId('group-message-hover-quote-a-1'));
    assert.equal(onQuoteMessage.mock.calls.length, 1);
    assert.equal(onQuoteMessage.mock.calls[0]?.[0]?.msgUid, 'a-1');

    fireEvent.click(screen.getByTestId('group-message-hover-copy-a-1'));
    assert.equal(writeText.mock.calls.length, 1);
    assert.equal(screen.getByTestId('group-message-hover-copy-a-1').textContent, '已复制');

    fireEvent.click(screen.getByTestId('group-message-hover-mention-a-1'));
    assert.equal(onMentionSender.mock.calls.length, 1);
    assert.equal(onMentionSender.mock.calls[0]?.[0]?.id, 'agent:local:friday-high');

    // 3. 1v1 DM message hides repeated sender name above bubble.
    const dmCard = screen.getByTestId('group-message-a-dm-1');
    assert.equal(within(dmCard).queryByText('阿尔宙斯'), null);
  });

  test('GroupChatComposer removes nameplate, corner brackets, standalone @ button, and shortcut hint while preserving image upload & circular send', () => {
    const onSend = vi.fn();
    render(
      <GroupChatComposer
        activeChannel={SAMPLE_PROJECT_CHANNEL}
        channelDisplay={{
          title: 'Agent 任务管理系统 · 项目群',
          badge: null,
          avatarMode: 'group',
          primaryAgent: null,
          secondaryAgent: null,
          focusAgent: null,
        }}
        isTransparentAgentDm={false}
        errorBannerMessage={null}
        activeDraft={{ text: 'hello', doc: null, mentions: [], pendingImages: [] }}
        pendingImages={[]}
        isDraggingImages={false}
        isSending={false}
        canSendMessage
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
        onSend={onSend}
      />,
    );

    assert.equal(screen.queryByTestId('chat-composer-nameplate'), null);
    assert.equal(document.querySelectorAll('[data-composer-corner]').length, 0);
    assert.equal(screen.queryByRole('button', { name: '插入 @' }), null);
    assert.equal(screen.queryByText(/Enter 发送/), null);

    const editor = screen.getByTestId('group-chat-tiptap-editor');
    assert.equal(editor.getAttribute('data-placeholder'), '发消息…');
    assert.ok(screen.getByRole('button', { name: '上传图片' }));

    const sendBtn = screen.getByRole('button', { name: '发送消息' });
    assert.ok(sendBtn.className.includes('rounded-full'));
    assert.ok(sendBtn.className.includes('bg-[#2563EB]'));
    fireEvent.click(sendBtn);
    assert.equal(onSend.mock.calls.length, 1);
  });

  test('GroupChatMembersSidebar showcases Lv.xx & borderless easter-egg titles in member rows and hosts + 关联目录 inside Files tab', () => {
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

    // Borderless pill tabs show `成员 2` & `文件`.
    assert.equal(screen.getByTestId('project-group-members-heading').textContent, '成员 2');
    assert.ok(screen.getByTestId('group-chat-right-tab-files'));

    // Member rows showcase Lv.xx (gold at Lv.100) and borderless easter-egg pill (`创世神`).
    const arceusLv = screen.getByTestId('member-level-badge-local-_friday-sess-arceus');
    assert.equal(arceusLv.textContent, 'Lv.24');
    const arceusBadge = screen.getByTestId('member-easter-egg-badge-local-_friday-sess-arceus');
    assert.equal(arceusBadge.textContent, '创世神');
    assert.equal(arceusBadge.className.includes('border '), false);

    const eng2Lv = screen.getByTestId('member-level-badge-local-task-management-sess-eng-2');
    assert.equal(eng2Lv.textContent, 'Lv.100');
    assert.equal(eng2Lv.getAttribute('data-max-level'), 'true');
    assert.ok(eng2Lv.className.includes('text-amber-500'));

    // Switching to `文件` tab exposes `+ 关联目录` (`TaskContextQuickActions`) clearly.
    fireEvent.click(screen.getByTestId('group-chat-right-tab-files'));
    const bindBar = screen.getByTestId('group-chat-files-bind-bar');
    assert.ok(within(bindBar).getByRole('button', { name: '关联目录' }));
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

  test('GroupChatHeader surfaces live typing indicator in oversight (agent-to-agent) DM channels (D-P1-2)', () => {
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

    render(
      <GroupChatHeader
        activeChannel={oversightChannel}
        activeChannelId={oversightChannel.id}
        channelDisplay={{
          title: '阿尔宙斯 ↔ 工程 2 号',
          badge: null,
          avatarMode: 'dual',
          primaryAgent: oversightChannel.participants[0]!,
          secondaryAgent: oversightChannel.participants[1]!,
          focusAgent: oversightChannel.participants[0]!,
        }}
        headerSubtitle="员工协作旁观 · 只读模式"
        busyStatus={null}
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
      />,
    );

    const typing = screen.getByTestId('group-chat-typing-indicator');
    assert.ok(typing.textContent?.includes('正在输入'));
  });
});

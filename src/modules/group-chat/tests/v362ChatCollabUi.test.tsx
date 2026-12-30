import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { buildAgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import { GroupChatInlineStatusBanner } from '@/modules/group-chat/components/GroupChatInlineStatusBanner';
import { GroupChatPendingQueueBar } from '@/modules/group-chat/components/GroupChatPendingQueueBar';
import { GroupChatProvider, useGroupChat } from '@/modules/group-chat/context/GroupChatContext';
import { GroupChatComposer } from '@/modules/group-chat/GroupChatComposer';
import { GroupChatHeader } from '@/modules/group-chat/GroupChatHeader';
import {
  buildMentionCandidates,
  GroupChatMentionMenu,
} from '@/modules/group-chat/GroupChatMentionMenu';
import { GroupChatMessageCard } from '@/modules/group-chat/GroupChatMessageCard';
import { GroupChatPanel } from '@/modules/group-chat/GroupChatSidebar';
import type { GroupChatComposerEditorHandle } from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import {
  fetchChannelPendingQueue,
  formatDefaultResponderLabel,
  readChannelDefaultResponder,
  readMessageDeliveryMode,
  resolveEffectiveDefaultResponder,
  WAVE3_GROUP_API_PREFIX,
  type GroupChannelWithWave3,
  type GroupMessageWithWave3,
  type GroupPendingQueueItem,
} from '@/modules/group-chat/utils/wave3Compat';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
} from '@/shared/types';
import { __resetOverlayStackForTests } from '@/shared/ui/overlayStack';

const mocks = vi.hoisted(() => ({
  authenticatedFetch: vi.fn(),
  listChannels: vi.fn(),
  listMessages: vi.fn(),
  listMembers: vi.fn(),
  sendMessage: vi.fn(),
  markRead: vi.fn(),
  resumeAutoWakeup: vi.fn(),
}));

const MOCK_WORKBENCH_NODES = [
  { id: 'local', name: 'MacBook', displayName: 'MacBook', isLocal: true, status: 'online' as const, platform: 'darwin' },
  { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', isLocal: false, status: 'offline' as const, platform: 'win32' },
];
const MOCK_ONLINE_NODES = [MOCK_WORKBENCH_NODES[0]!];
const MOCK_SET_ACTIVE_NODE = vi.fn();
const MOCK_NODES_CTX = {
  selfPeerId: 'local',
  activeNodeId: 'local',
  nodes: MOCK_WORKBENCH_NODES,
  onlineNodes: MOCK_ONLINE_NODES,
  isNodeOffline: (nodeId?: string | null) => nodeId === 'node-win',
  setActiveNodeId: MOCK_SET_ACTIVE_NODE,
};

const EMPTY_TASKS: never[] = [];
const EMPTY_REPOS: never[] = [];
const EMPTY_SNAPSHOTS: Record<string, never> = {};
const EMPTY_NODE_SNAPSHOT = { tasks: EMPTY_TASKS, availableRepos: EMPTY_REPOS, isOffline: false };
const MOCK_TASKS_CTX = {
  tasks: EMPTY_TASKS,
  localFridayTask: null,
  availableRepos: EMPTY_REPOS,
  snapshotsByNode: EMPTY_SNAPSHOTS,
  getNodeSnapshot: () => EMPTY_NODE_SNAPSHOT,
  setFocusedTask: vi.fn(),
  workspaceActions: {
    openTaskSession: vi.fn(),
    launchTaskTerminal: vi.fn(),
    openTaskFile: vi.fn(),
    openRepoByName: vi.fn(),
    renameSession: vi.fn(),
    syncSessionTabTitle: vi.fn(),
  },
};

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node?: { isLocal?: boolean; status?: string } | null) =>
    Boolean(node && (node.isLocal || node.status === 'online')),
  useNodes: () => MOCK_NODES_CTX,
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => MOCK_TASKS_CTX,
  SessionInlineRenameControl: ({ currentLabel }: { currentLabel: string }) => <span>{currentLabel}</span>,
}));

vi.mock('@/modules/auth/context/AuthContext', () => ({
  useAuth: () => ({ isLoading: false, user: { id: 'u-1', username: '黄皮耗子' } }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    authenticatedFetch: (...args: unknown[]) => mocks.authenticatedFetch(...args),
    api: {
      ...(actual.api as Record<string, unknown>),
      agents: {
        list: () => Promise.resolve(new Response(JSON.stringify({ agents: [] }), { status: 200 })),
      },
      groupChat: {
        listChannels: (...args: unknown[]) => mocks.listChannels(...args),
        listMessages: (...args: unknown[]) => mocks.listMessages(...args),
        listMembers: (...args: unknown[]) => mocks.listMembers(...args),
        sendMessage: (...args: unknown[]) => mocks.sendMessage(...args),
        markRead: (...args: unknown[]) => mocks.markRead(...args),
        resumeAutoWakeup: (...args: unknown[]) => mocks.resumeAutoWakeup(...args),
      },
    },
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const PROJECT_CHANNEL: GroupChannelWithWave3 = {
  id: 'project:alpha',
  kind: 'group',
  title: '任务协同 · 项目群',
  projectId: 'alpha',
  projectNodeId: 'local',
  projectStatus: 'in_progress',
  defaultResponder: 'pm',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
    {
      key: 'agent:local:pm-1',
      kind: 'session',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'alpha',
      agentId: 'pm-1',
      memberRole: 'pm',
      sessionId: 'sess-pm-1',
      label: '代欧奇希斯',
    },
    {
      key: 'agent:local:eng-3',
      kind: 'session',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'alpha',
      agentId: 'eng-3',
      sessionId: 'sess-eng-3',
      label: '工程 3 号',
    },
    {
      key: 'agent:node-win:eng-win',
      kind: 'session',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'alpha',
      agentId: 'eng-win',
      sessionId: 'sess-win',
      label: 'Win 工程',
    },
  ],
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T01:00:00.000Z',
  lastMessageSortKey: '0001',
  lastMessagePreview: null,
  lastMessageAt: null,
  lastSenderName: null,
  unreadCount: 0,
};

const MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:alpha:sess-pm-1',
    agentId: 'pm-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'alpha',
    taskTitle: '任务协同',
    taskStatus: 'in_progress',
    repos: ['friday'],
    sessionId: 'sess-pm-1',
    provider: 'claude',
    sessionLabel: '代欧奇希斯',
    role: 'member',
    mentionHandle: '代欧奇希斯',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: null,
    messageCount: 1,
  },
  {
    memberId: 'local:alpha:sess-eng-3',
    agentId: 'eng-3',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'alpha',
    taskTitle: '任务协同',
    taskStatus: 'in_progress',
    repos: ['friday'],
    sessionId: 'sess-eng-3',
    provider: 'agy',
    sessionLabel: '工程 3 号',
    role: 'member',
    mentionHandle: '工程 3 号',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 1,
  },
  {
    memberId: 'node-win:alpha:sess-win',
    agentId: 'eng-win',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'alpha',
    taskTitle: '任务协同',
    taskStatus: 'in_progress',
    repos: ['friday'],
    sessionId: 'sess-win',
    provider: 'codex',
    sessionLabel: 'Win 工程',
    role: 'member',
    mentionHandle: 'Win 工程',
    alive: false,
    busy: false,
    state: 'exited',
    lastMessageAt: null,
    messageCount: 0,
  },
];

const NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true },
  { nodeId: 'node-win', nodeName: 'Win工作机', platform: 'win32', reachable: false, isLocal: false, reason: 'disconnected' },
];

const AGENT_INDEX = buildAgentAvatarIndex([
  { id: 'pm-1', nodeId: 'local', name: '代欧奇希斯', sessionId: 'sess-pm-1', avatarPokemonId: 386 },
  { id: 'eng-3', nodeId: 'local', name: '工程 3 号', sessionId: 'sess-eng-3', avatarPokemonId: 3 },
  { id: 'eng-win', nodeId: 'node-win', name: 'Win 工程', sessionId: 'sess-win', avatarPokemonId: 6 },
]);

const BASE_MESSAGE: GroupMessage = {
  msgUid: 'msg-action-1',
  sortKey: '0000000000100:0000:msg-action-1',
  channelId: PROJECT_CHANNEL.id,
  senderType: 'member',
  senderName: '工程 3 号',
  nodeId: 'local',
  nodeName: 'MacBook',
  taskId: 'alpha',
  taskTitle: '任务协同',
  agentId: 'eng-3',
  sessionId: 'sess-eng-3',
  provider: 'agy',
  kind: 'chat',
  background: null,
  conclusion: null,
  content: '这是一条普通行动消息。',
  artifacts: [],
  mentions: [],
  needsUserAttention: false,
  createdAt: '2026-12-29T04:00:00.000Z',
};

function ChannelHost() {
  const { selectChannel, refreshChannels } = useGroupChat();
  return (
    <div>
      <button type="button" data-testid="select-project-alpha" onClick={() => selectChannel(PROJECT_CHANNEL.id)}>
        open
      </button>
      <button
        type="button"
        data-testid="refresh-channels-trigger"
        onClick={() => void refreshChannels({ silent: true })}
      >
        refresh
      </button>
      <GroupChatPanel isActive />
    </div>
  );
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  __resetOverlayStackForTests();
  mocks.authenticatedFetch.mockReset();
  mocks.listChannels.mockReset().mockImplementation(() =>
    Promise.resolve(jsonResponse({ channels: [PROJECT_CHANNEL], totalUnreadCount: 0 })),
  );
  mocks.listMembers.mockReset().mockImplementation(() =>
    Promise.resolve(
      jsonResponse({ members: MEMBERS, unassignedTasks: [], nodes: NODES, queriedAt: '2026-12-29T04:00:00.000Z' }),
    ),
  );
  mocks.listMessages.mockReset().mockImplementation(() =>
    Promise.resolve(
      jsonResponse({
        channelId: PROJECT_CHANNEL.id,
        messages: [BASE_MESSAGE],
        hasMore: false,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    ),
  );
  mocks.sendMessage.mockReset();
  mocks.markRead.mockReset().mockImplementation(() => Promise.resolve(jsonResponse({ ok: true })));
  mocks.resumeAutoWakeup.mockReset().mockImplementation(() =>
    Promise.resolve(jsonResponse({ ok: true, channel: { ...PROJECT_CHANNEL, autoWakePausedAt: null } })),
  );
});

afterEach(() => {
  cleanup();
  __resetOverlayStackForTests();
});

describe('v3.6.2 Wave 3 Track 3 — wave3Compat pure contract helpers', () => {
  test('resolves defaultResponder fallbacks, deliveryMode defaults, and labels accurately', () => {
    const bareProject: GroupChannelSummary = { ...PROJECT_CHANNEL, defaultResponder: undefined } as GroupChannelSummary;
    assert.equal(readChannelDefaultResponder(bareProject), null);
    assert.equal(resolveEffectiveDefaultResponder(bareProject, true), 'pm');
    assert.equal(resolveEffectiveDefaultResponder(bareProject, false), 'mentions_only');
    assert.equal(resolveEffectiveDefaultResponder(PROJECT_CHANNEL, true, 'all'), 'all');
    assert.equal(formatDefaultResponderLabel('pm'), 'PM');
    assert.equal(formatDefaultResponderLabel('mentions_only'), '仅@');
    assert.equal(formatDefaultResponderLabel('all'), '全员');
    assert.equal(
      formatDefaultResponderLabel('agent:local:eng-3', (key) => (key === 'agent:local:eng-3' ? '工程 3 号' : null)),
      '工程 3 号',
    );

    const statusMsg: GroupMessageWithWave3 = { ...BASE_MESSAGE, deliveryMode: 'status' };
    assert.equal(readMessageDeliveryMode(BASE_MESSAGE), 'action');
    assert.equal(readMessageDeliveryMode(statusMsg), 'status');
  });
});

function makeBaseComposerProps(overrides: Partial<Parameters<typeof GroupChatComposer>[0]> = {}) {
  return {
    activeChannel: PROJECT_CHANNEL,
    channelDisplay: {
      title: PROJECT_CHANNEL.title,
      badge: null,
      avatarMode: 'group' as const,
      primaryAgent: null,
      secondaryAgent: null,
      focusAgent: null,
    },
    members: MEMBERS,
    nodes: NODES,
    agentAvatarIndex: AGENT_INDEX,
    busyChannelByMember: new Map<string, string>(),
    isProjectGroup: true,
    isArchivedProjectGroup: false,
    isOwnerOffline: false,
    isTransparentAgentDm: false,
    errorBannerMessage: null,
    activeDraft: { text: '', mentions: [], doc: null, pendingImages: [] },
    pendingImages: [],
    isDraggingImages: false,
    isSending: false,
    canSendMessage: false,
    allMentionCandidates: [],
    mentionMenuOpen: false,
    visibleMentionCandidates: [],
    safeMentionIndex: 0,
    editorSyncVersion: 0,
    editorRef: createRef<GroupChatComposerEditorHandle>(),
    fileInputRef: createRef<HTMLInputElement>(),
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
    onSend: vi.fn(),
    ...overrides,
  };
}

describe('v3.6.2 Wave 3 Track 3 — GroupChatComposer bottom-left default responder selector (removed from header)', () => {
  test('GroupChatHeader stays clean without default responder button; GroupChatComposer renders upward menu on active project groups only and preserves focus', async () => {
    const onChangeDefaultResponder = vi.fn();

    const { rerender } = render(
      <div>
        <input type="text" data-testid="composer-outside-input" aria-label="外部输入" />
        <GroupChatHeader
          activeChannel={PROJECT_CHANNEL}
          activeChannelId={PROJECT_CHANNEL.id}
          channelDisplay={{
            title: PROJECT_CHANNEL.title,
            badge: null,
            avatarMode: 'group',
            primaryAgent: null,
            secondaryAgent: null,
            focusAgent: null,
          }}
          headerSubtitle="3 位成员"
          members={MEMBERS}
          nodes={NODES}
          agentAvatarIndex={AGENT_INDEX}
          busyChannelByMember={new Map()}
          isProjectGroup
          isArchivedProjectGroup={false}
          isOwnerOffline={false}
          isGroupChannel
          isTransparentAgentDm={false}
          membersSidebarOpen={false}
          connectionStatus="connected"
          primaryDmTarget={null}
          onOpenProjectAvatarPicker={vi.fn()}
          onRefreshMembersAndChannels={vi.fn()}
          onToggleMembersSidebar={vi.fn()}
        />
        <GroupChatComposer
          {...makeBaseComposerProps({ onChangeDefaultResponder })}
        />
      </div>,
    );

    // Header must NOT render default responder control anymore.
    assert.equal(screen.queryByTestId('chat-header-default-responder-trigger'), null);

    // Trigger lives inside the composer card toolbar with concise `默认回复: PM` copy.
    const composerCard = screen.getByTestId('group-chat-composer-card');
    const trigger = within(composerCard).getByTestId('chat-composer-default-responder-trigger');
    assert.equal(trigger.getAttribute('data-default-responder'), 'pm');
    assert.ok(trigger.textContent?.includes('默认回复:'));
    assert.ok(trigger.textContent?.includes('PM'));
    assert.equal(trigger.textContent?.includes('PM 默认'), false);

    // MouseDown on trigger prevents stealing focus from active input.
    const mouseDownEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    trigger.dispatchEvent(mouseDownEvt);
    assert.equal(mouseDownEvt.defaultPrevented, true);

    // Open upward popover menu -> presets + project members (offline Win member disabled).
    fireEvent.click(trigger);
    const menu = within(composerCard).getByTestId('chat-composer-default-responder-menu');
    assert.ok(menu.className.includes('bottom-full'));
    assert.ok(menu.className.includes('left-0'));
    assert.ok(within(menu).getByTestId('default-responder-option-pm'));
    assert.ok(within(menu).getByTestId('default-responder-option-mentions_only'));
    assert.ok(within(menu).getByTestId('default-responder-option-all'));
    const eng3Opt = within(menu).getByTestId('default-responder-option-agent:local:eng-3');
    const optMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    eng3Opt.dispatchEvent(optMouseDown);
    assert.equal(optMouseDown.defaultPrevented, true);
    const offlineOpt = within(menu).getByTestId('default-responder-option-agent:node-win:eng-win') as HTMLButtonElement;
    assert.equal(offlineOpt.disabled, true);

    // Escape closes via overlayStack and restores focus to trigger when body/menu had focus.
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu') === null, true);
    assert.ok(document.activeElement === trigger);

    // Outside click into an input closes WITHOUT stealing focus back to trigger.
    fireEvent.click(trigger);
    assert.ok(screen.getByTestId('chat-composer-default-responder-menu'));
    const outsideInput = screen.getByTestId('composer-outside-input');
    fireEvent.mouseDown(outsideInput);
    outsideInput.focus();
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu') === null, true);
    assert.ok(document.activeElement === outsideInput);

    // Selecting specific member fires callback with exact structured `agent:<nodeId>:<agentId>`.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('default-responder-option-agent:local:eng-3'));
    assert.equal(onChangeDefaultResponder.mock.calls.length, 1);
    assert.equal(onChangeDefaultResponder.mock.calls[0]?.[0], 'agent:local:eng-3');

    // Non-project DM channel hides default responder control automatically.
    rerender(
      <GroupChatComposer
        {...makeBaseComposerProps({
          isProjectGroup: false,
          onChangeDefaultResponder,
        })}
      />,
    );
    assert.equal(screen.queryByTestId('chat-composer-default-responder-trigger'), null);
  });
});

describe('v3.6.2 Wave 3 Track 3 — Inline status banner, status-only badge & @ menu offline node hints', () => {
  test('GroupChatInlineStatusBanner externalizes circuit-breaker recovery and renders null when clear', async () => {
    const onResume = vi.fn().mockResolvedValue(undefined);
    const { container, rerender } = render(
      <GroupChatInlineStatusBanner
        activeChannel={PROJECT_CHANNEL}
        activeChannelId={PROJECT_CHANNEL.id}
        onResumeAutoWakeup={onResume}
      />,
    );
    assert.equal(container.innerHTML, '');

    rerender(
      <GroupChatInlineStatusBanner
        activeChannel={{
          ...PROJECT_CHANNEL,
          autoWakePausedAt: '2026-12-29T04:05:00.000Z',
          autoWakePauseReason: '互唤超过 10 轮已熔断',
        }}
        activeChannelId={PROJECT_CHANNEL.id}
        onResumeAutoWakeup={onResume}
      />,
    );
    const banner = screen.getByTestId('chat-auto-wake-paused-banner');
    assert.ok(banner.textContent?.includes('互唤超过 10 轮已熔断'));
    fireEvent.click(screen.getByTestId('chat-resume-auto-wakeup-button'));
    await waitFor(() => {
      assert.equal(onResume.mock.calls.length, 1);
      assert.equal(onResume.mock.calls[0]?.[0], PROJECT_CHANNEL.id);
    });
  });

  test('GroupChatMessageCard displays subtle 仅同步 badge strictly for deliveryMode=status messages', () => {
    const statusAgentMsg: GroupMessageWithWave3 = {
      ...BASE_MESSAGE,
      msgUid: 'msg-status-agent',
      deliveryMode: 'status',
      content: '进度同步：已完成单元测试。',
    };
    const statusUserMsg: GroupMessageWithWave3 = {
      ...BASE_MESSAGE,
      msgUid: 'msg-status-user',
      senderType: 'user',
      senderName: '黄皮耗子',
      deliveryMode: 'status',
      content: '收到，不用回复。',
    };

    render(
      <div>
        <GroupChatMessageCard message={BASE_MESSAGE} onOpenArtifact={vi.fn()} />
        <GroupChatMessageCard message={statusAgentMsg} onOpenArtifact={vi.fn()} />
        <GroupChatMessageCard message={statusUserMsg} onOpenArtifact={vi.fn()} />
      </div>,
    );

    assert.equal(screen.queryByTestId('group-message-status-only-badge-msg-action-1') === null, true);
    assert.equal(screen.getByTestId('group-message-status-only-badge-msg-status-agent').textContent, '仅同步');
    assert.equal(screen.getByTestId('group-message-status-only-badge-msg-status-user').textContent, '仅同步');
    assert.equal(
      screen.getByTestId('group-message-msg-status-agent').getAttribute('data-delivery-mode'),
      'status',
    );
  });

  test('GroupChatMentionMenu clearly marks offline node candidates with node name and no-wakeup hint', () => {
    const candidates = buildMentionCandidates({
      activeChannel: PROJECT_CHANNEL,
      members: MEMBERS,
      unassignedTasks: [],
      agentAvatarIndex: AGENT_INDEX,
      nodes: NODES,
    });
    const onSelect = vi.fn();

    render(
      <GroupChatMentionMenu
        candidates={candidates}
        highlightedIndex={0}
        onHighlight={vi.fn()}
        onSelect={onSelect}
      />,
    );

    const offlineCandidate = candidates.find((c) => c.nodeId === 'node-win');
    assert.ok(offlineCandidate?.isNodeOffline);
    const offlineBadge = screen.getByTestId(`mention-option-offline-badge-${offlineCandidate.key}`);
    assert.ok(offlineBadge.textContent?.includes('离线'));
    assert.ok(offlineBadge.textContent?.includes('Win工作机'));

    const offlineHint = screen.getByTestId(`mention-option-offline-hint-${offlineCandidate.key}`);
    assert.ok(offlineHint.textContent?.includes('暂不触发唤醒'));

    const offlineButton = screen.getByTestId('mention-option-alpha-sess-win') as HTMLButtonElement;
    assert.equal(offlineButton.disabled, true);
    fireEvent.mouseDown(offlineButton);
    assert.equal(onSelect.mock.calls.length, 0);
  });
});

describe('v3.6.2 Wave 3 Track 3 — GroupChatPendingQueueBar & GroupChatSidebar integration', () => {
  const sampleQueueItems: GroupPendingQueueItem[] = [
    {
      queueId: 'q-1',
      channelId: PROJECT_CHANNEL.id,
      targetKey: 'agent:local:pm-1',
      agentId: 'pm-1',
      agentName: '代欧奇希斯',
      nodeId: 'local',
      content: '顺便把 Wave 3 验收清单补一下',
      preview: '顺便把 Wave 3 验收清单补一下',
      enqueuedAt: '2026-12-29T04:01:00.000Z',
      position: 0,
      canSteer: true,
    },
    {
      queueId: 'q-2',
      channelId: PROJECT_CHANNEL.id,
      targetKey: 'agent:local:pm-1',
      agentId: 'pm-1',
      agentName: '代欧奇希斯',
      nodeId: 'local',
      content: '确认合包时间点',
      preview: '确认合包时间点',
      enqueuedAt: '2026-12-29T04:02:00.000Z',
      position: 1,
      canSteer: true,
    },
  ];

  test('renders nothing when empty, guards CJK composition Enter during inline ImeInput edit, and fires edit/cancel/steer callbacks', async () => {
    const onEdit = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onSteer = vi.fn().mockResolvedValue(undefined);

    const { container, rerender } = render(
      <GroupChatPendingQueueBar
        items={[]}
        onEditItem={onEdit}
        onDeleteItem={onDelete}
        onSteerItem={onSteer}
      />,
    );
    assert.equal(container.innerHTML, '');

    rerender(
      <GroupChatPendingQueueBar
        items={sampleQueueItems}
        onEditItem={onEdit}
        onDeleteItem={onDelete}
        onSteerItem={onSteer}
      />,
    );

    assert.ok(screen.getByTestId('group-chat-pending-queue-bar'));
    assert.ok(screen.getByTestId('pending-queue-item-q-1'));
    assert.ok(screen.getByTestId('pending-queue-item-q-2'));

    // Enter inline edit on q-1 using ImeInput.
    fireEvent.click(screen.getByTestId('pending-queue-edit-q-1'));
    const input = screen.getByTestId('pending-queue-edit-input-q-1') as HTMLInputElement;

    // IME composition Enter MUST NOT commit edit!
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'xinnei' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    assert.equal(onEdit.mock.calls.length, 0);

    // End composition + commit fresh text + real Enter saves cleanly.
    fireEvent.compositionEnd(input, { target: { value: '补充完整验收清单' } });
    fireEvent.change(input, { target: { value: '补充完整验收清单' } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      assert.equal(onEdit.mock.calls.length, 1);
    });
    assert.deepEqual(onEdit.mock.calls[0], ['q-1', '补充完整验收清单']);

    // Steer q-2 & delete q-1.
    fireEvent.click(screen.getByTestId('pending-queue-steer-q-2'));
    await waitFor(() => {
      assert.equal(onSteer.mock.calls.length, 1);
      assert.equal(onSteer.mock.calls[0]?.[0], 'q-2');
    });

    fireEvent.click(screen.getByTestId('pending-queue-delete-q-1'));
    await waitFor(() => {
      assert.equal(onDelete.mock.calls.length, 1);
      assert.equal(onDelete.mock.calls[0]?.[0], 'q-1');
    });
  });

  test('GroupChatPanel integrates defaultResponder PATCH and pending-queue GET/PATCH/DELETE/steer above composer via canonical /api/group routes', async () => {
    let liveQueue = [...sampleQueueItems];
    const fetchLog: Array<{ url: string; method: string; body?: unknown }> = [];

    mocks.authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      const parsedBody = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      fetchLog.push({ url, method, body: parsedBody });

      const chEncoded = encodeURIComponent(PROJECT_CHANNEL.id);
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/settings` && method === 'PATCH') {
        return jsonResponse({
          ok: true,
          channelId: PROJECT_CHANNEL.id,
          defaultResponder: parsedBody?.defaultResponder ?? null,
        });
      }
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/pending-queue` && method === 'GET') {
        return jsonResponse({ ok: true, channelId: PROJECT_CHANNEL.id, items: liveQueue });
      }
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/pending-queue/q-1` && method === 'PATCH') {
        const updated = { ...liveQueue[0]!, content: parsedBody.content, preview: parsedBody.content };
        liveQueue = liveQueue.map((it) => (it.queueId === 'q-1' ? updated : it));
        return jsonResponse({ ok: true, item: updated });
      }
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/pending-queue/q-2/steer` && method === 'POST') {
        const q2 = liveQueue.find((it) => it.queueId === 'q-2')!;
        liveQueue = [
          { ...q2, position: 0 },
          ...liveQueue.filter((it) => it.queueId !== 'q-2').map((it, i) => ({ ...it, position: i + 1 })),
        ];
        return jsonResponse({ ok: true, steered: true, queueId: 'q-2', items: liveQueue });
      }
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/pending-queue/q-1` && method === 'DELETE') {
        liveQueue = liveQueue.filter((it) => it.queueId !== 'q-1');
        return jsonResponse({ ok: true, removed: true, queueId: 'q-1' });
      }
      return jsonResponse({ ok: true });
    });

    render(
      <GroupChatProvider>
        <ChannelHost />
      </GroupChatProvider>,
    );
    fireEvent.click(screen.getByTestId('select-project-alpha'));
    await screen.findByTestId('group-chat-pending-queue-bar');

    // 1. Default responder PATCH lives inside composer card (not header) and updates label immediately.
    assert.equal(screen.queryByTestId('chat-header-default-responder-trigger'), null);
    const composerCard = screen.getByTestId('group-chat-composer-card');
    fireEvent.click(within(composerCard).getByTestId('chat-composer-default-responder-trigger'));
    fireEvent.click(screen.getByTestId('default-responder-option-mentions_only'));
    await waitFor(() => {
      assert.equal(
        within(composerCard)
          .getByTestId('chat-composer-default-responder-trigger')
          .getAttribute('data-default-responder'),
        'mentions_only',
      );
    });

    // 2. Edit q-1 -> PATCH updates preview in queue bar.
    fireEvent.click(screen.getByTestId('pending-queue-edit-q-1'));
    const editInput = screen.getByTestId('pending-queue-edit-input-q-1');
    fireEvent.change(editInput, { target: { value: '改后的待发说明' } });
    fireEvent.click(screen.getByTestId('pending-queue-save-q-1'));
    await waitFor(() => {
      assert.equal(screen.getByTestId('pending-queue-preview-q-1').textContent, '改后的待发说明');
    });

    // 3. Steer q-2 -> POST /steer moves q-2 to position 0.
    fireEvent.click(screen.getByTestId('pending-queue-steer-q-2'));
    await waitFor(() => {
      assert.equal(screen.getByTestId('pending-queue-item-q-2').getAttribute('data-queue-position'), '0');
    });

    // 4. Delete q-1 -> DELETE removes q-1 cleanly from the bar.
    fireEvent.click(screen.getByTestId('pending-queue-delete-q-1'));
    await waitFor(() => {
      assert.equal(screen.queryByTestId('pending-queue-item-q-1') === null, true);
    });

    const methodsCalled = fetchLog.map((e) => `${e.method} ${e.url}`);
    const chEncoded = encodeURIComponent(PROJECT_CHANNEL.id);
    assert.ok(methodsCalled.includes(`PATCH /api/group/channels/${chEncoded}/settings`));
    assert.ok(methodsCalled.includes(`GET /api/group/channels/${chEncoded}/pending-queue`));
    assert.ok(methodsCalled.includes(`PATCH /api/group/channels/${chEncoded}/pending-queue/q-1`));
    assert.ok(methodsCalled.includes(`POST /api/group/channels/${chEncoded}/pending-queue/q-2/steer`));
    assert.ok(methodsCalled.includes(`DELETE /api/group/channels/${chEncoded}/pending-queue/q-1`));
  });

  test('P1-1 regression: remote A -> B -> A revert via channel rev/updatedAt is never masked by local defaultResponder override', async () => {
    let serverChannel: GroupChannelWithWave3 & { rev: number } = {
      ...PROJECT_CHANNEL,
      rev: 1,
      defaultResponder: 'pm',
      updatedAt: '2026-12-29T01:00:00.000Z',
    };
    mocks.listChannels.mockImplementation(() =>
      Promise.resolve(jsonResponse({ channels: [serverChannel], totalUnreadCount: 0 })),
    );
    mocks.authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      const chEncoded = encodeURIComponent(PROJECT_CHANNEL.id);
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/settings` && method === 'PATCH') {
        const parsed = JSON.parse(String(init?.body || '{}')) as { defaultResponder: 'mentions_only' };
        serverChannel = {
          ...serverChannel,
          rev: 2,
          defaultResponder: parsed.defaultResponder,
          updatedAt: '2026-12-29T01:01:00.000Z',
        };
        return jsonResponse({
          ok: true,
          channelId: PROJECT_CHANNEL.id,
          defaultResponder: serverChannel.defaultResponder,
          channel: serverChannel,
        });
      }
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/pending-queue` && method === 'GET') {
        return jsonResponse({ ok: true, channelId: PROJECT_CHANNEL.id, items: [] });
      }
      return jsonResponse({ ok: true });
    });

    render(
      <GroupChatProvider>
        <ChannelHost />
      </GroupChatProvider>,
    );
    fireEvent.click(screen.getByTestId('select-project-alpha'));
    await waitFor(() => {
      assert.equal(
        screen.getByTestId('chat-composer-default-responder-trigger').getAttribute('data-default-responder'),
        'pm',
      );
    });

    // Local user changes pm -> mentions_only (rev 2).
    fireEvent.click(screen.getByTestId('chat-composer-default-responder-trigger'));
    fireEvent.click(screen.getByTestId('default-responder-option-mentions_only'));
    await waitFor(() => {
      assert.equal(
        screen.getByTestId('chat-composer-default-responder-trigger').getAttribute('data-default-responder'),
        'mentions_only',
      );
    });

    // Remote device reverts mentions_only -> pm (rev 3) and channels refresh.
    serverChannel = {
      ...serverChannel,
      rev: 3,
      defaultResponder: 'pm',
      updatedAt: '2026-12-29T01:02:00.000Z',
    };
    fireEvent.click(screen.getByTestId('refresh-channels-trigger'));
    await waitFor(() => {
      assert.equal(
        screen.getByTestId('chat-composer-default-responder-trigger').getAttribute('data-default-responder'),
        'pm',
      );
    });
  });

  test('P1-2 regression: 404 CHANNEL_NOT_FOUND keeps queue support enabled and 5s poll never clobbers an in-flight edit mutation', async () => {
    // Part A: verify fetchChannelPendingQueue 404 code distinction.
    mocks.authenticatedFetch.mockResolvedValueOnce(
      jsonResponse({ code: 'CHANNEL_NOT_FOUND', error: 'Channel not found' }, 404),
    );
    const notFoundRes = await fetchChannelPendingQueue('project:deleted');
    assert.equal(notFoundRes.supported, true);
    assert.equal(notFoundRes.ok, true);
    assert.deepEqual(notFoundRes.items, []);

    mocks.authenticatedFetch.mockResolvedValueOnce(
      jsonResponse({ error: 'Cannot GET /api/group/channels/x/pending-queue' }, 404),
    );
    const unsupportedRes = await fetchChannelPendingQueue('project:legacy');
    assert.equal(unsupportedRes.supported, false);

    // Part B: capture the 5s poll callback and invoke it while an edit PATCH is still pending.
    let capturedPollCallback: (() => void) | null = null;
    const origSetInterval = window.setInterval;
    const setIntervalSpy = vi.spyOn(window, 'setInterval').mockImplementation(((
      fn: TimerHandler,
      delay?: number,
      ...rest: unknown[]
    ) => {
      if (delay === 5_000 && typeof fn === 'function') {
        capturedPollCallback = fn as () => void;
      }
      return origSetInterval(fn, delay, ...rest);
    }) as typeof window.setInterval);

    let liveQueue = [...sampleQueueItems];
    let getDuringEditCount = 0;
    let editInFlight = false;
    let resolveEditPatch: ((res: Response) => void) | null = null;

    mocks.authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      const chEncoded = encodeURIComponent(PROJECT_CHANNEL.id);
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/pending-queue` && method === 'GET') {
        if (editInFlight) {
          getDuringEditCount += 1;
        }
        return jsonResponse({ ok: true, channelId: PROJECT_CHANNEL.id, items: liveQueue });
      }
      if (url === `${WAVE3_GROUP_API_PREFIX}/channels/${chEncoded}/pending-queue/q-1` && method === 'PATCH') {
        const parsed = JSON.parse(String(init?.body || '{}')) as { content: string };
        editInFlight = true;
        return new Promise<Response>((resolve) => {
          resolveEditPatch = (resp) => {
            editInFlight = false;
            liveQueue = liveQueue.map((it) =>
              it.queueId === 'q-1' ? { ...it, content: parsed.content, preview: parsed.content } : it,
            );
            resolve(resp);
          };
        });
      }
      return jsonResponse({ ok: true });
    });

    try {
      render(
        <GroupChatProvider>
          <ChannelHost />
        </GroupChatProvider>,
      );
      fireEvent.click(screen.getByTestId('select-project-alpha'));
      await screen.findByTestId('group-chat-pending-queue-bar');
      assert.ok(capturedPollCallback, '5s pending-queue poll should be registered when queue is non-empty');

      fireEvent.click(screen.getByTestId('pending-queue-edit-q-1'));
      fireEvent.change(screen.getByTestId('pending-queue-edit-input-q-1'), {
        target: { value: '不会被轮询覆盖的新内容' },
      });
      fireEvent.click(screen.getByTestId('pending-queue-save-q-1'));
      await waitFor(() => {
        assert.equal(Boolean(resolveEditPatch), true);
      });

      // Trigger the 5s poll tick mid-mutation -> MUST be skipped while edit is in flight.
      (capturedPollCallback as () => void)();
      await act(async () => {
        await Promise.resolve();
      });
      assert.equal(getDuringEditCount, 0);

      // Resolve the PATCH and confirm updated preview sticks cleanly.
      resolveEditPatch!(
        jsonResponse({
          ok: true,
          item: {
            ...sampleQueueItems[0]!,
            content: '不会被轮询覆盖的新内容',
            preview: '不会被轮询覆盖的新内容',
          },
        }),
      );
      await waitFor(() => {
        assert.equal(screen.getByTestId('pending-queue-preview-q-1').textContent, '不会被轮询覆盖的新内容');
      });
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  test('P2 regression: GroupChatComposer clears responder menu state on mentionMenuOpen, isOwnerOffline, and channel switch A -> B -> A without zombie pop-back', () => {
    const baseProps = makeBaseComposerProps({
      isOwnerOffline: false,
      mentionMenuOpen: false,
      onChangeDefaultResponder: vi.fn(),
    });

    const { rerender } = render(<GroupChatComposer {...baseProps} />);

    // 1. Typing `@` (mentionMenuOpen true -> false) closes menu permanently without zombie reopen.
    fireEvent.click(screen.getByTestId('chat-composer-default-responder-trigger'));
    assert.ok(screen.getByTestId('chat-composer-default-responder-menu'));
    rerender(<GroupChatComposer {...baseProps} mentionMenuOpen />);
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu'), null);
    rerender(<GroupChatComposer {...baseProps} mentionMenuOpen={false} />);
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu'), null);

    // 2. Owner node offline blip (true -> false) closes menu permanently without zombie reopen.
    fireEvent.click(screen.getByTestId('chat-composer-default-responder-trigger'));
    assert.ok(screen.getByTestId('chat-composer-default-responder-menu'));
    rerender(<GroupChatComposer {...baseProps} isOwnerOffline />);
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu'), null);
    rerender(<GroupChatComposer {...baseProps} isOwnerOffline={false} />);
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu'), null);

    // 3. Switching channel A -> B -> A clears menu state instead of reopening on return to A.
    fireEvent.click(screen.getByTestId('chat-composer-default-responder-trigger'));
    assert.ok(screen.getByTestId('chat-composer-default-responder-menu'));
    const channelB: GroupChannelSummary = { ...PROJECT_CHANNEL, id: 'project:local:beta', title: 'Beta' };
    rerender(<GroupChatComposer {...baseProps} activeChannel={channelB} />);
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu'), null);
    rerender(<GroupChatComposer {...baseProps} activeChannel={PROJECT_CHANNEL} />);
    assert.equal(screen.queryByTestId('chat-composer-default-responder-menu'), null);
  });

  test('v3.7.1: User keeps right-aligned soft blue bubble while Agent renders frameless document Markdown with rounded GFM tables, language-bar copyable code blocks, and restrained bottom footer', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const userMsg: GroupMessage = {
      ...BASE_MESSAGE,
      msgUid: 'msg-doc-user-1',
      senderType: 'user',
      senderName: '黄皮耗子',
      content: '帮我看下这份重构对照表',
    };
    const agentRichMsg: GroupMessage = {
      ...BASE_MESSAGE,
      msgUid: 'msg-doc-agent-1',
      senderType: 'member',
      senderName: '工程 3 号',
      content: [
        '## 执行方案',
        '',
        '核心改动如下：',
        '',
        '| 模块 | 变更 |',
        '| --- | --- |',
        '| CLI | 内置无头执行 |',
        '',
        '```typescript',
        'export const mode = "headless";',
        '```',
      ].join('\n'),
    };
    const onQuote = vi.fn();

    const { rerender } = render(
      <div>
        <GroupChatMessageCard message={userMsg} onOpenArtifact={vi.fn()} />
        <GroupChatMessageCard
          message={agentRichMsg}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={onQuote}
        />
      </div>,
    );

    // 1. User message keeps right-aligned pale blue bubble.
    const userBubble = screen.getByTestId('group-message-bubble-msg-doc-user-1');
    assert.ok(userBubble.className.includes('bg-[var(--surface-self-bubble)]'));
    assert.equal(userBubble.getAttribute('data-frameless'), null);
    assert.equal(screen.queryByTestId('group-message-doc-footer-msg-doc-user-1'), null);

    // 2. Agent message is frameless document-style (no outer bubble fill or border) and matches user 14px body typography.
    const agentCard = screen.getByTestId('group-message-msg-doc-agent-1');
    const agentBodyWrap = screen.getByTestId('group-message-bubble-msg-doc-agent-1');
    assert.equal(agentCard.getAttribute('data-frameless'), 'true');
    assert.equal(agentBodyWrap.getAttribute('data-frameless'), 'true');
    assert.ok(agentBodyWrap.className.includes('bg-transparent'));
    assert.ok(agentBodyWrap.className.includes('text-[14px]'));
    assert.equal(agentBodyWrap.className.includes('text-[14.5px]'), false);
    assert.equal(agentBodyWrap.className.includes('surface-peer-bubble'), false);
    assert.equal(agentBodyWrap.className.includes('clip-path'), false);
    const agentProse = agentBodyWrap.querySelector('.group-chat-markdown--document');
    assert.ok(agentProse);
    assert.ok(agentProse.className.includes('text-[14px]'));
    assert.ok(agentProse.className.includes('prose-p:text-[14px]'));
    assert.ok(agentProse.className.includes('prose-li:text-[14px]'));
    assert.ok(agentProse.className.includes('prose-code:text-xs'));
    assert.equal(agentProse.className.includes('14.5px'), false);

    // 3. Rounded GFM table wrapper renders cleanly.
    const tableWrap = within(agentBodyWrap).getByTestId('group-chat-markdown-table-wrap');
    assert.ok(tableWrap.className.includes('rounded-lg'));
    assert.ok(tableWrap.className.includes('group-chat-table-wrap'));

    // 4. Code block renders language header bar + horizontally scrollable pre + one-click copy button (preserving focus on mousedown).
    const codeBlock = within(agentBodyWrap).getByTestId('group-chat-code-block');
    assert.equal(within(codeBlock).getByTestId('group-chat-code-lang').textContent, 'typescript');
    const codePre = codeBlock.querySelector('pre');
    assert.ok(codePre, 'code block should contain a <pre> element');
    assert.ok(codePre.className.includes('overflow-x-auto'));
    const markdownCss = fs.readFileSync(
      path.resolve(process.cwd(), 'src/modules/group-chat/groupChatMarkdown.css'),
      'utf8',
    );
    assert.match(
      markdownCss,
      /\.group-chat-markdown\s+\.group-chat-code-block\s*>\s*pre\s*\{[^}]*overflow-x:\s*auto/s,
    );
    assert.match(
      markdownCss,
      /\.group-chat-markdown\s+\.group-chat-code-block\s*>\s*pre\s*\{[^}]*font-size:\s*0\.78125rem/s,
    );
    assert.match(
      markdownCss,
      /\.group-chat-markdown\s+\.group-chat-code-block\s*>\s*pre\s*\{[^}]*line-height:\s*1\.55/s,
    );
    const codeCopyBtn = within(codeBlock).getByTestId('group-chat-code-copy-btn');
    const codeCopyMd = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    codeCopyBtn.dispatchEvent(codeCopyMd);
    assert.equal(codeCopyMd.defaultPrevented, true);
    fireEvent.click(codeCopyBtn);
    await waitFor(() => {
      assert.equal(writeText.mock.calls[0]?.[0], 'export const mode = "headless";');
    });

    // 5. Restrained bottom footer exposes copy, quote, and timestamp (hiding quote in readOnly mode).
    const footer = within(agentCard).getByTestId('group-message-doc-footer-msg-doc-agent-1');
    assert.ok(within(footer).getByTestId('group-message-doc-copy-msg-doc-agent-1'));
    assert.ok(within(footer).getByTestId('group-message-doc-time-msg-doc-agent-1'));
    fireEvent.click(within(footer).getByTestId('group-message-doc-quote-msg-doc-agent-1'));
    assert.equal(onQuote.mock.calls.length, 1);

    rerender(
      <GroupChatMessageCard
        message={agentRichMsg}
        onOpenArtifact={vi.fn()}
        onQuoteMessage={onQuote}
        readOnly
      />,
    );
    assert.equal(screen.queryByTestId('group-message-doc-quote-msg-doc-agent-1'), null);

    // 6. Pure-image Agent message hides the text "复制" button in bottom footer while keeping quote & time.
    const agentImageOnlyMsg: GroupMessage = {
      ...BASE_MESSAGE,
      msgUid: 'msg-doc-agent-img-only',
      senderType: 'member',
      senderName: '工程 3 号',
      content: '[图片]',
      attachments: [
        {
          kind: 'image',
          filename: 'preview-shot.png',
          url: '/api/group/assets/preview-shot.png',
          name: 'preview-shot.png',
          nodeId: 'local',
        },
      ],
    };
    rerender(
      <GroupChatMessageCard
        message={agentImageOnlyMsg}
        onOpenArtifact={vi.fn()}
        onQuoteMessage={onQuote}
      />,
    );
    const imgFooter = screen.getByTestId('group-message-doc-footer-msg-doc-agent-img-only');
    assert.equal(screen.queryByTestId('group-message-doc-copy-msg-doc-agent-img-only'), null);
    assert.ok(within(imgFooter).getByTestId('group-message-doc-quote-msg-doc-agent-img-only'));
    assert.ok(within(imgFooter).getByTestId('group-message-doc-time-msg-doc-agent-img-only'));
  });
});

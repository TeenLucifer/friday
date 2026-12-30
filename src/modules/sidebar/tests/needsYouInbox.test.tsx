import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import type { QuotaResponse } from '@shared/quota-contract';
import { GroupChatMembersSidebar } from '@/modules/group-chat';
import SidebarActivityRail from '@/modules/sidebar/SidebarActivityRail';
import {
  aggregateNeedsYouItems,
  fetchNeedsYouQuotaSnapshot,
  formatNeedsYouResetCountdown,
  getNeedsYouAckKey,
  getNeedsYouItemsForAgent,
  getNeedsYouQuotaSnapshot,
  NEEDS_YOU_CATEGORY_META,
  publishNeedsYouQuotaSnapshot,
  resetNeedsYouQuotaStoreForTests,
} from '@/shared/needsYouAggregation';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
  GroupNotification,
  WorkbenchNodeInfo,
} from '@/shared/types';
import { __resetOverlayStackForTests } from '@/shared/ui/overlayStack';

type MockGroupChatState = {
  channels: GroupChannelSummary[];
  messagesByChannel: Record<string, GroupMessage[]>;
  notifications: GroupNotification[];
  members: GroupMemberRecord[];
  memberNodes: GroupMemberNodeStatus[];
  totalUnreadCount: number;
  openGroupChat: ReturnType<typeof vi.fn>;
  selectChannel: ReturnType<typeof vi.fn>;
  jumpToMessageAround: ReturnType<typeof vi.fn>;
  resumeAutoWakeup: ReturnType<typeof vi.fn>;
  refreshChannels: ReturnType<typeof vi.fn>;
  refreshMembers: ReturnType<typeof vi.fn>;
};

const testState = vi.hoisted(() => ({
  groupChat: null as MockGroupChatState | null,
  nodes: [] as WorkbenchNodeInfo[],
  activeNodeId: 'local',
  openQuotaBoard: vi.fn(),
  apiQuotaGet: vi.fn(),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useGroupChatOptional: () => testState.groupChat,
  };
});

vi.mock('@/modules/group-chat/context/GroupChatContext', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useGroupChatOptional: () => testState.groupChat,
  };
});

vi.mock('@/modules/sidebar/SidebarNodeSwitcherMenu', () => ({
  default: () => <button type="button" data-testid="mock-rail-node-switcher">节点</button>,
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: testState.activeNodeId,
    activeNode: testState.nodes.find((n) => n.id === testState.activeNodeId) ?? testState.nodes[0] ?? null,
    nodes: testState.nodes,
    onlineNodes: testState.nodes.filter((n) => n.isLocal || n.status === 'online'),
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === 'local') return false;
      const matched = testState.nodes.find((n) => n.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    setActiveNodeId: vi.fn(),
  }),
  isNodeOnline: (node?: { isLocal?: boolean; status?: string } | null) =>
    Boolean(node && (node.isLocal || node.status === 'online')),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => ({ tasks: [], availableRepos: [], isOffline: false }),
    setFocusedTask: vi.fn(),
    workspaceActions: {
      openQuotaBoard: testState.openQuotaBoard,
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      openTaskFile: vi.fn(),
    },
  }),
}));

vi.mock('@/modules/agents', () => ({
  AgentRuntimeControlCard: () => <div data-testid="mock-quick-card-runtime">runtime</div>,
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    api: {
      ...(actual.api as Record<string, unknown>),
      quota: {
        get: (...args: unknown[]) => testState.apiQuotaGet(...args),
      },
    },
  };
});

function makeChannel(overrides: Partial<GroupChannelSummary> = {}): GroupChannelSummary {
  return {
    id: 'project:alpha',
    kind: 'group',
    title: '项目 Alpha · 项目群',
    projectId: 'alpha',
    projectNodeId: 'local',
    projectStatus: 'in_progress',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:local:eng-1',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'alpha',
        agentId: 'eng-1',
        sessionId: 'sess-eng-1',
        label: '工程 1 号',
      },
    ],
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T01:00:00.000Z',
    lastMessageSortKey: '0001',
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    msgUid: 'msg-1',
    sortKey: '0000000000100:0000:msg-1',
    channelId: 'project:alpha',
    senderType: 'member',
    senderName: '工程 1 号',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'alpha',
    taskTitle: '项目 Alpha',
    agentId: 'eng-1',
    sessionId: 'sess-eng-1',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '方案 A 和方案 B 请老板拍板',
    artifacts: [],
    mentions: ['user:global'],
    needsUserAttention: true,
    createdAt: '2026-12-29T02:00:00.000Z',
    ...overrides,
  };
}

function makeMember(overrides: Partial<GroupMemberRecord> = {}): GroupMemberRecord {
  return {
    memberId: 'local:alpha:sess-eng-1',
    agentId: 'eng-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'alpha',
    taskTitle: '项目 Alpha',
    taskStatus: 'in_progress',
    repos: ['friday'],
    sessionId: 'sess-eng-1',
    provider: 'codex',
    sessionLabel: '工程 1 号',
    role: 'member',
    mentionHandle: '工程 1 号',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 1,
    ...overrides,
  };
}

function makeExhaustedQuotaSnapshot(nowMs: number): QuotaResponse {
  return {
    nodeId: 'local',
    nodeName: 'MacBook',
    platform: 'darwin',
    queriedAt: new Date(nowMs).toISOString(),
    cached: true,
    lowestRemainingPercent: 0,
    items: [
      {
        provider: 'codex',
        displayName: 'Codex',
        nodeId: 'local',
        nodeName: 'MacBook',
        platform: 'darwin',
        installed: true,
        enabled: true,
        status: 'ok',
        source: 'cli',
        activeAccountLabel: 'Pro-主号',
        groups: [
          {
            name: '5h Window',
            windows: [
              {
                id: '5h',
                label: '5 小时额度',
                remainingPercent: 0,
                usedPercent: 100,
                resetAt: new Date(nowMs + 42 * 60_000).toISOString(),
              },
            ],
          },
        ],
        balances: [],
        lowestRemainingPercent: 0,
        fetchedAt: new Date(nowMs).toISOString(),
        accountPool: {
          revision: 4,
          activeAccountId: 'acc-2',
          activeIdentityKey: 'id-2',
          activeKind: 'official',
          currentUnmanaged: null,
          accounts: [],
          sessions: {
            liveTotal: 2,
            staleCount: 2,
            idleReopenableCount: 1,
            busyCount: 1,
            draftCount: 0,
            nonResumableCount: 0,
            pendingSwitchBanner: true,
            targetAccountLabel: 'Pro-备用号',
            sessions: [
              {
                ptyKey: 'pty-idle-stale',
                agentId: 'eng-2',
                agentName: '工程 2 号',
                taskId: 'alpha',
                sessionId: 'sess-eng-2',
                cwd: '/tmp/eng-2',
                launchedAccountId: 'acc-1',
                launchedIdentityKey: 'id-1',
                launchedRevision: 2,
                needsReopen: true,
                busy: false,
                hasDraft: false,
                canReopenNow: true,
                blockedReason: null,
              },
              {
                ptyKey: 'pty-busy-running',
                agentId: 'eng-3',
                agentName: '工程 3 号',
                taskId: 'alpha',
                sessionId: 'sess-eng-3',
                cwd: '/tmp/eng-3',
                launchedAccountId: 'acc-1',
                launchedIdentityKey: 'id-1',
                launchedRevision: 2,
                needsReopen: true,
                busy: true,
                hasDraft: false,
                canReopenNow: false,
                blockedReason: 'busy',
              },
            ],
            skippedSessions: [
              {
                ptyKey: 'pty-busy-running',
                agentId: 'eng-3',
                agentName: '工程 3 号',
                reason: 'busy',
                canReopenWhenIdle: true,
              },
            ],
          },
        },
      },
      {
        provider: 'claude',
        displayName: 'Claude',
        nodeId: 'local',
        nodeName: 'MacBook',
        platform: 'darwin',
        installed: true,
        enabled: true,
        status: 'ok',
        source: 'cli',
        groups: [
          {
            name: '5h',
            windows: [
              {
                id: '5h',
                label: '5 小时额度',
                remainingPercent: 64,
                usedPercent: 36,
                resetAt: new Date(nowMs + 90 * 60_000).toISOString(),
              },
            ],
          },
        ],
        balances: [],
        lowestRemainingPercent: 64,
        fetchedAt: new Date(nowMs).toISOString(),
      },
    ],
  };
}

function createEmptyGroupChatMock(overrides: Partial<MockGroupChatState> = {}): MockGroupChatState {
  return {
    channels: [],
    messagesByChannel: {},
    notifications: [],
    members: [],
    memberNodes: [],
    totalUnreadCount: 0,
    openGroupChat: vi.fn(),
    selectChannel: vi.fn(),
    jumpToMessageAround: vi.fn().mockResolvedValue(true),
    resumeAutoWakeup: vi.fn().mockResolvedValue(null),
    refreshChannels: vi.fn().mockResolvedValue(undefined),
    refreshMembers: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.removeItem('friday:needs-you:seen:v1');
  localStorage.removeItem('friday:needs-you:dismissed:v1');
  setCurrentSelfPeerId('local');
  resetNeedsYouQuotaStoreForTests();
  __resetOverlayStackForTests();
  testState.openQuotaBoard.mockReset();
  testState.apiQuotaGet.mockReset().mockResolvedValue(new Response(JSON.stringify({ items: [] }), { status: 200 }));
  testState.activeNodeId = 'local';
  testState.nodes = [
    { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
  ];
  testState.groupChat = createEmptyGroupChatMock();
});

afterEach(() => {
  cleanup();
  localStorage.removeItem('friday:needs-you:seen:v1');
  localStorage.removeItem('friday:needs-you:dismissed:v1');
  resetNeedsYouQuotaStoreForTests();
  __resetOverlayStackForTests();
});

describe('v3.6.1 Wave 2 Track 3 — needsYouAggregation pure engine', () => {
  test('aggregates all 4 real blocking categories while strictly excluding normal busy/idle agents', () => {
    const nowMs = Date.parse('2026-12-29T03:00:00.000Z');
    const pausedChannel = makeChannel({
      id: 'project:paused',
      title: '熔断项目群',
      autoWakePausedAt: '2026-12-29T02:55:00.000Z',
      autoWakePauseReason: '检测到连续 6 轮高频互唤',
    });
    const activeChannel = makeChannel();
    const answeredChannel = makeChannel({ id: 'project:answered', title: '已答复项目群' });

    const pendingDecision = makeMessage({
      msgUid: 'msg-need-decision',
      sortKey: '0000000000200:0000:msg-need-decision',
      channelId: activeChannel.id,
      needsUserAttention: true,
    });
    // Duplicate notification for the same msgUid MUST be deduplicated.
    const dupNotification: GroupNotification = {
      id: 'notif-dup',
      msgUid: 'msg-need-decision',
      sortKey: '0000000000200:0000:msg-need-decision',
      channelId: activeChannel.id,
      title: '等待拍板',
      body: '重复通知',
      reason: 'needs_attention',
      target: 'browser',
      taskId: 'alpha',
      taskTitle: '项目 Alpha',
      agentId: 'eng-1',
      sessionId: 'sess-eng-1',
      provider: 'codex',
      nodeId: 'local',
      nodeName: 'MacBook',
      senderType: 'member',
      senderName: '工程 1 号',
      createdAt: '2026-12-29T02:00:00.000Z',
    };
    // Answered needsUserAttention (user replied later) MUST NOT appear.
    const answeredDecision = makeMessage({
      msgUid: 'msg-old-decision',
      sortKey: '0000000000100:0000:msg-old-decision',
      channelId: answeredChannel.id,
      needsUserAttention: true,
    });
    const userReply = makeMessage({
      msgUid: 'msg-user-reply',
      sortKey: '0000000000150:0000:msg-user-reply',
      channelId: answeredChannel.id,
      senderType: 'user',
      senderName: '黄皮耗子',
      needsUserAttention: false,
      content: '按方案 A 执行',
    });
    // Normal chat message (needsUserAttention=false) MUST NOT appear.
    const normalChat = makeMessage({
      msgUid: 'msg-normal',
      sortKey: '0000000000300:0000:msg-normal',
      channelId: activeChannel.id,
      needsUserAttention: false,
      content: '正在跑测试中',
    });

    const busyWorkingMember = makeMember({
      memberId: 'local:alpha:sess-eng-3',
      agentId: 'eng-3',
      sessionId: 'sess-eng-3',
      sessionLabel: '工程 3 号',
      provider: 'codex',
      alive: true,
      busy: true,
      state: 'running',
    });
    const healthyIdleMember = makeMember({
      memberId: 'local:alpha:sess-claude-idle',
      agentId: 'claude-idle',
      sessionId: 'sess-claude-idle',
      sessionLabel: '摸鱼达人',
      provider: 'claude',
      alive: true,
      busy: false,
      state: 'idle',
    });
    const lockedMember = makeMember({
      memberId: 'local:alpha:sess-locked',
      agentId: 'eng-locked',
      sessionId: 'sess-locked',
      sessionLabel: '锁住的员工',
      provider: 'claude',
      alive: true,
      busy: false,
      state: 'external_locked',
    });

    const result = aggregateNeedsYouItems({
      channels: [activeChannel, pausedChannel, answeredChannel],
      messagesByChannel: {
        [activeChannel.id]: [pendingDecision, normalChat],
        [answeredChannel.id]: [answeredDecision, userReply],
      },
      notifications: [dupNotification],
      members: [busyWorkingMember, healthyIdleMember, lockedMember],
      memberNodes: [
        { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true },
        { nodeId: 'node-win', nodeName: 'Win工作机', reachable: false, isLocal: false, reason: 'disconnected' },
        { nodeId: 'ghost-1', nodeName: '历史幽灵1', reachable: false, isLocal: false, reason: 'disconnected' },
        { nodeId: 'ghost-2', nodeName: '历史幽灵2', reachable: false, isLocal: false, reason: 'timeout' },
        { nodeId: 'ghost-3', nodeName: '历史幽灵3', reachable: false, isLocal: false, reason: 'disconnected' },
        { nodeId: 'ghost-4', nodeName: '历史幽灵4', reachable: false, isLocal: false, reason: 'disconnected' },
      ],
      workbenchNodes: [
        { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
        { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline' },
        { id: 'node-home-linux', displayName: '家庭机', isLocal: false, status: 'offline' },
      ],
      quotaSnapshot: makeExhaustedQuotaSnapshot(nowMs),
      selfPeerId: 'local',
      nowMs,
    });

    assert.equal(result.byCategoryCount.needs_decision, 1);
    assert.equal(result.byCategoryCount.quota_limit, 1);
    assert.equal(result.byCategoryCount.circuit_or_offline, 2); // paused channel + external_locked member (offline remote/ghost nodes excluded!)
    assert.equal(result.byCategoryCount.session_reopen, 1); // ONLY eng-2 (canReopenNow), NOT busy eng-3!
    assert.equal(result.totalCount, 5);
    assert.deepEqual(result.offlineByNodeId, {});
    assert.equal(result.items.some((item) => item.id.startsWith('offline-node:')), false);
    assert.equal(NEEDS_YOU_CATEGORY_META.circuit_or_offline.label, '熔断 / 异常');
    assert.equal(NEEDS_YOU_CATEGORY_META.circuit_or_offline.shortLabel, '熔断异常');

    // Quota limit item carries resetAt countdown metadata.
    const quotaItem = result.items.find((it) => it.category === 'quota_limit');
    assert.ok(quotaItem?.resetAt);
    assert.equal(formatNeedsYouResetCountdown(quotaItem.resetAt, nowMs), '42m 后重置');

    // Zero-noise invariant: running busy agent (eng-3) and healthy idle agent (claude-idle) have 0 blockers!
    const busyAgentBlockers = getNeedsYouItemsForAgent(result, {
      nodeId: 'local',
      agentId: 'eng-3',
      sessionId: 'sess-eng-3',
      provider: 'codex',
      isBusy: true,
      selfPeerId: 'local',
    });
    assert.equal(busyAgentBlockers.length, 0);

    const healthyIdleBlockers = getNeedsYouItemsForAgent(result, {
      nodeId: 'local',
      agentId: 'claude-idle',
      sessionId: 'sess-claude-idle',
      provider: 'claude',
      isBusy: false,
      selfPeerId: 'local',
    });
    assert.equal(healthyIdleBlockers.length, 0);

    // eng-2 (idle + codex) gets both its ready-to-reopen item and Codex quota exhaustion.
    const eng2Blockers = getNeedsYouItemsForAgent(result, {
      nodeId: 'local',
      agentId: 'eng-2',
      sessionId: 'sess-eng-2',
      provider: 'codex',
      isBusy: false,
      selfPeerId: 'local',
    });
    assert.deepEqual(
      eng2Blockers.map((item) => item.category),
      ['quota_limit', 'session_reopen'],
    );
  });

  test('formatNeedsYouResetCountdown handles sub-minute, minutes, hours, days, and expired timestamps', () => {
    const now = Date.parse('2026-12-29T03:00:00.000Z');
    assert.equal(formatNeedsYouResetCountdown(null, now), null);
    assert.equal(formatNeedsYouResetCountdown(new Date(now - 5_000).toISOString(), now), '即将重置');
    assert.equal(formatNeedsYouResetCountdown(new Date(now + 25_000).toISOString(), now), '< 1m 后重置');
    assert.equal(formatNeedsYouResetCountdown(new Date(now + 18 * 60_000).toISOString(), now), '18m 后重置');
    assert.equal(formatNeedsYouResetCountdown(new Date(now + 135 * 60_000).toISOString(), now), '2h 15m 后重置');
    assert.equal(formatNeedsYouResetCountdown(new Date(now + 27 * 3600_000).toISOString(), now), '1d 3h 后重置');
  });

  test('deduplicates cross-category external_locked items, excludes hasDraft stale sessions, and drops late stale quota responses', async () => {
    const nowMs = Date.parse('2026-12-29T04:00:00.000Z');
    const quotaWithLockAndDraft: QuotaResponse = {
      nodeId: 'local',
      nodeName: 'MacBook',
      platform: 'darwin',
      queriedAt: new Date(nowMs).toISOString(),
      cached: true,
      lowestRemainingPercent: 80,
      items: [
        {
          provider: 'codex',
          displayName: 'Codex',
          nodeId: 'local',
          nodeName: 'MacBook',
          platform: 'darwin',
          installed: true,
          enabled: true,
          status: 'ok',
          source: 'cli',
          groups: [],
          balances: [],
          lowestRemainingPercent: 80,
          fetchedAt: new Date(nowMs).toISOString(),
          accountPool: {
            revision: 5,
            activeAccountId: 'acc-2',
            activeIdentityKey: 'id-2',
            activeKind: 'official',
            currentUnmanaged: null,
            accounts: [],
            sessions: {
              liveTotal: 2,
              staleCount: 2,
              idleReopenableCount: 0,
              busyCount: 0,
              draftCount: 1,
              nonResumableCount: 1,
              pendingSwitchBanner: true,
              targetAccountLabel: 'Pro-B',
              sessions: [
                {
                  ptyKey: 'pty-locked-dup',
                  agentId: 'eng-locked',
                  agentName: '被锁员工',
                  taskId: 'alpha',
                  sessionId: 'sess-locked',
                  cwd: '/tmp/locked',
                  launchedAccountId: 'acc-1',
                  launchedIdentityKey: 'id-1',
                  launchedRevision: 2,
                  needsReopen: true,
                  busy: false,
                  hasDraft: false,
                  canReopenNow: false,
                  blockedReason: 'external_locked',
                },
                {
                  ptyKey: 'pty-draft-guard',
                  agentId: 'eng-draft',
                  agentName: '草稿员工',
                  taskId: 'alpha',
                  sessionId: 'sess-draft',
                  cwd: '/tmp/draft',
                  launchedAccountId: 'acc-1',
                  launchedIdentityKey: 'id-1',
                  launchedRevision: 2,
                  needsReopen: true,
                  busy: false,
                  hasDraft: true,
                  canReopenNow: true,
                  blockedReason: null,
                },
              ],
            },
          },
        },
      ],
    };

    const lockedMember = makeMember({
      memberId: 'local:alpha:sess-locked',
      agentId: 'eng-locked',
      sessionId: 'sess-locked',
      ptyKey: 'pty-locked-dup',
      sessionLabel: '被锁员工',
      provider: 'codex',
      state: 'external_locked',
    });

    const result = aggregateNeedsYouItems({
      members: [lockedMember],
      quotaSnapshot: quotaWithLockAndDraft,
      selfPeerId: 'local',
      nowMs,
    });

    // Only ONE external_locked item exists (never double-counted across session_reopen & circuit_or_offline),
    // and the hasDraft session is excluded even if canReopenNow was inconsistently flagged true.
    assert.equal(result.totalCount, 1);
    assert.equal(result.byCategoryCount.session_reopen, 1);
    assert.equal(result.byCategoryCount.circuit_or_offline, 0);
    assert.equal(
      getNeedsYouItemsForAgent(result, {
        nodeId: 'local',
        agentId: 'eng-locked',
        sessionId: 'sess-locked',
        provider: 'codex',
        selfPeerId: 'local',
      }).length,
      1,
    );

    // Monotonic sequence guard: an earlier slow request resolving AFTER a newer force refresh must be ignored!
    const resolvers: Array<(res: Response) => void> = [];
    testState.apiQuotaGet.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const staleSnap = makeExhaustedQuotaSnapshot(nowMs);
    const freshSnap: QuotaResponse = {
      ...staleSnap,
      lowestRemainingPercent: 95,
      items: [],
    };

    const slowReq = fetchNeedsYouQuotaSnapshot('local');
    const fastForceReq = fetchNeedsYouQuotaSnapshot('local', { force: true });
    await Promise.resolve();
    assert.equal(resolvers.length, 2);

    // Newer force request finishes first with fresh empty-blocker snapshot.
    resolvers[1]?.(new Response(JSON.stringify(freshSnap), { status: 200 }));
    await fastForceReq;
    assert.equal(getNeedsYouQuotaSnapshot('local')?.lowestRemainingPercent, 95);

    // Earlier slow request finishes second with stale exhausted snapshot -> MUST NOT overwrite fresh snapshot!
    resolvers[0]?.(new Response(JSON.stringify(staleSnap), { status: 200 }));
    await slowReq;
    assert.equal(getNeedsYouQuotaSnapshot('local')?.lowestRemainingPercent, 95);
    assert.deepEqual(getNeedsYouQuotaSnapshot('local')?.items, []);
  });
});

describe('v3.6.1 Wave 2 Track 3 — SidebarActivityRail + NeedsYouInboxDrawer', () => {
  test('renders clean empty state at 0 blockers, keeps no second node switcher, and restores focus on Escape', async () => {
    const onSelectMode = vi.fn();
    render(
      <div>
        <input type="text" data-testid="outside-composer-input" aria-label="外部输入框" />
        <SidebarActivityRail
          activeMode="chat"
          sidebarVisible
          onSelectMode={onSelectMode}
          onNewTerminal={vi.fn()}
          onToggleSidebar={vi.fn()}
        />
      </div>,
    );

    // 6-item drag rail remains untouched; bell button is in lower utility dock with no badge at 0.
    const railItems = Array.from(document.querySelectorAll('[data-rail-item]')).map((el) =>
      el.getAttribute('data-rail-item'),
    );
    assert.deepEqual(railItems, ['chat', 'tasks', 'files', 'quota', 'pokedex', 'terminal']);
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);

    const trigger = screen.getByTestId('rail-needs-you-trigger');
    fireEvent.click(trigger);

    const drawer = screen.getByTestId('needs-you-inbox-drawer');
    assert.ok(within(drawer).getByTestId('needs-you-empty-state'));
    // Red line: read-only node tag only, zero node-switcher dropdown inside drawer!
    assert.equal(within(drawer).getByTestId('needs-you-readonly-node-tag').textContent, 'MacBook');
    assert.equal(within(drawer).queryByRole('combobox'), null);
    assert.equal(within(drawer).queryByTestId('mock-rail-node-switcher'), null);

    // Pressing Escape closes via overlayStack and restores focus to trigger button.
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('needs-you-inbox-drawer'), null);
    assert.equal(document.activeElement, trigger);

    // Outside click into an input closes the drawer WITHOUT stealing focus back to the rail bell!
    fireEvent.click(trigger);
    assert.ok(screen.getByTestId('needs-you-inbox-drawer'));
    const outsideInput = screen.getByTestId('outside-composer-input');
    fireEvent.mouseDown(outsideInput);
    outsideInput.focus();
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('needs-you-inbox-drawer'), null);
    assert.equal(document.activeElement, outsideInput);
  });

  test('displays blocker count, filters categories, supports one-click jump to channel/quota/agent, and resumes auto-wakeup', async () => {
    const nowMs = Date.now();
    publishNeedsYouQuotaSnapshot(makeExhaustedQuotaSnapshot(nowMs), 'local');

    const pausedChannel = makeChannel({
      id: 'project:paused',
      title: '熔断群',
      autoWakePausedAt: new Date(nowMs - 60_000).toISOString(),
      autoWakePauseReason: '互唤超频暂停',
    });
    const decisionMsg = makeMessage({
      msgUid: 'uid-decision-9',
      channelId: 'project:alpha',
      needsUserAttention: true,
    });
    const lockedMember = makeMember({
      memberId: 'local:alpha:sess-locked',
      agentId: 'eng-locked',
      sessionId: 'sess-locked',
      sessionLabel: '锁住员工',
      provider: 'claude',
      state: 'external_locked',
    });

    const groupChatMock = createEmptyGroupChatMock({
      channels: [makeChannel(), pausedChannel],
      messagesByChannel: { 'project:alpha': [decisionMsg] },
      members: [lockedMember],
    });
    testState.groupChat = groupChatMock;

    const onOpenQuotaBoard = vi.fn();
    const detailEvents: Array<Record<string, unknown>> = [];
    const onDetail = (event: Event) => {
      detailEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener('friday:open-workbench-detail', onDetail);

    try {
      render(
        <SidebarActivityRail
          activeMode="tasks"
          sidebarVisible={false}
          onSelectMode={vi.fn()}
          onOpenQuotaBoard={onOpenQuotaBoard}
          onNewTerminal={vi.fn()}
          onToggleSidebar={vi.fn()}
        />,
      );

      // 5 blockers: decision + codex quota_limit + pausedChannel + lockedMember + eng-2 session_reopen = 5
      assert.equal(screen.getByTestId('rail-needs-you-badge').textContent, '5');

      const trigger = screen.getByTestId('rail-needs-you-trigger');
      fireEvent.click(trigger);

      // Opening drawer immediately clears the red dot & bell highlight while keeping all 5 active items in drawer.
      assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);
      assert.equal(trigger.getAttribute('data-has-alerts'), 'false');

      const drawer = screen.getByTestId('needs-you-inbox-drawer');
      assert.equal(within(drawer).getByTestId('needs-you-drawer-total').textContent, '5');

      // Filter strictly to quota_limit and verify live countdown pill + jump to QuotaBoard.
      fireEvent.click(within(drawer).getByTestId('needs-you-filter-quota_limit'));
      const quotaItemEl = within(drawer).getByTestId('needs-you-item-quota:local:codex:exhausted');
      assert.ok(within(quotaItemEl).getByTestId('needs-you-countdown-quota:local:codex:exhausted'));
      fireEvent.click(within(quotaItemEl).getByTestId('needs-you-action-quota:local:codex:exhausted'));
      assert.equal(onOpenQuotaBoard.mock.calls.length, 1);
      assert.equal(screen.queryByTestId('needs-you-inbox-drawer'), null);

      // Reopen -> jump to needs_decision channel & message.
      fireEvent.click(trigger);
      const decisionAction = screen.getByTestId('needs-you-action-decision:project:alpha:uid-decision-9');
      fireEvent.click(decisionAction);
      assert.equal(groupChatMock.openGroupChat.mock.calls.length, 1);
      assert.equal(groupChatMock.openGroupChat.mock.calls[0]?.[0], 'project:alpha');
      assert.equal(groupChatMock.jumpToMessageAround.mock.calls.length, 1);
      assert.deepEqual(groupChatMock.jumpToMessageAround.mock.calls[0], ['project:alpha', 'uid-decision-9']);

      // Reopen -> test circuit-breaker one-click resume + jump to locked agent detail.
      fireEvent.click(trigger);
      fireEvent.click(screen.getByTestId('needs-you-resume-circuit:project:paused'));
      assert.equal(groupChatMock.resumeAutoWakeup.mock.calls.length, 1);
      assert.equal(groupChatMock.resumeAutoWakeup.mock.calls[0]?.[0], 'project:paused');

      fireEvent.click(screen.getByTestId('needs-you-action-locked:local:local:alpha:sess-locked'));
      assert.equal(detailEvents.length, 1);
      assert.deepEqual(detailEvents[0], { kind: 'agent', id: 'eng-locked', nodeId: 'local' });
    } finally {
      window.removeEventListener('friday:open-workbench-detail', onDetail);
    }
  });

  test('v3.7.3: getNeedsYouAckKey stays stable across 60s fetchedAt refreshes and re-lights on new cycles/trips', () => {
    const t1 = Date.parse('2026-12-30T02:00:00.000Z');
    const t2 = t1 + 60_000;
    const fixedResetAt = '2026-12-30T05:00:00.000Z';
    const nextCycleResetAt = '2026-12-30T10:00:00.000Z';

    const baseQuota = makeExhaustedQuotaSnapshot(t1);
    baseQuota.items[0]!.groups[0]!.windows[0]!.resetAt = fixedResetAt;
    const refreshedQuota = makeExhaustedQuotaSnapshot(t2);
    refreshedQuota.items[0]!.groups[0]!.windows[0]!.resetAt = fixedResetAt;
    const nextCycleQuota = makeExhaustedQuotaSnapshot(t2);
    nextCycleQuota.items[0]!.groups[0]!.windows[0]!.resetAt = nextCycleResetAt;

    const r1 = aggregateNeedsYouItems({
      channels: [
        makeChannel({ id: 'project:cb', autoWakePausedAt: '2026-12-30T01:50:00.000Z' }),
      ],
      messagesByChannel: {
        'project:alpha': [makeMessage({ msgUid: 'msg-d1' })],
      },
      quotaSnapshot: baseQuota,
      selfPeerId: 'local',
      nowMs: t1,
    });
    const r2 = aggregateNeedsYouItems({
      channels: [
        makeChannel({ id: 'project:cb', autoWakePausedAt: '2026-12-30T01:50:00.000Z' }),
      ],
      messagesByChannel: {
        'project:alpha': [makeMessage({ msgUid: 'msg-d1' })],
      },
      quotaSnapshot: refreshedQuota,
      selfPeerId: 'local',
      nowMs: t2,
    });
    const r3 = aggregateNeedsYouItems({
      channels: [
        makeChannel({ id: 'project:cb', autoWakePausedAt: '2026-12-30T02:10:00.000Z' }),
      ],
      quotaSnapshot: nextCycleQuota,
      selfPeerId: 'local',
      nowMs: t2,
    });

    assert.deepEqual(r1.items.map(getNeedsYouAckKey), r2.items.map(getNeedsYouAckKey));
    const q1 = r1.items.find((i) => i.category === 'quota_limit')!;
    const q3 = r3.items.find((i) => i.category === 'quota_limit')!;
    assert.notEqual(getNeedsYouAckKey(q1), getNeedsYouAckKey(q3));
    const cb1 = r1.items.find((i) => i.id === 'circuit:project:cb')!;
    const cb3 = r3.items.find((i) => i.id === 'circuit:project:cb')!;
    assert.notEqual(getNeedsYouAckKey(cb1), getNeedsYouAckKey(cb3));
  });

  test('v3.7.3: opening bell clears red dot permanently across 60s quota refresh & empty-initial reload, and re-lights only on brand-new ackKey', () => {
    const t1 = Date.parse('2026-12-30T02:00:00.000Z');
    const fixedResetAt = '2026-12-30T06:00:00.000Z';
    const snap1 = makeExhaustedQuotaSnapshot(t1);
    snap1.items[0]!.groups[0]!.windows[0]!.resetAt = fixedResetAt;
    publishNeedsYouQuotaSnapshot(snap1, 'local');

    const msg1 = makeMessage({ msgUid: 'msg-seen-1' });
    testState.groupChat = createEmptyGroupChatMock({
      channels: [makeChannel()],
      messagesByChannel: { 'project:alpha': [msg1] },
      memberNodes: [
        { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true },
        { nodeId: 'ghost-offline-1', nodeName: '幽灵节点', reachable: false, isLocal: false, reason: 'disconnected' },
      ],
    });
    testState.nodes = [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'home-offline', displayName: '家庭机', isLocal: false, status: 'offline', platform: 'linux' },
    ];

    const railProps = {
      activeMode: 'chat' as const,
      sidebarVisible: true,
      onSelectMode: vi.fn(),
      onNewTerminal: vi.fn(),
      onToggleSidebar: vi.fn(),
    };

    const { rerender, unmount } = render(<SidebarActivityRail {...railProps} />);

    // 3 real blockers (decision + codex quota_limit + eng-2 session_reopen); 0 offline-node blockers.
    assert.equal(screen.getByTestId('rail-needs-you-badge').textContent, '3');
    const trigger = screen.getByTestId('rail-needs-you-trigger');
    assert.equal(trigger.getAttribute('data-has-alerts'), 'true');

    // Click bell -> opens drawer AND immediately clears badge & bell highlight.
    fireEvent.click(trigger);
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);
    assert.equal(trigger.getAttribute('data-has-alerts'), 'false');
    // Active items remain visible inside the drawer for inspection.
    assert.equal(screen.getByTestId('needs-you-drawer-total').textContent, '3');

    // New alert arriving WHILE drawer is open is also immediately marked seen.
    const msgWhileOpen = makeMessage({
      msgUid: 'msg-while-open',
      sortKey: '0000000000250:0000:msg-while-open',
    });
    testState.groupChat = createEmptyGroupChatMock({
      channels: [makeChannel()],
      messagesByChannel: { 'project:alpha': [msg1, msgWhileOpen] },
    });
    rerender(<SidebarActivityRail {...railProps} onSelectMode={vi.fn()} />);
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);
    assert.equal(screen.getByTestId('needs-you-drawer-total').textContent, '4');

    // Close drawer -> badge stays gone.
    fireEvent.click(trigger);
    assert.equal(screen.queryByTestId('needs-you-inbox-drawer'), null);
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);

    // Simulate 60s quota refresh with new `fetchedAt` but same `resetAt` -> red dot MUST NOT re-light!
    const snap2 = makeExhaustedQuotaSnapshot(t1 + 60_000);
    snap2.items[0]!.groups[0]!.windows[0]!.resetAt = fixedResetAt;
    act(() => {
      publishNeedsYouQuotaSnapshot(snap2, 'local');
    });
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);

    // Simulate page reload: initial render has EMPTY channels/quota before hydration -> MUST NOT wipe localStorage!
    unmount();
    resetNeedsYouQuotaStoreForTests();
    testState.groupChat = createEmptyGroupChatMock();
    const reloadView = render(<SidebarActivityRail {...railProps} />);
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);

    // Hydrate same alerts back after reload -> red dot MUST remain off!
    act(() => {
      publishNeedsYouQuotaSnapshot(snap2, 'local');
    });
    testState.groupChat = createEmptyGroupChatMock({
      channels: [makeChannel()],
      messagesByChannel: { 'project:alpha': [msg1, msgWhileOpen] },
    });
    reloadView.rerender(<SidebarActivityRail {...railProps} onSelectMode={vi.fn()} />);
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);

    // Brand-new alert arrives while drawer is closed -> red dot re-lights strictly for the 1 unseen item!
    const msgBrandNew = makeMessage({
      msgUid: 'msg-brand-new-3',
      sortKey: '0000000000300:0000:msg-brand-new-3',
    });
    testState.groupChat = createEmptyGroupChatMock({
      channels: [makeChannel()],
      messagesByChannel: { 'project:alpha': [msg1, msgWhileOpen, msgBrandNew] },
    });
    reloadView.rerender(<SidebarActivityRail {...railProps} onSelectMode={vi.fn()} />);
    assert.equal(screen.getByTestId('rail-needs-you-badge').textContent, '1');
    assert.equal(screen.getByTestId('rail-needs-you-trigger').getAttribute('data-has-alerts'), 'true');
  });

  test('v3.7.3: supports single-item dismiss, dismiss-all with localStorage persistence, FIFO 200 cap, and corrupted storage resilience', () => {
    // Seed 200 historical seen keys + corrupt dismissed JSON to test both FIFO eviction and safe fallback.
    const seeded200 = Array.from({ length: 200 }, (_, idx) => `old-key-${idx}`);
    localStorage.setItem('friday:needs-you:seen:v1', JSON.stringify(seeded200));
    localStorage.setItem('friday:needs-you:dismissed:v1', '{corrupted-json');

    const msgA = makeMessage({ msgUid: 'msg-dismiss-a', sortKey: '0000000000100:0000:a' });
    const msgB = makeMessage({ msgUid: 'msg-dismiss-b', sortKey: '0000000000200:0000:b' });
    testState.groupChat = createEmptyGroupChatMock({
      channels: [makeChannel()],
      messagesByChannel: { 'project:alpha': [msgA, msgB] },
    });

    const railProps = {
      activeMode: 'chat' as const,
      sidebarVisible: true,
      onSelectMode: vi.fn(),
      onNewTerminal: vi.fn(),
      onToggleSidebar: vi.fn(),
    };

    const firstRender = render(<SidebarActivityRail {...railProps} />);
    assert.equal(screen.getByTestId('rail-needs-you-badge').textContent, '2');

    // Open drawer -> badge clears, both items visible, FIFO cap stays strictly <= 200 (evicting oldest).
    fireEvent.click(screen.getByTestId('rail-needs-you-trigger'));
    const storedSeen = JSON.parse(localStorage.getItem('friday:needs-you:seen:v1') || '[]') as string[];
    assert.equal(storedSeen.length, 200);
    assert.equal(storedSeen.includes('old-key-0'), false);
    assert.equal(storedSeen.includes('old-key-1'), false);
    assert.equal(storedSeen.includes('decision:project:alpha:msg-dismiss-a'), true);
    assert.equal(storedSeen.includes('decision:project:alpha:msg-dismiss-b'), true);

    // Dismiss single item A -> disappears immediately while item B remains.
    fireEvent.click(screen.getByTestId('needs-you-dismiss-decision:project:alpha:msg-dismiss-a'));
    assert.equal(screen.queryByTestId('needs-you-item-decision:project:alpha:msg-dismiss-a'), null);
    assert.ok(screen.getByTestId('needs-you-item-decision:project:alpha:msg-dismiss-b'));
    assert.equal(screen.getByTestId('needs-you-drawer-total').textContent, '1');

    // Dismiss all remaining -> empty state renders immediately without "掉线" copy.
    fireEvent.click(screen.getByTestId('needs-you-dismiss-all-button'));
    const emptyState = screen.getByTestId('needs-you-empty-state');
    assert.equal(emptyState.textContent?.includes('掉线'), false);
    assert.ok(emptyState.textContent?.includes('熔断异常'));
    assert.equal(screen.queryByTestId('needs-you-dismiss-all-button'), null);

    // Remount -> dismissed items stay hidden and unseen badge stays off.
    firstRender.unmount();
    const secondRender = render(<SidebarActivityRail {...railProps} />);
    assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);
    fireEvent.click(screen.getByTestId('rail-needs-you-trigger'));
    assert.ok(screen.getByTestId('needs-you-empty-state'));

    // Brand-new alert still appears and triggers badge after remount.
    fireEvent.click(screen.getByTestId('rail-needs-you-trigger')); // close
    const msgC = makeMessage({ msgUid: 'msg-dismiss-c', sortKey: '0000000000300:0000:c' });
    testState.groupChat = createEmptyGroupChatMock({
      channels: [makeChannel()],
      messagesByChannel: { 'project:alpha': [msgA, msgB, msgC] },
    });
    secondRender.rerender(<SidebarActivityRail {...railProps} onSelectMode={vi.fn()} />);
    assert.equal(screen.getByTestId('rail-needs-you-badge').textContent, '1');

    // Throwing localStorage (e.g., private browsing / QuotaExceededError) degrades cleanly without crashing.
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    try {
      fireEvent.click(screen.getByTestId('rail-needs-you-trigger'));
      assert.equal(screen.queryByTestId('rail-needs-you-badge'), null);
      fireEvent.click(screen.getByTestId('needs-you-dismiss-decision:project:alpha:msg-dismiss-c'));
      assert.ok(screen.getByTestId('needs-you-empty-state'));
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

describe('v3.6.1 Wave 2 Track 3 — AgentNeedsYouBadge in MembersSidebar & ChatAgentQuickCard', () => {
  test('renders zero noise for normal running agents, expands popover on click in MembersSidebar without opening quick card, and stacks LIFO Escape inside ChatAgentQuickCard', async () => {
    const nowMs = Date.now();
    publishNeedsYouQuotaSnapshot(makeExhaustedQuotaSnapshot(nowMs), 'local');

    const blockedMember = makeMember({
      memberId: 'local:alpha:sess-eng-2',
      agentId: 'eng-2',
      sessionId: 'sess-eng-2',
      sessionLabel: '工程 2 号',
      provider: 'codex',
      alive: true,
      busy: false,
      state: 'idle',
    });
    const busyMember = makeMember({
      memberId: 'local:alpha:sess-eng-3',
      agentId: 'eng-3',
      sessionId: 'sess-eng-3',
      sessionLabel: '工程 3 号',
      provider: 'codex',
      alive: true,
      busy: true,
      state: 'running',
    });

    const groupChatMock = createEmptyGroupChatMock({
      channels: [makeChannel()],
      members: [blockedMember, busyMember],
      memberNodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }],
    });
    testState.groupChat = groupChatMock;

    // Render MembersSidebar without external onOpenAgentQuickCard so clicking a row opens its built-in ChatAgentQuickCard.
    render(
      <GroupChatMembersSidebar
        activeChannel={null}
        members={[blockedMember, busyMember]}
        unassignedTasks={[]}
        nodes={[{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true }]}
        isLoading={false}
        onStartDm={vi.fn().mockResolvedValue(null)}
        onFocusTask={vi.fn()}
      />,
    );

    // 1. Zero-noise: blockedMember gets badge (count=2), busyMember gets NO badge at all.
    const eng2Badge = screen.getByTestId('member-needs-you-badge-local-alpha-sess-eng-2');
    assert.equal(eng2Badge.getAttribute('data-blocker-count'), '2');
    assert.equal(screen.queryByTestId('member-needs-you-badge-local-alpha-sess-eng-3'), null);

    // 2. Clicking the badge expands detail popover without opening the member's ChatAgentQuickCard.
    fireEvent.click(eng2Badge);
    assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
    const popover = screen.getByTestId('agent-needs-you-popover');
    assert.ok(within(popover).getByTestId('agent-needs-you-item-quota:local:codex:exhausted'));
    assert.ok(within(popover).getByTestId('agent-needs-you-item-reopen:local:codex:pty-idle-stale'));

    // One-click jump to QuotaBoard works directly from the agent popover.
    fireEvent.click(within(popover).getByTestId('agent-needs-you-action-reopen:local:codex:pty-idle-stale'));
    assert.equal(testState.openQuotaBoard.mock.calls.length, 1);
    assert.equal(screen.queryByTestId('agent-needs-you-popover'), null);

    // 3. Open ChatAgentQuickCard by clicking blockedMember row -> badge inside quick card stacks LIFO Escape via overlayStack.
    const eng2Row = screen.getByTestId('chat-member-row-local-alpha-sess-eng-2');
    fireEvent.click(within(eng2Row).getByRole('button', { name: '查看 工程 2 号 员工档案' }));
    const quickCard = screen.getByTestId('chat-agent-quick-card');
    const cardBadge = within(quickCard).getByTestId('chat-agent-quick-card-needs-you-badge');
    assert.equal(cardBadge.getAttribute('data-blocker-count'), '2');

    fireEvent.click(cardBadge);
    assert.ok(screen.getByTestId('agent-needs-you-popover'));

    // First Escape closes ONLY the badge popover via overlayStack; quick card stays open!
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(screen.queryByTestId('agent-needs-you-popover'), null);
    assert.ok(screen.getByTestId('chat-agent-quick-card'));
    assert.equal(document.activeElement, cardBadge);

    // Second Escape closes the enclosing ChatAgentQuickCard.
    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(screen.queryByTestId('chat-agent-quick-card'), null);
  });
});

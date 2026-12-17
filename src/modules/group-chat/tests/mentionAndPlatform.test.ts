import assert from 'node:assert/strict';

import { beforeEach, test } from 'vitest';

import { normalizeAvatarNodeId } from '@/modules/group-chat/agentAvatarIndex';
import { isWindowsRoutingNode, mergeRoutingNodes } from '@/modules/group-chat/artifactRouting';
import { getMemberBusyKey, resolveBusyChannelByMember } from '@/modules/group-chat/channelDisplay';
import { formatCompactNodeTag } from '@/modules/group-chat/GroupChatMembersSidebar';
import { buildMentionCandidates, findActiveMentionQuery } from '@/modules/group-chat/GroupChatMentionMenu';
import {
  doesStructuredMentionMatchMember,
  isStructuredMentionId,
  parseStructuredMentionId,
  resolveStructuredMentionBadges,
} from '@/modules/group-chat/structuredMentions';
import {
  candidateToMentionAttrs,
  FRIDAY_MENTION_NODE_NAME,
  serializeComposerDoc,
} from '@/modules/group-chat/tiptap/composerDocCodec';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMemberRecord, GroupMessage } from '@/shared/types';

beforeEach(() => {
  setCurrentSelfPeerId('local');
});

test('findActiveMentionQuery supports multi-word spaced names while rejecting leading/double spaces and punctuation', () => {
  assert.deepEqual(findActiveMentionQuery('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(findActiveMentionQuery('@Win ', 5), { start: 0, end: 5, query: 'Win ' });
  assert.deepEqual(findActiveMentionQuery('@Win 验收', 7), { start: 0, end: 7, query: 'Win 验收' });
  assert.deepEqual(findActiveMentionQuery('请 @Win 验收 2 号', 13), { start: 2, end: 13, query: 'Win 验收 2 号' });

  assert.equal(findActiveMentionQuery('@ ', 2), null);
  assert.equal(findActiveMentionQuery('@Win  验收', 8), null);
  assert.equal(findActiveMentionQuery('@Win，你好', 7), null);
  assert.equal(findActiveMentionQuery('email@Win', 9), null);
});

test('DM buildMentionCandidates emits agent:<nodeId>:<agentId> for sessionless agents without stealing sibling sessions', () => {
  const dmChannel: GroupChannelSummary = {
    id: 'dm:node-win:proj-a:agent:win-new-1',
    kind: 'dm',
    title: 'Win 新兵 1 号',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-win:win-new-1',
        kind: 'task',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-WIN',
        taskId: 'proj-a',
        taskTitle: '跨机项目',
        sessionId: null,
        label: 'Win 新兵 1 号',
        agentId: 'win-new-1',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: '',
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const candidates = buildMentionCandidates({
    activeChannel: dmChannel,
    members: [
      {
        memberId: 'node-win:proj-a:sibling-sess',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-WIN',
        taskId: 'proj-a',
        taskTitle: '跨机项目',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 'sibling-sess',
        provider: 'agy',
        sessionLabel: '同项目老员工',
        role: 'member',
        mentionHandle: '@同项目老员工',
        alive: true,
        busy: false,
        state: 'idle',
        lastMessageAt: null,
        messageCount: 0,
      },
    ],
    unassignedTasks: [],
  });

  const newAgentCandidate = candidates.find((c) => c.displayName === 'Win 新兵 1 号');
  assert.ok(newAgentCandidate);
  assert.equal(newAgentCandidate.mentionTarget, 'agent:node-win:win-new-1');
  assert.equal(newAgentCandidate.sessionId, null);
});

test('structured mention parsing accepts canonical IDs and rejects legacy bare names', () => {
  assert.equal(isStructuredMentionId('agent:local:friday-high'), true);
  assert.equal(isStructuredMentionId('agent:node-win:_friday'), true);
  assert.equal(isStructuredMentionId('session:node-win:proj-a:sess-1'), true);
  assert.equal(isStructuredMentionId('node-win:proj-a:sess-1'), true);
  assert.equal(isStructuredMentionId('task:hub:_friday'), true);
  assert.equal(isStructuredMentionId('local:task-management'), true);
  assert.equal(isStructuredMentionId('user:global'), true);
  assert.equal(isStructuredMentionId('all'), true);

  assert.equal(isStructuredMentionId('星期五'), false);
  assert.equal(isStructuredMentionId('工程 1 号'), false);
  assert.equal(isStructuredMentionId('用户'), false);
  assert.equal(isStructuredMentionId('task-management'), false);
  assert.equal(isStructuredMentionId('@agent:local:friday'), false);
  assert.equal(parseStructuredMentionId('foo:bar'), null);
});

test('channelDisplay busy attribution matches strictly via structured message.mentions and ignores raw @name text', () => {
  const now = Date.parse('2026-12-09T12:00:00.000Z');
  const mainGroup: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-09T11:00:00.000Z',
    updatedAt: '2026-12-09T11:58:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '@工程 1 号 帮我看下',
    lastMessageAt: '2026-12-09T11:58:00.000Z',
    lastSenderName: '老板',
    unreadCount: 0,
  };
  const engMember: GroupMemberRecord = {
    memberId: 'local:proj-a:sess-eng1',
    agentId: 'eng-1',
    mentionId: 'agent:local:eng-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'proj-a',
    taskTitle: '项目 A',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'sess-eng1',
    provider: 'claude',
    sessionLabel: '工程 1 号',
    role: 'member',
    mentionHandle: '@工程 1 号',
    alive: true,
    busy: true,
    state: 'running',
    lastMessageAt: null,
    messageCount: 0,
  };

  // Raw hand-typed `@工程 1 号` with empty mentions must NOT attribute main group busy state.
  const rawOnlyMsg: GroupMessage = {
    sortKey: '0000000000010:0000:msg-10',
    msgUid: 'u-10',
    channelId: 'group',
    senderType: 'user',
    senderName: '老板',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: null,
    taskTitle: null,
    sessionId: null,
    provider: null,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '@工程 1 号 帮我看下',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-09T11:58:00.000Z',
  };
  const mapRaw = resolveBusyChannelByMember([mainGroup], [engMember], { group: [rawOnlyMsg] }, now);
  assert.equal(mapRaw.has(getMemberBusyKey(engMember)), false);

  // Structured mention (`agent:local:eng-1`) accurately attributes main group busy state.
  const structuredMsg: GroupMessage = {
    ...rawOnlyMsg,
    msgUid: 'msg-11',
    sortKey: '0000000000011:0000:msg-11',
    mentions: ['agent:local:eng-1'],
  };
  const mapStructured = resolveBusyChannelByMember([mainGroup], [engMember], { group: [structuredMsg] }, now);
  assert.equal(mapStructured.get(getMemberBusyKey(engMember)), 'group');
  assert.equal(doesStructuredMentionMatchMember('agent:local:eng-1', engMember), true);
  assert.equal(doesStructuredMentionMatchMember('session:local:proj-a:sess-eng1', engMember), true);
  assert.equal(doesStructuredMentionMatchMember('agent:node-win:eng-1', engMember), false);
  assert.equal(doesStructuredMentionMatchMember('星期五', engMember), false);

  // Bubble badge resolver skips legacy bare names while resolving structured IDs with machine tags.
  const badges = resolveStructuredMentionBadges(
    ['星期五', 'task-management', 'agent:local:eng-1', 'user:global', 'all'],
    {
      members: [engMember],
      nodes: [
        { nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true },
        { nodeId: 'node-win', nodeName: 'DESKTOP-WIN', platform: 'win32', reachable: true, isLocal: false },
      ],
    },
  );
  assert.deepEqual(
    badges.map((b) => ({ id: b.id, displayName: b.displayName, nodeTag: b.nodeTag })),
    [
      { id: 'agent:local:eng-1', displayName: '工程 1 号', nodeTag: 'MAC' },
      { id: 'user:global', displayName: '你', nodeTag: null },
      { id: 'all', displayName: '所有人', nodeTag: null },
    ],
  );

  // `user:global` prefers concrete `userDisplayName` or user participant label, falling back to `你` on static placeholder `我`.
  assert.equal(
    resolveStructuredMentionBadges(['user:global'], { userDisplayName: '黄皮耗子' })[0]?.displayName,
    '黄皮耗子',
  );
  assert.equal(
    resolveStructuredMentionBadges(['user:global'], {
      userDisplayName: '我',
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
    })[0]?.displayName,
    '黄皮耗子',
  );
  assert.equal(
    resolveStructuredMentionBadges(['user:global'], {
      participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '我' }],
    })[0]?.displayName,
    '你',
  );
});

test('artifactRouting and formatCompactNodeTag prefer real platform over hostname heuristics', () => {
  const merged = mergeRoutingNodes([
    { id: 'local', displayName: 'build-box', status: 'online', isLocal: true, platform: 'win32' },
    { id: 'node-arm', displayName: 'DESKTOP-MAC', status: 'online', isLocal: false, platform: 'darwin' },
    { id: 'node-gpu', displayName: 'gpu-01', status: 'online', isLocal: false, platform: 'linux' },
  ]);

  assert.equal(isWindowsRoutingNode(merged[0]), true);
  assert.equal(isWindowsRoutingNode(merged[1]), false);
  assert.equal(isWindowsRoutingNode(merged[2]), false);

  const memberNodes = [
    { nodeId: 'node-arm', nodeName: 'DESKTOP-MAC', platform: 'darwin', reachable: true, isLocal: false },
    { nodeId: 'node-gpu', nodeName: 'gpu-01', platform: 'linux', reachable: true, isLocal: false },
    { nodeId: 'local', nodeName: 'build-box', platform: 'win32', reachable: true, isLocal: true },
  ];
  assert.equal(formatCompactNodeTag('node-arm', 'DESKTOP-MAC', memberNodes), 'Mac');
  assert.equal(formatCompactNodeTag('node-gpu', 'gpu-01', memberNodes), 'Linux');
  assert.equal(formatCompactNodeTag('local', 'build-box', memberNodes), 'Win');
});

test('group-chat node key normalization keeps hub distinct from local to prevent Win-slave vs Hub key collisions', () => {
  assert.equal(normalizeAvatarNodeId('hub'), 'hub');
  assert.equal(normalizeAvatarNodeId('local'), 'local');
  assert.equal(normalizeAvatarNodeId(''), 'local');

  const hubBusyKey = getMemberBusyKey({ nodeId: 'hub', taskId: 'proj-1', sessionId: 'sess-1' });
  const localBusyKey = getMemberBusyKey({ nodeId: 'local', taskId: 'proj-1', sessionId: 'sess-1' });
  assert.equal(hubBusyKey, 'hub:proj-1:sess-1');
  assert.equal(localBusyKey, 'local:proj-1:sess-1');
  assert.notEqual(hubBusyKey, localBusyKey);
});

test('main and project composers keep exact peer and agent IDs in first mention order', () => {
  setCurrentSelfPeerId('node-A');
  const members: GroupMemberRecord[] = [
    { nodeId: 'node-A', agentId: 'qa-A', sessionId: 'sid-1' },
    { nodeId: 'node-A', agentId: 'qa-a', sessionId: 'sid-2' },
    { nodeId: 'node-a', agentId: 'qa-A', sessionId: 'sid-3' },
  ].map(({ nodeId, agentId, sessionId }) => ({
    memberId: `${nodeId}:${agentId}:${sessionId}`,
    nodeId, nodeName: nodeId, agentId, taskId: agentId, taskTitle: '测试员',
    taskStatus: 'in_progress', repos: [], sessionId, provider: 'codex', sessionLabel: null,
    role: 'member', mentionHandle: '@测试员', alive: true, busy: false, state: 'idle',
    lastMessageAt: null, messageCount: 0,
  }));
  const ids = members.map((m) => `agent:${m.nodeId}:${m.agentId}`);
  for (const id of ['group', 'project:case']) {
    const activeChannel: GroupChannelSummary = {
      id, kind: 'group', title: '测试群',
      participants: id === 'group' ? [] : members.map((m, i) => ({
        key: ids[i], kind: 'task', nodeId: m.nodeId, agentId: m.agentId,
        taskId: m.taskId, sessionId: m.sessionId, label: m.taskTitle,
      })),
      createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z',
      lastMessageSortKey: null, lastMessagePreview: '', lastMessageAt: null, lastSenderName: null, unreadCount: 0,
    };
    const candidates = buildMentionCandidates({ activeChannel, members, unassignedTasks: [] });
    for (const order of [ids, [...ids].reverse()]) {
      const content = [...order, ...order].map((target) => {
        const candidate = candidates.find((c) => c.mentionTarget === target);
        assert.ok(candidate, `${id} missing ${target}`);
        return { type: FRIDAY_MENTION_NODE_NAME, attrs: candidateToMentionAttrs(candidate) };
      });
      const doc = { type: 'doc', content: [{ type: 'paragraph', content }] };
      assert.deepEqual(serializeComposerDoc(doc).mentionIds, order);
    }
  }
});

test('resolveBusyChannelByMember prefers authoritative activeChannelId over newer @ in main group and falls back when archived or absent', () => {
  const now = Date.parse('2026-12-15T16:10:00.000Z');
  const projectChannelId = 'project:a1d4a500-7b2e-4c91-8a11-000000000003';
  const projectGroup: GroupChannelSummary = {
    id: projectChannelId,
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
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
    createdAt: '2026-12-15T15:00:00.000Z',
    updatedAt: '2026-12-15T16:05:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-proj',
    lastMessagePreview: '请修复 v3.5.11',
    lastMessageAt: '2026-12-15T16:05:00.000Z',
    lastSenderName: '代欧奇希斯',
    unreadCount: 0,
  };
  const mainGroup: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-15T15:00:00.000Z',
    updatedAt: '2026-12-15T16:09:30.000Z',
    lastMessageSortKey: '0000000000020:0000:msg-main',
    lastMessagePreview: '@工程 1 号 顺便看看总群',
    lastMessageAt: '2026-12-15T16:09:30.000Z',
    lastSenderName: '老板',
    unreadCount: 1,
  };
  const laterMainMention: GroupMessage = {
    msgUid: 'msg-main',
    sortKey: '0000000000020:0000:msg-main',
    channelId: 'group',
    senderType: 'user',
    senderName: '老板',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: null,
    taskTitle: null,
    sessionId: null,
    provider: null,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '@工程 1 号 顺便看看总群',
    artifacts: [],
    mentions: ['agent:local:eng-1'],
    needsUserAttention: false,
    createdAt: '2026-12-15T16:09:30.000Z',
  };
  const baseMember: GroupMemberRecord = {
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
  };

  // Authoritative activeChannelId stays anchored to project group despite newer @ in main group.
  const anchored = resolveBusyChannelByMember(
    [mainGroup, projectGroup],
    [baseMember],
    { group: [laterMainMention] },
    now,
  );
  assert.equal(anchored.get(getMemberBusyKey(baseMember)), projectChannelId);

  // Archived activeChannelId is ignored and falls back to timestamp heuristic (`group`).
  const archivedProject: GroupChannelSummary = { ...projectGroup, projectStatus: 'archived' };
  const fromArchived = resolveBusyChannelByMember(
    [mainGroup, archivedProject],
    [baseMember],
    { group: [laterMainMention] },
    now,
  );
  assert.equal(fromArchived.get(getMemberBusyKey(baseMember)), 'group');

  // Absent activeChannelId preserves existing timestamp heuristic (`group`).
  const withoutExplicit = resolveBusyChannelByMember(
    [mainGroup, projectGroup],
    [{ ...baseMember, activeChannelId: null }],
    { group: [laterMainMention] },
    now,
  );
  assert.equal(withoutExplicit.get(getMemberBusyKey(baseMember)), 'group');
});

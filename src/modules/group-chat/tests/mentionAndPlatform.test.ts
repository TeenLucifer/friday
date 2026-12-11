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

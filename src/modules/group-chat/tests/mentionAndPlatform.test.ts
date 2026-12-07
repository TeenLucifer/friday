import assert from 'node:assert/strict';

import { test } from 'vitest';

import { normalizeAvatarNodeId } from '@/modules/group-chat/agentAvatarIndex';
import { isWindowsRoutingNode, mergeRoutingNodes } from '@/modules/group-chat/artifactRouting';
import { doesTextMentionMember, getMemberBusyKey } from '@/modules/group-chat/channelDisplay';
import { formatCompactNodeTag } from '@/modules/group-chat/GroupChatMembersSidebar';
import { buildMentionCandidates, findActiveMentionQuery } from '@/modules/group-chat/GroupChatMentionMenu';
import type { GroupChannelSummary } from '@/shared/types';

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
      { key: 'user:local', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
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
    lastMessageId: 0,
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

test('doesTextMentionMember enforces CJK/word/number boundaries so @工程 does not match @工程 1 号 or @工程全栈', () => {
  assert.equal(doesTextMentionMember('@工程 1 号 帮我看下', ['工程']), false);
  assert.equal(doesTextMentionMember('@工程1号 帮我看下', ['工程']), false);
  assert.equal(doesTextMentionMember('@工程全栈 帮我看下', ['工程']), false);
  assert.equal(doesTextMentionMember('@工程-1 帮我看下', ['工程']), false);
  assert.equal(doesTextMentionMember('foo@工程 帮我看下', ['工程']), false);

  assert.equal(doesTextMentionMember('@工程 帮我看下', ['工程']), true);
  assert.equal(doesTextMentionMember('@工程，帮我看下', ['工程']), true);
  assert.equal(doesTextMentionMember('请 @工程 1 号 帮我看下', ['工程 1 号']), true);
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

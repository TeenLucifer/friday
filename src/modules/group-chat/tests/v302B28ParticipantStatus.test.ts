import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import { resolveParticipantStatus } from '@/modules/group-chat/channelDisplay';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelParticipant, GroupMemberRecord } from '@/shared/types';

describe('v3.0.2 B28: resolveParticipantStatus matches by authoritative (nodeId, agentId) / mentionId', () => {
  test('ignores stale participant.sessionId when live member matches by (nodeId, agentId) or mentionId', () => {
    setCurrentSelfPeerId('peer-mac');

    const staleParticipant: GroupChannelParticipant = {
      key: 'agent:peer-win:giratina',
      kind: 'task',
      nodeId: 'peer-win',
      taskId: 'giratina',
      agentId: 'giratina',
      sessionId: '5b3fb209-old-session-e2e',
      label: '骑拉帝纳',
    };

    const liveIdleMember: GroupMemberRecord = {
      memberId: 'session:peer-win:giratina:74b11bea-new-session-e2e',
      mentionId: 'agent:peer-win:giratina',
      nodeId: 'peer-win',
      nodeName: 'WinBox',
      taskId: 'giratina',
      taskTitle: '骑拉帝纳',
      taskStatus: 'in_progress',
      repos: [],
      agentId: 'giratina',
      sessionId: '74b11bea-new-session-e2e',
      sessionLabel: '骑拉帝纳',
      provider: 'claude',
      role: 'member',
      mentionHandle: '骑拉帝纳',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: null,
      messageCount: 1,
    };

    assert.equal(
      resolveParticipantStatus(staleParticipant, [liveIdleMember]),
      'idle',
      'live agent with newer sessionId must NOT appear gray/offline',
    );

    assert.equal(
      resolveParticipantStatus(staleParticipant, [{ ...liveIdleMember, busy: true, state: 'running' }]),
      'busy',
    );

    assert.equal(
      resolveParticipantStatus(staleParticipant, [{ ...liveIdleMember, alive: false, state: 'unknown' }]),
      'offline',
    );

    // Even if `participant.agentId` was missing on a legacy participant, canonical `key` still matches `mentionId`.
    const keyOnlyParticipant: GroupChannelParticipant = {
      key: 'agent:peer-win:giratina',
      kind: 'task',
      nodeId: 'peer-win',
      taskId: 'some-old-task-id',
      sessionId: '5b3fb209-old-session-e2e',
      label: '骑拉帝纳',
    };
    assert.equal(resolveParticipantStatus(keyOnlyParticipant, [liveIdleMember]), 'idle');

    // Non-agent legacy task/session participant still respects exact (nodeId, taskId, sessionId).
    const legacySessionParticipant: GroupChannelParticipant = {
      key: 'session:peer-mac:legacy-task:sess-a',
      kind: 'session',
      nodeId: 'peer-mac',
      taskId: 'legacy-task',
      sessionId: 'sess-a',
      label: '旧会话 A',
    };
    const siblingSessionMember: GroupMemberRecord = {
      ...liveIdleMember,
      memberId: 'session:peer-mac:legacy-task:sess-b',
      mentionId: 'session:peer-mac:legacy-task:sess-b',
      nodeId: 'peer-mac',
      taskId: 'legacy-task',
      agentId: undefined,
      sessionId: 'sess-b',
      alive: true,
      busy: false,
    };
    assert.equal(resolveParticipantStatus(legacySessionParticipant, [siblingSessionMember]), 'offline');
  });
});

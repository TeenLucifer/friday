import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

const PEER_MAC = 'peer-mac-self';

const mockAuthenticatedFetch = vi.fn();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args),
  };
});

const { bindTaskMember, fetchTaskMembers } = await import('@/modules/tasks/utils/taskBoardApi');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  setCurrentSelfPeerId(PEER_MAC);
});

afterEach(() => {
  mockAuthenticatedFetch.mockReset();
  setCurrentSelfPeerId('');
});

test('bindTaskMember sends canonical peerId verbatim without perspective translation and preserves canonical response fields', async () => {
  const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    sentBodies.push({ url, body: parsedBody });
    const returnedAgentNode = String(parsedBody.agentNodeId ?? PEER_MAC);
    return jsonResponse({
      member: {
        projectNodeId: 'node-win',
        projectId: 'app-core',
        agentId: String(parsedBody.agentId),
        agentNodeId: returnedAgentNode,
        memberRole: String(parsedBody.memberRole ?? 'member'),
        joinedAt: '2026-12-07T00:00:00.000Z',
        unboundAt: null,
        agent: {
          id: String(parsedBody.agentId),
          nodeId: returnedAgentNode,
          name: String(parsedBody.agentId),
          isCoordinator: false,
          provider: 'agy',
          sessionId: 'sess-1',
          avatarPokemonId: 7,
          workspaceDir: 'D:/workbench/agents/x',
          launchCwd: 'D:/workbench/friday',
          status: 'active',
        },
      },
      task: {
        id: 'app-core',
        nodeId: 'node-win',
        title: 'app-core',
        status: 'in_progress',
        priority: 'high',
        repos: [],
        sessions: [],
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
        checklist: { done: 0, total: 0 },
        taskDir: 'D:/workbench/tasks/app-core',
        readmePath: 'D:/workbench/tasks/app-core/README.md',
        files: [],
        members: [
          {
            projectNodeId: 'node-win',
            projectId: 'app-core',
            agentId: String(parsedBody.agentId),
            agentNodeId: returnedAgentNode,
            memberRole: String(parsedBody.memberRole ?? 'member'),
            joinedAt: '2026-12-07T00:00:00.000Z',
            unboundAt: null,
          },
        ],
      },
    });
  });

  // 1. Same-node member (Win agent into Win project) -> outbound canonical 'node-win'.
  const sameNode = await bindTaskMember(
    'app-core',
    { agentId: 'win-qa-2', agentNodeId: 'node-win', memberRole: 'pm' },
    'node-win',
  );
  assert.deepEqual(sentBodies[0], {
    url: '/api/nodes/node-win/proxy/api/tasks/app-core/members',
    body: { agentId: 'win-qa-2', agentNodeId: 'node-win', memberRole: 'pm' },
  });
  assert.equal(sameNode.member.projectNodeId, 'node-win');
  assert.equal(sameNode.member.agentNodeId, 'node-win');
  assert.equal(sameNode.member.agent?.nodeId, 'node-win');
  assert.equal(sameNode.task?.members?.[0]?.projectNodeId, 'node-win');
  assert.equal(sameNode.task?.members?.[0]?.agentNodeId, 'node-win');

  // 2. Cross-node member (Mac agent into Win project) -> outbound canonical PEER_MAC (zero 'hub' shim).
  const borrowedMac = await bindTaskMember(
    'app-core',
    { agentId: 'mac-eng-1', agentNodeId: PEER_MAC, memberRole: 'dev' },
    'node-win',
  );
  assert.deepEqual(sentBodies[1], {
    url: '/api/nodes/node-win/proxy/api/tasks/app-core/members',
    body: { agentId: 'mac-eng-1', agentNodeId: PEER_MAC, memberRole: 'dev' },
  });
  assert.equal(borrowedMac.member.projectNodeId, 'node-win');
  assert.equal(borrowedMac.member.agentNodeId, PEER_MAC);
  assert.equal(borrowedMac.member.agent?.nodeId, PEER_MAC);
  assert.equal(borrowedMac.task?.members?.[0]?.projectNodeId, 'node-win');
  assert.equal(borrowedMac.task?.members?.[0]?.agentNodeId, PEER_MAC);
});

test('fetchTaskMembers preserves canonical peerIds directly from remote endpoint', async () => {
  mockAuthenticatedFetch.mockResolvedValue(
    jsonResponse({
      members: [
        {
          projectNodeId: 'node-win',
          projectId: 'app-core',
          agentId: 'win-qa-2',
          agentNodeId: 'node-win',
          memberRole: 'pm',
          joinedAt: '2026-12-07T00:00:00.000Z',
          unboundAt: null,
          agent: {
            id: 'win-qa-2',
            nodeId: 'node-win',
            name: 'Win 验收 2 号',
            isCoordinator: false,
            provider: 'agy',
            sessionId: 'sess-win',
            avatarPokemonId: 7,
            workspaceDir: 'D:/workbench/agents/win-qa-2',
            launchCwd: 'D:/workbench/friday',
            status: 'active',
          },
        },
        {
          projectNodeId: 'node-win',
          projectId: 'app-core',
          agentId: 'mac-eng-1',
          agentNodeId: PEER_MAC,
          memberRole: 'dev',
          joinedAt: '2026-12-07T00:00:00.000Z',
          unboundAt: null,
          agent: {
            id: 'mac-eng-1',
            nodeId: PEER_MAC,
            name: '工程 1 号',
            isCoordinator: false,
            provider: 'agy',
            sessionId: 'sess-mac',
            avatarPokemonId: 7,
            workspaceDir: '/Users/dev/workbench/agents/mac-eng-1',
            launchCwd: '/Users/dev/workbench/friday',
            status: 'active',
          },
        },
      ],
    }),
  );

  const members = await fetchTaskMembers('app-core', 'node-win');
  assert.equal(mockAuthenticatedFetch.mock.calls[0]?.[0], '/api/nodes/node-win/proxy/api/tasks/app-core/members');
  assert.deepEqual(
    members.map((m) => ({
      agentId: m.agentId,
      projectNodeId: m.projectNodeId,
      agentNodeId: m.agentNodeId,
      nestedNodeId: m.agent?.nodeId,
    })),
    [
      { agentId: 'win-qa-2', projectNodeId: 'node-win', agentNodeId: 'node-win', nestedNodeId: 'node-win' },
      { agentId: 'mac-eng-1', projectNodeId: 'node-win', agentNodeId: PEER_MAC, nestedNodeId: PEER_MAC },
    ],
  );
});

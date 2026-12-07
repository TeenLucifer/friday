import assert from 'node:assert/strict';

import { afterEach, test, vi } from 'vitest';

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

afterEach(() => {
  mockAuthenticatedFetch.mockReset();
});

test('bindTaskMember converts same-node agentNodeId to local and borrowed Hub agentNodeId to hub, then normalizes responses', async () => {
  const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

  mockAuthenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    sentBodies.push({ url, body: parsedBody });
    const returnedAgentNode = String(parsedBody.agentNodeId ?? 'local');
    return jsonResponse({
      member: {
        projectNodeId: 'local',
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
          role: '项目验收',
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
            projectNodeId: 'local',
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

  // 1. Same-node member (Win agent into Win project) -> outbound 'local', restored to 'node-win'.
  const sameNode = await bindTaskMember(
    'app-core',
    { agentId: 'win-qa-2', agentNodeId: 'node-win', memberRole: 'pm' },
    'node-win',
  );
  assert.deepEqual(sentBodies[0], {
    url: '/api/nodes/node-win/proxy/api/tasks/app-core/members',
    body: { agentId: 'win-qa-2', agentNodeId: 'local', memberRole: 'pm' },
  });
  assert.equal(sameNode.member.projectNodeId, 'node-win');
  assert.equal(sameNode.member.agentNodeId, 'node-win');
  assert.equal(sameNode.member.agent?.nodeId, 'node-win');
  assert.equal(sameNode.task?.members?.[0]?.projectNodeId, 'node-win');
  assert.equal(sameNode.task?.members?.[0]?.agentNodeId, 'node-win');

  // 2. Borrowed Hub member (Mac agent into Win project) -> outbound 'hub', restored to 'local'.
  const borrowedHub = await bindTaskMember(
    'app-core',
    { agentId: 'mac-eng-1', agentNodeId: 'local', memberRole: 'dev' },
    'node-win',
  );
  assert.deepEqual(sentBodies[1], {
    url: '/api/nodes/node-win/proxy/api/tasks/app-core/members',
    body: { agentId: 'mac-eng-1', agentNodeId: 'hub', memberRole: 'dev' },
  });
  assert.equal(borrowedHub.member.projectNodeId, 'node-win');
  assert.equal(borrowedHub.member.agentNodeId, 'local');
  assert.equal(borrowedHub.member.agent?.nodeId, 'local');
  assert.equal(borrowedHub.task?.members?.[0]?.projectNodeId, 'node-win');
  assert.equal(borrowedHub.task?.members?.[0]?.agentNodeId, 'local');
});

test('fetchTaskMembers restores remote local and hub member node perspectives back to Hub perspective', async () => {
  mockAuthenticatedFetch.mockResolvedValue(
    jsonResponse({
      members: [
        {
          projectNodeId: 'local',
          projectId: 'app-core',
          agentId: 'win-qa-2',
          agentNodeId: 'local',
          memberRole: 'pm',
          joinedAt: '2026-12-07T00:00:00.000Z',
          unboundAt: null,
          agent: {
            id: 'win-qa-2',
            nodeId: 'local',
            name: 'Win 验收 2 号',
            role: '项目验收',
            provider: 'agy',
            sessionId: 'sess-win',
            avatarPokemonId: 7,
            workspaceDir: 'D:/workbench/agents/win-qa-2',
            launchCwd: 'D:/workbench/friday',
            status: 'active',
          },
        },
        {
          projectNodeId: 'local',
          projectId: 'app-core',
          agentId: 'mac-eng-1',
          agentNodeId: 'hub',
          memberRole: 'dev',
          joinedAt: '2026-12-07T00:00:00.000Z',
          unboundAt: null,
          agent: {
            id: 'mac-eng-1',
            nodeId: 'hub',
            name: '工程 1 号',
            role: '工程全栈',
            provider: 'agy',
            sessionId: 'sess-mac',
            avatarPokemonId: 7,
            workspaceDir: '/Users/wangjintao/workbench/agents/mac-eng-1',
            launchCwd: '/Users/wangjintao/workbench/friday',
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
      { agentId: 'mac-eng-1', projectNodeId: 'node-win', agentNodeId: 'local', nestedNodeId: 'local' },
    ],
  );
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  assertCoordinatorCaller,
  createAgentsMcpRouter,
  createAgentsService,
} from '@/modules/agents/index.js';
import { getOrCreateLocalDispatchToken, mintMcpActorToken } from '@/modules/auth/index.js';
import {
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  createGroupChatService,
} from '@/modules/group-chat/index.js';
import { createTasksService } from '@/modules/tasks/index.js';
import { AppError } from '@/shared/utils.js';

async function startMcpServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('friday-agents Streamable HTTP MCP (/mcp/agents)', () => {
  it('exposes six tools, uses a single template and syncs project membership', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-mcp-'));
    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
    db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

    const tasksRepo = createWorkbenchTasksRepository(() => db);
    const agentsRepo = createWorkbenchAgentsRepository(() => db);
    const groupRepo = createGroupChatRepository(() => db);

    let groupService: ReturnType<typeof createGroupChatService> | null = null;
    const tasksService = createTasksService({
      workbenchRoot: root,
      repository: tasksRepo,
      agentsRepository: agentsRepo,
      nodeName: 'Mac-Hub',
      broadcast: () => undefined,
      ensureWorkbenchProject: () => 'proj-wb',
      resolveRepoProjectId: () => null,
      listAllPtySnapshots: () => [],
      getEnsureProjectGroupChannel: () => (input) => groupService!.ensureProjectGroupChannel(input),
      getSyncProjectGroupChannel: () => (input) => groupService!.syncProjectGroupChannel(input),
    });
    groupService = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      tasksService,
      workbenchRoot: root,
    });
    const agentsService = createAgentsService({
      workbenchRoot: root,
      agentsRepository: agentsRepo,
      tasksRepository: tasksRepo,
      broadcast: () => undefined,
      listAllPtySnapshots: () => [],
    });

    // Seed an active local coordinator (`总控`) so coordinator-only MCP tools (`create_agent`) can authenticate.
    const coordinatorSessionId = 'sess-friday-coordinator-1';
    agentsRepo.createAgent({
      id: 'friday-high',
      nodeId: agentsService.nodeId,
      name: '星期五 · high',
      isCoordinator: true,
      provider: 'agy',
      sessionId: coordinatorSessionId,
      status: 'active',
    });

    // Create a top-level project so bind_project_member / unbind_project_member can sync its group chat.
    await tasksService.createTask({
      id: 'proj-alpha',
      title: 'Alpha 研发项目',
      status: 'in_progress',
      priority: 'high',
    });

    const app = express();
    app.use('/mcp/agents', createAgentsMcpRouter({ agentsService, tasksService }));
    const { baseUrl, close } = await startMcpServer(app);

    const dispatchToken = getOrCreateLocalDispatchToken();
    const coordinatorActorToken = mintMcpActorToken(
      { peerId: agentsService.nodeId, agentId: 'friday-high', isCoordinator: true },
      dispatchToken,
    );
    const mcpCall = async (body: Record<string, unknown>, actorToken = coordinatorActorToken) => {
      const res = await fetch(`${baseUrl}/mcp/agents`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Dispatch-Token': dispatchToken,
          'X-Friday-Actor-Token': actorToken,
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as any;
    };

    try {
      const initResp = await mcpCall({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      });
      assert.equal(initResp.result.serverInfo.name, 'friday-agents');

      // 1. tools/list exposes ONLY the 9 sanctioned tools — ZERO delete tools!
      const listToolsResp = await mcpCall({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      const toolNames = (listToolsResp.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'bind_project_member',
        'create_agent',
        'get_agent',
        'list_agents',
        'unbind_project_member',
        'update_agent',
      ]);
      assert.equal(toolNames.some((name) => name.includes('delete')), false);
      assert.doesNotMatch(initResp.result.instructions as string, /agent_role/);
      assert.match(initResp.result.instructions as string, /FORBIDDEN_COORDINATOR_ONLY/);

      for (const tool of listToolsResp.result.tools) {
        assert.equal('role' in tool.inputSchema.properties, false);
        assert.equal('isCoordinator' in tool.inputSchema.properties, false);
      }
      agentsService.updateGlobalTemplate('# 全局统一准则\n所有人员统一遵守红线。\n');
      const createdResp = await mcpCall({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'create_agent',
          arguments: {
            callerSessionId: coordinatorSessionId,
            id: 'agent-alice',
            name: '爱丽丝',
            avatarPokemonId: 133,
            sessionId: 'sess-alice-mcp',
          },
        },
      });
      assert.notEqual(createdResp.result.isError, true);
      const created = JSON.parse(createdResp.result.content[0].text);
      assert.equal(created.ok, true);
      assert.equal(created.agent.id, 'agent-alice');
      assert.equal(created.agent.isCoordinator, false);
      assert.equal('role' in created.agent, false);
      assert.equal(created.agent.avatarPokemonId, 133);

      const agentsMdPath = path.join(created.agent.workspaceDir, 'AGENTS.md');
      const memoryMdPath = path.join(created.agent.workspaceDir, 'memory.md');
      assert.equal(fs.existsSync(agentsMdPath), true);
      assert.equal(fs.existsSync(memoryMdPath), true);
      const agentsMdContent = fs.readFileSync(agentsMdPath, 'utf8');
      assert.ok(agentsMdContent.includes('全局统一准则'));

      // 5. bind_project_member binds agent to project and automatically creates/syncs the project group chat.
      const bindResp = await mcpCall({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'bind_project_member',
          arguments: {
            taskId: 'proj-alpha',
            agentId: 'agent-alice',
            memberRole: 'dev',
          },
        },
      });
      const bound = JSON.parse(bindResp.result.content[0].text);
      assert.equal(bound.ok, true);
      assert.equal(bound.member.agentId, 'agent-alice');
      assert.equal(bound.member.memberRole, 'dev');

      const channelAfterBind = groupRepo.findProjectChannel(groupService!.getNodeId(), 'proj-alpha');
      assert.ok(channelAfterBind, 'project group channel should be auto-created on member bind');
      const projectChannelId = channelAfterBind.id;
      assert.ok(channelAfterBind.participants.some((p) => p.agentId === 'agent-alice' && p.sessionId === undefined));

      // Assign a subtask to agent-alice so get_agent returns both `projects` and `assignedTasks`.
      await tasksService.createTask({
        id: 'proj-alpha-sub',
        title: '接入 agents MCP',
        parentId: 'proj-alpha',
        status: 'in_progress',
        assigneeAgentId: 'agent-alice',
      });

      // 6. get_agent returns full profile including projects, archivedProjects, assignedTasks.
      const getResp = await mcpCall({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'get_agent',
          arguments: { agentId: 'agent-alice' },
        },
      });
      const got = JSON.parse(getResp.result.content[0].text);
      assert.equal(got.ok, true);
      assert.equal(got.agent.id, 'agent-alice');
      assert.equal(got.agent.projects.length, 1);
      assert.equal(got.agent.projects[0].projectId, 'proj-alpha');
      assert.equal(got.agent.assignedTasks.length, 1);
      assert.equal(got.agent.assignedTasks[0].id, 'proj-alpha-sub');

      // 7b. Trying to swap an already-bound avatarPokemonId via update_agent is rejected with AVATAR_LOCKED.
      const lockedAvatarResp = await mcpCall({
        jsonrpc: '2.0',
        id: 89,
        method: 'tools/call',
        params: {
          name: 'update_agent',
          arguments: {
            agentId: 'agent-alice',
            avatarPokemonId: 25,
          },
        },
      });
      assert.equal(lockedAvatarResp.result.isError, true);
      assert.equal(JSON.parse(lockedAvatarResp.result.content[0].text).code, 'AVATAR_LOCKED');

      // 7c. unbind_project_member removes active agent from project and kicks them from project group chat.
      const unbindResp = await mcpCall({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'unbind_project_member',
          arguments: {
            taskId: 'proj-alpha',
            agentId: 'agent-alice',
          },
        },
      });
      const unbound = JSON.parse(unbindResp.result.content[0].text);
      assert.equal(unbound.ok, true);
      assert.equal(unbound.removed, true);

      const channelAfterUnbind = groupRepo.getChannelById(projectChannelId);
      assert.ok(channelAfterUnbind);
      assert.equal(
        channelAfterUnbind.participants.some((p) => p.sessionId === 'sess-alice-mcp'),
        false,
        'unbound agent should be removed from project group participants',
      );

      // 7d. Re-bind then archive agent-alice -> archiving updates profile AND auto-unbinds active projects.
      await mcpCall({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'bind_project_member',
          arguments: {
            taskId: 'proj-alpha',
            agentId: 'agent-alice',
            memberRole: 'dev',
          },
        },
      });

      const goodUpdateResp = await mcpCall({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'update_agent',
          arguments: {
            agentId: 'agent-alice',
            name: '爱丽丝-高级',
            everstone: true,
            status: 'archived',
          },
        },
      });
      const updated = JSON.parse(goodUpdateResp.result.content[0].text);
      assert.equal(updated.ok, true);
      assert.equal(updated.agent.name, '爱丽丝-高级');
      assert.equal(updated.agent.isCoordinator, false);
      assert.equal(updated.agent.avatarPokemonId, 133);
      assert.equal(updated.agent.everstone, true);
      assert.equal(updated.agent.status, 'archived');
      assert.equal(
        updated.agent.projects.length,
        0,
        'archiving an agent must auto-unbind active project memberships',
      );

      // 8. list_agents filters by status (`active` vs `archived`).
      const listActiveResp = await mcpCall({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'list_agents',
          arguments: { status: 'active' },
        },
      });
      const listActive = JSON.parse(listActiveResp.result.content[0].text);
      assert.equal(listActive.agents.some((a: { id: string }) => a.id === 'agent-alice'), false);

      const listArchivedResp = await mcpCall({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'list_agents',
          arguments: { status: 'archived' },
        },
      });
      const listArchived = JSON.parse(listArchivedResp.result.content[0].text);
      assert.equal(listArchived.agents.length, 1);
      assert.equal(listArchived.agents[0].id, 'agent-alice');
    } finally {
      await close();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('restricts employee creation to active local coordinators', async () => {
    const localRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-mcp-local-'));
    const localDb = new Database(':memory:');
    localDb.exec('PRAGMA foreign_keys = ON;');
    localDb.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    localDb.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);

    const localAgentsRepo = createWorkbenchAgentsRepository(() => localDb);
    const localTasksRepo = createWorkbenchTasksRepository(() => localDb);

    const localAgentsService = createAgentsService({
      workbenchRoot: localRoot,
      agentsRepository: localAgentsRepo,
      tasksRepository: localTasksRepo,
      broadcast: () => undefined,
      listAllPtySnapshots: () => [],
    });
    // Seed local agents: active coordinator (总控), archived coordinator (总控), and active ordinary member.
    await localAgentsService.createAgent({
      id: 'friday-high',
      name: '星期五 · high',
      isCoordinator: true,
      sessionId: 'sess-friday-high-abc',
    });
    await localAgentsService.createAgent({
      id: 'friday-old',
      name: '星期五 · 旧版',
      isCoordinator: true,
      sessionId: 'sess-friday-archived',
    });
    await localAgentsService.updateAgent('friday-old', { status: 'archived' });
    await localAgentsService.createAgent({
      id: 'eng-1',
      name: '工程 1 号',
      isCoordinator: false,
      sessionId: 'sess-eng-1',
    });

    // Direct assertCoordinatorCaller checks (missing, unknown, ordinary, archived, case-insensitive active coordinator).
    assert.throws(
      () => assertCoordinatorCaller(localAgentsService, undefined),
      (err: any) => err?.code === 'FORBIDDEN_COORDINATOR_ONLY',
    );
    assert.throws(
      () => assertCoordinatorCaller(localAgentsService, '   '),
      (err: any) => err?.code === 'FORBIDDEN_COORDINATOR_ONLY',
    );
    assert.throws(
      () => assertCoordinatorCaller(localAgentsService, 'sess-unknown'),
      (err: any) => err?.code === 'FORBIDDEN_COORDINATOR_ONLY',
    );
    assert.throws(
      () => assertCoordinatorCaller(localAgentsService, 'sess-eng-1'),
      (err: any) => err?.code === 'FORBIDDEN_COORDINATOR_ONLY',
    );
    assert.throws(
      () => assertCoordinatorCaller(localAgentsService, 'sess-friday-archived'),
      (err: any) => err?.code === 'FORBIDDEN_COORDINATOR_ONLY',
    );
    const verifiedCaller = assertCoordinatorCaller(localAgentsService, 'SESS-FRIDAY-HIGH-ABC');
    assert.equal(verifiedCaller.id, 'friday-high');

    const app = express();
    app.use('/mcp/agents', createAgentsMcpRouter({
      agentsService: localAgentsService,
    }));
    const localServer = await startMcpServer(app);

    const dispatchToken = getOrCreateLocalDispatchToken();
    const coordinatorActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'friday-high', isCoordinator: true },
      dispatchToken,
    );
    const archivedCoordinatorActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'friday-old', isCoordinator: true },
      dispatchToken,
    );
    const memberActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'eng-1', isCoordinator: false },
      dispatchToken,
    );
    const unknownActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'ghost-agent', isCoordinator: true },
      dispatchToken,
    );
    const mcpCall = async (body: Record<string, unknown>, actorToken = coordinatorActorToken) => {
      const res = await fetch(`${localServer.baseUrl}/mcp/agents`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Dispatch-Token': dispatchToken,
          'X-Friday-Actor-Token': actorToken,
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as any;
    };

    try {
      const memberCreateAgentResp = await mcpCall({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'create_agent',
          arguments: {
            callerSessionId: 'sess-eng-1',
            id: 'agent-unauthorized',
            name: '越权新员工',
          },
        },
      }, memberActorToken);
      assert.equal(memberCreateAgentResp.result.isError, true);
      assert.equal(JSON.parse(memberCreateAgentResp.result.content[0].text).code, 'FORBIDDEN_COORDINATOR_ONLY');
      assert.equal(localAgentsService.readAgent('agent-unauthorized'), null);
      assert.equal(fs.existsSync(path.join(localRoot, 'agents', 'agent-unauthorized')), false);

      // Ordinary member spoofing coordinator's callerSessionId is rejected with ACTOR_IDENTITY_MISMATCH.
      const spoofedCoordinatorResp = await mcpCall({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'create_agent',
          arguments: {
            callerSessionId: 'sess-friday-high-abc',
            id: 'agent-no-caller',
            name: '伪造身份新员工',
          },
        },
      }, memberActorToken);
      assert.equal(spoofedCoordinatorResp.result.isError, true);
      assert.equal(JSON.parse(spoofedCoordinatorResp.result.content[0].text).code, 'ACTOR_IDENTITY_MISMATCH');
      assert.equal(localAgentsService.readAgent('agent-no-caller'), null);

      // 2. Non-existent / archived coordinator actors are all rejected with FORBIDDEN_COORDINATOR_ONLY.
      for (const [badToken, badSessionId] of [
        [unknownActorToken, ''],
        [unknownActorToken, 'non-existent-session'],
        [archivedCoordinatorActorToken, 'sess-friday-archived'],
      ] as const) {
        const agentResp = await mcpCall({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: 'create_agent',
            arguments: {
              callerSessionId: badSessionId,
              id: 'agent-bad-caller',
              name: '非法新员工',
            },
          },
        }, badToken);
        assert.equal(agentResp.result.isError, true);
        assert.equal(JSON.parse(agentResp.result.content[0].text).code, 'FORBIDDEN_COORDINATOR_ONLY');
      }

      // 5. Delete tools remain completely unexposed in tools/list.
      const toolsResp = await mcpCall({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list',
        params: {},
      });
      const names = (toolsResp.result.tools as Array<{ name: string }>).map((t) => t.name);
      assert.equal(names.some((n) => n.toLowerCase().includes('delete')), false);

      // 6. Strict `isCoordinatorAgentId` privilege boundary:
      localAgentsRepo.createAgent({
        id: 'friday-group-chat-a06f1a',
        nodeId: 'local',
        name: '工程 3 号',
        isCoordinator: false,
        provider: 'agy',
        sessionId: 'sess-friday-worker-prefix',
        status: 'active',
      });
      localAgentsRepo.createAgent({
        id: 'friday-remote',
        nodeId: 'win-node',
        name: '远端同名',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'sess-friday-remote-xyz',
        status: 'active',
      });
      assert.throws(
        () => assertCoordinatorCaller(localAgentsService, 'sess-friday-worker-prefix'),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'FORBIDDEN_COORDINATOR_ONLY',
      );
      const workerPrefixActorToken = mintMcpActorToken(
        { peerId: localAgentsService.nodeId, agentId: 'friday-group-chat-a06f1a', isCoordinator: false },
        dispatchToken,
      );
      const workerPrefixCallResp = await mcpCall({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'create_agent',
          arguments: {
            callerSessionId: 'sess-friday-worker-prefix',
            name: 'forbidden',
          },
        },
      }, workerPrefixActorToken);
      assert.equal(workerPrefixCallResp.result.isError, true);
      assert.equal(JSON.parse(workerPrefixCallResp.result.content[0].text).code, 'FORBIDDEN_COORDINATOR_ONLY');

      localDb.prepare('UPDATE workbench_agents SET is_coordinator = 0 WHERE id = ?').run('friday-high');
      assert.throws(
        () => assertCoordinatorCaller(localAgentsService, 'sess-friday-high-abc'),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'FORBIDDEN_COORDINATOR_ONLY',
      );
      assert.throws(
        () => assertCoordinatorCaller(localAgentsService, 'sess-eng-1'),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'FORBIDDEN_COORDINATOR_ONLY',
      );
      assert.throws(
        () => assertCoordinatorCaller(localAgentsService, 'sess-friday-remote-xyz'),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'FORBIDDEN_COORDINATOR_ONLY',
      );

      // Restoring `总控` role restores authorization immediately.
      localDb.prepare('UPDATE workbench_agents SET is_coordinator = 1 WHERE id = ?').run('friday-high');
      assert.equal(
        assertCoordinatorCaller(localAgentsService, 'sess-friday-high-abc').id,
        'friday-high',
      );
      // Restored coordinator can also invoke `create_agent` (B39 positive control).
      const coordCreateAgentResp = await mcpCall({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'create_agent',
          arguments: {
            callerSessionId: 'SESS-FRIDAY-HIGH-ABC',
            id: 'agent-coord-created',
            name: '总控招募新人',
          },
        },
      });
      assert.notEqual(coordCreateAgentResp.result.isError, true);
      assert.equal(JSON.parse(coordCreateAgentResp.result.content[0].text).ok, true);
      assert.equal(localAgentsService.readAgent('agent-coord-created')?.name, '总控招募新人');
    } finally {
      await localServer.close();
      localDb.close();
      fs.rmSync(localRoot, { recursive: true, force: true });
    }
  });
});

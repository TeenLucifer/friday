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
  createAgentsRouter,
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
  it('exposes exactly 9 deterministic tools (with coordinator-only role create/update and zero delete tools), validates DB roles, writes two-layer AGENTS.md, and syncs project group on bind/unbind', async () => {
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
      role: '总控',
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
      { peerId: agentsService.nodeId, agentId: 'friday-high', role: '总控' },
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
        'create_agent_role',
        'get_agent',
        'list_agent_roles',
        'list_agents',
        'unbind_project_member',
        'update_agent',
        'update_agent_role',
      ]);
      assert.equal(toolNames.some((name) => name.includes('delete')), false);
      assert.match(initResp.result.instructions as string, /create_agent_role/);
      assert.match(initResp.result.instructions as string, /update_agent_role/);
      assert.match(initResp.result.instructions as string, /FORBIDDEN_COORDINATOR_ONLY/);

      // 2. list_agent_roles returns read-only DB role templates with descriptions.
      const rolesResp = await mcpCall({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'list_agent_roles',
          arguments: {},
        },
      });
      const rolesData = JSON.parse(rolesResp.result.content[0].text);
      assert.equal(rolesData.ok, true);
      assert.ok(rolesData.total >= 1);
      const validRoleName: string = rolesData.roles[0].roleName;
      assert.ok(typeof validRoleName === 'string' && validRoleName.length > 0);
      assert.ok(typeof rolesData.roles[0].description === 'string');

      // 3. create_agent REJECTS invented/non-existent custom roles (even when invoked by coordinator).
      const rejectedCreateResp = await mcpCall({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'create_agent',
          arguments: {
            callerSessionId: coordinatorSessionId,
            id: 'agent-rogue',
            name: '自造职能人员',
            role: '宇宙架构师-不存在',
          },
        },
      });
      assert.equal(rejectedCreateResp.result.isError, true);
      const rejectedCreate = JSON.parse(rejectedCreateResp.result.content[0].text);
      assert.equal(rejectedCreate.ok, false);
      assert.equal(rejectedCreate.code, 'INVALID_AGENT_ROLE');
      assert.ok(Array.isArray(rejectedCreate.allowedRoles));
      assert.ok(rejectedCreate.allowedRoles.includes(validRoleName));
      assert.equal(agentsService.readAgent('agent-rogue'), null);
      assert.equal(fs.existsSync(path.join(root, 'agents', 'agent-rogue')), false);

      // Customize global + role templates slightly so we can verify two-layer assembly in AGENTS.md.
      agentsService.updateGlobalTemplate('# 全局统一准则\n所有人员统一遵守红线。\n');
      const roleTemplates = agentsService.listTemplates().roleTemplates;
      const pickedRole = roleTemplates.find((tpl) => tpl.roleName === validRoleName)!;
      agentsService.updateRoleTemplate(validRoleName, {
        content: `## ${validRoleName}专属职责\n按标准流程交付代码与单测。\n`,
      });

      // 4. create_agent SUCCEEDS for active coordinator with an existing DB role and writes two-layer AGENTS.md + memory.md.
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
            role: pickedRole.roleName,
            avatarPokemonId: 133,
            sessionId: 'sess-alice-mcp',
          },
        },
      });
      assert.notEqual(createdResp.result.isError, true);
      const created = JSON.parse(createdResp.result.content[0].text);
      assert.equal(created.ok, true);
      assert.equal(created.agent.id, 'agent-alice');
      assert.equal(created.agent.role, validRoleName);
      assert.equal(created.agent.avatarPokemonId, 133);

      const agentsMdPath = path.join(created.agent.workspaceDir, 'AGENTS.md');
      const memoryMdPath = path.join(created.agent.workspaceDir, 'memory.md');
      assert.equal(fs.existsSync(agentsMdPath), true);
      assert.equal(fs.existsSync(memoryMdPath), true);
      const agentsMdContent = fs.readFileSync(agentsMdPath, 'utf8');
      assert.ok(agentsMdContent.includes('全局统一准则'));
      assert.ok(agentsMdContent.includes(`${validRoleName}专属职责`));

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

      // 7. update_agent REJECTS non-existent role, and ACCEPTS valid updates.
      const badUpdateResp = await mcpCall({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'update_agent',
          arguments: {
            agentId: 'agent-alice',
            role: '不存在的自定义角色',
          },
        },
      });
      assert.equal(badUpdateResp.result.isError, true);
      const badUpdate = JSON.parse(badUpdateResp.result.content[0].text);
      assert.equal(badUpdate.code, 'INVALID_AGENT_ROLE');

      const secondRole = roleTemplates.length > 1 ? roleTemplates[1].roleName : validRoleName;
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
            role: secondRole,
            everstone: true,
            status: 'archived',
          },
        },
      });
      const updated = JSON.parse(goodUpdateResp.result.content[0].text);
      assert.equal(updated.ok, true);
      assert.equal(updated.agent.name, '爱丽丝-高级');
      assert.equal(updated.agent.role, secondRole);
      assert.equal(updated.agent.avatarPokemonId, 133);
      assert.equal(updated.agent.everstone, true);
      assert.equal(updated.agent.status, 'archived');
      assert.equal(
        updated.agent.projects.length,
        0,
        'archiving an agent must auto-unbind active project memberships',
      );

      // 8. list_agents filters by status (`active` vs `archived`) & role.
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
          arguments: { status: 'archived', role: secondRole },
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

  it('enforces coordinator-only (总控) access on create_agent_role / update_agent_role, keeps delete unexposed, and syncs to remote nodes without rolling back on offline peers', async () => {
    const localRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-mcp-local-'));
    const remoteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agents-mcp-remote-'));
    const localDb = new Database(':memory:');
    const remoteDb = new Database(':memory:');
    for (const db of [localDb, remoteDb]) {
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
      db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    }

    const localAgentsRepo = createWorkbenchAgentsRepository(() => localDb);
    const localTasksRepo = createWorkbenchTasksRepository(() => localDb);
    const remoteAgentsRepo = createWorkbenchAgentsRepository(() => remoteDb);
    const remoteTasksRepo = createWorkbenchTasksRepository(() => remoteDb);

    const localAgentsService = createAgentsService({
      workbenchRoot: localRoot,
      agentsRepository: localAgentsRepo,
      tasksRepository: localTasksRepo,
      broadcast: () => undefined,
      listAllPtySnapshots: () => [],
    });
    const remoteAgentsService = createAgentsService({
      workbenchRoot: remoteRoot,
      agentsRepository: remoteAgentsRepo,
      tasksRepository: remoteTasksRepo,
      broadcast: () => undefined,
      listAllPtySnapshots: () => [],
    });

    // Seed local agents: active coordinator (总控), archived coordinator (总控), and active ordinary member.
    await localAgentsService.createAgent({
      id: 'friday-high',
      name: '星期五 · high',
      role: '总控',
      sessionId: 'sess-friday-high-abc',
    });
    await localAgentsService.createAgent({
      id: 'friday-old',
      name: '星期五 · 旧版',
      role: '总控',
      sessionId: 'sess-friday-archived',
    });
    await localAgentsService.updateAgent('friday-old', { status: 'archived' });
    await localAgentsService.createAgent({
      id: 'eng-1',
      name: '工程 1 号',
      role: '工程全栈',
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

    // Start mock online remote node receiving `/api/agents/templates/roles` with X-Node-Token auth check.
    const remoteAuthHeaders: string[] = [];
    const remoteApp = express();
    remoteApp.use(express.json());
    remoteApp.use('/api/agents', (req, res, next) => {
      const token = String(req.headers['x-node-token'] ?? '');
      remoteAuthHeaders.push(token);
      if (token !== 'secret-win-token') {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      next();
    }, createAgentsRouter(remoteAgentsService));
    const remoteServer = await startMcpServer(remoteApp);

    // Reserve and immediately close a port to simulate an offline paired node deterministically.
    const offlineServer = await startMcpServer(express());
    const offlineUrl = offlineServer.baseUrl;
    await offlineServer.close();

    const app = express();
    app.use('/mcp/agents', createAgentsMcpRouter({
      agentsService: localAgentsService,
      nodesService: {
        listStoredRemoteNodes: () => {
          const nowIso = new Date().toISOString();
          return [
            {
              id: 'win-node',
              peerId: 'win-node',
              name: 'Windows 工作机',
              url: remoteServer.baseUrl,
              token: 'secret-win-token',
              insecureTls: false,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            {
              id: 'offline-node',
              peerId: 'offline-node',
              name: '离线节点',
              url: offlineUrl,
              token: 'offline-token',
              insecureTls: false,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          ];
        },
      },
    }));
    const localServer = await startMcpServer(app);

    const dispatchToken = getOrCreateLocalDispatchToken();
    const coordinatorActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'friday-high', role: '总控' },
      dispatchToken,
    );
    const archivedCoordinatorActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'friday-old', role: '总控' },
      dispatchToken,
    );
    const memberActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'eng-1', role: '工程全栈' },
      dispatchToken,
    );
    const unknownActorToken = mintMcpActorToken(
      { peerId: localAgentsService.nodeId, agentId: 'ghost-agent', role: '总控' },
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
      // 1. Ordinary member is rejected with FORBIDDEN_COORDINATOR_ONLY on both role templates and create_agent (B39).
      const memberCreateResp = await mcpCall({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_agent_role',
          arguments: {
            callerSessionId: 'sess-eng-1',
            roleName: '安全专家',
            content: '负责安全审计',
          },
        },
      }, memberActorToken);
      assert.equal(memberCreateResp.result.isError, true);
      assert.equal(JSON.parse(memberCreateResp.result.content[0].text).code, 'FORBIDDEN_COORDINATOR_ONLY');
      assert.equal(localAgentsRepo.getRoleTemplateByName('安全专家'), null);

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
            role: '工程全栈',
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
            role: '工程全栈',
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
        const resp = await mcpCall({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'update_agent_role',
            arguments: {
              callerSessionId: badSessionId,
              roleName: '工程全栈',
              content: '尝试越权修改',
            },
          },
        }, badToken);
        assert.equal(resp.result.isError, true);
        assert.equal(JSON.parse(resp.result.content[0].text).code, 'FORBIDDEN_COORDINATOR_ONLY');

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
              role: '工程全栈',
            },
          },
        }, badToken);
        assert.equal(agentResp.result.isError, true);
        assert.equal(JSON.parse(agentResp.result.content[0].text).code, 'FORBIDDEN_COORDINATOR_ONLY');
      }

      // 3. Active coordinator (case-insensitive sessionId) creates new role and syncs to remote nodes.
      const createRoleResp = await mcpCall({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'create_agent_role',
          arguments: {
            callerSessionId: 'SESS-FRIDAY-HIGH-ABC',
            roleName: '硬件驱动专家',
            content: '## 硬件驱动职责\n负责嵌入式外设与传感器驱动调试。\n',
            sortOrder: 50,
            syncToRemoteNodes: true,
          },
        },
      });
      assert.notEqual(createRoleResp.result.isError, true);
      const createdPayload = JSON.parse(createRoleResp.result.content[0].text);
      assert.equal(createdPayload.ok, true);
      assert.equal(createdPayload.template.roleName, '硬件驱动专家');
      assert.equal(createdPayload.template.sortOrder, 50);
      assert.equal(createdPayload.remoteSync.requested, true);
      assert.equal(createdPayload.remoteSync.syncedCount, 1);
      assert.equal(createdPayload.remoteSync.failedCount, 1);
      assert.equal(
        createdPayload.remoteSync.results.find((r: { nodeId: string }) => r.nodeId === 'win-node')?.ok,
        true,
      );
      assert.equal(
        createdPayload.remoteSync.results.find((r: { nodeId: string }) => r.nodeId === 'offline-node')?.ok,
        false,
      );

      // Local and online remote node both persisted the new role template (offline failure did NOT roll back local).
      assert.equal(localAgentsRepo.getRoleTemplateByName('硬件驱动专家')?.sortOrder, 50);
      assert.equal(remoteAgentsRepo.getRoleTemplateByName('硬件驱动专家')?.sortOrder, 50);
      assert.ok(remoteAuthHeaders.includes('secret-win-token'));

      // 4. Active coordinator updates the role template and syncs updated content to remote nodes.
      const updateRoleResp = await mcpCall({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'update_agent_role',
          arguments: {
            callerSessionId: 'sess-friday-high-abc',
            roleName: '硬件驱动专家',
            content: '## 硬件驱动职责（V2）\n补充 CAN / UART 联调规范。\n',
            sortOrder: 45,
            syncToRemoteNodes: true,
          },
        },
      });
      assert.notEqual(updateRoleResp.result.isError, true);
      const updatedPayload = JSON.parse(updateRoleResp.result.content[0].text);
      assert.equal(updatedPayload.ok, true);
      assert.equal(updatedPayload.template.sortOrder, 45);
      assert.match(updatedPayload.template.content, /CAN \/ UART/);
      assert.equal(updatedPayload.remoteSync.syncedCount, 1);
      assert.equal(updatedPayload.remoteSync.failedCount, 1);
      assert.equal(
        updatedPayload.remoteSync.results.find((r: { nodeId: string }) => r.nodeId === 'win-node')?.action,
        'updated',
      );
      assert.match(remoteAgentsRepo.getRoleTemplateByName('硬件驱动专家')?.content ?? '', /CAN \/ UART/);
      assert.equal(remoteAgentsRepo.getRoleTemplateByName('硬件驱动专家')?.sortOrder, 45);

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
      //    - Ordinary local agents whose ID merely starts with `friday-` (e.g. `friday-group-chat-a06f1a` with role `工程全栈`)
      //      MUST be rejected with 403 FORBIDDEN_COORDINATOR_ONLY;
      //    - Removing `总控` role from `friday-high` also revokes coordinator privilege;
      //    - Remote `friday-*` / remote `总控` records remain rejected with 403;
      //    - Active local legacy `_friday` without role (or active local `role === '总控'`) remains authorized.
      localAgentsRepo.createAgent({
        id: 'friday-group-chat-a06f1a',
        nodeId: 'local',
        name: '工程 3 号',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-friday-worker-prefix',
        status: 'active',
      });
      localAgentsRepo.createAgent({
        id: 'friday-remote',
        nodeId: 'win-node',
        name: '远端同名',
        role: '总控',
        provider: 'agy',
        sessionId: 'sess-friday-remote-xyz',
        status: 'active',
      });
      assert.throws(
        () => assertCoordinatorCaller(localAgentsService, 'sess-friday-worker-prefix'),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'FORBIDDEN_COORDINATOR_ONLY',
      );
      const workerPrefixActorToken = mintMcpActorToken(
        { peerId: localAgentsService.nodeId, agentId: 'friday-group-chat-a06f1a', role: '工程全栈' },
        dispatchToken,
      );
      const workerPrefixCallResp = await mcpCall({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'update_agent_role',
          arguments: {
            callerSessionId: 'sess-friday-worker-prefix',
            roleName: '硬件驱动专家',
            content: '## 非法篡改',
          },
        },
      }, workerPrefixActorToken);
      assert.equal(workerPrefixCallResp.result.isError, true);
      assert.equal(JSON.parse(workerPrefixCallResp.result.content[0].text).code, 'FORBIDDEN_COORDINATOR_ONLY');

      localAgentsRepo.updateAgent('friday-high', { role: '工程全栈' });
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
      localAgentsRepo.updateAgent('friday-high', { role: '总控' });
      assert.equal(
        assertCoordinatorCaller(localAgentsService, 'sess-friday-high-abc').id,
        'friday-high',
      );
      const restoredCoordinatorCallResp = await mcpCall({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'update_agent_role',
          arguments: {
            callerSessionId: 'sess-friday-high-abc',
            roleName: '硬件驱动专家',
            content: '## 硬件驱动职责（V3）\n仅活跃本地总控可更新模板。\n',
          },
        },
      });
      assert.notEqual(restoredCoordinatorCallResp.result.isError, true);
      assert.equal(JSON.parse(restoredCoordinatorCallResp.result.content[0].text).ok, true);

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
            role: '工程全栈',
          },
        },
      });
      assert.notEqual(coordCreateAgentResp.result.isError, true);
      assert.equal(JSON.parse(coordCreateAgentResp.result.content[0].text).ok, true);
      assert.equal(localAgentsService.readAgent('agent-coord-created')?.name, '总控招募新人');
    } finally {
      await localServer.close();
      await remoteServer.close();
      localDb.close();
      remoteDb.close();
      fs.rmSync(localRoot, { recursive: true, force: true });
      fs.rmSync(remoteRoot, { recursive: true, force: true });
    }
  });
});

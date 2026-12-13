import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { getOrCreateLocalDispatchToken, mintMcpActorToken } from '@/modules/auth/index.js';
import {
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createTasksMcpRouter } from '@/modules/tasks/tasks.mcp.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';

async function startMcpServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('friday-tasks Streamable HTTP MCP (/mcp/tasks)', () => {
  it('exposes exactly 8 task & agent tools (no delete), enforces callerTaskId guardrail, and supports 5-state tasks, agents, and project memberships', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-tasks-mcp-'));
    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    const repository = createWorkbenchTasksRepository(() => db);
    const agentsRepository = createWorkbenchAgentsRepository(() => db);
    const service = createTasksService({
      workbenchRoot: root,
      repository,
      agentsRepository,
      nodeName: 'Mac-Hub',
      broadcast: () => undefined,
      ensureWorkbenchProject: () => 'proj-wb',
      resolveRepoProjectId: () => null,
      listAllPtySnapshots: () => [],
    });

    agentsRepository.createAgent({
      id: 'agent-be',
      name: '后端工程师',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'sess-be-mcp',
      avatarPokemonId: 258,
      workspaceDir: path.join(root, 'agents', 'agent-be'),
      launchCwd: path.join(root, 'agents', 'agent-be'),
    });

    const app = express();
    app.use('/mcp/tasks', createTasksMcpRouter(service));
    const { baseUrl, close } = await startMcpServer(app);

    const dispatchToken = getOrCreateLocalDispatchToken();
    const coordinatorActorToken = mintMcpActorToken(
      { peerId: 'node-test-tasks', agentId: '_friday', isCoordinator: true },
      dispatchToken,
    );
    const workerActorToken = mintMcpActorToken(
      { peerId: 'node-test-tasks', agentId: 'worker-alpha', isCoordinator: false },
      dispatchToken,
    );
    const mcpCall = async (body: Record<string, unknown>, actorToken = coordinatorActorToken) => {
      const res = await fetch(`${baseUrl}/mcp/tasks`, {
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
      assert.equal(initResp.result.serverInfo.name, 'friday-tasks');

      // 1. tools/list exposes ONLY the 8 sanctioned tools — NO delete tool!
      const listToolsResp = await mcpCall({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      const listedTools = listToolsResp.result.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
      const toolNames = listedTools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'attach_task_artifact',
        'bind_project_member',
        'create_task',
        'get_task',
        'list_agents',
        'list_tasks',
        'unbind_project_member',
        'update_task',
      ]);

      // Legacy checklist noise is removed from create_task & update_task MCP schemas.
      const createTool = listedTools.find((t) => t.name === 'create_task');
      const updateTool = listedTools.find((t) => t.name === 'update_task');
      assert.equal(Boolean(createTool?.inputSchema?.properties?.checklist), false);
      assert.equal(Boolean(updateTool?.inputSchema?.properties?.addChecklistItems), false);
      assert.equal(Boolean(updateTool?.inputSchema?.properties?.toggleChecklistItems), false);

      // 2. Permission guardrail: non-_friday caller cannot create a top-level task without parentId.
      const blockedTopLevelResp = await mcpCall({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: {
            id: 'rogue-top-level',
            title: '普通 Agent 越权顶层任务',
            callerTaskId: 'worker-alpha',
          },
        },
      }, workerActorToken);
      assert.equal(blockedTopLevelResp.result.isError, true);
      assert.ok(String(blockedTopLevelResp.result.content[0].text).includes('PARENT_TASK_REQUIRED'));

      // 3. Coordinator (`callerTaskId: "_friday"`) creates a top-level project without auto-generating tasks/<id>/AGENTS.md.
      const createdParentResp = await mcpCall({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: {
            id: 'mcp-parent',
            title: '数据库化主任务',
            priority: 'high',
            description: '实现 SQLite 任务系统与 MCP',
            repos: ['claudecodeui'],
            callerTaskId: '_friday',
          },
        },
      }, coordinatorActorToken);
      const createdParent = JSON.parse(createdParentResp.result.content[0].text);
      assert.equal(createdParent.ok, true);
      assert.equal(createdParent.task.id, 'mcp-parent');
      assert.equal(fs.existsSync(createdParent.task.taskDir), true);
      assert.equal(fs.existsSync(path.join(createdParent.task.taskDir, 'AGENTS.md')), false);

      // 4. Ordinary worker agent (`callerTaskId: "worker-alpha"`) CAN create a subtask with parentId.
      const createdSubResp = await mcpCall({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: {
            id: 'mcp-sub-1',
            title: '子任务：补回归单测',
            parentId: 'mcp-parent',
            callerTaskId: 'worker-alpha',
          },
        },
      }, workerActorToken);
      const createdSub = JSON.parse(createdSubResp.result.content[0].text);
      assert.equal(createdSub.ok, true);
      assert.equal(createdSub.task.parentId, 'mcp-parent');

      // 5. `update_task` updates description/status cleanly.
      const updatedResp = await mcpCall({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'update_task',
          arguments: {
            taskId: 'mcp-parent',
            status: 'done',
            description: '已通过 1 层子任务完成交付',
          },
        },
      });
      const updated = JSON.parse(updatedResp.result.content[0].text);
      assert.equal(updated.ok, true);
      assert.equal(updated.task.status, 'done');
      assert.equal(updated.task.description, '已通过 1 层子任务完成交付');

      // 6. `attach_task_artifact` registers output files cleanly.
      const artifactResp = await mcpCall({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'attach_task_artifact',
          arguments: {
            taskId: 'mcp-parent',
            path: 'tasks/mcp-parent/sandbox/benchmark.csv',
            label: '性能对比数据',
          },
        },
      });
      const attached = JSON.parse(artifactResp.result.content[0].text);
      assert.equal(attached.ok, true);
      assert.equal(attached.artifact.label, '性能对比数据');
      assert.equal(attached.task.artifacts.length, 1);

      // 7. `get_task` returns full task + direct subtasks.
      const getResp = await mcpCall({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'get_task',
          arguments: { taskId: 'mcp-parent' },
        },
      });
      const got = JSON.parse(getResp.result.content[0].text);
      assert.equal(got.ok, true);
      assert.equal(got.task.artifacts.length, 1);
      assert.equal(got.subtasks.length, 1);
      assert.equal(got.subtasks[0].id, 'mcp-sub-1');

      // 8. `list_tasks` filters by status / query / includeArchived.
      await mcpCall({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'update_task',
          arguments: { taskId: 'mcp-sub-1', status: 'archived' },
        },
      });

      const listActiveResp = await mcpCall({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'list_tasks',
          arguments: {},
        },
      });
      const activeList = JSON.parse(listActiveResp.result.content[0].text);
      assert.equal(activeList.tasks.some((t: { id: string }) => t.id === 'mcp-sub-1'), false);

      const listWithArchivedResp = await mcpCall({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'list_tasks',
          arguments: { includeArchived: true, query: '回归' },
        },
      });
      const archivedQueryList = JSON.parse(listWithArchivedResp.result.content[0].text);
      assert.equal(archivedQueryList.tasks.length, 1);
      assert.equal(archivedQueryList.tasks[0].id, 'mcp-sub-1');

      // 9. FRIDAY 2.0 MCP tools: 5-state status (`todo` / `in_review`) + `assigneeAgentId`, `list_agents`, `bind_project_member`, `unbind_project_member`.
      const subTodoResp = await mcpCall({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: {
            id: 'mcp-sub-v2',
            title: '子任务：5 态状态与指派',
            parentId: 'mcp-parent',
            status: 'todo',
            assigneeAgentId: 'agent-be',
            callerTaskId: 'worker-alpha',
          },
        },
      }, workerActorToken);
      const subTodo = JSON.parse(subTodoResp.result.content[0].text);
      assert.equal(subTodo.ok, true);
      assert.equal(subTodo.task.status, 'todo');
      assert.equal(subTodo.task.assigneeAgentId, 'agent-be');

      const reviewResp = await mcpCall({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'update_task',
          arguments: {
            taskId: 'mcp-sub-v2',
            status: 'in_review',
          },
        },
      });
      const reviewed = JSON.parse(reviewResp.result.content[0].text);
      assert.equal(reviewed.task.status, 'in_review');

      const bindResp = await mcpCall({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'bind_project_member',
          arguments: {
            taskId: 'mcp-parent',
            agentId: 'agent-be',
            memberRole: 'dev',
          },
        },
      });
      const bound = JSON.parse(bindResp.result.content[0].text);
      assert.equal(bound.ok, true);
      assert.equal(bound.member.agentId, 'agent-be');
      assert.equal(bound.member.memberRole, 'dev');
      assert.equal(bound.task.members.length, 1);

      const agentsResp = await mcpCall({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'list_agents',
          arguments: { query: 'agent-be' },
        },
      });
      const agentsList = JSON.parse(agentsResp.result.content[0].text);
      assert.equal(agentsList.ok, true);
      assert.equal(agentsList.total, 1);
      assert.equal(agentsList.agents[0].id, 'agent-be');
      assert.equal(agentsList.agents[0].projects.length, 1);
      assert.equal(agentsList.agents[0].projects[0].projectId, 'mcp-parent');

      const unbindResp = await mcpCall({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'unbind_project_member',
          arguments: {
            taskId: 'mcp-parent',
            agentId: 'agent-be',
          },
        },
      });
      const unbound = JSON.parse(unbindResp.result.content[0].text);
      assert.equal(unbound.ok, true);
      assert.equal(unbound.removed, true);
      assert.equal(unbound.task.members.length, 0);
    } finally {
      await close();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

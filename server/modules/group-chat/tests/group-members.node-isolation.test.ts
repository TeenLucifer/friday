import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import {
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createGroupMembersService } from '@/modules/group-chat/group-members.service.js';

describe('v3.5.2 Track A: group-members local nodeId scoping', () => {
  it('excludes foreign and dirty nodeId rows from listLocalMembers / listMembers(local) and never restamps them with local nodeId', async () => {
    const db = new Database(':memory:');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);

    try {
      const repository = createGroupChatRepository(() => db);
      const agentsRepository = createWorkbenchAgentsRepository(() => db);

      const localNodeId = 'node-mac-local';
      const foreignNodeId = 'node-win-remote';
      const dirtyNodeId = 'node-stale-ghost';

      agentsRepository.createAgent({
        id: 'friday-high',
        nodeId: localNodeId,
        name: '阿尔宙斯',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'sess-local-coord',
      });
      agentsRepository.createAgent({
        id: 'eng-local',
        nodeId: localNodeId,
        name: '本机工程 1 号',
        isCoordinator: false,
        provider: 'agy',
        sessionId: 'sess-local-eng',
      });
      agentsRepository.createAgent({
        id: 'eng-local-archived',
        nodeId: localNodeId,
        name: '本机退役员工',
        isCoordinator: false,
        provider: 'agy',
        sessionId: 'sess-local-archived',
      });
      agentsRepository.updateAgent('eng-local-archived', { status: 'archived' });

      // Foreign-node and stale/dirty nodeId records sitting in workbench_agents
      agentsRepository.createAgent({
        id: 'eng-win-foreign',
        nodeId: foreignNodeId,
        name: 'Win 远端员工',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-win-foreign',
      });
      agentsRepository.createAgent({
        id: 'eng-dirty-ghost',
        nodeId: dirtyNodeId,
        name: '脏节点幽灵员工',
        isCoordinator: false,
        provider: 'claude',
        sessionId: 'sess-dirty-ghost',
      });

      const membersService = createGroupMembersService({
        repository,
        agentsRepository,
        getNodeId: () => localNodeId,
        getNodeName: () => 'Mac-Local',
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
      });

      const localSnapshot = await membersService.listLocalMembers();
      const localAgentIds = localSnapshot.members.map((m) => m.agentId).sort();
      assert.deepEqual(localAgentIds, ['eng-local', 'friday-high']);
      assert.ok(localSnapshot.members.every((m) => m.nodeId === localNodeId));

      const result = await membersService.listMembers({ scope: 'local' });
      const returnedAgentIds = result.members.map((m) => m.agentId).sort();
      assert.deepEqual(returnedAgentIds, ['eng-local', 'friday-high']);
      assert.ok(
        !result.members.some((m) => m.agentId === 'eng-win-foreign' || m.agentId === 'eng-dirty-ghost'),
        'Foreign or dirty nodeId rows must never leak into local group members',
      );
      assert.ok(
        !result.members.some((m) => m.agentId === 'eng-local-archived'),
        'Archived local agents must remain excluded',
      );
    } finally {
      db.close();
    }
  });
});

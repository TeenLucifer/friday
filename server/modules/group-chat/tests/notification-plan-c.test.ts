import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import {
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createGroupChatService } from '@/modules/group-chat/group-chat.service.js';
import { buildNotificationCopy } from '@/modules/group-chat/mention-parser.js';
import type { GroupMessageRecord, GroupNotificationEvent } from '@/shared/types.js';

function makeMessage(overrides: Partial<GroupMessageRecord> = {}): GroupMessageRecord {
  return {
    msgUid: 'msg-1',
    sortKey: '0000000000001_0000_node-local:000000000001',
    channelId: 'group',
    senderType: 'member',
    senderName: '代欧奇希斯',
    nodeId: 'node-local',
    nodeName: 'MacBook',
    taskId: 'agent-e3b3ca',
    taskTitle: 'Agent 任务管理系统',
    agentId: 'agent-e3b3ca',
    sessionId: 'sess-1',
    provider: 'agy',
    kind: 'chat',
    background: '绝密背景不应出现在通知里',
    conclusion: '绝密结论不应出现在通知里',
    content: '绝密正文 SECRET_BODY_MUST_NOT_LEAK_12345',
    artifacts: [],
    attachments: [],
    mentions: ['user:global'],
    needsUserAttention: false,
    createdAt: '2026-12-15T10:00:00.000Z',
    ...overrides,
  };
}

describe('v3.5.13 Plan C: zero-body notification copy and authoritative avatar payload', () => {
  it('formats DM, project group, main group, and system anomaly copy with zero message-body leakage', () => {
    const secret = 'SECRET_BODY_MUST_NOT_LEAK_12345';

    // 1. DM (regular vs needsUserAttention)
    const dmNormal = buildNotificationCopy(
      makeMessage({
        channelId: 'dm:agent:node-local:friday-high__user:global',
        senderType: 'owner',
        senderName: '阿尔宙斯',
        needsUserAttention: false,
      }),
    );
    assert.deepEqual(dmNormal, { title: '阿尔宙斯', body: '发来一条私聊' });
    assert.ok(!dmNormal.title.includes(secret) && !dmNormal.body.includes(secret));

    const dmConfirm = buildNotificationCopy(
      makeMessage({
        channelId: 'dm:agent:node-local:friday-high__user:global',
        senderType: 'owner',
        senderName: '阿尔宙斯',
        needsUserAttention: true,
      }),
    );
    assert.deepEqual(dmConfirm, { title: '阿尔宙斯', body: '发来私聊 · 等待你确认' });

    // 2. Project group (strips trailing " · 项目群"; @mention vs needsUserAttention only)
    const projMention = buildNotificationCopy(
      makeMessage({
        channelId: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
        senderName: '水箭龟',
        mentions: ['user:global'],
        needsUserAttention: false,
      }),
      { channelTitle: 'Agent 任务管理系统 · 项目群' },
    );
    assert.deepEqual(projMention, { title: 'Agent 任务管理系统', body: '水箭龟 @了你' });

    const projAttentionOnly = buildNotificationCopy(
      makeMessage({
        channelId: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
        senderName: '水箭龟',
        mentions: [],
        needsUserAttention: true,
      }),
      { channelTitle: 'Agent 任务管理系统 · 项目群' },
    );
    assert.deepEqual(projAttentionOnly, { title: 'Agent 任务管理系统', body: '水箭龟 需要你确认' });

    // 3. Main group (@mention vs needsUserAttention only)
    const mainMention = buildNotificationCopy(
      makeMessage({
        channelId: 'group',
        senderType: 'owner',
        senderName: '阿尔宙斯',
        mentions: ['user:global'],
        needsUserAttention: false,
      }),
      { channelTitle: '工作总群' },
    );
    assert.deepEqual(mainMention, { title: '总工作群', body: '阿尔宙斯 @了你' });

    const mainAttentionOnly = buildNotificationCopy(
      makeMessage({
        channelId: 'group',
        senderType: 'member',
        senderName: '工程 1 号',
        mentions: [],
        needsUserAttention: true,
      }),
    );
    assert.deepEqual(mainAttentionOnly, { title: '总工作群', body: '工程 1 号 需要你确认' });

    // 4. System anomaly (project group + main group prefers taskTitle/taskId over generic "工作群")
    const sysErr = buildNotificationCopy(
      makeMessage({
        channelId: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
        senderType: 'system',
        senderName: '系统',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        mentions: [],
        needsUserAttention: true,
      }),
      { channelTitle: 'Agent 任务管理系统 · 项目群' },
    );
    assert.deepEqual(sysErr, { title: 'Agent 任务管理系统', body: '发生异常，需要你处理' });
    assert.ok(!sysErr.body.includes(secret));

    const sysErrMainGroup = buildNotificationCopy(
      makeMessage({
        channelId: 'group',
        senderType: 'system',
        senderName: '系统',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        mentions: [],
        needsUserAttention: true,
      }),
      { channelTitle: '工作群' },
    );
    assert.deepEqual(sysErrMainGroup, { title: 'Agent 任务管理系统', body: '发生异常，需要你处理' });

    const sysErrMainGroupTaskIdOnly = buildNotificationCopy(
      makeMessage({
        channelId: 'group',
        senderType: 'system',
        senderName: '系统',
        taskId: 'task-management-ae6060',
        taskTitle: null,
        mentions: [],
        needsUserAttention: true,
      }),
      { channelTitle: '工作群' },
    );
    assert.deepEqual(sysErrMainGroupTaskIdOnly, { title: 'task-management-ae6060', body: '发生异常，需要你处理' });
  });

  it('populates senderAvatarPokemonId (including owner #493 fallback) and channelTitle on dispatched desktop notifications', async (t) => {
    const db = new Database(':memory:');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
    db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
    t.after(() => db.close());

    const repository = createGroupChatRepository(() => db);
    const agentsRepository = createWorkbenchAgentsRepository(() => db);
    const nodeId = 'node-local-notif-c';

    agentsRepository.createAgent({
      id: 'friday-high',
      nodeId,
      name: '阿尔宙斯',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'sess-owner',
      avatarPokemonId: 493,
    });
    agentsRepository.createAgent({
      id: 'eng-1',
      nodeId,
      name: '工程 1 号',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'sess-eng1',
      avatarPokemonId: 9,
    });

    const service = createGroupChatService({
      repository,
      agentsRepository,
      getNodeId: () => nodeId,
      getNodeName: () => 'Mac-Test',
    });

    const received: GroupNotificationEvent[] = [];
    const unsubscribe = service.subscribeDesktopNotifications((event) => {
      received.push(event);
    });
    t.after(() => unsubscribe());

    // 1. Project group @user:global from member -> strips " · 项目群", attaches #9 avatar & channelTitle.
    const ensured = await service.ensureProjectGroupChannel({
      projectId: 'proj-notif-c',
      projectNodeId: nodeId,
      projectTitle: '通知重构项目',
      members: [{ agentId: 'eng-1', agentNodeId: nodeId, name: '工程 1 号', avatarPokemonId: 9 }],
    });
    const projectChannelId = ensured.channel.id;

    await service.sendMessage({
      channelId: projectChannelId,
      senderType: 'member',
      senderName: '工程 1 号',
      nodeId,
      taskId: 'eng-1',
      agentId: 'eng-1',
      sessionId: 'sess-eng1',
      content: '绝对不能泄露的正文内容 ABC999',
      mentions: ['user:global'],
    });

    assert.equal(received.length, 1);
    assert.equal(received[0]?.title, '通知重构项目');
    assert.equal(received[0]?.body, '工程 1 号 @了你');
    assert.equal(received[0]?.senderAvatarPokemonId, 9);
    assert.equal(received[0]?.channelTitle, '通知重构项目 · 项目群');
    assert.ok(!received[0]?.body.includes('ABC999'));

    // 2. Owner DM without explicit avatarPokemonId on input -> resolves authoritative #493 Arceus.
    const dm = await service.ensureDmChannel({
      toNodeId: nodeId,
      toAgentId: 'friday-high',
      toTaskId: '_friday',
    });
    await service.sendMessage({
      channelId: dm.channel.id,
      senderType: 'owner',
      senderName: '阿尔宙斯',
      nodeId,
      taskId: '_friday',
      sessionId: 'sess-owner',
      content: '敏感私聊正文 XYZ777',
      mentions: ['user:global'],
      needsUserAttention: true,
    });

    assert.equal(received.length, 2);
    assert.equal(received[1]?.title, '阿尔宙斯');
    assert.equal(received[1]?.body, '发来私聊 · 等待你确认');
    assert.equal(received[1]?.senderAvatarPokemonId, 493);
    assert.ok(!received[1]?.body.includes('XYZ777'));

    // 3. System anomaly notification -> senderAvatarPokemonId is null and body is fixed.
    await service.sendMessage({
      channelId: projectChannelId,
      senderType: 'system',
      senderName: '系统',
      nodeId,
      taskId: 'proj-notif-c',
      content: 'stack trace Error: boom',
      needsUserAttention: true,
    });

    assert.equal(received.length, 3);
    assert.equal(received[2]?.title, '通知重构项目');
    assert.equal(received[2]?.body, '发生异常，需要你处理');
    assert.equal(received[2]?.senderAvatarPokemonId, null);
    assert.ok(!received[2]?.body.includes('stack trace'));
  });
});

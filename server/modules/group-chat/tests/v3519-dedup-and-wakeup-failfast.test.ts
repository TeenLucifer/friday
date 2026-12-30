import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  getOrCreateLocalDispatchToken,
  mintMcpActorToken,
} from '@/modules/auth/index.js';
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
import { formatSanitizedWakeupFailureBody } from '@/modules/group-chat/delivery-confirmation.js';
import { createGroupChatCoordinator } from '@/modules/group-chat/group-chat.coordinator.js';
import { createGroupChatMcpRouter } from '@/modules/group-chat/group-chat.mcp.js';
import {
  createGroupChatService,
  MAIN_GROUP_CHANNEL_ID,
} from '@/modules/group-chat/group-chat.service.js';
import type {
  DispatchManagedPtyInput,
  DispatchManagedPtyResult,
  ManagedPtyLifecycleEvent,
  ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import type { GroupMessageRecord, GroupNotificationEvent } from '@/shared/types.js';

function createInMemoryGroupEnv(peerId = 'node-self') {
  const db = new Database(':memory:');
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
  return {
    db,
    peerId,
    groupRepo: createGroupChatRepository(() => db),
    agentsRepo: createWorkbenchAgentsRepository(() => db),
  };
}

function createMockWsClient() {
  const sentFrames: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const ws = {
    readyState: 1,
    send(data: string) {
      sentFrames.push(JSON.parse(data) as Record<string, unknown>);
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return ws;
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
  };
  return { ws, sentFrames };
}

async function startServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('v3.5.19: send_group_message short-window dedup, clientMsgId, and wakeup fail-fast toast', () => {
  it('deduplicates repeated identical sends within 12s window (regardless of mention order / attachment alias) and supports optional clientMsgId', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v3519-dedup-'));
    const env = createInMemoryGroupEnv('node-mac');
    try {
      const sampleFile = path.join(tmpDir, 'report.txt');
      await fs.writeFile(sampleFile, 'audit summary', 'utf8');

      let nowMs = 1_797_500_000_000;
      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        workbenchRoot: tmpDir,
        homeDir: tmpDir,
        assetsDir: path.join(tmpDir, 'assets'),
        getNodeId: () => env.peerId,
        getNodeName: () => 'MacBook',
        isPeerOnline: () => true,
        now: () => nowMs,
      });

      const { channel: projectChannel } = service.ensureProjectGroupChannel({
        projectId: 'proj-v3519',
        projectNodeId: env.peerId,
        projectTitle: 'v3.5.19 验证项目',
        members: [
          { agentNodeId: env.peerId, agentId: 'pm-1', name: '代欧奇希斯' },
          { agentNodeId: env.peerId, agentId: 'eng-1', name: '工程 1 号' },
          { agentNodeId: env.peerId, agentId: 'eng-2', name: '工程 2 号' },
        ],
        announceOnCreate: false,
      });

      const { ws, sentFrames } = createMockWsClient();
      service.handleWebSocketConnection(ws);
      ws.emit('message', JSON.stringify({ type: 'group_chat.visibility', visibility: 'visible' }));

      const createdEvents: GroupMessageRecord[] = [];
      const unsub = service.onMessageCreated((msg) => createdEvents.push(msg));

      try {
        // 1. Reproduce 4x retry burst within 6s (~2s apart), including reversed mentions order & artifacts/attachments alias.
        const pmActorKey = `agent:${env.peerId}:pm-1`;
        const first = await service.sendMessage({
          channelId: projectChannel.id,
          callerActorKey: pmActorKey,
          senderType: 'member',
          nodeId: env.peerId,
          agentId: 'pm-1',
          taskId: 'pm-1',
          senderName: '代欧奇希斯',
          content: '全员收口共识，立即开工 v3.5.19！',
          mentions: [`agent:${env.peerId}:eng-2`, `agent:${env.peerId}:eng-1`],
          artifacts: [sampleFile],
        });
        assert.equal(first.deduplicated, false);

        for (let attempt = 2; attempt <= 4; attempt += 1) {
          nowMs += 2_100;
          const retry = await service.sendMessage({
            channelId: projectChannel.id,
            callerActorKey: pmActorKey,
            senderType: 'member',
            nodeId: env.peerId,
            agentId: 'pm-1',
            taskId: 'pm-1',
            senderName: '代欧奇希斯',
            content: '全员收口共识，立即开工 v3.5.19！',
            mentions: [`agent:${env.peerId}:eng-1`, `agent:${env.peerId}:eng-2`],
            attachments: [{ path: sampleFile }],
          });
          assert.equal(retry.deduplicated, true, `attempt ${attempt} must be deduplicated`);
          assert.equal(retry.message.msgUid, first.message.msgUid);
          assert.equal(retry.message.sortKey, first.message.sortKey);
          assert.equal(retry.notification, null);
        }

        assert.equal(createdEvents.length, 1, 'deduplicated retries must NEVER re-trigger wakeup listeners');
        const messageFrames = sentFrames.filter((f) => f.type === 'group_chat.message');
        assert.equal(messageFrames.length, 1, 'deduplicated retries must NEVER re-broadcast WS message frames');
        assert.equal(env.groupRepo.listMessages({ channelId: projectChannel.id }).messages.length, 1);

        // 2. Different sender posting identical content in same channel within 12s MUST NOT be deduped.
        const eng1Send = await service.sendMessage({
          channelId: projectChannel.id,
          callerActorKey: `agent:${env.peerId}:eng-1`,
          senderType: 'member',
          nodeId: env.peerId,
          agentId: 'eng-1',
          taskId: 'eng-1',
          senderName: '工程 1 号',
          content: '全员收口共识，立即开工 v3.5.19！',
          mentions: [`agent:${env.peerId}:eng-1`, `agent:${env.peerId}:eng-2`],
          artifacts: [sampleFile],
        });
        assert.equal(eng1Send.deduplicated, false);
        assert.notEqual(eng1Send.message.msgUid, first.message.msgUid);

        // 3. Same sender in a DIFFERENT channel within 12s MUST NOT be deduped.
        const mainGroupSend = await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          callerActorKey: pmActorKey,
          senderType: 'member',
          nodeId: env.peerId,
          agentId: 'pm-1',
          taskId: 'pm-1',
          senderName: '代欧奇希斯',
          content: '全员收口共识，立即开工 v3.5.19！',
          mentions: [`agent:${env.peerId}:eng-1`, `agent:${env.peerId}:eng-2`],
          artifacts: [sampleFile],
        });
        assert.equal(mainGroupSend.deduplicated, false);

        // 4. Same sender in same channel with DIFFERENT mentions within 12s MUST NOT be deduped.
        const diffMentionSend = await service.sendMessage({
          channelId: projectChannel.id,
          callerActorKey: pmActorKey,
          senderType: 'member',
          nodeId: env.peerId,
          agentId: 'pm-1',
          taskId: 'pm-1',
          senderName: '代欧奇希斯',
          content: '全员收口共识，立即开工 v3.5.19！',
          mentions: [`agent:${env.peerId}:eng-1`],
          artifacts: [sampleFile],
        });
        assert.equal(diffMentionSend.deduplicated, false);

        // 5. After > 12s window expires, same sender CAN resend identical content.
        nowMs += 13_000;
        const afterWindow = await service.sendMessage({
          channelId: projectChannel.id,
          callerActorKey: pmActorKey,
          senderType: 'member',
          nodeId: env.peerId,
          agentId: 'pm-1',
          taskId: 'pm-1',
          senderName: '代欧奇希斯',
          content: '全员收口共识，立即开工 v3.5.19！',
          mentions: [`agent:${env.peerId}:eng-1`, `agent:${env.peerId}:eng-2`],
          artifacts: [sampleFile],
        });
        assert.equal(afterWindow.deduplicated, false);
        assert.notEqual(afterWindow.message.msgUid, first.message.msgUid);

        // 6. If the cached message is deleted within 12s, re-sending is allowed immediately.
        service.deleteMessage({
          msgUid: afterWindow.message.msgUid,
          callerActorKey: pmActorKey,
        });
        const resendAfterDelete = await service.sendMessage({
          channelId: projectChannel.id,
          callerActorKey: pmActorKey,
          senderType: 'member',
          nodeId: env.peerId,
          agentId: 'pm-1',
          taskId: 'pm-1',
          senderName: '代欧奇希斯',
          content: '全员收口共识，立即开工 v3.5.19！',
          mentions: [`agent:${env.peerId}:eng-1`, `agent:${env.peerId}:eng-2`],
          artifacts: [sampleFile],
        });
        assert.equal(resendAfterDelete.deduplicated, false);

        // 7. Optional `clientMsgId` via real MCP `send_group_message`:
        //    - Deduplicates even beyond 12s window
        //    - Scoped per (channelId, senderActorKey) so another actor passing the same naive key never collides
        const app = express();
        app.use(express.json());
        app.use('/mcp/group', createGroupChatMcpRouter(service));
        const srv = await startServer(app);
        try {
          const secret = getOrCreateLocalDispatchToken();
          const pmToken = mintMcpActorToken({ peerId: env.peerId, agentId: 'pm-1', isCoordinator: false }, secret);
          const eng1Token = mintMcpActorToken({ peerId: env.peerId, agentId: 'eng-1', isCoordinator: false }, secret);

          const callSendTool = async (token: string, toolArgs: Record<string, unknown>) => {
            const res = await fetch(`${srv.baseUrl}/mcp/group`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'x-friday-actor-token': token,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name: 'send_group_message',
                  arguments: toolArgs,
                },
              }),
            });
            assert.equal(res.status, 200);
            const payload = (await res.json()) as {
              result: { isError?: boolean; content: Array<{ text: string }> };
            };
            assert.ok(!payload.result.isError, payload.result.content[0]?.text);
            return JSON.parse(payload.result.content[0].text) as {
              ok: boolean;
              deduplicated: boolean;
              message: GroupMessageRecord;
            };
          };

          const mcpFirst = await callSendTool(pmToken, {
            channelId: projectChannel.id,
            content: '带 clientMsgId 的汇报',
            clientMsgId: 'shared-naive-id-1',
          });
          assert.equal(mcpFirst.ok, true);
          assert.equal(mcpFirst.deduplicated, false);

          // Even 60s later, same sender + same clientMsgId returns deduplicated=true!
          nowMs += 60_000;
          const mcpRetryLater = await callSendTool(pmToken, {
            channelId: projectChannel.id,
            content: '带 clientMsgId 的汇报',
            clientMsgId: 'shared-naive-id-1',
          });
          assert.equal(mcpRetryLater.deduplicated, true);
          assert.equal(mcpRetryLater.message.msgUid, mcpFirst.message.msgUid);

          // Different sender using the SAME naive clientMsgId MUST NOT collide or leak pm-1's message.
          const mcpOtherSender = await callSendTool(eng1Token, {
            channelId: projectChannel.id,
            content: '工程 1 号用同名 clientMsgId',
            clientMsgId: 'shared-naive-id-1',
          });
          assert.equal(mcpOtherSender.deduplicated, false);
          assert.notEqual(mcpOtherSender.message.msgUid, mcpFirst.message.msgUid);
          assert.equal(mcpOtherSender.message.agentId, 'eng-1');

          // Short-window MCP retry without clientMsgId deduplicates too.
          const mcpNoId1 = await callSendTool(eng1Token, {
            channelId: projectChannel.id,
            content: '无 clientMsgId 的网络重发测试',
          });
          const mcpNoId2 = await callSendTool(eng1Token, {
            channelId: projectChannel.id,
            content: '无 clientMsgId 的网络重发测试',
          });
          assert.equal(mcpNoId1.deduplicated, false);
          assert.equal(mcpNoId2.deduplicated, true);
          assert.equal(mcpNoId2.message.msgUid, mcpNoId1.message.msgUid);
        } finally {
          await srv.close();
        }
      } finally {
        unsub();
      }
    } finally {
      env.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('sanitizes wakeup failure toast copy without leaking tokens, credentials, paths, or raw stderr', () => {
    const authBody = formatSanitizedWakeupFailureBody('turn_error', {
      recentOutput:
        'Error: 401 Unauthorized Authorization: Bearer sk-proj-TOPSECRET999 at /Users/dev/.codex/auth.json',
    });
    assert.ok(authBody.includes('鉴权失败或凭证已失效'));
    assert.ok(!authBody.includes('sk-proj'));
    assert.ok(!authBody.includes('Bearer'));
    assert.ok(!authBody.includes('/Users/dev'));
    assert.ok(!authBody.includes('auth.json'));

    const upstreamBody = formatSanitizedWakeupFailureBody('turn_error', {
      recentOutput: 'POST https://secret-user:pass@proxy.internal/v1/responses -> 502 Bad Gateway',
    });
    assert.ok(upstreamBody.includes('上游模型服务暂时不可用'));
    assert.ok(!upstreamBody.includes('secret-user'));
    assert.ok(!upstreamBody.includes('proxy.internal'));

    const unknownExitBody = formatSanitizedWakeupFailureBody('pty_exited', {
      exitCode: 137,
      recentOutput: 'SENSITIVE_USER_PROMPT_SHOULD_NEVER_APPEAR_IN_TOAST',
    });
    assert.ok(unknownExitBody.includes('退出码 137'));
    assert.ok(!unknownExitBody.includes('SENSITIVE_USER_PROMPT'));

    const timeoutBody = formatSanitizedWakeupFailureBody('startup_timeout');
    assert.ok(timeoutBody.includes('启动超时'));
  });

  it('emits a single sanitized member_error toast on immediate exit fail-fast and turnOutcome=error, and stays silent on hibernating/eviction', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v3519-wakeup-toast-'));
    const env = createInMemoryGroupEnv('node-mac');
    try {
      const agentDir = path.join(tmpDir, 'agents', 'codex-eng');
      await fs.mkdir(agentDir, { recursive: true });
      env.agentsRepo.createAgent({
        id: 'codex-eng',
        nodeId: env.peerId,
        name: '裂空座',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-codex-1',
        workspaceDir: agentDir,
        launchCwd: agentDir,
        avatarPokemonId: 384,
        status: 'active',
      });

      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        workbenchRoot: tmpDir,
        homeDir: tmpDir,
        assetsDir: path.join(tmpDir, 'assets'),
        getNodeId: () => env.peerId,
        getNodeName: () => 'MacBook',
        isPeerOnline: () => true,
      });

      const { channel: projectChannel } = service.ensureProjectGroupChannel({
        projectId: 'proj-failfast',
        projectNodeId: env.peerId,
        projectTitle: 'FailFast 测试项目',
        members: [{ agentNodeId: env.peerId, agentId: 'codex-eng', name: '裂空座', sessionId: 'sess-codex-1' }],
        announceOnCreate: false,
      });

      const { ws, sentFrames } = createMockWsClient();
      service.handleWebSocketConnection(ws);
      ws.emit('message', JSON.stringify({ type: 'group_chat.visibility', visibility: 'visible' }));

      const lifecycleListeners = new Set<(event: ManagedPtyLifecycleEvent) => void>();
      let dispatchMode: 'immediate_exited' | 'turn_error' | 'early_exit_double' | 'hibernating' = 'immediate_exited';
      let currentSnapshot: ManagedPtyStatusSnapshot = {
        taskId: 'codex-eng',
        agentId: 'codex-eng',
        provider: 'codex',
        sessionId: 'sess-codex-1',
        ptyKey: 'codex::sess-codex-1',
        cwd: agentDir,
        alive: true,
        attachedClients: 0,
        busy: false,
        state: 'idle',
        turnCompleted: true,
        recentOutput: '',
        lastOutputAt: null,
        lastDispatchedAt: null,
        userTypingActive: false,
        externalLockDetected: false,
        agySummary: null,
      };
      let nudgeCount = 0;

      const coordinator = createGroupChatCoordinator({
        groupChatService: service,
        tasksService: {
          readTask: async () => null,
        },
        agentsRepository: env.agentsRepo,
        workbenchRoot: tmpDir,
        wakeupDebounceMs: 0,
        pollIntervalMs: 0,
        deliveryConfirmDelayMs: 50,
        deliveryRetryDelayMs: 50,
        deliveryInjectionPollMs: 10,
        listAllPtySnapshots: () => [currentSnapshot],
        listTaskPtySnapshots: () => [currentSnapshot],
        nudgePtyEnter: () => {
          nudgeCount += 1;
          return { nudged: true };
        },
        subscribePtyLifecycle: (listener) => {
          lifecycleListeners.add(listener);
          return () => lifecycleListeners.delete(listener);
        },
        dispatchPty: (input: DispatchManagedPtyInput): DispatchManagedPtyResult => {
          const ptyKey = 'codex::sess-codex-1';
          if (dispatchMode === 'immediate_exited') {
            input.onInjectionAborted?.('exited');
            return {
              status: 'created',
              ptyKey,
              sessionId: 'sess-codex-1',
              provider: 'codex',
              cwd: agentDir,
              dispatchedAt: Date.now(),
              pendingInjection: false,
            };
          }
          if (dispatchMode === 'hibernating') {
            input.onInjectionAborted?.('hibernating');
            return {
              status: 'created',
              ptyKey,
              sessionId: 'sess-codex-1',
              provider: 'codex',
              cwd: agentDir,
              dispatchedAt: Date.now(),
              pendingInjection: false,
            };
          }
          if (dispatchMode === 'early_exit_double') {
            setTimeout(() => {
              input.onInjectionAborted?.('exited');
              for (const l of lifecycleListeners) {
                l({
                  type: 'exit',
                  ptyKey,
                  taskId: 'codex-eng',
                  provider: 'codex',
                  sessionId: 'sess-codex-1',
                  cwd: agentDir,
                  recentOutput: 'HTTP 429 rate_limit_exceeded token=sk-secret-abc',
                  lastDispatchedAt: Date.now(),
                  exitCode: 0,
                  signal: null,
                });
              }
            }, 5);
            return {
              status: 'created',
              ptyKey,
              sessionId: 'sess-codex-1',
              provider: 'codex',
              cwd: agentDir,
              dispatchedAt: Date.now(),
              pendingInjection: true,
            };
          }
          // turn_error mode
          return {
            status: 'reused',
            ptyKey,
            sessionId: 'sess-codex-1',
            provider: 'codex',
            cwd: agentDir,
            dispatchedAt: Date.now(),
            pendingInjection: false,
          };
        },
      });
      coordinator.start();

      const getMemberErrorToasts = () =>
        sentFrames
          .filter((frame) => frame.type === 'group_chat.notification')
          .map((frame) => frame.notification as GroupNotificationEvent)
          .filter((notif) => notif.reason === 'member_error');

      try {
        // Case 1: Immediate fail-fast (`onInjectionAborted('exited')`) emits 1 sanitized `member_error` toast and 0 DB spam messages.
        dispatchMode = 'immediate_exited';
        await service.sendMessage({
          channelId: projectChannel.id,
          senderType: 'user',
          content: '立刻检查构建 #1',
          mentions: [`agent:${env.peerId}:codex-eng`],
          msgUid: 'msg-ff-1',
        });
        await new Promise((r) => setTimeout(r, 25));

        const toasts1 = getMemberErrorToasts();
        assert.equal(toasts1.length, 1);
        assert.equal(toasts1[0].channelId, projectChannel.id);
        assert.equal(toasts1[0].title, '裂空座 唤醒失败');
        assert.ok(toasts1[0].body.includes('后台终端提前退出'));
        assert.equal(
          env.groupRepo.listMessages({ channelId: projectChannel.id }).messages.length,
          1,
          'ephemeral member_error toast must not pollute chat history',
        );

        // Case 2: `turn_idle` with `turnOutcome: 'error'` emits 1 sanitized `member_error` toast and aborts without nudging.
        dispatchMode = 'turn_error';
        const beforeTurnErrorCount = getMemberErrorToasts().length;
        const warnLines: string[] = [];
        const origWarn = console.warn;
        console.warn = (...args: unknown[]) => {
          warnLines.push(args.map((arg) => String(arg)).join(' '));
        };
        try {
          await service.sendMessage({
            channelId: projectChannel.id,
            senderType: 'user',
            content: '继续检查构建 #2',
            mentions: [`agent:${env.peerId}:codex-eng`],
            msgUid: 'msg-ff-2',
          });
          await new Promise((r) => setTimeout(r, 15));
          for (const l of lifecycleListeners) {
            l({
              type: 'turn_idle',
              ptyKey: 'codex::sess-codex-1',
              taskId: 'codex-eng',
              provider: 'codex',
              sessionId: 'sess-codex-1',
              cwd: agentDir,
              recentOutput:
                'Authorization: Bearer sk-live-secret-123\ntoken=fmat1.actor.SecretToken999 /Users/dev/.codex 503 Service Unavailable',
              lastDispatchedAt: Date.now(),
              turnOutcome: 'error',
            });
          }
          await new Promise((r) => setTimeout(r, 80));
        } finally {
          console.warn = origWarn;
        }

        const turnErrorWarn = warnLines.find((line) =>
          line.includes('[WARN] GroupChat delivery ended with provider turn error (not confirmed)'),
        );
        assert.ok(turnErrorWarn, 'must log provider turn error warning with exact prefix');
        assert.ok(turnErrorWarn.includes('detail='), 'must include compact detail summary');
        assert.ok(turnErrorWarn.includes('503 Service Unavailable'));
        assert.equal(turnErrorWarn.includes('\n'), false, 'detail log must remain single-line');
        assert.equal(turnErrorWarn.includes('sk-live-secret-123'), false, 'must redact Bearer/sk secrets');
        assert.equal(turnErrorWarn.includes('SecretToken999'), false, 'must redact fmat1 actor tokens');
        assert.ok(turnErrorWarn.includes('Bearer [REDACTED]'));
        assert.ok(turnErrorWarn.includes('fmat1.[REDACTED]'));

        const toasts2 = getMemberErrorToasts();
        assert.equal(toasts2.length, beforeTurnErrorCount + 1);
        const turnErrorToast = toasts2[toasts2.length - 1];
        assert.equal(turnErrorToast.channelId, projectChannel.id);
        assert.ok(turnErrorToast.body.includes('模型回合异常中止'));
        assert.ok(turnErrorToast.body.includes('上游模型服务暂时不可用'));
        assert.ok(!turnErrorToast.body.includes('sk-live-secret-123'));
        assert.ok(!turnErrorToast.body.includes('/Users/dev'));
        assert.equal(nudgeCount, 0);

        // Case 3: Both `onInjectionAborted('exited')` and `exit` lifecycle fire -> strictly deduplicated to 1 toast!
        dispatchMode = 'early_exit_double';
        const beforeDoubleCount = getMemberErrorToasts().length;
        await service.sendMessage({
          channelId: projectChannel.id,
          senderType: 'user',
          content: '检查构建 #3',
          mentions: [`agent:${env.peerId}:codex-eng`],
          msgUid: 'msg-ff-3',
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(getMemberErrorToasts().length, beforeDoubleCount + 1);

        // Case 4: Intentional `hibernating` stop (e.g. runtime_config_updated / archive) emits ZERO error toasts.
        dispatchMode = 'hibernating';
        const beforeHibernateCount = getMemberErrorToasts().length;
        await service.sendMessage({
          channelId: projectChannel.id,
          senderType: 'user',
          content: '检查构建 #4',
          mentions: [`agent:${env.peerId}:codex-eng`],
          msgUid: 'msg-ff-4',
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(getMemberErrorToasts().length, beforeHibernateCount);
      } finally {
        coordinator.stop();
      }
    } finally {
      env.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

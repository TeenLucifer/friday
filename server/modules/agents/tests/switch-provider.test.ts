import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { createAgentsRouter } from '@/modules/agents/agents.routes.js';
import { createAgentsService } from '@/modules/agents/agents.service.js';
import {
  createAdapterHandoffDigestExtractor,
  extractHandoffDigest,
  HANDOFF_END_MARKER,
  HANDOFF_START_MARKER,
  hasRawConversationRecords,
  parseProviderTranscriptTurns,
} from '@/modules/agents/services/handoff-extractor.service.js';
import { isManagedRulesMirrorContent } from '@/modules/agents/services/rules-sync.service.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  ensurePerAgentOpenCodeConfigFile,
  getProviderAdapter,
  registerHandoffDigestExtractor,
} from '@/modules/providers/index.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type { DispatchManagedPtyInput } from '@/modules/websocket/index.js';

function createTestEnvDb() {
  const db = new Database(':memory:');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const tasksRepository = createWorkbenchTasksRepository(() => db);
  const syncRepository = createSyncRepository(() => db);
  const syncService = createSyncService({
    repository: syncRepository,
    getSelfPeerId: () => 'node-local-test',
    getSelfDisplayName: () => 'Mac-Test',
    getSelfPlatform: () => 'darwin',
  });
  return { db, agentsRepository, tasksRepository, syncService };
}

async function startServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

describe('v3.3.0 Track B: switch-provider state machine, CR-4/CR-8 guards, CR-10 sync isolation & silent wake', () => {
  it('executes strict 8-step switch order, settles EXP monotonically, isolates sync_ops (CR-10), and sanitizes session history paths', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-switch-core-'));
    const { db, agentsRepository, tasksRepository, syncService } = createTestEnvDb();
    try {
      const steps: string[] = [];
      const cleanedArtifacts: Array<{ provider: string; agentId: string }> = [];
      const dispatchedInputs: DispatchManagedPtyInput[] = [];

      const service = createAgentsService({
        workbenchRoot: root,
        nodeId: 'node-local-test',
        agentsRepository,
        tasksRepository,
        syncService,
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        switchFlushDelayMs: 5,
        isProviderInstalled: (p) => p === 'agy' || p === 'claude' || p === 'gemini',
        stopManagedPtysForAgent: async () => {
          steps.push('1:stop_pty');
          return { stoppedCount: 1, ptyKeys: ['pty-old'] };
        },
        collectSessionTokens: async ({ sessionId }) => {
          steps.push('2:settle_exp');
          return sessionId === 'sess-agy-1' ? 42_000 : 0;
        },
        extractHandoff: async (input) => {
          steps.push('3:extract_handoff');
          const md = `# Session Handoff Digest (${input.fromProvider} -> ${input.targetProvider})\n\n完成旧会话工作。\n`;
          const bytes = Buffer.byteLength(md, 'utf8');
          const tp = '/Users/secret-home/.gemini/brain/sess-agy-1/transcript.jsonl';
          return {
            provider: 'agy',
            sessionId: input.sessionId,
            sourceTranscriptPath: tp,
            turnCountIncluded: 2,
            bytes,
            truncated: false,
            markdown: md,
            byteLength: bytes,
            transcriptPath: tp,
            turnsExtracted: 2,
            totalTurnsParsed: 2,
          };
        },
        cleanupProviderArtifacts: (provider, agentId) => {
          steps.push('4:cleanup_old_mcp');
          cleanedArtifacts.push({ provider, agentId });
        },
        dispatchPty: (input) => {
          steps.push('5:dispatch_wake');
          dispatchedInputs.push(input);
          return {
            status: 'created',
            ptyKey: 'pty-new',
            sessionId: null,
            provider: input.provider,
            cwd: input.cwd,
          };
        },
      });

      const created = await service.createAgent({
        id: 'eng-switch',
        name: '切换测试员',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-agy-1',
        skipSessionBootstrap: true,
      });

      const result = await service.switchAgentProvider(created.id, {
        targetProvider: 'claude',
        generateHandoff: true,
        wakeForHandoff: false,
      });

      assert.equal(result.ok, true);
      assert.equal(result.previousProvider, 'agy');
      assert.equal(result.previousSessionId, 'sess-agy-1');
      assert.equal(result.agent.provider, 'claude');
      assert.equal(result.agent.sessionId, null);
      assert.equal(result.agent.expTokens, 42_000, 'EXP must be monotonically settled before clearing session');
      assert.equal(result.wakeDispatched, false, 'lazy mode must NOT spawn PTY');
      assert.equal(dispatchedInputs.length, 0);
      assert.equal(result.rulesMirrorFilename, 'CLAUDE.md');
      assert.ok(result.handoffPath);

      assert.deepEqual(steps, ['1:stop_pty', '2:settle_exp', '3:extract_handoff', '4:cleanup_old_mcp']);
      assert.deepEqual(cleanedArtifacts, [{ provider: 'agy', agentId: 'eng-switch' }]);

      // Verify CLAUDE.md mirror is regular file (zero symlink) and auto-refreshes when AGENTS.md is edited
      const claudeMdPath = path.join(created.workspaceDir, 'CLAUDE.md');
      assert.equal((await fs.lstat(claudeMdPath)).isSymbolicLink(), false);
      assert.ok(isManagedRulesMirrorContent(await fs.readFile(claudeMdPath, 'utf8')));

      await service.writeAgentFile(created.id, 'AGENTS.md', '# Updated AGENTS Rules\nSync me!\n');
      const refreshedMirror = await fs.readFile(claudeMdPath, 'utf8');
      assert.ok(refreshedMirror.includes('Sync me!'));

      // Verify pending_handoff_path stored locally with attempts = 0
      const pending = agentsRepository.getPendingHandoff(created.id);
      assert.equal(pending.pendingHandoffPath, result.handoffPath);
      assert.equal(pending.pendingHandoffAttempts, 0);

      // Verify CR-10: cross-node sync_ops payload NEVER contains local handoff/transcript paths
      assert.ok(result.syncOp);
      const syncPayloadStr = JSON.stringify(result.syncOp!.payload);
      assert.ok(syncPayloadStr.includes('"provider":"claude"'));
      assert.ok(syncPayloadStr.includes('"boundSessionId":null'));
      for (const forbiddenKey of [
        'pending_handoff_path',
        'pendingHandoffPath',
        'pending_handoff_attempts',
        'pendingHandoffAttempts',
        'transcript_path',
        'transcriptPath',
        'handoff_path',
        'handoffPath',
        '.friday/handoff',
      ]) {
        assert.ok(!syncPayloadStr.includes(forbiddenKey), `CR-10 violation: sync_ops leaked "${forbiddenKey}"`);
      }

      // Verify session history sanitizes absolute disk paths to filenames only
      const historyRes = service.listAgentSessionHistory(created.id);
      assert.equal(historyRes.history.length, 1);
      const entry = historyRes.history[0];
      assert.equal(entry.provider, 'agy');
      assert.equal(entry.sessionId, 'sess-agy-1');
      assert.equal(entry.expTokens, 42_000);
      assert.equal(entry.switchReason, 'engine_switch');
      assert.equal(entry.hasHandoff, true);
      assert.equal(entry.transcriptFilename, 'transcript.jsonl');
      assert.ok(entry.handoffFilename?.startsWith('handoff-'));
      assert.ok(!JSON.stringify(entry).includes('/Users/secret-home'));
      assert.ok(!JSON.stringify(entry).includes(root));
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('enforces CR-4 busy 409 AGENT_BUSY_CONFIRM_REQUIRED, forceInterrupt override, provider validation, and CR-8 mutex', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-switch-guards-'));
    const { db, agentsRepository, tasksRepository } = createTestEnvDb();
    try {
      let releaseFirstStop!: () => void;
      const firstStopEntered = new Promise<void>((resolve) => {
        releaseFirstStop = resolve;
      });
      let unblockFirstStop!: () => void;
      const firstStopBarrier = new Promise<void>((resolve) => {
        unblockFirstStop = resolve;
      });
      let holdNextStop = false;

      const service = createAgentsService({
        workbenchRoot: root,
        nodeId: 'node-local-test',
        agentsRepository,
        tasksRepository,
        broadcast: () => undefined,
        switchFlushDelayMs: 0,
        isProviderInstalled: (p) => p === 'agy' || p === 'claude' || p === 'codex',
        listAllPtySnapshots: () => [
          {
            ptyKey: 'k1',
            provider: 'agy',
            sessionId: 'sess-busy-1',
            taskId: 'proj-1',
            agentId: 'eng-busy',
            cwd: root,
            alive: true,
            busy: true,
            state: 'running',
            turnCompleted: false,
            recentOutput: '',
            userTypingActive: false,
            externalLockDetected: false,
            agySummary: null,
            createdAt: new Date().toISOString(),
            lastOutputAt: new Date().toISOString(),
            lastDispatchedAt: new Date().toISOString(),
            attachedClients: 0,
          },
        ],
        stopManagedPtysForAgent: async () => {
          if (holdNextStop) {
            releaseFirstStop();
            await firstStopBarrier;
          }
          return { stoppedCount: 1, ptyKeys: ['k1'] };
        },
        extractHandoff: async (input) => ({
          provider: 'agy',
          sessionId: input.sessionId,
          sourceTranscriptPath: null,
          turnCountIncluded: 0,
          bytes: 9,
          truncated: false,
          markdown: '# Digest\n',
          byteLength: 9,
          transcriptPath: null,
          turnsExtracted: 0,
          totalTurnsParsed: 0,
        }),
      });

      await service.createAgent({
        id: 'eng-busy',
        name: '忙碌测试员',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-busy-1',
        skipSessionBootstrap: true,
      });

      const app = express();
      app.use(express.json());
      app.use('/api/agents', createAgentsRouter(service));
      const server = await startServer(app);
      try {
        const notInstalledRes = await fetch(`${server.baseUrl}/api/agents/eng-busy/switch-provider`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targetProvider: 'pi' }),
        });
        assert.equal(notInstalledRes.status, 400);
        assert.equal(((await notInstalledRes.json()) as { code: string }).code, 'PROVIDER_NOT_INSTALLED');

        const sameRes = await fetch(`${server.baseUrl}/api/agents/eng-busy/switch-provider`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targetProvider: 'agy' }),
        });
        assert.equal(sameRes.status, 400);
        assert.equal(((await sameRes.json()) as { code: string }).code, 'SAME_PROVIDER');

        const busyRes = await fetch(`${server.baseUrl}/api/agents/eng-busy/switch-provider`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targetProvider: 'claude', forceInterrupt: false }),
        });
        assert.equal(busyRes.status, 409);
        const busyBody = (await busyRes.json()) as { code: string; busy?: boolean; message?: string };
        assert.equal(busyBody.code, 'AGENT_BUSY_CONFIRM_REQUIRED');
        assert.equal(busyBody.busy, true);
        assert.ok(busyBody.message);
        assert.equal(service.readAgent('eng-busy')?.provider, 'agy');

        holdNextStop = true;
        const firstPromise = fetch(`${server.baseUrl}/api/agents/eng-busy/switch-provider`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targetProvider: 'claude', forceInterrupt: true }),
        });
        await firstStopEntered;

        const concurrentRes = await fetch(`${server.baseUrl}/api/agents/eng-busy/switch-provider`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targetProvider: 'codex', forceInterrupt: true }),
        });
        assert.equal(concurrentRes.status, 409);
        assert.equal(((await concurrentRes.json()) as { code: string }).code, 'AGENT_SWITCH_IN_PROGRESS');

        unblockFirstStop();
        const firstRes = await firstPromise;
        assert.equal(firstRes.status, 200);
        assert.equal(service.readAgent('eng-busy')?.provider, 'claude');

        const histRes = await fetch(`${server.baseUrl}/api/agents/eng-busy/session-history`);
        assert.equal(histRes.status, 200);
        const histBody = (await histRes.json()) as { agentId: string; history: Array<{ provider: string }> };
        assert.equal(histBody.agentId, 'eng-busy');
        assert.equal(histBody.history.length, 1);
        assert.equal(histBody.history[0].provider, 'agy');
      } finally {
        await server.close();
      }
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('CR-7: dispatches controlled silent handoff prompt when wakeForHandoff: true and clears pending state', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-switch-silent-'));
    const { db, agentsRepository, tasksRepository } = createTestEnvDb();
    try {
      const dispatchedPrompts: string[] = [];
      const service = createAgentsService({
        workbenchRoot: root,
        nodeId: 'node-local-test',
        agentsRepository,
        tasksRepository,
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        switchFlushDelayMs: 0,
        isProviderInstalled: () => true,
        stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
        extractHandoff: async (input) => ({
          provider: 'claude',
          sessionId: input.sessionId,
          sourceTranscriptPath: null,
          turnCountIncluded: 1,
          bytes: 36,
          truncated: false,
          markdown: '# Silent Digest\n任务进展摘要。\n',
          byteLength: 36,
          transcriptPath: null,
          turnsExtracted: 1,
          totalTurnsParsed: 1,
        }),
        dispatchPty: (input) => {
          dispatchedPrompts.push(input.prompt);
          return {
            status: 'created',
            ptyKey: 'pty-silent',
            sessionId: 'sess-new-gemini',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
      });

      await service.createAgent({
        id: 'eng-silent',
        name: '静默员工',
        role: '工程全栈',
        provider: 'claude',
        sessionId: 'sess-old-claude',
        skipSessionBootstrap: true,
      });

      const silentResult = await service.switchAgentProvider('eng-silent', {
        targetProvider: 'gemini',
        generateHandoff: true,
        wakeForHandoff: true,
      });

      assert.equal(silentResult.wakeDispatched, true);
      assert.equal(dispatchedPrompts.length, 1);
      assert.ok(silentResult.handoffPath);
      assert.ok(dispatchedPrompts[0].includes(HANDOFF_START_MARKER));
      assert.ok(dispatchedPrompts[0].includes(HANDOFF_END_MARKER));
      assert.ok(dispatchedPrompts[0].includes(silentResult.handoffPath));
      assert.ok(dispatchedPrompts[0].includes(path.join(silentResult.agent.workspaceDir, 'AGENTS.md')));
      assert.ok(dispatchedPrompts[0].includes(path.join(silentResult.agent.workspaceDir, 'memory.md')));
      assert.ok(dispatchedPrompts[0].includes('send_group_message'));
      assert.equal(silentResult.agent.sessionId, 'sess-new-gemini');

      const afterSilent = agentsRepository.getPendingHandoff('eng-silent');
      assert.equal(afterSilent.pendingHandoffPath, null);
      assert.equal(afterSilent.pendingHandoffAttempts, 1);

      // v3.5.1: Even when the previous engine has NO prior session / handoff digest,
      // `wakeForHandoff: true` still dispatches a silent onboarding turn (AGENTS.md + memory.md, no group broadcast).
      await service.createAgent({
        id: 'eng-silent-fresh',
        name: '全新静默员工',
        role: '工程全栈',
        provider: 'agy',
        sessionId: null,
        skipSessionBootstrap: true,
      });

      const freshResult = await service.switchAgentProvider('eng-silent-fresh', {
        targetProvider: 'claude',
        generateHandoff: true,
        wakeForHandoff: true,
      });

      assert.equal(freshResult.handoffPath, null);
      assert.equal(freshResult.wakeDispatched, true);
      assert.equal(dispatchedPrompts.length, 2);
      assert.ok(dispatchedPrompts[1].includes(HANDOFF_START_MARKER));
      assert.ok(dispatchedPrompts[1].includes(HANDOFF_END_MARKER));
      assert.ok(dispatchedPrompts[1].includes(path.join(freshResult.agent.workspaceDir, 'AGENTS.md')));
      assert.ok(dispatchedPrompts[1].includes(path.join(freshResult.agent.workspaceDir, 'memory.md')));
      assert.ok(dispatchedPrompts[1].includes('send_group_message'));
      assert.equal(freshResult.agent.sessionId, 'sess-new-gemini');

      // Backward compatibility: `wakeForHandoff: false` still does NOT dispatch any background turn.
      const coldResult = await service.switchAgentProvider('eng-silent-fresh', {
        targetProvider: 'codex',
        generateHandoff: false,
        wakeForHandoff: false,
      });
      assert.equal(coldResult.wakeDispatched, false);
      assert.equal(dispatchedPrompts.length, 2);
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('Gate 1 (P0-3/P1-5/P2-3): cleans OpenCode mcp-actor-configs via adapter on switch/archive/delete, wires registered adapter extractor, and records 0 EXP for 0-token sessions', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-switch-gate1-'));
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-data-gate1-'));
    const prevDataDir = process.env.FRIDAY_DATA_DIR;
    process.env.FRIDAY_DATA_DIR = dataDir;
    const { db, agentsRepository, tasksRepository } = createTestEnvDb();
    registerHandoffDigestExtractor(createAdapterHandoffDigestExtractor());
    try {
      const service = createAgentsService({
        workbenchRoot: root,
        nodeId: 'node-local-test',
        agentsRepository,
        tasksRepository,
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        switchFlushDelayMs: 0,
        isProviderInstalled: () => true,
        stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
        collectSessionTokens: async () => 0,
      });

      const created = await service.createAgent({
        id: 'eng-oc-clean',
        name: 'OpenCode清理员',
        role: '工程全栈',
        provider: 'opencode',
        sessionId: 'sess-zero-tokens',
        skipSessionBootstrap: true,
      });
      // Seed prior lifetime EXP (50,000) from an earlier session, while current session has 0 tokens.
      agentsRepository.recordSessionTokens(created.id, 'sess-earlier', 50_000, 'node-local-test');

      const ocConfigPath = ensurePerAgentOpenCodeConfigFile({
        agentId: created.id,
        serverPort: 3001,
        dataDir,
      });
      await fs.access(ocConfigPath);

      // Adapter extractor must be wired via registerHandoffDigestExtractor
      const adapterDigest = await getProviderAdapter('opencode')!.extractHandoffDigest('sess-zero-tokens', {
        cwd: created.workspaceDir,
      });
      assert.ok(adapterDigest);
      assert.equal(adapterDigest!.provider, 'opencode');

      // Switch opencode -> claude: must delete mcp-actor-configs/opencode-*.json and log 0 expTokens (not 50,000!)
      const switched = await service.switchAgentProvider(created.id, {
        targetProvider: 'claude',
        generateHandoff: true,
        wakeForHandoff: false,
      });
      assert.equal(switched.historyRecord?.expTokens, 0, 'P2-3: 0-token session must NOT record lifetime EXP');
      assert.equal(switched.historyRecord?.switchReason, 'engine_switch');
      assert.equal(switched.agent.expTokens, 50_000, 'Lifetime EXP must stay preserved monotonically');
      assert.ok(switched.handoffPath);
      const writtenHandoff = await fs.readFile(switched.handoffPath!, 'utf8');
      assert.ok(writtenHandoff.includes('OpenCode清理员'), 'Handoff header must include real agentName');
      assert.ok(writtenHandoff.includes('opencode -> claude'), 'Handoff header must include real targetProvider');
      assert.ok(!writtenHandoff.includes('next-engine'), 'Handoff header must NOT hardcode next-engine');
      await assert.rejects(() => fs.access(ocConfigPath), 'P0-3: OpenCode private config must be deleted on switch');

      // Recreate OpenCode private config and verify archive/delete also clean it up
      const ocConfigPath2 = ensurePerAgentOpenCodeConfigFile({
        agentId: created.id,
        serverPort: 3001,
        dataDir,
      });
      await fs.access(ocConfigPath2);
      await service.updateAgent(created.id, { status: 'archived' });
      await service.deleteAgent(created.id);
      await assert.rejects(() => fs.access(ocConfigPath2), 'P0-3: deleteAgent must sweep all provider private configs');
    } finally {
      registerHandoffDigestExtractor(null);
      if (prevDataDir === undefined) {
        delete process.env.FRIDAY_DATA_DIR;
      } else {
        process.env.FRIDAY_DATA_DIR = prevDataDir;
      }
      db.close();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('v3.5.2 Track A: real AGY transcript parsing, empty-extraction hard warning & raw fallback', () => {
  it('parses real AGY USER_INPUT / PLANNER_RESPONSE JSONL, strips wrappers & pure thinking/tool_calls steps, and cleans Codex environment_context', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-agy-transcript-'));
    try {
      const sessionId = 'agy-real-sess-001';
      const transcriptDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
      await fs.mkdir(transcriptDir, { recursive: true });
      const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');

      const realAgyLines = [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-13T07:00:00Z',
          content: [
            '<USER_REQUEST>',
            '[项目群新消息 · Agent 任务管理系统 · 项目群 (project:abc) · 共 1 条] 请审阅以下项目群消息（唤醒规则：正文手打 @名字 仅作展示）',
            '项目目录：`/Users/dev/workbench/tasks/task-management` · 关联仓库：`friday`',
            '本群成员结构化 ID（写入 mentions 数组才唤醒）：阿尔宙斯=`agent:node-1:friday-high`',
            '- [15:00] [阿尔宙斯] 请修复 AGY 历史会话交接提取问题',
            '</USER_REQUEST>',
            '<ADDITIONAL_METADATA>',
            'The current local time is: 2026-12-13T15:00:00+08:00.',
            '</ADDITIONAL_METADATA>',
            '<USER_SETTINGS_CHANGE>should_not_leak</USER_SETTINGS_CHANGE>',
          ].join('\n'),
        }),
        // Pure thinking + tool_calls step (no content, no response) -> MUST be skipped
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-13T07:00:02Z',
          thinking: 'HIDDEN_THINKING_ONLY_STEP',
          tool_calls: [{ name: 'read_file', args: { Path: '"server/handoff.ts"' } }],
        }),
        // GENERIC raw tool output -> MUST be skipped
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-13T07:00:03Z',
          content: 'RAW_GENERIC_STDOUT_DUMP_MUST_NOT_APPEAR',
        }),
        // CHECKPOINT compaction -> MUST be skipped
        JSON.stringify({
          step_index: 3,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-13T07:00:04Z',
          content: 'RAW_CHECKPOINT_DUMP_MUST_NOT_APPEAR',
        }),
        // SYSTEM_MESSAGE -> MUST be skipped
        JSON.stringify({
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-13T07:00:05Z',
          content: 'RAW_SYSTEM_MESSAGE_MUST_NOT_APPEAR',
        }),
        // ERROR_MESSAGE -> MUST be skipped
        JSON.stringify({
          step_index: 5,
          source: 'SYSTEM',
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-13T07:00:06Z',
          error: 'HTTP 503 transient',
        }),
        // Valid PLANNER_RESPONSE with `content` + `thinking` + `tool_calls`
        JSON.stringify({
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-13T07:00:08Z',
          thinking: 'SECRET_ASSISTANT_THOUGHT_MUST_DROP',
          content: '已定位到 AGY transcript.jsonl 使用 USER_INPUT 与 PLANNER_RESPONSE 结构，正在补齐解析器。',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm run typecheck"' } }],
        }),
        // Second user input without wake header
        JSON.stringify({
          step_index: 7,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-13T07:01:00Z',
          content: '<USER_REQUEST>\n顺便确认一下 response 字段兼容性\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
        }),
        // Valid PLANNER_RESPONSE using `response` field instead of `content`
        JSON.stringify({
          step_index: 8,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-13T07:01:05Z',
          response: '已兼容 content 与 response 两个字段，并跳过纯工具调用步骤。',
        }),
        // PLANNER_RESPONSE with empty-string `content` must fall back to `response`
        JSON.stringify({
          step_index: 9,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-13T07:01:06Z',
          content: '',
          response: '空串回退正文',
        }),
        // PLANNER_RESPONSE with null `content` must fall back to `response`
        JSON.stringify({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-13T07:01:07Z',
          content: null,
          response: '空值回退正文',
        }),
        // PLANNER_RESPONSE where BOTH `content` and `response` have text must keep ONLY `content`
        JSON.stringify({
          step_index: 11,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-13T07:01:08Z',
          content: '主内容优先保留',
          response: 'SECONDARY_RESPONSE_MUST_NOT_LEAK',
        }),
      ].join('\n');

      await fs.writeFile(transcriptPath, `${realAgyLines}\n`, 'utf8');

      const digest = await extractHandoffDigest({
        agentId: 'utopia-miniprogram-pm',
        agentName: '梦幻',
        fromProvider: 'agy',
        targetProvider: 'claude',
        sessionId,
        homeDir: fakeHome,
        env: {},
      });

      assert.equal(digest.sourceTranscriptPath, transcriptPath);
      assert.equal(digest.extractionWarning, null);
      assert.equal(digest.rawConversationDetected, true);
      assert.equal(digest.totalTurnsParsed, 4);
      assert.equal(digest.turnsExtracted, 4);

      assert.ok(digest.markdown.includes('请修复 AGY 历史会话交接提取问题'));
      assert.ok(digest.markdown.includes('已定位到 AGY transcript.jsonl 使用 USER_INPUT 与 PLANNER_RESPONSE 结构'));
      assert.ok(digest.markdown.includes('顺便确认一下 response 字段兼容性'));
      assert.ok(digest.markdown.includes('已兼容 content 与 response 两个字段'));
      assert.ok(digest.markdown.includes('空串回退正文'));
      assert.ok(digest.markdown.includes('空值回退正文'));
      assert.ok(digest.markdown.includes('主内容优先保留'));
      assert.ok(!digest.markdown.includes('SECONDARY_RESPONSE_MUST_NOT_LEAK'));
      assert.ok(digest.markdown.includes('run_command(npm run typecheck)'));
      assert.ok(!digest.markdown.includes('<USER_REQUEST>'));
      assert.ok(!digest.markdown.includes('<ADDITIONAL_METADATA>'));
      assert.ok(!digest.markdown.includes('should_not_leak'));
      assert.ok(!digest.markdown.includes('本群成员结构化 ID'));
      assert.ok(!digest.markdown.includes('HIDDEN_THINKING_ONLY_STEP'));
      assert.ok(!digest.markdown.includes('SECRET_ASSISTANT_THOUGHT_MUST_DROP'));
      assert.ok(!digest.markdown.includes('RAW_GENERIC_STDOUT_DUMP_MUST_NOT_APPEAR'));
      assert.ok(!digest.markdown.includes('RAW_CHECKPOINT_DUMP_MUST_NOT_APPEAR'));
      assert.ok(!digest.markdown.includes('RAW_SYSTEM_MESSAGE_MUST_NOT_APPEAR'));
      assert.ok(!digest.markdown.includes('read_file(server/handoff.ts)'), 'Pure tool_calls PLANNER_RESPONSE must be skipped');
      assert.ok(!digest.markdown.includes('无可用最近对话轮次'));

      // Codex: leading `<environment_context>` user item must be stripped so real user turn becomes Turn 1
      const codexRaw = [
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '排查 Codex 断连问题' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '已完成 Codex 断连定位。' }],
          },
        }),
      ].join('\n');
      const codexTurns = parseProviderTranscriptTurns('codex', codexRaw);
      assert.equal(codexTurns.length, 2);
      assert.equal(codexTurns[0].role, 'user');
      assert.equal(codexTurns[0].text, '排查 Codex 断连问题');
      assert.equal(codexTurns[1].text, '已完成 Codex 断连定位。');
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it('raises hard warning and attaches raw transcript path when non-empty raw conversation yields 0 extracted turns, and includes summary + raw + AGENTS/memory paths on success', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-switch-v352-'));
    const { db, agentsRepository, tasksRepository } = createTestEnvDb();
    try {
      // 1. Metadata-only file must NOT trigger false warning
      const metaOnly = [
        JSON.stringify({ type: 'session', version: 3, id: 'pi-meta-only' }),
        JSON.stringify({ type: 'model_change', model: 'claude-sonnet' }),
      ].join('\n');
      assert.equal(hasRawConversationRecords(metaOnly), false);

      // 2. Non-empty raw file with unrecognized conversation records MUST trigger hard warning
      const unparseableRawPath = path.join(root, 'raw-unrecognized-transcript.jsonl');
      await fs.writeFile(
        unparseableRawPath,
        [
          JSON.stringify({ type: 'FUTURE_USER_EVENT', prompt: '继续完成发布验收' }),
          JSON.stringify({ type: 'FUTURE_BOT_EVENT', body: '好的，马上检查' }),
        ].join('\n'),
        'utf8',
      );
      const failedDigest = await extractHandoffDigest({
        agentId: 'eng-warn',
        agentName: '告警测试员',
        fromProvider: 'agy',
        targetProvider: 'claude',
        sessionId: 'sess-unrecognized',
        transcriptPath: unparseableRawPath,
      });
      assert.equal(failedDigest.turnsExtracted, 0);
      assert.equal(failedDigest.rawConversationDetected, true);
      assert.ok(failedDigest.extractionWarning, 'Non-empty raw conversation yielding 0 turns must raise extractionWarning');
      assert.ok(failedDigest.markdown.includes('## 提取告警'));
      assert.ok(failedDigest.markdown.includes(unparseableRawPath));
      assert.ok(!failedDigest.markdown.includes('（无可用最近对话轮次。）'));

      // 3. End-to-end switchAgentProvider with empty-extraction warning:
      // must NOT pretend handoffGenerated=true, must expose warning + raw path, and inject both into silent prompt.
      const validRawPath = path.join(root, 'raw-valid-agy-transcript.jsonl');
      await fs.writeFile(
        validRawPath,
        [
          JSON.stringify({
            type: 'USER_INPUT',
            created_at: '2026-12-13T07:10:00Z',
            content: '<USER_REQUEST>\n实现 v3.5.2 交接修复\n</USER_REQUEST>',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-13T07:10:05Z',
            content: '已修复 AGY 解析器并补齐测试。',
          }),
        ].join('\n'),
        'utf8',
      );

      const dispatchedPrompts: string[] = [];
      const service = createAgentsService({
        workbenchRoot: root,
        nodeId: 'node-local-test',
        agentsRepository,
        tasksRepository,
        broadcast: () => undefined,
        listAllPtySnapshots: () => [],
        switchFlushDelayMs: 0,
        isProviderInstalled: () => true,
        stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
        extractHandoff: async (input) =>
          extractHandoffDigest({
            ...input,
            transcriptPath: input.sessionId === 'sess-broken-schema' ? unparseableRawPath : validRawPath,
          }),
        dispatchPty: (input) => {
          dispatchedPrompts.push(input.prompt);
          return {
            status: 'created',
            ptyKey: `pty-${dispatchedPrompts.length}`,
            sessionId: `sess-new-${dispatchedPrompts.length}`,
            provider: input.provider,
            cwd: input.cwd,
          };
        },
      });

      await service.createAgent({
        id: 'eng-warn',
        name: '告警测试员',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-broken-schema',
        skipSessionBootstrap: true,
      });

      const warnRes = await service.switchAgentProvider('eng-warn', {
        targetProvider: 'claude',
        generateHandoff: true,
        wakeForHandoff: true,
      });
      assert.ok(warnRes.handoffExtractionWarning);
      assert.equal(warnRes.switchResult.handoffGenerated, false, 'Empty extraction failure must never pretend success');
      assert.equal(warnRes.switchResult.handoffExtractionWarning, warnRes.handoffExtractionWarning);
      assert.equal(warnRes.sourceTranscriptPath, unparseableRawPath);
      assert.equal(warnRes.switchResult.sourceTranscriptPath, unparseableRawPath);
      assert.equal(warnRes.wakeDispatched, true);
      assert.equal(dispatchedPrompts.length, 1);
      assert.ok(dispatchedPrompts[0].includes('交接摘要提取告警'));
      assert.ok(dispatchedPrompts[0].includes(unparseableRawPath));
      assert.ok(dispatchedPrompts[0].includes(path.join(warnRes.agent.workspaceDir, 'AGENTS.md')));
      assert.ok(dispatchedPrompts[0].includes(path.join(warnRes.agent.workspaceDir, 'memory.md')));

      // 4. End-to-end switchAgentProvider on valid AGY transcript:
      // prompt MUST include handoff summary path + raw transcript path + AGENTS.md + memory.md absolute paths.
      await service.createAgent({
        id: 'eng-ok',
        name: '成功测试员',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-valid-agy',
        skipSessionBootstrap: true,
      });

      const okRes = await service.switchAgentProvider('eng-ok', {
        targetProvider: 'claude',
        generateHandoff: true,
        wakeForHandoff: true,
      });
      assert.equal(okRes.handoffExtractionWarning, null);
      assert.equal(okRes.switchResult.handoffGenerated, true);
      assert.equal(okRes.switchResult.handoffTurnCount, 2);
      assert.equal(okRes.sourceTranscriptPath, validRawPath);
      assert.ok(okRes.handoffPath);
      assert.equal(dispatchedPrompts.length, 2);
      assert.ok(!dispatchedPrompts[1].includes('交接摘要提取告警'));
      assert.ok(dispatchedPrompts[1].includes(okRes.handoffPath));
      assert.ok(dispatchedPrompts[1].includes(validRawPath));
      assert.ok(dispatchedPrompts[1].includes(path.join(okRes.agent.workspaceDir, 'AGENTS.md')));
      assert.ok(dispatchedPrompts[1].includes(path.join(okRes.agent.workspaceDir, 'memory.md')));
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('restores pending_handoff as retryable (attempts=0) when wakeForHandoff hits a busy/typing PTY or aborts before delivery', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-switch-busy-restore-'));
    const { db, agentsRepository, tasksRepository } = createTestEnvDb();
    const validRawPath = path.join(root, 'raw-busy-restore-transcript.jsonl');
    await fs.writeFile(
      validRawPath,
      [
        JSON.stringify({ type: 'USER_INPUT', userInput: { items: [{ text: '继续修单测' }] } }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', plannerResponse: { response: '好的，准备验证。' } }),
      ].join('\n'),
      'utf8',
    );

    let dispatchMode: 'busy' | 'abort-async' = 'busy';
    let capturedOnAborted: (() => void) | undefined;
    const service = createAgentsService({
      workbenchRoot: root,
      nodeId: 'node-local-test',
      agentsRepository,
      tasksRepository,
      broadcast: () => undefined,
      listAllPtySnapshots: () => [],
      switchFlushDelayMs: 0,
      isProviderInstalled: () => true,
      stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
      extractHandoff: async (input) =>
        extractHandoffDigest({
          ...input,
          transcriptPath: validRawPath,
        }),
      dispatchPty: (input) => {
        capturedOnAborted = input.onInjectionAborted;
        return {
          status: dispatchMode === 'busy' ? 'busy' : 'created',
          ptyKey: 'existing-typing-pty',
          sessionId: null,
          provider: input.provider,
          cwd: input.cwd,
        };
      },
    });

    try {
      await service.createAgent({
        id: 'eng-busy-restore',
        name: '打字保护员',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-busy-restore',
        skipSessionBootstrap: true,
      });

      const res = await service.switchAgentProvider('eng-busy-restore', {
        targetProvider: 'codex',
        generateHandoff: true,
        wakeForHandoff: true,
      });
      assert.equal(res.wakeDispatched, false);
      assert.ok(res.handoffPath);
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-busy-restore'), {
        pendingHandoffPath: res.handoffPath,
        pendingHandoffAttempts: 0,
      });

      // Async pre-delivery abort (created -> PTY exits/hibernates/restarts before writing) also restores pending_handoff
      dispatchMode = 'abort-async';
      await service.createAgent({
        id: 'eng-async-abort',
        name: '异步恢复员',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-async-abort',
        skipSessionBootstrap: true,
      });
      const asyncRes = await service.switchAgentProvider('eng-async-abort', {
        targetProvider: 'codex',
        generateHandoff: true,
        wakeForHandoff: true,
      });
      assert.equal(asyncRes.wakeDispatched, true);
      assert.ok(asyncRes.handoffPath);
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-async-abort'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 1,
      });
      assert.equal(typeof capturedOnAborted, 'function');
      capturedOnAborted?.();
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-async-abort'), {
        pendingHandoffPath: asyncRes.handoffPath,
        pendingHandoffAttempts: 0,
      });

      // Late abort from an older switch batch MUST NOT overwrite a newer switch batch (even back to the same provider)
      await service.createAgent({
        id: 'eng-batch-pin',
        name: '批次隔离员',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-batch-1',
        skipSessionBootstrap: true,
      });
      const batch1Res = await service.switchAgentProvider('eng-batch-pin', {
        targetProvider: 'codex',
        generateHandoff: true,
        wakeForHandoff: true,
      });
      const staleBatch1Abort = capturedOnAborted;
      assert.ok(batch1Res.handoffPath);

      // Case A: Newer switch batch has NO extractable summary (claude -> codex with sessionId=null):
      // stale abort from batch 1 MUST NOT resurrect batch 1's old handoff!
      await service.switchAgentProvider('eng-batch-pin', {
        targetProvider: 'claude',
        generateHandoff: false,
        wakeForHandoff: false,
      });
      const batchNoSummaryRes = await service.switchAgentProvider('eng-batch-pin', {
        targetProvider: 'codex',
        generateHandoff: true,
        wakeForHandoff: true,
      });
      assert.equal(batchNoSummaryRes.handoffPath, null);
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-batch-pin'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 0,
      });
      staleBatch1Abort?.();
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-batch-pin'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 0,
      });

      // Case B: Newer switch batch HAS a new extractable summary (claude with session -> codex):
      // stale abort from batch 1 MUST NOT overwrite or alter batch 3's new handoff state!
      await service.switchAgentProvider('eng-batch-pin', {
        targetProvider: 'claude',
        generateHandoff: false,
        wakeForHandoff: false,
      });
      agentsRepository.updateAgent('eng-batch-pin', {
        sessionId: 'sess-batch-2',
        updatedAt: new Date().toISOString(),
      });
      const batch3Res = await service.switchAgentProvider('eng-batch-pin', {
        targetProvider: 'codex',
        generateHandoff: true,
        wakeForHandoff: true,
      });
      assert.ok(batch3Res.handoffPath);
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-batch-pin'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 1,
      });
      staleBatch1Abort?.();
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-batch-pin'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 1,
      });
      assert.notEqual(batch1Res.handoffPath, batch3Res.handoffPath);
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

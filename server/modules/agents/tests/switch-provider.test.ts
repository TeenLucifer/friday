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
  readHandoffSource,
  readSessionPreview,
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
          const tp = path.join(root, 'transcript.jsonl');
          await fs.writeFile(tp, JSON.stringify({ type: 'USER_INPUT', content: '独有原文' }));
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
        isCoordinator: false,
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
      const historyRes = await service.listAgentSessionHistory(created.id);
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
      const busySource = path.join(root, 'busy.jsonl');
      await fs.writeFile(busySource, JSON.stringify({ type: 'USER_INPUT', content: '执行中' }));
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
          sourceTranscriptPath: busySource,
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
        isCoordinator: false,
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
      const silentSource = path.join(root, 'silent.jsonl');
      await fs.writeFile(silentSource, JSON.stringify({ type: 'user', message: { role: 'user', content: '原文独有标记-新建' } }));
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
          sourceTranscriptPath: silentSource,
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
        isCoordinator: false,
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
      assert.ok(dispatchedPrompts[0].includes('原文独有标记-新建'));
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
        isCoordinator: false,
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
      const oldClaude = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = root;
      const bucket = path.join(root, 'projects', freshResult.agent.workspaceDir.replace(/[^a-zA-Z0-9]/g, '-'));
      await fs.mkdir(bucket, { recursive: true });
      await fs.copyFile(silentSource, path.join(bucket, 'sess-new-gemini.jsonl'));
      const coldResult = await service.switchAgentProvider('eng-silent-fresh', {
        targetProvider: 'codex',
        generateHandoff: false,
        wakeForHandoff: false,
      });
      if (oldClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = oldClaude;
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
    const oldXdg = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dataDir;
    const ocDir = path.join(dataDir, 'opencode', 'storage', 'message', 'sess-zero-tokens');
    await fs.mkdir(ocDir, { recursive: true });
    await fs.writeFile(path.join(ocDir, 'first.json'), JSON.stringify({ role: 'user', content: '工作内容' }));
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
        isCoordinator: false,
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
      if (oldXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = oldXdg;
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
        isCoordinator: false,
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
        isCoordinator: false,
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
        JSON.stringify({ type: 'USER_INPUT', content: '继续修单测' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', response: '好的，准备验证。' }),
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
        isCoordinator: false,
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
        isCoordinator: false,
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
        isCoordinator: false,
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
      await fs.writeFile(validRawPath, JSON.stringify({ type: 'user', message: { role: 'user', content: '新一批正文' } }));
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

describe('native session resume and mandatory outgoing transcript', () => {
  it('round trips the exact native ID, rejects stale history, rolls back failed admission, and preserves the original body', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-native-switch-'));
    const { db, agentsRepository, tasksRepository } = createTestEnvDb();
    const oldAgy = process.env.ANTIGRAVITY_CLI_DIR;
    const oldCodex = process.env.CODEX_HOME;
    process.env.ANTIGRAVITY_CLI_DIR = root;
    process.env.CODEX_HOME = root;
    const agyId = 'a0a00000-0000-4000-8000-000000000001';
    const codexId = 'c0c00000-0000-4000-8000-000000000002';
    const agyPath = path.join(root, 'brain', agyId, '.system_generated', 'logs', 'transcript.jsonl');
    const codexPath = path.join(root, 'sessions', 'rollout-' + codexId + '.jsonl');
    const marker = 'BODY-ONLY-MIDDLE-98261';
    const calls: DispatchManagedPtyInput[] = [];
    let stops = 0;
    let mode: 'ok' | 'wrong' | 'throw' | 'busy' = 'ok';
    const service = createAgentsService({
      workbenchRoot: root, nodeId: 'node-local-test', agentsRepository, tasksRepository,
      broadcast: () => undefined, listAllPtySnapshots: () => [], switchFlushDelayMs: 0,
      isProviderInstalled: () => true, collectSessionTokens: async () => 0,
      stopManagedPtysForAgent: async () => { stops += 1; return { stoppedCount: 0, ptyKeys: [] }; },
      dispatchPty: (input) => {
        calls.push(input);
        if (mode === 'throw') throw new Error('simulated launch failure');
        return {
          status: mode === 'busy' ? 'busy' : 'created', ptyKey: 'fake-pty',
          sessionId: mode === 'wrong' ? 'different-session' : input.sessionId || null,
          provider: input.provider, cwd: input.cwd,
        };
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api/agents', createAgentsRouter(service));
    const http = await startServer(app);
    const url = http.baseUrl + '/api/agents/eng-resume';
    const post = (resumeHistoryId: unknown) => fetch(url + '/switch-provider', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetProvider: 'agy', resumeHistoryId, wakeForHandoff: true }),
    });
    try {
      await fs.mkdir(path.dirname(agyPath), { recursive: true });
      await fs.mkdir(path.dirname(codexPath), { recursive: true });
      const agyRaw = JSON.stringify({ type: 'USER_INPUT', content: '原引擎话题' });
      await fs.writeFile(agyPath, agyRaw);
      const agent = await service.createAgent({
        id: 'eng-resume', name: '续接员', isCoordinator: false, provider: 'agy',
        sessionId: agyId, skipSessionBootstrap: true,
      });
      const id = agent.id;
      const history = (nodeId: string, agentId: string, provider: string) => String(agentsRepository.insertAgentSessionHistory({
        agentId, nodeId, provider, sessionId: agyId, transcriptPath: agyPath,
        switchReason: 'engine_switch', endedAt: '2025-01-01T00:00:00Z',
      }).id);
      const denied = [
        history('other-node', id, 'agy'), history(agent.nodeId, 'other-agent', 'agy'),
        history(agent.nodeId, id, 'claude'), history(agent.nodeId, id, 'agy'), '99999',
      ];
      const first = await service.switchAgentProvider(id, { targetProvider: 'codex', wakeForHandoff: true });
      const historyId = first.historyRecord!.id;
      assert.equal(first.agent.sessionId, null);
      assert.ok(calls[0].prompt.includes('原引擎话题'));
      const archivedId = 'c0c00000-0000-4000-8000-0000000000ab';
      for (const owner of [id, 'other-agent']) {
        const old = owner === id ? archivedId : archivedId.replace('ab', 'cd');
        agentsRepository.insertAgentSessionHistory({
          agentId: owner, nodeId: agent.nodeId, provider: 'codex', sessionId: old,
          switchReason: 'engine_switch', endedAt: '2025-01-01T00:00:00Z',
        });
        calls[0].onSessionBound?.(old.toUpperCase());
        assert.equal(service.readAgent(id)?.sessionId, null);
      }
      assert.equal(agentsRepository.isKnownCodexSession(archivedId, 'other-node'), false);
      calls[0].onSessionBound?.(codexId);
      calls[0].onSessionBound?.('wrong-id');
      assert.equal(service.readAgent(id)?.sessionId, codexId);
      const list = async () => {
        const response = await fetch(url + '/session-history');
        assert.equal(response.status, 200);
        const data = await response.json() as { history: { id: string; canResume: boolean }[] };
        assert.ok(!JSON.stringify(data).includes(root));
        return data.history.filter((item) => item.canResume).map((item) => item.id);
      };
      for (let i = 0; i < 22; i += 1) {
        agentsRepository.insertAgentSessionHistory({
          agentId: id, nodeId: agent.nodeId, provider: 'pi', sessionId: 'recent-' + i,
          transcriptPath: null, endedAt: '2030-01-01T00:00:00Z',
        });
      }
      const limited = await service.listAgentSessionHistory(id, { limit: 20 });
      assert.equal(limited.history.length, 20);
      assert.ok(!limited.history.some((entry) => entry.id === historyId));
      assert.deepEqual(await list(), [historyId]);
      for (const invalid of [null, 0, '', '   ', {}, '1.1']) assert.equal((await post(invalid)).status, 400);
      for (const bad of denied) assert.equal((await post(bad)).status, 422);
      await fs.writeFile(agyPath, 'corrupt');
      assert.deepEqual(await list(), []);
      assert.equal((await post(historyId)).status, 422);
      assert.equal(stops, 1);
      await fs.writeFile(agyPath, agyRaw);
      const missing = await post(historyId);
      assert.equal(missing.status, 422);
      assert.equal((await missing.json() as { code: string }).code, 'AGENT_HANDOFF_SOURCE_UNREADABLE');
      assert.equal(service.readAgent(id)?.sessionId, codexId);
      assert.equal(calls.length, 1);
      const records = Array.from({ length: 22 }, (_, idx) => JSON.stringify({
        type: 'response_item', payload: {
          type: 'message', role: idx % 2 ? 'assistant' : 'user',
          content: [{ type: idx % 2 ? 'output_text' : 'input_text', text: idx === 4 ? marker : '中途工作 ' + idx }],
        },
      }));
      records.push(JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', text: 'PRIVATE-OMIT' } }));
      const meta = (nativeId: string) => JSON.stringify({ type: 'session_meta', payload: { id: nativeId } });
      const digestDir = path.join(agent.workspaceDir, '.friday', 'handoff');
      const before = await fs.readdir(digestDir);
      await fs.writeFile(codexPath, [meta('foreign-native-session'), ...records].join('\n'));
      assert.equal((await post(historyId)).status, 422);
      assert.deepEqual(await fs.readdir(digestDir), before, 'foreign transcript must not produce any digest');
      assert.equal(service.readAgent(id)?.sessionId, codexId);
      assert.equal(calls.length, 1);
      await fs.writeFile(codexPath, [meta(codexId), ...records].join('\n'));
      for (const failure of ['throw', 'wrong', 'busy'] as const) {
        mode = failure;
        assert.equal((await post(historyId)).status, 422);
        assert.equal(service.readAgent(id)?.sessionId, codexId);
        assert.equal(service.readAgent(id)?.provider, 'codex');
        assert.deepEqual(await list(), [historyId]);
        assert.deepEqual(agentsRepository.listResumeCandidates(id, agent.nodeId, 'codex')
          .map((entry) => entry.sessionId), [archivedId], 'rollback must preserve only the pre-existing archive');
      }
      mode = 'ok';
      const resumed = await post(historyId);
      assert.equal(resumed.status, 200);
      const result = await resumed.json() as { agent: { sessionId: string }; handoffPath: string };
      assert.equal(result.agent.sessionId, agyId);
      const last = calls.at(-1)!;
      assert.equal(last.sessionId, agyId);
      assert.equal(last.requireResume, true);
      assert.ok(last.prompt.includes(marker));
      assert.ok(last.prompt.includes(codexPath));
      assert.ok(!last.prompt.includes('PRIVATE-OMIT'));
      assert.ok(!(await fs.readFile(result.handoffPath, 'utf8')).includes(marker));
      assert.ok(!JSON.stringify(result).includes(marker));
      last.onSessionBound?.('spurious');
      assert.equal(service.readAgent(id)?.sessionId, agyId);
      const codexHistoryId = (await list())[0];
      assert.ok(codexHistoryId);
      await fs.writeFile(codexPath, [meta('foreign'), ...records].join('\n'));
      assert.deepEqual(await list(), []);
      await assert.rejects(service.switchAgentProvider(id, {
        targetProvider: 'codex', resumeHistoryId: codexHistoryId,
      }), { code: 'AGENT_RESUME_UNAVAILABLE' });
      assert.equal(service.readAgent(id)?.sessionId, agyId);
      last.onInjectionAborted?.();
      assert.equal(agentsRepository.getPendingHandoff(id).pendingHandoffPath, result.handoffPath);
      await service.switchAgentProvider(id, { targetProvider: 'codex', generateHandoff: false });
      calls[0].onSessionBound?.('late-old-batch');
      assert.equal(service.readAgent(id)?.sessionId, null);
      assert.equal(agentsRepository.getPendingHandoff(id).pendingHandoffPath, agyPath);
      const beforeReset = (await list())[0];
      assert.ok(beforeReset);
      await service.resetAgentSession(id);
      assert.deepEqual(await list(), []);
      assert.equal((await post(beforeReset)).status, 422);
      assert.equal(agentsRepository.getPendingHandoff(id).pendingHandoffPath, null);
    } finally {
      await http.close();
      if (oldAgy === undefined) delete process.env.ANTIGRAVITY_CLI_DIR;
      else process.env.ANTIGRAVITY_CLI_DIR = oldAgy;
      if (oldCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodex;
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});


it('reads the original before the digest tail, strips controls and secrets, and rejects conflicting native IDs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-native-body-'));
  try {
    const file = path.join(root, 'rollout-native.jsonl');
    const line = JSON.stringify({ type: 'response_item', payload: {
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ORIGINAL-ONLY\u001b[201~ FRIDAY_ACTOR_TOKEN=abcdefghijklmnopqrstuv' }],
    } });
    const ignored = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', data: 'x'.repeat(65536) } });
    await fs.writeFile(file, [JSON.stringify({ type: 'session_meta', payload: { id: 'native' } }), line,
      ...Array<string>(130).fill(ignored)].join('\n'));
    const text = await readHandoffSource('codex', 'native', file);
    assert.match(text, /ORIGINAL-ONLY/);
    assert.doesNotMatch(text, /\x1b|abcdefghijklmnopqrstuv/);
    for (const [provider, raw] of [
      ['claude', { sessionId: 'foreign', type: 'user', message: { role: 'user', content: 'ignored' } }],
      ['agy', { conversation_id: 'foreign', type: 'USER_INPUT', content: 'ignored' }],
      ['pi', { type: 'session', id: 'foreign' }],
      ['gemini', { sessionId: 'foreign', messages: [{ type: 'user', content: 'ignored' }] }],
      ['opencode', { sessionID: 'foreign', role: 'user', content: 'ignored' }],
    ] as const) {
      await fs.writeFile(file, JSON.stringify(raw));
      await assert.rejects(readHandoffSource(provider, 'native', file), /标识不匹配/);
    }
    await fs.writeFile(file, JSON.stringify({ type: 'compaction', summary: 'Only a summary' }));
    await assert.rejects(readHandoffSource('pi', 'native', file), /正文/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('lists every distinct resumable thread for the chosen provider and restores the exact off-page choice', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-history-list-'));
  const { db, agentsRepository, tasksRepository } = createTestEnvDb();
  const { CODEX_HOME, ANTIGRAVITY_CLI_DIR } = process.env;
  process.env.CODEX_HOME = process.env.ANTIGRAVITY_CLI_DIR = root;
  const id = 'history-owner';
  const nodeId = 'node-local-test';
  const source = 'a0a00000-0000-4000-8000-000000000009';
  const calls: DispatchManagedPtyInput[] = [];
  let installed = true;
  let stops = 0;
  let removeOnStop: string | null = null;
  const service = createAgentsService({
    workbenchRoot: root, nodeId, agentsRepository, tasksRepository, switchFlushDelayMs: 0,
    listAllPtySnapshots: () => [], broadcast: () => undefined,
    isProviderInstalled: () => installed, collectSessionTokens: async () => 0,
    stopManagedPtysForAgent: async () => {
      stops++;
      if (removeOnStop) await fs.unlink(removeOnStop);
      return { stoppedCount: 0, ptyKeys: [] };
    },
    dispatchPty(input) {
      calls.push(input);
      return { status: 'created', ptyKey: 'fake', sessionId: input.sessionId!, provider: input.provider, cwd: input.cwd };
    },
  });
  const app = express();
  app.use(express.json());
  app.use('/api/agents', createAgentsRouter(service));
  const http = await startServer(app);
  const api = http.baseUrl + '/api/agents/' + id;
  const list = async (query = '?provider=codex') => {
    const res = await fetch(api + '/session-history' + query);
    assert.equal(res.status, 200);
    const body = await res.json() as Awaited<ReturnType<typeof service.listAgentSessionHistory>>;
    assert.equal(body.agentId, id);
    assert.doesNotMatch(JSON.stringify(body), /INJECTED|PRIVATE|401secret|friday:handoff|REDACTED/);
    assert.ok(!JSON.stringify(body).includes(root));
    return body.history;
  };
  const post = (resumeHistoryId: string) => fetch(api + '/switch-provider', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetProvider: 'codex', resumeHistoryId, wakeForHandoff: true, generateHandoff: false }),
  });
  const sid = (i: number) => 'c0c00000-0000-4000-8000-' + String(i).padStart(12, '0');
  const file = (i: number) => path.join(root, 'sessions', 'rollout-' + sid(i) + '.jsonl');
  const message = (role: string, text: string) => JSON.stringify({
    type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
  });
  const write = (i: number, nativeId = sid(i)) => fs.writeFile(file(i), [
    JSON.stringify({ type: 'session_meta', payload: { id: nativeId } }),
    message('user', '# AGENTS.md instructions for /Users/PRIVATE\n<INSTRUCTIONS>\nINJECTED\n</INSTRUCTIONS>'),
    message('user', '最早的问题'),
    message('assistant', 'PRIVATE'),
    message('user', '\x1b[32m整理路线 ' + i + '\x1b[0m'),
    message('user', '<!-- friday:handoff:start -->INJECTED<!-- friday:handoff:end -->'),
    message('user', 'api_key=401secret'),
    message('user', '继续'),
    message('assistant', 'PRIVATE'),
  ].join('\n'));
  const archive = (i: number, extra = {}) => String(agentsRepository.insertAgentSessionHistory({
    agentId: id, nodeId, provider: 'codex', sessionId: sid(i), transcriptPath: file(i),
    endedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(), ...extra,
  }).id);
  try {
    await fs.mkdir(path.join(root, 'sessions'));
    const logs = path.join(root, 'brain', source, '.system_generated', 'logs');
    await fs.mkdir(logs, { recursive: true });
    await fs.writeFile(path.join(logs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: '中间进度唯一标记' }));
    await service.createAgent({ id, name: '历史列表', provider: 'agy', sessionId: source, skipSessionBootstrap: true });
    await service.createAgent({ id: 'other', name: '其他人', provider: 'codex', sessionId: sid(95), skipSessionBootstrap: true });
    await write(90);
    const denied = [archive(90)];
    archive(91, { provider: 'agy', switchReason: 'manual_reset' });
    for (const i of [92, 93, 94, 95, 96]) await write(i);
    denied.push(archive(92, { agentId: 'other' }), archive(93, { nodeId: 'other-node' }),
      archive(94, { provider: 'claude' }), archive(95), archive(96), archive(97));
    await write(96, sid(95));
    const ids: string[] = [];
    for (let i = 1; i <= 23; i++) {
      await write(i);
      ids.push(archive(i));
    }
    const duplicate = archive(5, { endedAt: '2026-12-01T00:00:00Z' });
    denied.push(ids[4]);
    ids.splice(4, 1);
    ids.push(duplicate);
    const history = await list();
    assert.deepEqual(history.map((row) => row.id), [...ids].reverse());
    assert.equal(history[0].preview, '整理路线 5');
    assert.ok(history.every((row) => row.provider === 'codex' && row.agentId === id && row.nodeId === nodeId && row.canResume));
    assert.equal(history.at(-1)?.preview, '整理路线 1');
    assert.equal((await list('?limit=2')).length, 2);
    assert.equal((await list('?provider=codex&limit=2')).length, 23);
    assert.deepEqual(await list('?provider=pi'), []);
    for (const invalid of ['', 'unsupported', 'codex&provider=agy']) {
      assert.equal((await fetch(api + '/session-history?provider=' + invalid)).status, 400);
    }
    const probeFailure = createAgentsService({
      workbenchRoot: root, nodeId, agentsRepository, tasksRepository,
      probeProviders: async () => { throw new Error('probe unavailable'); },
    });
    await assert.rejects(probeFailure.listAgentSessionHistory(id, { provider: 'codex' }),
      { code: 'AGENT_HISTORY_PROBE_FAILED', statusCode: 503 });
    installed = false;
    assert.deepEqual(await list(), []);
    installed = true;
    for (const key of denied) assert.equal((await post(key)).status, 422);
    const chosen = ids[0];
    await fs.unlink(file(1));
    const missing = await post(chosen);
    assert.equal(missing.status, 422);
    assert.equal((await missing.json() as { code: string }).code, 'AGENT_RESUME_UNAVAILABLE');
    assert.equal(stops, 0);
    await write(1);
    removeOnStop = file(1);
    assert.equal((await post(chosen)).status, 422);
    assert.equal(service.readAgent(id)?.sessionId, source);
    assert.equal(calls.length, 0);
    removeOnStop = null;
    await write(1);
    const restored = await post(chosen);
    assert.equal(restored.status, 200);
    assert.equal(service.readAgent(id)?.sessionId, sid(1));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, sid(1));
    assert.equal(calls[0].requireResume, true);
    assert.match(calls[0].prompt, /中间进度唯一标记/);
    assert.ok(!calls[0].prompt.includes('整理路线'));
    // v3.5.20: same-provider session history now lists the other resumable sessions of the active provider
    // while strictly excluding the currently active session (`chosen` / `sid(1)`).
    const sameProviderHistory = await list();
    assert.deepEqual(sameProviderHistory.map((row) => row.id), [...ids.slice(1)].reverse());
    const sameSessionRes = await post(chosen);
    assert.equal(sameSessionRes.status, 400);
    assert.equal((await sameSessionRes.json() as { code: string }).code, 'SAME_SESSION');
  } finally {
    await http.close();
    if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = CODEX_HOME;
    if (ANTIGRAVITY_CLI_DIR === undefined) delete process.env.ANTIGRAVITY_CLI_DIR;
    else process.env.ANTIGRAVITY_CLI_DIR = ANTIGRAVITY_CLI_DIR;
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('uses only a short meaningful user topic and rejects late native identity conflicts', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'transcript.jsonl');
  const preview = async (...lines: string[]) => {
    await fs.writeFile(file, lines.map((content) => JSON.stringify({ type: 'USER_INPUT', content })).join('\n'));
    return readSessionPreview('agy', 'local', file);
  };
  assert.equal(await preview('<USER_REQUEST>整理周报</USER_REQUEST><ADDITIONAL_METADATA>内部</ADDITIONAL_METADATA>',
    '<system-reminder>\n内部注入\n</system-reminder>', '收到', 'Authorization: Bearer dummysecret'), '整理周报');
  assert.equal(await preview('[项目群新消息 · 工程] 请求唤醒\n项目目录：PRIVATE\n- [20:31] [某人] 修复跳行'), '修复跳行');
  assert.equal(await preview('password=private', 'token: 123', 'FRIDAY_ACTOR_TOKEN=secret', 'https://a/?token=abc'), null);
  assert.equal(await preview('token is fake-test', '密钥是 fake-key', 'password:\nfake-secret'), null);
  assert.equal(await preview('已核对行号', '[系统静默交接通知]\n请读取内部文件\n- 私有数据'), '已核对行号');
  assert.equal(await preview('外观调整', '[项目群新消息 · 工程]\n请调用 send_group_message'), '外观调整');
  assert.equal(await preview('找回话题 0123456789abcdef0123456789abcdef'), '找回话题');
  assert.equal(await preview('🧭'.repeat(110)), '🧭'.repeat(79) + '…');
  await fs.appendFile(file, '\n' + JSON.stringify({ type: 'USER_INPUT', conversationId: 'other', content: 'wrong' }));
  await assert.rejects(readSessionPreview('agy', 'local', file), /标识不匹配/);
});

it('v3.5.20 supports same-provider resume/new-session, guards SAME_SESSION/SAME_PROVIDER, and returns unfiltered all-engine history with unavailableReason', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v3520-same-provider-'));
  const { db, agentsRepository, tasksRepository } = createTestEnvDb();
  const { CODEX_HOME, ANTIGRAVITY_CLI_DIR } = process.env;
  process.env.CODEX_HOME = path.join(root, 'codex-home');
  process.env.ANTIGRAVITY_CLI_DIR = path.join(root, 'agy-home');

  const agentId = 'v3520-owner';
  const nodeId = 'node-local-test';
  const codexSid1 = 'd0d00000-0000-4000-8000-000000000001';
  const codexSid2 = 'd0d00000-0000-4000-8000-000000000002';
  const codexSidCrossAccount = 'd0d00000-0000-4000-8000-000000000003';
  const codexSidMissing = 'd0d00000-0000-4000-8000-000000000004';
  const agySid1 = 'e0e00000-0000-4000-8000-000000000001';

  const stoppedCalls: Array<{ agentId: string; sessionId?: string | null; provider?: string | null }> = [];
  let tokenDelta = 1200;

  const service = createAgentsService({
    workbenchRoot: root,
    nodeId,
    agentsRepository,
    tasksRepository,
    switchFlushDelayMs: 0,
    listAllPtySnapshots: () => [],
    broadcast: () => undefined,
    isProviderInstalled: (provider) => provider === 'codex' || provider === 'agy',
    collectSessionTokens: async () => tokenDelta,
    stopManagedPtysForAgent: async (input) => {
      stoppedCalls.push(input);
      return { stoppedCount: 1, ptyKeys: ['fake-pty'] };
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/agents', createAgentsRouter(service));
  const http = await startServer(app);
  const apiBase = `${http.baseUrl}/api/agents/${agentId}`;

  const writeCodexRollout = async (
    sessionId: string,
    topic: string,
    extraMeta: Record<string, unknown> = {},
  ) => {
    const dir = path.join(process.env.CODEX_HOME!, 'sessions');
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `rollout-${sessionId}.jsonl`);
    await fs.writeFile(
      filePath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: sessionId, ...extraMeta } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: topic }] },
        }),
      ].join('\n'),
    );
    return filePath;
  };

  const writeAgyTranscript = async (sessionId: string, topic: string) => {
    const dir = path.join(process.env.ANTIGRAVITY_CLI_DIR!, 'brain', sessionId, '.system_generated', 'logs');
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, 'transcript.jsonl');
    await fs.writeFile(filePath, JSON.stringify({ type: 'USER_INPUT', content: topic }));
    return filePath;
  };

  try {
    await fs.mkdir(process.env.CODEX_HOME!, { recursive: true });
    // Active Codex account is acct-A; codexSidCrossAccount belongs to acct-B with account_scoped: true.
    await fs.writeFile(
      path.join(process.env.CODEX_HOME!, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'acct-A' } }),
    );
    const codexMcpSentinel = path.join(process.env.CODEX_HOME!, 'config.toml');
    await fs.writeFile(codexMcpSentinel, '# preserve active provider config\n');

    const pathCodex1 = await writeCodexRollout(codexSid1, '当前 Codex 主线任务', { account_scoped: true, account_id: 'acct-A' });
    const pathCodex2 = await writeCodexRollout(codexSid2, '另一条可续接 Codex 历史', { account_scoped: true, account_id: 'acct-A' });
    const pathCodexCross = await writeCodexRollout(codexSidCrossAccount, '他人账号隔离会话', { account_scoped: true, account_id: 'acct-B' });
    const pathCodexMissing = path.join(process.env.CODEX_HOME!, 'sessions', `rollout-${codexSidMissing}.jsonl`);
    const pathAgy1 = await writeAgyTranscript(agySid1, 'AGY 历史方案讨论');

    await service.createAgent({
      id: agentId,
      name: '工程 1 号',
      provider: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      sessionId: codexSid1,
      skipSessionBootstrap: true,
    });

    const histCodex2 = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'codex', sessionId: codexSid2, transcriptPath: pathCodex2,
      endedAt: '2026-12-18T10:00:00Z',
    });
    const histCodexCross = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'codex', sessionId: codexSidCrossAccount, transcriptPath: pathCodexCross,
      endedAt: '2026-12-18T11:00:00Z',
    });
    const histCodexMissing = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'codex', sessionId: codexSidMissing, transcriptPath: pathCodexMissing,
      endedAt: '2026-12-18T12:00:00Z',
    });
    const histAgy1 = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'agy', sessionId: agySid1, transcriptPath: pathAgy1,
      endedAt: '2026-12-18T13:00:00Z',
    });
    const histCodex1OldArchive = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'codex', sessionId: codexSid1, transcriptPath: pathCodex1,
      endedAt: '2026-12-18T09:00:00Z',
    });

    // 1. Unfiltered GET /session-history returns ALL engines with preview, canResume, and readable unavailableReason (no raw paths).
    const allRes = await fetch(`${apiBase}/session-history`);
    assert.equal(allRes.status, 200);
    const allBody = await allRes.json() as Awaited<ReturnType<typeof service.listAgentSessionHistory>>;
    assert.ok(!JSON.stringify(allBody).includes(root), 'session-history must not leak filesystem root paths');

    const byId = new Map(allBody.history.map((item) => [item.id, item]));
    assert.equal(byId.get(String(histAgy1.id))?.canResume, true);
    assert.equal(byId.get(String(histAgy1.id))?.preview, 'AGY 历史方案讨论');
    assert.equal(byId.get(String(histCodex2.id))?.canResume, true);
    assert.equal(byId.get(String(histCodex2.id))?.preview, '另一条可续接 Codex 历史');
    assert.equal(byId.get(String(histCodexCross.id))?.canResume, false);
    assert.match(byId.get(String(histCodexCross.id))?.unavailableReason ?? '', /account_scoped|跨账号/);
    assert.equal(byId.get(String(histCodexMissing.id))?.canResume, false);
    assert.ok((byId.get(String(histCodexMissing.id))?.unavailableReason ?? '').length > 0);
    assert.equal(byId.get(String(histCodex1OldArchive.id))?.canResume, false);
    assert.match(byId.get(String(histCodex1OldArchive.id))?.unavailableReason ?? '', /当前/);

    // 2. Same-provider with neither resumeHistoryId nor createNewSession keeps 400 SAME_PROVIDER.
    const sameProviderNoOpts = await fetch(`${apiBase}/switch-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetProvider: 'codex' }),
    });
    assert.equal(sameProviderNoOpts.status, 400);
    assert.equal((await sameProviderNoOpts.json() as { code: string }).code, 'SAME_PROVIDER');

    // 3. Passing both resumeHistoryId and createNewSession: true returns 400 INVALID_SWITCH_OPTIONS.
    const conflictOpts = await fetch(`${apiBase}/switch-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetProvider: 'codex', resumeHistoryId: String(histCodex2.id), createNewSession: true }),
    });
    assert.equal(conflictOpts.status, 400);
    assert.equal((await conflictOpts.json() as { code: string }).code, 'INVALID_SWITCH_OPTIONS');

    // 4. Same-provider selecting the currently active session returns 400 SAME_SESSION.
    const sameSessionRes = await fetch(`${apiBase}/switch-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetProvider: 'codex', resumeHistoryId: String(histCodex1OldArchive.id) }),
    });
    assert.equal(sameSessionRes.status, 400);
    assert.equal((await sameSessionRes.json() as { code: string }).code, 'SAME_SESSION');

    // 5. Attempting to resume an account_scoped cross-account Codex session is rejected with 422 AGENT_RESUME_UNAVAILABLE.
    const crossAccountRes = await fetch(`${apiBase}/switch-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetProvider: 'codex', resumeHistoryId: String(histCodexCross.id) }),
    });
    assert.equal(crossAccountRes.status, 422);
    assert.equal((await crossAccountRes.json() as { code: string }).code, 'AGENT_RESUME_UNAVAILABLE');

    // 6. Same-provider switch to another resumable Codex historical session succeeds, settles EXP, archives old session,
    // preserves model/effort when omitted, and does NOT touch active provider config.
    const switchSameRes = await fetch(`${apiBase}/switch-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetProvider: 'codex', resumeHistoryId: String(histCodex2.id) }),
    });
    assert.equal(switchSameRes.status, 200);
    const switchSameBody = await switchSameRes.json() as {
      ok: boolean;
      previousSessionId: string | null;
      historyRecord: { sessionId: string } | null;
      agent: { provider: string; sessionId: string | null; model: string | null; reasoningEffort: string | null; expTokens: number };
    };
    assert.equal(switchSameBody.ok, true);
    assert.equal(switchSameBody.agent.provider, 'codex');
    assert.equal(switchSameBody.agent.sessionId, codexSid2);
    assert.equal(switchSameBody.agent.model, 'gpt-5.4');
    assert.equal(switchSameBody.agent.reasoningEffort, 'high');
    assert.ok(switchSameBody.agent.expTokens >= 1200);
    assert.equal(switchSameBody.previousSessionId, codexSid1);
    assert.equal(switchSameBody.historyRecord?.sessionId, codexSid1);
    assert.equal(stoppedCalls.length, 1);
    assert.equal(agentsRepository.getPendingHandoff(agentId)?.pendingHandoffPath ?? null, null);
    assert.ok((await fs.readFile(codexMcpSentinel, 'utf8')).includes('# preserve active provider config'));

    // 7. Same-provider createNewSession: true works even if the active transcript was deleted (escape hatch!),
    // archives active session, clears sessionId, and applies requested model/reasoningEffort.
    await fs.unlink(pathCodex2);
    tokenDelta = 1800;
    const createNewRes = await fetch(`${apiBase}/switch-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetProvider: 'codex',
        createNewSession: true,
        model: 'o3',
        reasoningEffort: 'medium',
      }),
    });
    assert.equal(createNewRes.status, 200);
    const createNewBody = await createNewRes.json() as {
      ok: boolean;
      previousSessionId: string | null;
      historyRecord: { sessionId: string } | null;
      agent: { provider: string; sessionId: string | null; model: string | null; reasoningEffort: string | null };
    };
    assert.equal(createNewBody.ok, true);
    assert.equal(createNewBody.agent.provider, 'codex');
    assert.equal(createNewBody.agent.sessionId, null);
    assert.equal(createNewBody.agent.model, 'o3');
    assert.equal(createNewBody.agent.reasoningEffort, 'medium');
    assert.equal(createNewBody.previousSessionId, codexSid2);
    assert.equal(createNewBody.historyRecord?.sessionId, codexSid2);
    assert.equal(stoppedCalls.length, 2);
  } finally {
    await http.close();
    if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = CODEX_HOME;
    if (ANTIGRAVITY_CLI_DIR === undefined) delete process.env.ANTIGRAVITY_CLI_DIR;
    else process.env.ANTIGRAVITY_CLI_DIR = ANTIGRAVITY_CLI_DIR;
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('per-session model & reasoningEffort binding: archives, auto-restores, honors overrides, and handles legacy rows', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-session-model-binding-'));
  const { db, agentsRepository, tasksRepository } = createTestEnvDb();
  const { CODEX_HOME, ANTIGRAVITY_CLI_DIR } = process.env;
  process.env.CODEX_HOME = path.join(root, 'codex-home');
  process.env.ANTIGRAVITY_CLI_DIR = path.join(root, 'agy-home');

  const agentId = 'session-model-worker';
  const nodeId = 'node-local-test';
  const codexSidA = 'a1a10000-0000-4000-8000-000000000001';
  const codexSidB = 'a1a10000-0000-4000-8000-000000000002';
  const codexSidNoEffort = 'a1a10000-0000-4000-8000-000000000003';
  const codexSidLegacy = 'a1a10000-0000-4000-8000-000000000004';
  const agySid1 = 'b2b20000-0000-4000-8000-000000000001';
  const agySidLegacy = 'b2b20000-0000-4000-8000-000000000002';

  const service = createAgentsService({
    workbenchRoot: root,
    nodeId,
    agentsRepository,
    tasksRepository,
    switchFlushDelayMs: 0,
    listAllPtySnapshots: () => [],
    broadcast: () => undefined,
    isProviderInstalled: (provider) => provider === 'codex' || provider === 'agy',
    collectSessionTokens: async () => 500,
    stopManagedPtysForAgent: async () => ({ stoppedCount: 1, ptyKeys: ['fake-pty'] }),
  });

  const app = express();
  app.use(express.json());
  app.use('/api/agents', createAgentsRouter(service));
  const http = await startServer(app);
  const apiBase = `${http.baseUrl}/api/agents/${agentId}`;

  const writeCodexRollout = async (sessionId: string, topic: string) => {
    const dir = path.join(process.env.CODEX_HOME!, 'sessions');
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `rollout-${sessionId}.jsonl`);
    await fs.writeFile(
      filePath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: sessionId } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: topic }] },
        }),
      ].join('\n'),
    );
    return filePath;
  };

  const writeAgyTranscript = async (sessionId: string, topic: string) => {
    const dir = path.join(process.env.ANTIGRAVITY_CLI_DIR!, 'brain', sessionId, '.system_generated', 'logs');
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, 'transcript.jsonl');
    await fs.writeFile(filePath, JSON.stringify({ type: 'USER_INPUT', content: topic }));
    return filePath;
  };

  type SwitchResponse = {
    ok: boolean;
    historyRecord: {
      id: string;
      sessionId: string;
      model: string | null;
      reasoningEffort: string | null;
      serviceTier: string | null;
    } | null;
    agent: {
      provider: string;
      sessionId: string | null;
      model: string | null;
      reasoningEffort: string | null;
      serviceTier: string | null;
    };
  };

  const postSwitch = async (body: Record<string, unknown>): Promise<SwitchResponse> => {
    const res = await fetch(`${apiBase}/switch-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `expected 200 from switch-provider for ${JSON.stringify(body)}`);
    return await res.json() as SwitchResponse;
  };

  try {
    await writeCodexRollout(codexSidA, 'Codex A 主线任务');
    const pathCodexB = await writeCodexRollout(codexSidB, 'Codex B 调研分支');
    const pathCodexNoEffort = await writeCodexRollout(codexSidNoEffort, 'Codex C 无强度模型会话');
    const pathCodexLegacy = await writeCodexRollout(codexSidLegacy, 'Codex Legacy 历史记录');
    const pathAgy1 = await writeAgyTranscript(agySid1, 'AGY 架构讨论');
    const pathAgyLegacy = await writeAgyTranscript(agySidLegacy, 'AGY Legacy 历史记录');

    await service.createAgent({
      id: agentId,
      name: '工程 1 号',
      provider: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'xhigh',
      sessionId: codexSidA,
      skipSessionBootstrap: true,
    });

    const histCodexB = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'codex', sessionId: codexSidB,
      model: 'o3', reasoningEffort: 'medium',
      transcriptPath: pathCodexB, endedAt: '2026-12-19T10:00:00Z',
    });
    const histCodexNoEffort = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'codex', sessionId: codexSidNoEffort,
      model: 'gpt-5.3-codex', reasoningEffort: null,
      transcriptPath: pathCodexNoEffort, endedAt: '2026-12-19T10:05:00Z',
    });
    const histCodexLegacy = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'codex', sessionId: codexSidLegacy,
      transcriptPath: pathCodexLegacy, endedAt: '2026-12-19T10:10:00Z',
    });
    const histAgy1 = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'agy', sessionId: agySid1,
      model: 'gemini-4-carbon', reasoningEffort: 'high',
      transcriptPath: pathAgy1, endedAt: '2026-12-19T10:15:00Z',
    });
    const histAgyLegacy = agentsRepository.insertAgentSessionHistory({
      agentId, nodeId, provider: 'agy', sessionId: agySidLegacy,
      transcriptPath: pathAgyLegacy, endedAt: '2026-12-19T10:20:00Z',
    });

    // 1. Same-engine switch A -> B archives A's model/effort and auto-restores B's model/effort.
    const toB = await postSwitch({ targetProvider: 'codex', resumeHistoryId: String(histCodexB.id) });
    assert.equal(toB.historyRecord?.sessionId, codexSidA);
    assert.equal(toB.historyRecord?.model, 'gpt-5.4');
    assert.equal(toB.historyRecord?.reasoningEffort, 'xhigh');
    assert.equal(toB.agent.sessionId, codexSidB);
    assert.equal(toB.agent.model, 'o3');
    assert.equal(toB.agent.reasoningEffort, 'medium');
    const archivedAId = toB.historyRecord!.id;

    // 2. Both unfiltered and provider-filtered GET /session-history expose model & reasoningEffort.
    const unfilteredHistory = await (await fetch(`${apiBase}/session-history`)).json() as Awaited<
      ReturnType<typeof service.listAgentSessionHistory>
    >;
    const archivedAItem = unfilteredHistory.history.find((item) => item.id === archivedAId);
    assert.equal(archivedAItem?.model, 'gpt-5.4');
    assert.equal(archivedAItem?.reasoningEffort, 'xhigh');

    const codexHistory = await (await fetch(`${apiBase}/session-history?provider=codex`)).json() as Awaited<
      ReturnType<typeof service.listAgentSessionHistory>
    >;
    const codexAItem = codexHistory.history.find((item) => item.id === archivedAId);
    assert.equal(codexAItem?.model, 'gpt-5.4');
    assert.equal(codexAItem?.reasoningEffort, 'xhigh');

    // 3. Same-engine switch B -> A auto-restores A's model/effort and archives B without cross-contamination.
    const backToA = await postSwitch({ targetProvider: 'codex', resumeHistoryId: archivedAId });
    assert.equal(backToA.historyRecord?.sessionId, codexSidB);
    assert.equal(backToA.historyRecord?.model, 'o3');
    assert.equal(backToA.historyRecord?.reasoningEffort, 'medium');
    assert.equal(backToA.agent.sessionId, codexSidA);
    assert.equal(backToA.agent.model, 'gpt-5.4');
    assert.equal(backToA.agent.reasoningEffort, 'xhigh');
    const archivedBId = backToA.historyRecord!.id;

    // 4. Resuming a new-format row that saved a model with reasoningEffort: null does NOT leak current session's effort.
    const toNoEffort = await postSwitch({ targetProvider: 'codex', resumeHistoryId: String(histCodexNoEffort.id) });
    assert.equal(toNoEffort.agent.sessionId, codexSidNoEffort);
    assert.equal(toNoEffort.agent.model, 'gpt-5.3-codex');
    assert.equal(toNoEffort.agent.reasoningEffort, null);
    const archivedA2Id = toNoEffort.historyRecord!.id;

    // 5. Cross-engine resume (codex -> agy with saved model/effort) restores AGY's model/effort,
    //    and cross-engine resume back (agy -> codex A) restores Codex A's model/effort.
    const toAgy = await postSwitch({
      targetProvider: 'agy',
      resumeHistoryId: String(histAgy1.id),
      generateHandoff: false,
    });
    assert.equal(toAgy.historyRecord?.sessionId, codexSidNoEffort);
    assert.equal(toAgy.historyRecord?.model, 'gpt-5.3-codex');
    assert.equal(toAgy.historyRecord?.reasoningEffort, null);
    assert.equal(toAgy.agent.provider, 'agy');
    assert.equal(toAgy.agent.sessionId, agySid1);
    assert.equal(toAgy.agent.model, 'gemini-4-carbon');
    assert.equal(toAgy.agent.reasoningEffort, 'high');

    const crossBackToA = await postSwitch({
      targetProvider: 'codex',
      resumeHistoryId: archivedA2Id,
      generateHandoff: false,
    });
    assert.equal(crossBackToA.historyRecord?.sessionId, agySid1);
    assert.equal(crossBackToA.historyRecord?.model, 'gemini-4-carbon');
    assert.equal(crossBackToA.historyRecord?.reasoningEffort, 'high');
    assert.equal(crossBackToA.agent.provider, 'codex');
    assert.equal(crossBackToA.agent.sessionId, codexSidA);
    assert.equal(crossBackToA.agent.model, 'gpt-5.4');
    assert.equal(crossBackToA.agent.reasoningEffort, 'xhigh');
    const archivedAgyId = crossBackToA.historyRecord!.id;

    // 6. Explicit overrides on resume:
    // 6a. Switching to a DIFFERENT explicit model without reasoningEffort clears effort to null (no stale mismatch).
    const overrideModelOnly = await postSwitch({
      targetProvider: 'codex',
      resumeHistoryId: archivedBId,
      model: 'gpt-5.4',
    });
    assert.equal(overrideModelOnly.agent.sessionId, codexSidB);
    assert.equal(overrideModelOnly.agent.model, 'gpt-5.4');
    assert.equal(overrideModelOnly.agent.reasoningEffort, null);
    const archivedA3Id = overrideModelOnly.historyRecord!.id;

    // 6b. Passing the SAME model as resume without reasoningEffort preserves resume's reasoningEffort.
    const overrideSameModel = await postSwitch({
      targetProvider: 'codex',
      resumeHistoryId: archivedA3Id,
      model: 'gpt-5.4',
    });
    assert.equal(overrideSameModel.agent.sessionId, codexSidA);
    assert.equal(overrideSameModel.agent.model, 'gpt-5.4');
    assert.equal(overrideSameModel.agent.reasoningEffort, 'xhigh');

    // 6c. Explicit reasoningEffort: null clears resumed session's effort while keeping its model.
    const archivedB2Id = overrideSameModel.historyRecord!.id;
    const clearEffortOverride = await postSwitch({
      targetProvider: 'agy',
      resumeHistoryId: archivedAgyId,
      reasoningEffort: null,
      generateHandoff: false,
    });
    assert.equal(clearEffortOverride.agent.provider, 'agy');
    assert.equal(clearEffortOverride.agent.sessionId, agySid1);
    assert.equal(clearEffortOverride.agent.model, 'gemini-4-carbon');
    assert.equal(clearEffortOverride.agent.reasoningEffort, null);

    // 6d. Explicit model + reasoningEffort override both values.
    const overrideBoth = await postSwitch({
      targetProvider: 'codex',
      resumeHistoryId: archivedB2Id,
      model: 'o3',
      reasoningEffort: 'low',
      generateHandoff: false,
    });
    assert.equal(overrideBoth.agent.provider, 'codex');
    assert.equal(overrideBoth.agent.sessionId, codexSidB);
    assert.equal(overrideBoth.agent.model, 'o3');
    assert.equal(overrideBoth.agent.reasoningEffort, 'low');

    // 7. Legacy rows (model: null, reasoning_effort: null):
    // 7a. Same-engine resume falls back to existing model/effort smoothly.
    const legacySameEngine = await postSwitch({
      targetProvider: 'codex',
      resumeHistoryId: String(histCodexLegacy.id),
    });
    assert.equal(legacySameEngine.agent.sessionId, codexSidLegacy);
    assert.equal(legacySameEngine.agent.model, 'o3');
    assert.equal(legacySameEngine.agent.reasoningEffort, 'low');

    // 7b. Cross-engine resume of legacy row falls back to null/null cleanly.
    const legacyCrossEngine = await postSwitch({
      targetProvider: 'agy',
      resumeHistoryId: String(histAgyLegacy.id),
      generateHandoff: false,
    });
    assert.equal(legacyCrossEngine.agent.provider, 'agy');
    assert.equal(legacyCrossEngine.agent.sessionId, agySidLegacy);
    assert.equal(legacyCrossEngine.agent.model, null);
    assert.equal(legacyCrossEngine.agent.reasoningEffort, null);

    // 8. Creating a new session preserves archived history rows intact and applies explicit values.
    const createNew = await postSwitch({
      targetProvider: 'agy',
      createNewSession: true,
      model: 'gemini-4-neon',
      reasoningEffort: null,
    });
    assert.equal(createNew.agent.sessionId, null);
    assert.equal(createNew.agent.model, 'gemini-4-neon');
    assert.equal(createNew.agent.reasoningEffort, null);
    const archivedAgyLatest = agentsRepository
      .listAgentSessionHistory({ agentId, nodeId, limit: 50 })
      .find((row) => String(row.id) === archivedAgyId);
    assert.equal(archivedAgyLatest?.model, 'gemini-4-carbon');
    assert.equal(archivedAgyLatest?.reasoningEffort, 'high');

    // 9. v3.5.22 Codex serviceTier persistence: createNewSession, PATCH update, archive, restore, override & cross-engine clear.
    const codexSidFast = 'a1a10000-0000-4000-8000-000000000099';
    await writeCodexRollout(codexSidFast, 'Codex Fast session');
    const createFastNew = await postSwitch({
      targetProvider: 'codex',
      createNewSession: true,
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      serviceTier: 'priority',
      generateHandoff: false,
    });
    assert.equal(createFastNew.agent.provider, 'codex');
    assert.equal(createFastNew.agent.serviceTier, 'priority');

    // Bind native session and archive into resumable history via switching to a fresh Standard session.
    agentsRepository.updateAgent(agentId, { sessionId: codexSidFast });
    const switchToStandardNew = await postSwitch({
      targetProvider: 'codex',
      createNewSession: true,
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      serviceTier: 'default',
      generateHandoff: false,
    });
    assert.equal(switchToStandardNew.agent.serviceTier, 'default');
    assert.equal(switchToStandardNew.historyRecord?.sessionId, codexSidFast);
    assert.equal(switchToStandardNew.historyRecord?.serviceTier, 'priority');
    const fastHistId = switchToStandardNew.historyRecord!.id;

    // PATCH same-engine serviceTier and verify invalid serviceTier rejected with 400.
    const patchStandardRes = await fetch(apiBase, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serviceTier: null }),
    });
    assert.equal(patchStandardRes.status, 200);
    const patchStandardBody = (await patchStandardRes.json()) as { agent: { serviceTier: string | null } };
    assert.equal(patchStandardBody.agent.serviceTier, null);

    const badTierRes = await fetch(apiBase, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serviceTier: '--bad;cmd' }),
    });
    assert.equal(badTierRes.status, 400);

    // Resume archived Fast session without passing serviceTier -> restores 'priority'.
    const resumedFast = await postSwitch({
      targetProvider: 'codex',
      resumeHistoryId: fastHistId,
      generateHandoff: false,
    });
    assert.equal(resumedFast.agent.sessionId, codexSidFast);
    assert.equal(resumedFast.agent.serviceTier, 'priority');

    // Legacy v3.5.21 Codex history row (model/effort set, service_tier NULL) resumed on same engine
    // inherits existing 'priority'; cross-engine switch to AGY clears serviceTier to null.
    const codexSidLegacyTier = 'a1a10000-0000-4000-8000-000000000098';
    const pathCodexLegacyTier = await writeCodexRollout(codexSidLegacyTier, 'Codex v3.5.21 legacy tier row');
    const histCodexLegacyTier = agentsRepository.insertAgentSessionHistory({
      agentId,
      nodeId,
      provider: 'codex',
      sessionId: codexSidLegacyTier,
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      transcriptPath: pathCodexLegacyTier,
      endedAt: '2026-12-20T09:00:00Z',
    });
    assert.equal(histCodexLegacyTier.serviceTier, null);

    const legacySameTier = await postSwitch({
      targetProvider: 'codex',
      resumeHistoryId: String(histCodexLegacyTier.id),
      generateHandoff: false,
    });
    assert.equal(legacySameTier.agent.serviceTier, 'priority');

    const crossEngineClearTier = await postSwitch({
      targetProvider: 'agy',
      createNewSession: true,
      generateHandoff: false,
    });
    assert.equal(crossEngineClearTier.agent.serviceTier, null);
  } finally {
    await http.close();
    if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = CODEX_HOME;
    if (ANTIGRAVITY_CLI_DIR === undefined) delete process.env.ANTIGRAVITY_CLI_DIR;
    else process.env.ANTIGRAVITY_CLI_DIR = ANTIGRAVITY_CLI_DIR;
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

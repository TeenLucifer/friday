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
  HANDOFF_END_MARKER,
  HANDOFF_START_MARKER,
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

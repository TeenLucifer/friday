import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, type TestContext } from 'node:test';

import express from 'express';

import type { NodeRuntimeHealthSnapshot } from '@shared/runtime-ops-contract.js';
import {
  FRIDAY_ACTOR_TOKEN_ENV,
  getOrCreateLocalDispatchToken,
  verifyMcpActorToken,
} from '@/modules/auth/index.js';
import { getDefaultLocalPeerId } from '@/modules/database/index.js';
import { createNodesRouter } from '@/modules/nodes/index.js';
import {
  createDec2026SyncCoalescer,
  dispatchManagedPtySession,
  FRIDAY_HEADLESS_DISPATCH_ENV,
  getHeadlessRuntimeBridge,
  getLiveManagedAgentSessionStatus,
  ptySessionsMap,
  registerHeadlessRuntimeBridge,
  registerQuotaLaunchEnvProvider,
  shutdownManagedPtys,
  subscribeManagedPtyLifecycle,
  type ManagedPtyLifecycleEvent,
  type PtySessionEntry,
} from '@/modules/websocket/index.js';
import { getPathEnvKey } from '@/shared/cli-paths.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { FRIDAY_SERVER_URL_ENV } from '@/shared/friday-cli-bin.js';

import {
  createDefaultHeadlessPoolService,
  type HeadlessPoolService,
} from '../index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  assert.fail(`Condition was not met within ${timeoutMs}ms`);
}

async function readJsonlFile(filePath: string): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function writeFakeClaudeStreamJsonCli(tmpDir: string): Promise<{
  scriptPath: string;
  logPath: string;
}> {
  const scriptPath = path.join(tmpDir, 'fake-claude-e2e.mjs');
  const logPath = path.join(tmpDir, 'fake-claude-e2e.jsonl');
  const source = `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
const writeLog = (rec) => fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...rec }) + '\\n', 'utf8');

writeLog({
  event: 'boot',
  args: process.argv.slice(2),
  cwd: process.cwd(),
  actorToken: process.env.FRIDAY_ACTOR_TOKEN || null,
  serverUrl: process.env.FRIDAY_SERVER_URL || null,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || null,
  pathHead: (process.env[pathKey] || '').split(process.platform === 'win32' ? ';' : ':')[0] || null,
});

let turnSeq = 0;
let ignoreStdinClose = false;
const sessionId = 'sess-e2e-claude-001';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  turnSeq += 1;
  const prompt = parsed?.message?.content || '';
  writeLog({ event: 'turn', turnSeq, prompt });

  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\\n');
  if (prompt.includes('HOLD_FOR_GRACEFUL_SIGTERM')) {
    ignoreStdinClose = true;
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'flushing...' } }) + '\\n');
    return;
  }
  if (prompt.includes('HOLD_FOR_HEALTH_CHECK')) {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'busy...' } }) + '\\n');
    return;
  }

  setTimeout(() => {
    process.stdout.write(
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: 'Assistant internal text that must never auto-write to chat DB' },
      }) + '\\n',
    );
    process.stdout.write(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
      }) + '\\n',
    );
  }, 40);
});

rl.on('close', () => {
  writeLog({ event: 'stdin_eof' });
  if (!ignoreStdinClose) {
    process.exit(0);
  }
});

process.on('SIGTERM', () => {
  writeLog({ event: 'sigterm' });
  setTimeout(() => {
    writeLog({ event: 'graceful_exit_after_sigterm' });
    process.exit(0);
  }, 60);
});
`;
  await fs.writeFile(scriptPath, source, 'utf8');
  return { scriptPath, logPath };
}

async function writeFakeCodexAppServerCli(tmpDir: string): Promise<{
  scriptPath: string;
  logPath: string;
}> {
  const scriptPath = path.join(tmpDir, 'fake-codex-e2e.mjs');
  const logPath = path.join(tmpDir, 'fake-codex-e2e.jsonl');
  const source = `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
const writeLog = (rec) => fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...rec }) + '\\n', 'utf8');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

writeLog({
  event: 'boot',
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME || null,
  actorToken: process.env.FRIDAY_ACTOR_TOKEN || null,
  serverUrl: process.env.FRIDAY_SERVER_URL || null,
  pathHead: (process.env[pathKey] || '').split(process.platform === 'win32' ? ';' : ':')[0] || null,
});

const threadId = 'thr_e2e_codex_001';
let turnSeq = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  writeLog({ event: 'rpc', method: msg.method || null, params: msg.params || null });

  if (msg.method === 'initialize') {
    emit({
      id: msg.id,
      result: {
        userAgent: 'friday-workbench/0.180.0',
        codexHome: process.env.CODEX_HOME || '/fake/codex',
        platformFamily: 'unix',
        platformOs: 'macos',
      },
    });
    return;
  }
  if (msg.method === 'initialized') {
    return;
  }
  if (msg.method === 'thread/start') {
    emit({
      id: msg.id,
      result: {
        thread: { id: threadId, cwd: msg.params?.cwd || process.cwd() },
        approvalPolicy: msg.params?.approvalPolicy || 'never',
      },
    });
    return;
  }
  if (msg.method === 'turn/start') {
    turnSeq += 1;
    const turnId = 'turn_e2e_' + turnSeq;
    emit({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', error: null } } });
    setTimeout(() => {
      emit({
        method: 'item/completed',
        params: { threadId, turnId, item: { id: 'msg_' + turnSeq, type: 'agentMessage' } },
      });
      emit({
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'completed', error: null } },
      });
    }, 35);
  }
});

rl.on('close', () => {
  writeLog({ event: 'stdin_eof' });
  process.exit(0);
});

process.on('SIGTERM', () => {
  writeLog({ event: 'sigterm' });
  setTimeout(() => {
    writeLog({ event: 'graceful_exit_after_sigterm' });
    process.exit(0);
  }, 60);
});
`;
  await fs.writeFile(scriptPath, source, 'utf8');
  return { scriptPath, logPath };
}

function createFakeInteractivePtyEntry(ptyKey: string, pid: number): PtySessionEntry {
  const now = Date.now() - 60_000;
  return {
    ptyKey,
    pty: {
      pid,
      cols: 120,
      rows: 36,
      process: 'fake-pty',
      handleFlowControl: false,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      resize: () => undefined,
      clear: () => undefined,
      write: () => undefined,
      pause: () => undefined,
      resume: () => undefined,
      kill: () => undefined,
    } as never,
    ws: null,
    clients: new Set(),
    sharedClients: new Set(),
    clientMeta: new Map(),
    viewportOwnerWs: null,
    viewportOwnerClientId: null,
    buffer: [],
    bufferBytes: 0,
    projectPath: '/tmp/fake-interactive-pty',
    provider: 'claude',
    sessionId: 'sess-interactive-pty-1',
    providerSessionId: 'sess-interactive-pty-1',
    pendingClaudeSessionId: null,
    sessionIdPrefix: null,
    taskId: 'proj-health',
    agentId: 'agent-interactive-1',
    createdAt: now,
    lastOutputAt: now,
    lastUserInputAt: null,
    hasUnsubmittedUserInput: false,
    lastDispatchedAt: null,
    activeChannelId: null,
    pendingInjection: false,
    lastInjectionCompletedAt: null,
    exited: false,
    hibernating: false,
    tuiStarted: true,
    onDataHooks: new Set(),
    externalLockDetected: false,
    externalLockNotified: false,
    busyStartedAt: null,
    lastClaudeStatusUpdatedAt: null,
    activityBuffer: '',
    claudeColorScheme: null,
    pendingOutput: '',
    pendingOutputTimer: null,
    pendingOutputStartedAt: 0,
    cursorHiddenDuringCoalesce: false,
    lastOutputSentAt: 0,
    syncCoalescer: createDec2026SyncCoalescer({ onEmit: () => undefined }),
  };
}

const activePools: HeadlessPoolService[] = [];
const activeUnregisters: Array<() => void> = [];
const tempDirs: string[] = [];
const savedHeadlessDispatchEnv = process.env[FRIDAY_HEADLESS_DISPATCH_ENV];

afterEach(async () => {
  while (activeUnregisters.length > 0) {
    try {
      activeUnregisters.pop()!();
    } catch {
      // Best-effort cleanup.
    }
  }
  registerHeadlessRuntimeBridge(null);
  while (activePools.length > 0) {
    await activePools.pop()!.shutdownAll().catch(() => undefined);
  }
  shutdownManagedPtys();
  ptySessionsMap.clear();
  if (savedHeadlessDispatchEnv === undefined) {
    delete process.env[FRIDAY_HEADLESS_DISPATCH_ENV];
  } else {
    process.env[FRIDAY_HEADLESS_DISPATCH_ENV] = savedHeadlessDispatchEnv;
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('FRIDAY v3.7.1 Phase 2 E2E composition root wiring (zero mock bridge)', () => {
  it('wires real dispatchManagedPtySession -> default headlessPool -> fake claude stream-json with actor env, matching turn_idle ptyKey, and warm reuse', async () => {
    delete process.env[FRIDAY_HEADLESS_DISPATCH_ENV];
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-e2e-claude-'));
    tempDirs.push(tmpDir);
    const agentWorkspace = path.join(tmpDir, 'agents', 'agent-e2e-claude');
    const isolatedClaudeConfig = path.join(tmpDir, 'isolated-claude-config');
    await fs.mkdir(agentWorkspace, { recursive: true });
    await fs.mkdir(isolatedClaudeConfig, { recursive: true });

    const { scriptPath, logPath } = await writeFakeClaudeStreamJsonCli(tmpDir);

    const pool = createDefaultHeadlessPoolService({
      idleTtlMs: 30_000,
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [scriptPath] }),
      },
    });
    activePools.push(pool);
    assert.equal(pool.hasRunnerFactory('claude'), true);
    assert.equal(pool.hasRunnerFactory('agy'), true);
    assert.equal(pool.hasRunnerFactory('codex'), true);

    activeUnregisters.push(registerHeadlessRuntimeBridge(pool));
    assert.equal(getHeadlessRuntimeBridge(), pool);

    activeUnregisters.push(
      registerQuotaLaunchEnvProvider((provider) =>
        provider === 'claude'
          ? {
              provider: 'claude',
              accountId: 'acct-claude-1',
              identityKey: 'id-claude-1',
              revision: 1,
              kind: 'official',
              model: null,
              set: { CLAUDE_CONFIG_DIR: isolatedClaudeConfig },
              unset: [],
            }
          : null,
      ),
    );

    const lifecycleEvents: ManagedPtyLifecycleEvent[] = [];
    activeUnregisters.push(
      subscribeManagedPtyLifecycle((event) => {
        lifecycleEvents.push(event);
      }),
    );

    const boundSessions: string[] = [];
    let persistedSessionId: string | null = null;
    const deps = {
      resolveProviderSessionId: (sid: string) => sid,
      getLocalNodeId: () => 'node-e2e-local',
      ensureClaudeProjectTrusted: () => true,
      hasClaudeSessionTranscript: () => true,
      getAgentById: (agentId: string) =>
        agentId === 'agent-e2e-claude'
          ? {
              id: 'agent-e2e-claude',
              nodeId: 'node-e2e-local',
              status: 'active',
              provider: 'claude',
              sessionId: persistedSessionId,
              workspaceDir: agentWorkspace,
              isCoordinator: false,
            }
          : null,
    };

    const firstRes = dispatchManagedPtySession(
      {
        taskId: 'proj-e2e',
        agentId: 'agent-e2e-claude',
        activeChannelId: 'project:e2e:chan-1',
        provider: 'claude',
        prompt: '请使用 friday chat send 回复项目进展',
        cwd: agentWorkspace,
        bypassPermissions: true,
        onSessionBound: (sid) => {
          persistedSessionId = sid;
          boundSessions.push(sid);
        },
      },
      deps,
    );

    assert.equal(firstRes.status, 'created');
    assert.equal(firstRes.ptyKey, 'headless:claude:agent:agent-e2e-claude');
    assert.equal(ptySessionsMap.size, 0, 'headless dispatch must not spawn an interactive PTY');

    await waitForCondition(() => lifecycleEvents.some((e) => e.type === 'turn_idle'));
    assert.deepEqual(boundSessions, ['sess-e2e-claude-001']);

    const idleEvent = lifecycleEvents.find((e) => e.type === 'turn_idle');
    assert.ok(idleEvent);
    assert.equal(
      idleEvent.ptyKey,
      firstRes.ptyKey,
      'turn_idle lifecycle event ptyKey must exactly match dispatchManagedPtySession result.ptyKey',
    );
    assert.equal(idleEvent.turnOutcome, 'completed');
    assert.equal(idleEvent.sessionId, 'sess-e2e-claude-001');

    const liveStatus = getLiveManagedAgentSessionStatus({
      agentId: 'agent-e2e-claude',
      provider: 'claude',
      sessionId: 'sess-e2e-claude-001',
    });
    assert.equal(liveStatus.alive, true);
    assert.equal(liveStatus.busy, false);

    // Verify full isolated environment propagation into the real child process.
    const logs = await readJsonlFile(logPath);
    const boot = logs.find((entry) => entry.event === 'boot');
    assert.ok(boot);
    assert.equal(boot.claudeConfigDir, isolatedClaudeConfig);
    assert.ok(typeof boot.serverUrl === 'string' && boot.serverUrl.startsWith('http://127.0.0.1:'));
    assert.equal(boot.pathHead, path.join(resolveFridayDataDir(), 'bin'));

    assert.equal(typeof boot.actorToken, 'string');
    const verified = verifyMcpActorToken(boot.actorToken as string, getOrCreateLocalDispatchToken());
    assert.ok(verified, `Expected valid signed ${FRIDAY_ACTOR_TOKEN_ENV} token in headless child env`);
    assert.equal(verified.agentId, 'agent-e2e-claude');
    assert.equal(verified.peerId, getDefaultLocalPeerId());

    // Second dispatch reuses the warm idle runner (same PID, zero second spawn).
    const firstPid = boot.pid;
    const secondRes = dispatchManagedPtySession(
      {
        taskId: 'proj-e2e',
        agentId: 'agent-e2e-claude',
        activeChannelId: 'project:e2e:chan-1',
        provider: 'claude',
        sessionId: 'sess-e2e-claude-001',
        prompt: '第二轮复用同一个无头进程',
        cwd: agentWorkspace,
        bypassPermissions: true,
      },
      deps,
    );
    assert.equal(secondRes.status, 'reused');
    assert.equal(secondRes.ptyKey, firstRes.ptyKey);

    await waitForCondition(() => lifecycleEvents.filter((e) => e.type === 'turn_idle').length === 2);
    const updatedLogs = await readJsonlFile(logPath);
    assert.equal(updatedLogs.filter((entry) => entry.event === 'boot').length, 1);
    assert.equal(updatedLogs.filter((entry) => entry.event === 'turn').length, 2);
    assert.equal(updatedLogs[0]?.pid, firstPid);
  });

  it('wires real dispatchManagedPtySession -> default headlessPool -> real CodexAppServerRunner -> fake codex app-server v2', async () => {
    delete process.env[FRIDAY_HEADLESS_DISPATCH_ENV];
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-e2e-codex-'));
    tempDirs.push(tmpDir);
    const agentWorkspace = path.join(tmpDir, 'agents', 'agent-e2e-codex');
    const isolatedCodexHome = path.join(tmpDir, 'isolated-codex-home');
    await fs.mkdir(agentWorkspace, { recursive: true });
    await fs.mkdir(isolatedCodexHome, { recursive: true });

    const { scriptPath, logPath } = await writeFakeCodexAppServerCli(tmpDir);

    const pool = createDefaultHeadlessPoolService({
      idleTtlMs: 30_000,
      codexOptions: {
        commandLine: [process.execPath, scriptPath],
      },
    });
    activePools.push(pool);
    activeUnregisters.push(registerHeadlessRuntimeBridge(pool));

    activeUnregisters.push(
      registerQuotaLaunchEnvProvider((provider) =>
        provider === 'codex'
          ? {
              provider: 'codex',
              accountId: 'acct-codex-1',
              identityKey: 'id-codex-1',
              revision: 1,
              kind: 'official',
              model: null,
              set: { CODEX_HOME: isolatedCodexHome },
              unset: [],
            }
          : null,
      ),
    );

    const lifecycleEvents: ManagedPtyLifecycleEvent[] = [];
    activeUnregisters.push(
      subscribeManagedPtyLifecycle((event) => {
        lifecycleEvents.push(event);
      }),
    );

    const boundSessions: string[] = [];
    const dispatchRes = dispatchManagedPtySession(
      {
        taskId: 'proj-codex',
        agentId: 'agent-e2e-codex',
        activeChannelId: 'project:e2e:codex-chan',
        provider: 'codex',
        prompt: '运行 codex app-server 端到端回合',
        cwd: agentWorkspace,
        bypassPermissions: true,
        onSessionBound: (sid) => boundSessions.push(sid),
      },
      {
        resolveProviderSessionId: (sid) => sid,
        getLocalNodeId: () => 'node-e2e-local',
        ensureCodexProjectTrusted: () => true,
        getAgentById: (agentId) =>
          agentId === 'agent-e2e-codex'
            ? {
                id: 'agent-e2e-codex',
                nodeId: 'node-e2e-local',
                status: 'active',
                provider: 'codex',
                sessionId: null,
                workspaceDir: agentWorkspace,
                isCoordinator: false,
                model: 'gpt-5.4',
                reasoningEffort: 'high',
                serviceTier: 'fast',
              }
            : null,
      },
    );

    assert.equal(dispatchRes.status, 'created');
    assert.equal(dispatchRes.ptyKey, 'headless:codex:agent:agent-e2e-codex');

    await waitForCondition(() => lifecycleEvents.some((e) => e.type === 'turn_idle'));
    assert.deepEqual(boundSessions, ['thr_e2e_codex_001']);

    const idleEvent = lifecycleEvents.find((e) => e.type === 'turn_idle');
    assert.ok(idleEvent);
    assert.equal(idleEvent.ptyKey, dispatchRes.ptyKey);
    assert.equal(idleEvent.turnOutcome, 'completed');
    assert.equal(idleEvent.sessionId, 'thr_e2e_codex_001');

    const logs = await readJsonlFile(logPath);
    const boot = logs.find((entry) => entry.event === 'boot');
    assert.ok(boot);
    assert.equal(boot.codexHome, isolatedCodexHome);
    assert.ok(typeof boot.serverUrl === 'string' && boot.serverUrl.startsWith('http://127.0.0.1:'));
    assert.equal(boot.pathHead, path.join(resolveFridayDataDir(), 'bin'));
    const verified = verifyMcpActorToken(boot.actorToken as string, getOrCreateLocalDispatchToken());
    assert.ok(verified);
    assert.equal(verified.agentId, 'agent-e2e-codex');

    const rpcMethods = logs
      .filter((entry) => entry.event === 'rpc')
      .map((entry) => entry.method);
    assert.deepEqual(rpcMethods, ['initialize', 'initialized', 'thread/start', 'turn/start']);
  });

  it('reports summary.headlessRunners, summary.totalPtys, and item.runtimeMode via real /api/nodes/local/runtime-health', async (t: TestContext) => {
    delete process.env[FRIDAY_HEADLESS_DISPATCH_ENV];
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-e2e-health-'));
    tempDirs.push(tmpDir);
    const agentWorkspace = path.join(tmpDir, 'agents', 'agent-e2e-health');
    await fs.mkdir(agentWorkspace, { recursive: true });

    const { scriptPath } = await writeFakeClaudeStreamJsonCli(tmpDir);
    const pool = createDefaultHeadlessPoolService({
      idleTtlMs: 30_000,
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [scriptPath] }),
      },
    });
    activePools.push(pool);
    activeUnregisters.push(registerHeadlessRuntimeBridge(pool));

    // Spawn one real busy headless runner and add one interactive PTY entry to verify clean separation.
    const pathKey = getPathEnvKey(process.env);
    await pool.dispatch({
      taskId: 'proj-health',
      agentId: 'agent-e2e-health',
      channelId: 'project:e2e:health',
      provider: 'claude',
      prompt: 'HOLD_FOR_HEALTH_CHECK',
      cwd: agentWorkspace,
      env: {
        ...process.env,
        [FRIDAY_SERVER_URL_ENV]: 'http://127.0.0.1:13601',
        [pathKey]: process.env[pathKey] ?? '',
      },
    });

    const interactivePty = createFakeInteractivePtyEntry('pty:interactive:e2e-1', 51515);
    ptySessionsMap.set(interactivePty.ptyKey, interactivePty);

    const fakeNodesService = {
      getSelfId: () => 'node-e2e-health',
      getSelfDisplayName: () => 'MacBook E2E',
      getLocalPlatform: () => process.platform,
    };
    const router = createNodesRouter(fakeNodesService as never);
    const app = express();
    app.use('/api/nodes', router);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address() as { port: number };

    const res = await fetch(`http://127.0.0.1:${addr.port}/api/nodes/local/runtime-health`);
    assert.equal(res.status, 200);
    const snapshot = (await res.json()) as NodeRuntimeHealthSnapshot;

    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.summary.headlessRunners, 1);
    assert.equal(snapshot.summary.totalPtys, 1);
    assert.equal(snapshot.ptys.length, 2);

    const headlessItem = snapshot.ptys.find((item) => item.runtimeMode === 'headless');
    const ptyItem = snapshot.ptys.find((item) => item.runtimeMode === 'pty');
    assert.ok(headlessItem);
    assert.ok(ptyItem);
    assert.equal(headlessItem.ptyKey, 'headless:claude:agent:agent-e2e-health');
    assert.equal(headlessItem.provider, 'claude');
    assert.equal(headlessItem.agentId, 'agent-e2e-health');
    assert.equal(headlessItem.busy, true);
    assert.ok(typeof headlessItem.pid === 'number' && headlessItem.pid > 0);
    assert.equal(ptyItem.ptyKey, 'pty:interactive:e2e-1');

    // Verify server/index.ts wires createDefaultHeadlessPoolService, unregisters bridge BEFORE shutdownManagedPtys,
    // and awaits headlessPool.shutdownAll() strictly once (preventing double-call 0ms SIGKILL escalation).
    const serverIndexSource = await fs.readFile(
      path.resolve(process.cwd(), 'server', 'index.ts'),
      'utf8',
    );
    assert.ok(serverIndexSource.includes('createDefaultHeadlessPoolService()'));
    assert.ok(serverIndexSource.includes('const unregisterHeadlessBridge = registerHeadlessRuntimeBridge(headlessPool);'));
    const unregisterIdx = serverIndexSource.indexOf('unregisterHeadlessBridge();');
    const shutdownPtysIdx = serverIndexSource.indexOf('shutdownManagedPtys();');
    const shutdownHeadlessIdx = serverIndexSource.indexOf('headlessPool.shutdownAll()');
    assert.ok(unregisterIdx > 0, 'Expected unregisterHeadlessBridge() in shutdownRuntimeServices');
    assert.ok(shutdownPtysIdx > unregisterIdx, 'unregisterHeadlessBridge() must run before shutdownManagedPtys()');
    assert.ok(shutdownHeadlessIdx > shutdownPtysIdx, 'headlessPool.shutdownAll() must run after shutdownManagedPtys()');

    // Runtime regression: mirror the exact shutdown sequence (unregister -> shutdownManagedPtys -> pool.shutdownAll)
    // and verify the live fake claude runner exits gracefully on SIGTERM (not 0ms SIGKILL).
    const shutdownTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-e2e-shutdown-'));
    tempDirs.push(shutdownTmpDir);
    const { scriptPath: shutdownScript, logPath: shutdownLogPath } = await writeFakeClaudeStreamJsonCli(shutdownTmpDir);
    const shutdownPool = createDefaultHeadlessPoolService({
      idleTtlMs: 30_000,
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [shutdownScript] }),
      },
    });
    activePools.push(shutdownPool);
    const unregisterForShutdown = registerHeadlessRuntimeBridge(shutdownPool);
    await shutdownPool.dispatch({
      taskId: 'proj-shutdown',
      agentId: 'agent-e2e-shutdown',
      provider: 'claude',
      prompt: 'HOLD_FOR_GRACEFUL_SIGTERM',
      cwd: shutdownTmpDir,
      env: { ...process.env },
    });
    // Wait deterministically until fake child has emitted init (so ignoreStdinClose is armed).
    await waitForCondition(
      () => shutdownPool.findStatus({ agentId: 'agent-e2e-shutdown' })?.sessionId === 'sess-e2e-claude-001',
    );
    unregisterForShutdown();
    shutdownManagedPtys();
    await shutdownPool.shutdownAll();

    const shutdownLogs = await readJsonlFile(shutdownLogPath);
    if (process.platform !== 'win32') {
      assert.ok(
        shutdownLogs.some((e) => e.event === 'sigterm')
        && shutdownLogs.some((e) => e.event === 'graceful_exit_after_sigterm'),
        `Expected graceful 60ms SIGTERM flush without 0ms SIGKILL, got logs=${JSON.stringify(shutdownLogs)}`,
      );
    }
  });
});

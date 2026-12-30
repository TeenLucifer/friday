import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import express from 'express';
import type { IPty } from 'node-pty';
import { WebSocket } from 'ws';

import { createAgentsRouter, type AgentsService } from '@/modules/agents/index.js';
import {
  FRIDAY_ACTOR_TOKEN_ENV,
  getOrCreateLocalDispatchToken,
  verifyMcpActorToken,
} from '@/modules/auth/index.js';
import {
  cleanupRuntimeHealthPtys,
  dispatchManagedPtySession,
  FRIDAY_HEADLESS_DISPATCH_ENV,
  getHeadlessRuntimeBridge,
  getLiveManagedAgentSessionStatus,
  getManagedPtySnapshot,
  handleShellConnection,
  interruptManagedAgent,
  isHeadlessDispatchEnabled,
  listAllManagedPtySnapshots,
  listBusyClaudeShellSessions,
  listBusyCodexShellSessions,
  listManagedPtySnapshotsForTask,
  listRuntimeHealthPtys,
  ptySessionsMap,
  registerHeadlessRuntimeBridge,
  registerQuotaLaunchEnvProvider,
  shutdownManagedPtys,
  stopManagedPtysForAgent,
  subscribeManagedPtyLifecycle,
  type HeadlessDispatchRequest,
  type HeadlessDispatchResult,
  type HeadlessInventoryItem,
  type HeadlessProvider,
  type HeadlessReleaseForPtyTakeoverResult,
  type HeadlessRuntimeBridge,
  type ManagedPtyLifecycleEvent,
} from '@/modules/websocket/index.js';
import { getPathEnvKey } from '@/shared/cli-paths.js';
import { FRIDAY_SERVER_URL_ENV, FRIDAY_SESSION_ID_ENV } from '@/shared/friday-cli-bin.js';

type FakePtyHandle = {
  pty: IPty;
  written: string[];
  killed: boolean;
  emitData: (chunk: string) => void;
  emitExit: (exitCode?: number) => void;
};

function createFakePty(pid = 42424): FakePtyHandle {
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
  const handle: FakePtyHandle = {
    written: [],
    killed: false,
    pty: {
      pid,
      cols: 120,
      rows: 36,
      process: 'fake-cli',
      handleFlowControl: false,
      onData(listener: (chunk: string) => void) {
        dataListeners.add(listener);
        return { dispose: () => dataListeners.delete(listener) };
      },
      onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
        exitListeners.add(listener);
        return { dispose: () => exitListeners.delete(listener) };
      },
      write(data: string) {
        handle.written.push(data);
      },
      resize() {},
      kill() {
        handle.killed = true;
      },
      pause() {},
      resume() {},
      clear() {},
    } as unknown as IPty,
    emitData(chunk: string) {
      for (const listener of [...dataListeners]) {
        listener(chunk);
      }
    },
    emitExit(exitCode = 0) {
      for (const listener of [...exitListeners]) {
        listener({ exitCode });
      }
    },
  };
  return handle;
}

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sentFrames: Array<Record<string, unknown>> = [];
  closed = false;

  send(raw: string) {
    this.sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close() {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

type MockHeadlessRunnerState = {
  runnerKey: string;
  pid: number;
  provider: HeadlessProvider;
  agentId: string | null;
  taskId: string | null;
  sessionId: string | null;
  cwd: string;
  busy: boolean;
  activeChannelId: string | null;
  idleMs: number;
  state: 'starting' | 'idle' | 'busy' | 'stopping' | 'exited';
  lastActivity: string;
  onTurnCompleted?: HeadlessDispatchRequest['onTurnCompleted'];
};

function createMockHeadlessBridge() {
  const runners = new Map<string, MockHeadlessRunnerState>();
  const dispatchCalls: HeadlessDispatchRequest[] = [];
  const releaseCalls: Array<{
    provider?: string;
    sessionId?: string | null;
    agentId?: string | null;
    forceInterrupt?: boolean;
  }> = [];
  const interruptCalls: Array<{
    provider?: string;
    sessionId?: string | null;
    agentId?: string | null;
  }> = [];
  let shutdownCount = 0;
  let deferredDispatch:
    | {
        promise: Promise<HeadlessDispatchResult>;
        resolve: (value: HeadlessDispatchResult) => void;
        reject: (reason?: unknown) => void;
      }
    | null = null;
  let holdNextDispatch = false;

  const findMatchingRunner = (query: {
    provider?: string;
    sessionId?: string | null;
    agentId?: string | null;
  }): MockHeadlessRunnerState | null => {
    const prov = query.provider?.trim().toLowerCase() || null;
    const agent = query.agentId?.trim() || null;
    const sid = query.sessionId?.trim().toLowerCase() || null;
    for (const runner of runners.values()) {
      if (runner.state === 'exited') continue;
      if (prov && runner.provider !== prov) continue;
      if (agent && runner.agentId === agent) return runner;
      if (sid && runner.sessionId?.toLowerCase() === sid) return runner;
    }
    return null;
  };

  const bridge: HeadlessRuntimeBridge = {
    async dispatch(request: HeadlessDispatchRequest): Promise<HeadlessDispatchResult> {
      dispatchCalls.push(request);
      if (holdNextDispatch) {
        holdNextDispatch = false;
        let resolveFn!: (value: HeadlessDispatchResult) => void;
        let rejectFn!: (reason?: unknown) => void;
        const promise = new Promise<HeadlessDispatchResult>((resolve, reject) => {
          resolveFn = resolve;
          rejectFn = reject;
        });
        deferredDispatch = { promise, resolve: resolveFn, reject: rejectFn };
        return promise;
      }

      const existing = findMatchingRunner({
        provider: request.provider,
        sessionId: request.sessionId,
        agentId: request.agentId,
      });
      if (existing && existing.busy) {
        return {
          status: 'busy',
          runnerKey: existing.runnerKey,
          sessionId: existing.sessionId,
          provider: request.provider,
          cwd: request.cwd,
          dispatchedAt: Date.now(),
        };
      }

      const runnerKey =
        existing?.runnerKey
        ?? (request.agentId
          ? `headless:${request.provider}:agent:${request.agentId}`
          : `headless:${request.provider}:${request.taskId}`);
      const boundSid = request.sessionId ?? existing?.sessionId ?? `hl-sess-${request.provider}-001`;
      const state: MockHeadlessRunnerState = {
        runnerKey,
        pid: existing?.pid ?? 77100 + runners.size,
        provider: request.provider,
        agentId: request.agentId ?? null,
        taskId: request.taskId,
        sessionId: boundSid,
        cwd: request.cwd,
        busy: true,
        activeChannelId: request.channelId ?? null,
        idleMs: 0,
        state: 'busy',
        lastActivity: 'turn_dispatched',
        onTurnCompleted: request.onTurnCompleted,
      };
      runners.set(runnerKey, state);
      request.onSessionBound?.(boundSid);
      return {
        status: existing ? 'reused' : 'created',
        runnerKey,
        sessionId: boundSid,
        provider: request.provider,
        cwd: request.cwd,
        dispatchedAt: Date.now(),
      };
    },

    findStatus(query) {
      const matched = findMatchingRunner(query);
      if (!matched) return null;
      return {
        alive: matched.state !== 'exited',
        busy: matched.busy,
        runnerKey: matched.runnerKey,
        sessionId: matched.sessionId,
        activeChannelId: matched.activeChannelId,
        pid: matched.pid,
      };
    },

    async interrupt(query) {
      interruptCalls.push(query);
      const matched = findMatchingRunner(query);
      if (!matched || !matched.busy) {
        return { interrupted: false };
      }
      matched.busy = false;
      matched.state = 'idle';
      matched.activeChannelId = null;
      matched.onTurnCompleted?.({
        provider: matched.provider,
        sessionId: matched.sessionId,
        agentId: matched.agentId ?? undefined,
        channelId: null,
        outcome: 'interrupted',
      });
      return { interrupted: true, runnerKey: matched.runnerKey };
    },

    async releaseForPtyTakeover(query): Promise<HeadlessReleaseForPtyTakeoverResult> {
      releaseCalls.push(query);
      const matched = findMatchingRunner(query);
      if (!matched) {
        return { ok: true, released: false };
      }
      if (matched.busy && !query.forceInterrupt) {
        return {
          ok: false,
          reason: 'busy',
          runnerKey: matched.runnerKey,
          sessionId: matched.sessionId,
          activeChannelId: matched.activeChannelId,
        };
      }
      runners.delete(matched.runnerKey);
      return { ok: true, released: true, runnerKey: matched.runnerKey };
    },

    listInventory(): HeadlessInventoryItem[] {
      return [...runners.values()].map((r) => ({
        runnerKey: r.runnerKey,
        pid: r.pid,
        provider: r.provider,
        agentId: r.agentId,
        taskId: r.taskId,
        sessionId: r.sessionId,
        cwd: r.cwd,
        busy: r.busy,
        activeChannelId: r.activeChannelId,
        idleMs: r.idleMs,
        state: r.state,
        lastActivity: r.lastActivity,
      }));
    },

    async shutdownAll() {
      shutdownCount += 1;
      runners.clear();
    },
  };

  return {
    bridge,
    runners,
    dispatchCalls,
    releaseCalls,
    interruptCalls,
    getShutdownCount: () => shutdownCount,
    holdNextDispatch: () => {
      holdNextDispatch = true;
    },
    getDeferredDispatch: () => deferredDispatch,
    completeTurn(runnerKey: string, outcome: 'completed' | 'error' = 'completed', errorMessage?: string) {
      const r = runners.get(runnerKey);
      if (!r) return;
      r.busy = false;
      r.state = 'idle';
      r.activeChannelId = null;
      r.idleMs = 15_000;
      r.onTurnCompleted?.({
        provider: r.provider,
        sessionId: r.sessionId,
        agentId: r.agentId ?? undefined,
        channelId: null,
        outcome,
        errorMessage,
      });
    },
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const activeUnregisters: Array<() => void> = [];
const tempDirs: string[] = [];
const savedHeadlessEnv = process.env[FRIDAY_HEADLESS_DISPATCH_ENV];

afterEach(async () => {
  while (activeUnregisters.length > 0) {
    activeUnregisters.pop()?.();
  }
  shutdownManagedPtys();
  ptySessionsMap.clear();
  if (savedHeadlessEnv === undefined) {
    delete process.env[FRIDAY_HEADLESS_DISPATCH_ENV];
  } else {
    process.env[FRIDAY_HEADLESS_DISPATCH_ENV] = savedHeadlessEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('v3.7.1 Phase 2: Headless-first dispatch, /shell takeover, unified status & /interrupt API', () => {
  it('defaults to headless dispatch for claude/agy/codex with full isolated CLI/quota env, emits turn_idle, and respects FRIDAY_HEADLESS_DISPATCH=0 & existing PTY priority', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-p2-'));
    tempDirs.push(tmpDir);
    const agentWorkspace = path.join(tmpDir, 'agents', 'agent-hl-1');
    await fs.mkdir(agentWorkspace, { recursive: true });

    const mock = createMockHeadlessBridge();
    activeUnregisters.push(registerHeadlessRuntimeBridge(mock.bridge));
    assert.equal(getHeadlessRuntimeBridge(), mock.bridge);

    // Register isolated quota account patch (e.g. CLAUDE_CONFIG_DIR + ANTHROPIC_API_KEY).
    const isolatedConfigDir = path.join(tmpDir, 'quota-claude-home');
    activeUnregisters.push(
      registerQuotaLaunchEnvProvider((prov) =>
        prov === 'claude'
          ? {
              provider: 'claude',
              accountId: 'acc-1',
              identityKey: 'id-1',
              revision: 1,
              kind: 'official',
              model: null,
              set: { CLAUDE_CONFIG_DIR: isolatedConfigDir },
              unset: ['ANTHROPIC_BASE_URL'],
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

    let boundSid: string | null = null;
    let ptySpawnCount = 0;

    // 1. Default headless dispatch when no interactive PTY is open.
    const firstRes = dispatchManagedPtySession(
      {
        taskId: 'proj-v371',
        agentId: 'agent-hl-1',
        activeChannelId: 'project:v371-test',
        provider: 'claude',
        cwd: agentWorkspace,
        prompt: '请执行无头回合',
        onSessionBound: (sid) => {
          boundSid = sid;
        },
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => 'node-v371-test',
        getAgentById: (id) =>
          id === 'agent-hl-1'
            ? {
                id: 'agent-hl-1',
                nodeId: 'node-v371-test',
                isCoordinator: false,
                provider: 'claude',
                sessionId: null,
                workspaceDir: agentWorkspace,
                status: 'active',
                model: 'claude-sonnet-4-6',
                reasoningEffort: 'high',
                serviceTier: null,
              }
            : null,
        ensureClaudeProjectTrusted: () => true,
        spawnPty: () => {
          ptySpawnCount += 1;
          return createFakePty().pty;
        },
      },
    );

    assert.equal(firstRes.status, 'created');
    assert.equal(
      firstRes.ptyKey,
      'headless:claude:agent:agent-hl-1',
      'P1-1: cold-start ptyKey must match Track 1 canonical runnerKey without random UUID suffix',
    );
    assert.equal(ptySpawnCount, 0, 'Headless dispatch must NOT spawn a PTY');
    await flushMicrotasks();

    // P1-1 + P2-2: unbound snapshot by ptyKey alone (sessionId: null) resolves alive/busy with valid ISO timestamp even when runner reports non-ISO activity label.
    const snapByKeyOnly = getManagedPtySnapshot({
      ptyKey: firstRes.ptyKey,
      provider: 'claude',
      sessionId: null,
    });
    assert.equal(snapByKeyOnly.alive, true);
    assert.equal(snapByKeyOnly.busy, true);
    assert.equal(snapByKeyOnly.state, 'running');
    assert.ok(snapByKeyOnly.lastOutputAt && Number.isFinite(Date.parse(snapByKeyOnly.lastOutputAt)));
    assert.ok(snapByKeyOnly.lastDispatchedAt && Number.isFinite(Date.parse(snapByKeyOnly.lastDispatchedAt)));

    assert.equal(mock.dispatchCalls.length, 1);
    const req = mock.dispatchCalls[0]!;
    assert.equal(req.provider, 'claude');
    assert.equal(req.agentId, 'agent-hl-1');
    assert.equal(req.channelId, 'project:v371-test');
    assert.equal(req.model, 'claude-sonnet-4-6');
    assert.equal(req.reasoningEffort, 'high');
    assert.equal(req.env.CLAUDE_CONFIG_DIR, isolatedConfigDir);
    assert.ok(req.env[FRIDAY_SERVER_URL_ENV]?.startsWith('http://127.0.0.1:'));
    const pathVal = req.env[getPathEnvKey(req.env)] ?? '';
    assert.ok(pathVal.includes(`${path.sep}bin`), 'PATH must prepend <dataDir>/bin for friday CLI');
    const token = req.env[FRIDAY_ACTOR_TOKEN_ENV];
    assert.ok(token, 'FRIDAY_ACTOR_TOKEN must be injected into headless env');
    const verified = verifyMcpActorToken(token, getOrCreateLocalDispatchToken());
    assert.equal(verified?.agentId, 'agent-hl-1');
    assert.equal(boundSid, 'hl-sess-claude-001');

    // 2. Concurrent dispatch while headless is busy -> synchronous `status: 'busy'`.
    const busyRes = dispatchManagedPtySession(
      {
        taskId: 'proj-v371',
        agentId: 'agent-hl-1',
        provider: 'claude',
        cwd: agentWorkspace,
        prompt: '第二条同时到达',
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => 'node-v371-test',
        getAgentById: (id) =>
          id === 'agent-hl-1'
            ? {
                id: 'agent-hl-1',
                nodeId: 'node-v371-test',
                isCoordinator: false,
                provider: 'claude',
                sessionId: null,
                workspaceDir: agentWorkspace,
                status: 'active',
              }
            : null,
      },
    );
    assert.equal(busyRes.status, 'busy');
    assert.equal(mock.dispatchCalls.length, 1);

    // 3. Unified status APIs reflect headless busy state.
    const liveStatus = getLiveManagedAgentSessionStatus({ agentId: 'agent-hl-1', provider: 'claude' });
    assert.equal(liveStatus.alive, true);
    assert.equal(liveStatus.busy, true);
    assert.equal(liveStatus.runtimeMode, 'headless');
    assert.equal(liveStatus.activeChannelId, 'project:v371-test');

    const busyClaudes = listBusyClaudeShellSessions();
    assert.ok(busyClaudes.some((item) => item.sessionId === 'hl-sess-claude-001'));

    const allSnapshots = listAllManagedPtySnapshots();
    assert.ok(allSnapshots.some((snap) => snap.sessionId === 'hl-sess-claude-001' && snap.busy === true));

    const taskSnapshots = listManagedPtySnapshotsForTask('proj-v371', []);
    assert.ok(taskSnapshots.some((snap) => snap.sessionId === 'hl-sess-claude-001'));

    const snapBySid = getManagedPtySnapshot({ provider: 'claude', sessionId: 'hl-sess-claude-001' });
    assert.equal(snapBySid.alive, true);
    assert.equal(snapBySid.busy, true);

    const healthBusy = listRuntimeHealthPtys();
    const headlessHealth = healthBusy.find((item) => item.runtimeMode === 'headless');
    assert.ok(headlessHealth);
    assert.equal(headlessHealth.busy, true);
    assert.equal(headlessHealth.isOrphan, false);
    assert.equal(headlessHealth.protected, true);
    assert.equal(headlessHealth.protectedReason, 'busy');

    // Cleanup refuses to kill busy headless runner.
    const cleanupBusy = cleanupRuntimeHealthPtys({ mode: 'selected', ptyKeys: [headlessHealth.ptyKey] });
    assert.deepEqual(cleanupBusy.terminated, []);
    assert.deepEqual(cleanupBusy.skipped, [{ ptyKey: headlessHealth.ptyKey, reason: 'busy' }]);

    // 4. Turn completion emits `turn_idle` with EXACT matching `ptyKey === firstRes.ptyKey`, clears busy, and enables reuse.
    mock.completeTurn(headlessHealth.ptyKey, 'completed');
    assert.equal(lifecycleEvents.length, 1);
    assert.equal(lifecycleEvents[0]?.type, 'turn_idle');
    assert.equal(lifecycleEvents[0]?.ptyKey, firstRes.ptyKey, 'P1-1: lifecycle event ptyKey must match synchronous result.ptyKey');
    assert.equal(lifecycleEvents[0]?.turnOutcome, 'completed');
    assert.equal(getLiveManagedAgentSessionStatus({ agentId: 'agent-hl-1', provider: 'claude' }).busy, false);

    // 5. Fallback switch `FRIDAY_HEADLESS_DISPATCH` supports 0 / false / no / off (aligned with Track 1).
    for (const disabledVal of ['0', 'false', 'NO', 'off']) {
      assert.equal(isHeadlessDispatchEnabled({ [FRIDAY_HEADLESS_DISPATCH_ENV]: disabledVal }), false);
    }
    process.env[FRIDAY_HEADLESS_DISPATCH_ENV] = '0';
    assert.equal(isHeadlessDispatchEnabled(), false);

    const fakePty = createFakePty(55501);
    const fallbackRes = dispatchManagedPtySession(
      {
        taskId: 'proj-v371-pty',
        agentId: 'agent-pty-only',
        provider: 'claude',
        cwd: agentWorkspace,
        prompt: '降级回 PTY',
        timing: { maxWaitMs: 0, submitDelayMs: 0 },
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => 'node-v371-test',
        getAgentById: (id) =>
          id === 'agent-pty-only'
            ? {
                id: 'agent-pty-only',
                nodeId: 'node-v371-test',
                isCoordinator: false,
                provider: 'claude',
                sessionId: null,
                workspaceDir: agentWorkspace,
                status: 'active',
              }
            : null,
        ensureClaudeProjectTrusted: () => true,
        spawnPty: () => {
          ptySpawnCount += 1;
          return fakePty.pty;
        },
      },
    );
    assert.equal(fallbackRes.status, 'created');
    assert.equal(ptySpawnCount, 1);

    // 6. Re-enable headless dispatch: existing open interactive PTY MUST still be reused (never hijacked).
    delete process.env[FRIDAY_HEADLESS_DISPATCH_ENV];
    assert.equal(isHeadlessDispatchEnabled(), true);
    const ptyEntry = fallbackRes.ptyKey ? ptySessionsMap.get(fallbackRes.ptyKey) : null;
    assert.ok(ptyEntry);
    ptyEntry.pendingInjection = false;
    ptyEntry.busyStartedAt = null;
    ptyEntry.lastDispatchedAt = Date.now() - 30_000;

    const reusePtyRes = dispatchManagedPtySession(
      {
        taskId: 'proj-v371-pty',
        agentId: 'agent-pty-only',
        provider: 'claude',
        cwd: agentWorkspace,
        prompt: '继续复用已打开交互 PTY',
        timing: { maxWaitMs: 0, submitDelayMs: 0 },
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => 'node-v371-test',
        getAgentById: (id) =>
          id === 'agent-pty-only'
            ? {
                id: 'agent-pty-only',
                nodeId: 'node-v371-test',
                isCoordinator: false,
                provider: 'claude',
                sessionId: null,
                workspaceDir: agentWorkspace,
                status: 'active',
              }
            : null,
        readClaudeSessionBusy: () => false,
      },
    );
    assert.equal(reusePtyRes.status, 'reused');
    assert.equal(reusePtyRes.ptyKey, fallbackRes.ptyKey);
    assert.equal(mock.dispatchCalls.length, 1, 'Open interactive PTY must not be hijacked by headless');
  });

  it('handles /shell mutual-exclusion takeover: idle silent release, busy -> headless_busy (incl. AGY), forceRestart -> interrupt & --resume PTY, and in-flight generation race cancellation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-takeover-'));
    tempDirs.push(tmpDir);
    const workspace = path.join(tmpDir, 'agents', 'agent-takeover');
    await fs.mkdir(workspace, { recursive: true });

    const mock = createMockHeadlessBridge();
    activeUnregisters.push(registerHeadlessRuntimeBridge(mock.bridge));

    const agentRecord = {
      id: 'agent-takeover',
      nodeId: 'node-v371-takeover',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'agy-conv-1001',
      workspaceDir: workspace,
      status: 'active' as const,
    };

    // Seed a BUSY AGY headless runner (while AGY disk summary also reports `running`).
    mock.runners.set('headless:agy:agent-takeover', {
      runnerKey: 'headless:agy:agent-takeover',
      pid: 88101,
      provider: 'agy',
      agentId: 'agent-takeover',
      taskId: 'proj-takeover',
      sessionId: 'agy-conv-1001',
      cwd: workspace,
      busy: true,
      activeChannelId: 'project:takeover-ch',
      idleMs: 0,
      state: 'busy',
      lastActivity: new Date().toISOString(),
    });

    let ptySpawns: Array<{ args: string[] }> = [];
    const deps = {
      resolveProviderSessionId: (id: string) => id,
      getLocalNodeId: () => 'node-v371-takeover',
      getAgentById: (id: string) => (id === 'agent-takeover' ? agentRecord : null),
      readAgyConversationSummary: () => ({
        conversationId: 'agy-conv-1001',
        status: 'running' as const,
        rawStatus: 'RUNNING',
        title: 'Running in headless',
        preview: '',
        lastModifiedAt: new Date().toISOString(),
        lastUserInputAt: null,
        lastTranscriptEntry: null,
      }),
      spawnPty: (_file: string, args: string | string[]) => {
        ptySpawns.push({ args: Array.isArray(args) ? args : [args] });
        return createFakePty(66100 + ptySpawns.length).pty;
      },
    };

    // Case 1: Busy headless runner without `forceRestart` -> MUST emit `headless_busy` (NOT `external_lock`!) and spawn ZERO PTYs.
    const ws1 = new FakeWebSocket();
    handleShellConnection(ws1 as unknown as WebSocket, deps);
    ws1.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'agy',
        agentId: 'agent-takeover',
        sessionId: 'agy-conv-1001',
        hasSession: true,
        projectPath: workspace,
      }),
    );
    await flushMicrotasks();

    assert.equal(ptySpawns.length, 0);
    const busyFrame = ws1.sentFrames.find((f) => f.type === 'headless_busy');
    assert.ok(busyFrame, 'Expected headless_busy frame instead of external_lock');
    assert.equal(busyFrame.agentId, 'agent-takeover');
    assert.equal(busyFrame.provider, 'agy');
    assert.equal(busyFrame.sessionId, 'agy-conv-1001');
    assert.equal(busyFrame.activeChannelId, 'project:takeover-ch');
    assert.equal(ws1.sentFrames.some((f) => f.type === 'external_lock'), false);

    // Case 2: User clicks "停止后台并接管终端" (`forceRestart: true`) -> calls releaseForPtyTakeover(forceInterrupt=true) and spawns PTY with --resume.
    const ws2 = new FakeWebSocket();
    handleShellConnection(ws2 as unknown as WebSocket, deps);
    ws2.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'agy',
        agentId: 'agent-takeover',
        sessionId: 'agy-conv-1001',
        hasSession: true,
        projectPath: workspace,
        forceRestart: true,
      }),
    );
    await flushMicrotasks();

    assert.equal(mock.runners.size, 0, 'Busy headless runner must be stopped on forceRestart takeover');
    assert.equal(mock.releaseCalls.at(-1)?.forceInterrupt, true);
    assert.equal(ptySpawns.length, 1);
    assert.ok(
      ptySpawns[0]!.args.join(' ').includes('agy-conv-1001'),
      'Taken-over PTY must resume the exact sessionId',
    );
    ws2.close();
    shutdownManagedPtys();
    ptySpawns = [];

    // Case 3: Idle headless runner without `forceRestart` -> silently released and seamlessly resumed into PTY.
    mock.runners.set('headless:agy:agent-takeover', {
      runnerKey: 'headless:agy:agent-takeover',
      pid: 88102,
      provider: 'agy',
      agentId: 'agent-takeover',
      taskId: 'proj-takeover',
      sessionId: 'agy-conv-1001',
      cwd: workspace,
      busy: false,
      activeChannelId: null,
      idleMs: 12_000,
      state: 'idle',
      lastActivity: new Date().toISOString(),
    });
    const idleDeps = {
      ...deps,
      readAgyConversationSummary: () => ({
        conversationId: 'agy-conv-1001',
        status: 'idle' as const,
        rawStatus: 'IDLE',
        title: 'Idle',
        preview: '',
        lastModifiedAt: new Date().toISOString(),
        lastUserInputAt: null,
        lastTranscriptEntry: null,
      }),
    };
    const ws3 = new FakeWebSocket();
    handleShellConnection(ws3 as unknown as WebSocket, idleDeps);
    ws3.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'agy',
        agentId: 'agent-takeover',
        sessionId: 'agy-conv-1001',
        hasSession: true,
        projectPath: workspace,
      }),
    );
    await flushMicrotasks();

    assert.equal(mock.runners.size, 0, 'Idle headless runner must be silently released');
    assert.equal(mock.releaseCalls.at(-1)?.forceInterrupt, false);
    assert.equal(ptySpawns.length, 1);
    assert.equal(ws3.sentFrames.some((f) => f.type === 'headless_busy'), false);
    ws3.close();
    shutdownManagedPtys();
    ptySpawns = [];

    // Case 4: Microsecond race — in-flight `bridge.dispatch()` hasn't resolved yet when `/shell` `forceRestart: true` arrives.
    mock.holdNextDispatch();
    let abortedReason: string | undefined;
    const codexAgent = {
      id: 'agent-race',
      nodeId: 'node-v371-takeover',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'codex-thread-999',
      workspaceDir: workspace,
      status: 'active' as const,
    };
    const raceDispatch = dispatchManagedPtySession(
      {
        taskId: 'proj-race',
        agentId: 'agent-race',
        provider: 'codex',
        sessionId: 'codex-thread-999',
        cwd: workspace,
        prompt: '在途竞态测试',
        onInjectionAborted: (reason) => {
          abortedReason = reason;
        },
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => 'node-v371-takeover',
        getAgentById: (id) => (id === 'agent-race' ? codexAgent : null),
        ensureCodexProjectTrusted: () => true,
      },
    );
    assert.equal(raceDispatch.status, 'created');
    await flushMicrotasks(2);

    // Without forceRestart while dispatch is still in flight -> `headless_busy`!
    const wsRaceBlocked = new FakeWebSocket();
    handleShellConnection(wsRaceBlocked as unknown as WebSocket, {
      ...idleDeps,
      getAgentById: (id) => (id === 'agent-race' ? codexAgent : null),
    });
    wsRaceBlocked.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'codex',
        agentId: 'agent-race',
        sessionId: 'codex-thread-999',
        hasSession: true,
        projectPath: workspace,
      }),
    );
    await flushMicrotasks();
    assert.ok(wsRaceBlocked.sentFrames.some((f) => f.type === 'headless_busy'));
    assert.equal(ptySpawns.length, 0);

    // With forceRestart -> invalidates pending generation and takes over PTY cleanly.
    const wsRaceForce = new FakeWebSocket();
    handleShellConnection(wsRaceForce as unknown as WebSocket, {
      ...idleDeps,
      getAgentById: (id) => (id === 'agent-race' ? codexAgent : null),
    });
    wsRaceForce.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'codex',
        agentId: 'agent-race',
        sessionId: 'codex-thread-999',
        hasSession: true,
        projectPath: workspace,
        forceRestart: true,
      }),
    );
    await flushMicrotasks();
    assert.equal(ptySpawns.length, 1);

    // Now the stale in-flight `bridge.dispatch` resolves late -> MUST actively call releaseForPtyTakeover(forceInterrupt=true)!
    const releaseCountBeforeLateResolve = mock.releaseCalls.length;
    mock.getDeferredDispatch()?.resolve({
      status: 'created',
      runnerKey: 'headless:codex:agent-race',
      sessionId: 'codex-thread-999',
      provider: 'codex',
      cwd: workspace,
      dispatchedAt: Date.now(),
    });
    await flushMicrotasks();

    assert.ok(
      mock.releaseCalls.length > releaseCountBeforeLateResolve,
      'Late-resolving cancelled headless dispatch MUST actively release its runner',
    );
    assert.equal(mock.releaseCalls.at(-1)?.forceInterrupt, true);
    assert.equal(abortedReason, undefined, 'Cancelled late-resolve takeover must not trigger spurious crash alert');
    wsRaceForce.close();
    shutdownManagedPtys();
    ptySpawns = [];

    // Case 5 (P1-2): Two concurrent WebSockets racing an idle headless shutdown window MUST spawn strictly 1 PTY (zero duplicate leak),
    // and a throwing `releaseForPtyTakeover` must reset `ptySessionKey` so a retry `init` on the same WS recovers cleanly.
    let slowReleaseResolve!: (val: HeadlessReleaseForPtyTakeoverResult) => void;
    let releaseAttempt = 0;
    const raceMockBridge: HeadlessRuntimeBridge = {
      ...mock.bridge,
      findStatus: () => ({
        alive: true,
        busy: false,
        runnerKey: 'headless:agy:agent:agent-takeover',
        sessionId: 'agy-conv-1001',
        activeChannelId: null,
        pid: 88999,
      }),
      releaseForPtyTakeover: async () => {
        releaseAttempt += 1;
        if (releaseAttempt === 1) {
          throw new Error('transient takeover failure');
        }
        return await new Promise<HeadlessReleaseForPtyTakeoverResult>((resolve) => {
          if (releaseAttempt === 2) {
            slowReleaseResolve = resolve;
          } else {
            // Second concurrent WS completes right after the first resolves.
            setTimeout(() => resolve({ ok: true, released: false }), 15);
          }
        });
      },
    };
    const unregisterRaceBridge = registerHeadlessRuntimeBridge(raceMockBridge);
    activeUnregisters.push(unregisterRaceBridge);

    // 5a: First `init` hits transient throw from `releaseForPtyTakeover` -> `ptySessionKey` reset so second `init` on same WS runs.
    const wsRetry = new FakeWebSocket();
    handleShellConnection(wsRetry as unknown as WebSocket, idleDeps);
    wsRetry.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'agy',
        agentId: 'agent-takeover',
        sessionId: 'agy-conv-1001',
        hasSession: true,
        projectPath: workspace,
      }),
    );
    await flushMicrotasks();
    assert.equal(ptySpawns.length, 0);

    // 5b: Concurrent WS-A (wsRetry retrying!) + WS-B both enter `await releaseForPtyTakeover`.
    const wsConcurrentB = new FakeWebSocket();
    handleShellConnection(wsConcurrentB as unknown as WebSocket, idleDeps);
    wsRetry.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'agy',
        agentId: 'agent-takeover',
        sessionId: 'agy-conv-1001',
        hasSession: true,
        projectPath: workspace,
      }),
    );
    wsConcurrentB.emit(
      'message',
      JSON.stringify({
        type: 'init',
        provider: 'agy',
        agentId: 'agent-takeover',
        sessionId: 'agy-conv-1001',
        hasSession: true,
        projectPath: workspace,
      }),
    );
    await flushMicrotasks(2);
    slowReleaseResolve({ ok: true, released: true, runnerKey: 'headless:agy:agent:agent-takeover' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flushMicrotasks();

    assert.equal(
      ptySpawns.length,
      1,
      'P1-2: concurrent WS clients racing idle headless takeover must spawn strictly ONE PTY',
    );
    assert.ok(
      wsConcurrentB.sentFrames.some((f) => f.type === 'replay'),
      'P1-2: second concurrent WS must attach to the first-spawned PTY via replay',
    );
    wsRetry.close();
    wsConcurrentB.close();
  });

  it('P1-1 alias & P2-1 guards: resolves custom bridge runnerKey aliases and never force-kills another turn on cancelled busy result', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-p21-'));
    tempDirs.push(tmpDir);
    const workspace = path.join(tmpDir, 'agent-p21');
    await fs.mkdir(workspace, { recursive: true });

    let releaseCalls = 0;
    let deferredBusyResolve!: (val: HeadlessDispatchResult) => void;
    let customTurnCb: HeadlessDispatchRequest['onTurnCompleted'] | undefined;
    let activeAliasRunner: HeadlessInventoryItem | null = null;
    const lifecycleEvents: ManagedPtyLifecycleEvent[] = [];
    activeUnregisters.push(subscribeManagedPtyLifecycle((ev) => lifecycleEvents.push(ev)));

    const customBridge: HeadlessRuntimeBridge = {
      async dispatch(request) {
        if (request.prompt === 'ALIAS_CHECK') {
          activeAliasRunner = {
            runnerKey: 'custom-bridge-key:42',
            pid: 91234,
            provider: request.provider,
            agentId: request.agentId ?? null,
            taskId: request.taskId,
            sessionId: null,
            cwd: request.cwd,
            busy: true,
            activeChannelId: request.channelId ?? null,
            idleMs: 0,
            state: 'busy',
            lastActivity: 'working',
          };
          customTurnCb = request.onTurnCompleted;
          return {
            status: 'created',
            runnerKey: 'custom-bridge-key:42',
            sessionId: null,
            provider: request.provider,
            cwd: request.cwd,
            dispatchedAt: Date.now(),
          };
        }
        return await new Promise<HeadlessDispatchResult>((resolve) => {
          deferredBusyResolve = resolve;
        });
      },
      findStatus: () => null,
      interrupt: async () => ({ interrupted: false }),
      releaseForPtyTakeover: async () => {
        releaseCalls += 1;
        return { ok: true, released: true };
      },
      listInventory: () => (activeAliasRunner ? [activeAliasRunner] : []),
      shutdownAll: async () => {
        activeAliasRunner = null;
      },
    };
    activeUnregisters.push(registerHeadlessRuntimeBridge(customBridge));

    // 1. Custom bridge returning non-canonical runnerKey for an unbound agent still resolves via alias & keeps lifecycle ptyKey consistent.
    const aliasRes = dispatchManagedPtySession(
      {
        taskId: 'proj-alias',
        agentId: 'eng-alias',
        provider: 'claude',
        cwd: workspace,
        prompt: 'ALIAS_CHECK',
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => 'node-p21',
        getAgentById: (id) =>
          id === 'eng-alias'
            ? {
                id: 'eng-alias',
                nodeId: 'node-p21',
                isCoordinator: false,
                provider: 'claude',
                sessionId: null,
                workspaceDir: workspace,
                status: 'active',
              }
            : null,
        ensureClaudeProjectTrusted: () => true,
      },
    );
    await flushMicrotasks();

    const aliasSnap = getManagedPtySnapshot({ ptyKey: aliasRes.ptyKey, provider: 'claude', sessionId: null });
    assert.equal(aliasSnap.alive, true);
    assert.equal(aliasSnap.busy, true);

    customTurnCb?.({ provider: 'claude', sessionId: null, agentId: 'eng-alias', outcome: 'completed' });
    assert.equal(lifecycleEvents.length, 1);
    assert.equal(lifecycleEvents[0]?.ptyKey, aliasRes.ptyKey);

    // 2. P2-1: Cancelled in-flight dispatch whose bridge returns `status: 'busy'` must NOT call `releaseForPtyTakeover({ forceInterrupt: true })`.
    const busyCancelRes = dispatchManagedPtySession(
      {
        taskId: 'proj-busy',
        agentId: 'eng-busy-guard',
        provider: 'codex',
        cwd: workspace,
        prompt: 'BUSY_CANCEL_CHECK',
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => 'node-p21',
        getAgentById: (id) =>
          id === 'eng-busy-guard'
            ? {
                id: 'eng-busy-guard',
                nodeId: 'node-p21',
                isCoordinator: false,
                provider: 'codex',
                sessionId: null,
                workspaceDir: workspace,
                status: 'active',
              }
            : null,
        ensureCodexProjectTrusted: () => true,
      },
    );
    assert.equal(busyCancelRes.status, 'created');
    await flushMicrotasks(2);

    // Cancel pending reservation via interruptManagedAgent, then resolve bridge dispatch with `status: 'busy'`.
    await interruptManagedAgent({ agentId: 'eng-busy-guard', provider: 'codex' });
    const releaseCountBefore = releaseCalls;
    deferredBusyResolve({
      status: 'busy',
      runnerKey: 'headless:codex:agent:eng-busy-guard',
      sessionId: null,
      provider: 'codex',
      cwd: workspace,
      dispatchedAt: Date.now(),
    });
    await flushMicrotasks();

    assert.equal(
      releaseCalls,
      releaseCountBefore,
      'P2-1: cancelled dispatch returning status=busy must not force-release someone else’s active runner',
    );
  });

  it('exposes POST /api/agents/:agentId/interrupt for headless & PTY runtimes and cleanly stops/shuts down headless runners', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v371-interrupt-'));
    tempDirs.push(tmpDir);
    const workspace = path.join(tmpDir, 'agent-int');
    await fs.mkdir(workspace, { recursive: true });

    const mock = createMockHeadlessBridge();
    activeUnregisters.push(registerHeadlessRuntimeBridge(mock.bridge));

    mock.runners.set('headless:codex:eng-int-1', {
      runnerKey: 'headless:codex:eng-int-1',
      pid: 99101,
      provider: 'codex',
      agentId: 'eng-int-1',
      taskId: 'proj-int',
      sessionId: 'codex-int-1',
      cwd: workspace,
      busy: true,
      activeChannelId: 'project:int',
      idleMs: 0,
      state: 'busy',
      lastActivity: new Date().toISOString(),
    });
    assert.ok(listBusyCodexShellSessions().some((item) => item.sessionId === 'codex-int-1'));

    const fakePty = createFakePty(99202);
    ptySessionsMap.set('pty:eng-pty-2', {
      ptyKey: 'pty:eng-pty-2',
      pty: fakePty.pty,
      ws: null,
      buffer: [],
      bufferBytes: 0,
      projectPath: workspace,
      sessionId: 'claude-pty-2',
      providerSessionId: 'claude-pty-2',
      pendingClaudeSessionId: null,
      sessionIdPrefix: null,
      provider: 'claude',
      taskId: 'proj-int',
      agentId: 'eng-pty-2',
      activeChannelId: 'project:int',
      createdAt: Date.now(),
      lastOutputAt: Date.now(),
      lastDispatchedAt: Date.now(),
      lastInjectionCompletedAt: Date.now(),
      lastClaudeStatusUpdatedAt: null,
      lastUserInputAt: null,
      hasUnsubmittedUserInput: false,
      pendingInjection: true,
      externalLockDetected: false,
      externalLockNotified: false,
      hibernating: false,
      exited: false,
      tuiStarted: true,
      onDataHooks: new Set(),
      busyStartedAt: Date.now(),
      activityBuffer: '',
      claudeColorScheme: null,
      pendingOutput: '',
      pendingOutputTimer: null,
      pendingOutputStartedAt: 0,
      cursorHiddenDuringCoalesce: false,
      lastOutputSentAt: 0,
      syncCoalescer: { push: () => {}, flush: () => {}, reset: () => {}, isBuffering: () => false },
    });

    const agentsById = new Map([
      ['eng-int-1', { id: 'eng-int-1', provider: 'codex', sessionId: 'codex-int-1' }],
      ['eng-pty-2', { id: 'eng-pty-2', provider: 'claude', sessionId: 'claude-pty-2' }],
      ['eng-idle-3', { id: 'eng-idle-3', provider: 'agy', sessionId: 'agy-idle-3' }],
    ]);
    const stubAgentsService = {
      getAgent: async (id: string) => agentsById.get(id) ?? null,
    } as unknown as AgentsService;

    const app = express();
    app.use(express.json());
    app.use('/api/agents', createAgentsRouter(stubAgentsService));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const postInterrupt = async (agentId: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/agents/${encodeURIComponent(agentId)}/interrupt`, {
        method: 'POST',
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    try {
      // 1. Interrupt busy headless runner.
      const resHeadless = await postInterrupt('eng-int-1');
      assert.equal(resHeadless.status, 200);
      assert.equal(resHeadless.json.ok, true);
      assert.equal(resHeadless.json.interrupted, true);
      assert.equal(resHeadless.json.runtimeMode, 'headless');
      assert.equal(resHeadless.json.runnerKey, 'headless:codex:eng-int-1');
      assert.equal(mock.interruptCalls.length, 1);

      // 2. Interrupt busy managed PTY -> writes Ctrl+C (`\x03`).
      const resPty = await postInterrupt('eng-pty-2');
      assert.equal(resPty.status, 200);
      assert.equal(resPty.json.interrupted, true);
      assert.equal(resPty.json.runtimeMode, 'pty');
      assert.equal(resPty.json.ptyKey, 'pty:eng-pty-2');
      assert.ok(fakePty.written.includes('\x03'));

      // 3. Idle agent -> interrupted: false.
      const resIdle = await postInterrupt('eng-idle-3');
      assert.equal(resIdle.status, 200);
      assert.equal(resIdle.json.interrupted, false);
      assert.equal(resIdle.json.runtimeMode, null);

      // 4. Unknown agent -> 404 AGENT_NOT_FOUND.
      const resMissing = await postInterrupt('no-such-agent');
      assert.equal(resMissing.status, 404);
      assert.equal(resMissing.json.code, 'AGENT_NOT_FOUND');

      // 5. Direct `interruptManagedAgent` & `stopManagedPtysForAgent` & `shutdownManagedPtys` cover headless runners.
      const directIdle = await interruptManagedAgent({ agentId: 'eng-int-1', provider: 'codex', sessionId: 'codex-int-1' });
      assert.equal(directIdle.interrupted, false);

      const stopped = stopManagedPtysForAgent({ agentId: 'eng-int-1', provider: 'codex', sessionId: 'codex-int-1' });
      assert.ok(stopped.ptyKeys.includes('headless:codex:eng-int-1'));
      await flushMicrotasks();
      assert.equal(mock.runners.size, 0);

      // Seed another runner and verify `shutdownManagedPtys()` triggers `bridge.shutdownAll()`.
      mock.runners.set('headless:claude:eng-sd', {
        runnerKey: 'headless:claude:eng-sd',
        pid: 99303,
        provider: 'claude',
        agentId: 'eng-sd',
        taskId: 'proj-sd',
        sessionId: 'claude-sd',
        cwd: workspace,
        busy: false,
        activeChannelId: null,
        idleMs: 1000,
        state: 'idle',
        lastActivity: new Date().toISOString(),
      });
      const closed = shutdownManagedPtys();
      assert.ok(closed >= 1);
      await flushMicrotasks();
      assert.equal(mock.getShutdownCount(), 1);
      assert.equal(mock.runners.size, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

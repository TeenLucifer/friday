import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import {
  createGroupChatCoordinator,
  createGroupChatService,
} from '@/modules/group-chat/index.js';
import {
  dispatchManagedPtySession,
  evictHotPtys,
  getManagedPtySnapshot,
  isManagedPtyBusy,
  listAllManagedPtySnapshots,
  listBusyCodexShellSessions,
  listManagedPtySnapshotsForTask,
  nudgeManagedPtyEnter,
  subscribeManagedPtyLifecycle,
  type ManagedPtyLifecycleEvent,
} from '@/modules/websocket/index.js';
import { schedulePromptInjectionWhenReady } from '@/modules/websocket/services/pty-dispatch.service.js';
import {
  ptySessionsMap,
  spawnManagedPtyEntry,
} from '@/modules/websocket/services/pty-pool.service.js';

type FakePtyHandle = {
  pid: number;
  cols: number;
  rows: number;
  process: string;
  handleFlowControl: boolean;
  inputs: string[];
  killed: boolean;
  onData: (cb: (chunk: string) => void) => { dispose: () => void };
  onExit: (cb: (event: { exitCode: number; signal?: number }) => void) => { dispose: () => void };
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  clear: () => void;
  kill: () => void;
  pause: () => void;
  resume: () => void;
  emitData: (chunk: string) => void;
  emitExit: (exitCode?: number) => void;
};

function createFakeCodexPty(pid = 41001): FakePtyHandle {
  let dataListener: ((chunk: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  const inputs: string[] = [];
  const pty: FakePtyHandle = {
    pid,
    cols: 120,
    rows: 36,
    process: 'codex',
    handleFlowControl: false,
    inputs,
    killed: false,
    onData: (cb) => {
      dataListener = cb;
      return { dispose: () => { if (dataListener === cb) dataListener = null; } };
    },
    onExit: (cb) => {
      exitListener = cb;
      return { dispose: () => { if (exitListener === cb) exitListener = null; } };
    },
    write: (data: string) => {
      inputs.push(data);
    },
    resize: () => undefined,
    clear: () => undefined,
    kill: () => {
      pty.killed = true;
    },
    pause: () => undefined,
    resume: () => undefined,
    emitData: (chunk: string) => {
      dataListener?.(chunk);
    },
    emitExit: (exitCode = 0) => {
      exitListener?.({ exitCode });
    },
  };
  return pty;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('codex-stale-busy-after-turn-error (OSC 7501 state=error)', () => {
  it('clears Codex busy state immediately on working -> error across BEL, ST, suffixes, uppercase, and split chunks without relying on grace timeout', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-codex-osc-err-'));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    const pty = createFakeCodexPty(41010);
    const sessionId = '01a26f4c-26e6-7db1-9734-51af9cd30001';
    const ptyKey = `test-codex-osc-err-${Date.now()}`;
    const { sessionEntry } = spawnManagedPtyEntry({
      ptyKey,
      message: {
        type: 'init',
        projectPath: dir,
        provider: 'codex',
        sessionId,
        hasSession: true,
        cols: 120,
        rows: 36,
      },
      resolvedProjectPath: dir,
      displayProjectPath: dir,
      provider: 'codex',
      sessionId,
      resumeSessionId: sessionId,
      colorScheme: null,
      isLoginCommand: false,
      ws: null,
      taskId: 'proj-osc-err',
      agentId: 'eng-codex-1',
      dependencies: {
        resolveProviderSessionId: (id) => id,
        spawnPty: () => pty as never,
      },
    });
    const lifecycleEvents: ManagedPtyLifecycleEvent[] = [];
    const unsubscribe = subscribeManagedPtyLifecycle((event) => {
      if (event.ptyKey === ptyKey) lifecycleEvents.push(event);
    });
    t.after(() => {
      unsubscribe();
      sessionEntry.cancelPendingInjection?.();
      ptySessionsMap.delete(ptyKey);
    });

    const variants: Array<{ label: string; chunks: string[] }> = [
      { label: 'BEL bare', chunks: ['Error: upstream 500\r\n\x1b]7501;state=error\x07'] },
      { label: 'ST bare', chunks: ['Error: timeout\r\n\x1b]7501;state=error\x1b\\'] },
      { label: 'BEL colon suffix', chunks: ['\x1b]7501;state=error:app=codex:code=503\x07'] },
      { label: 'ST semicolon suffix', chunks: ['\x1b]7501;state=error;app=codex;reason=aborted\x1b\\'] },
      { label: 'prefixed param', chunks: ['\x1b]7501;app=codex:state=error\x07'] },
      { label: 'uppercase state', chunks: ['\x1b]7501;state=ERROR:app=codex\x07'] },
      {
        label: 'split across chunks including ST escape boundary',
        chunks: ['Error: split frame\r\n\x1b]7501;sta', 'te=err', 'or:app=codex\x1b', '\\'],
      },
    ];

    for (let i = 0; i < variants.length; i += 1) {
      const variant = variants[i];
      // Simulate a fresh dispatch inside the default 15s grace window.
      sessionEntry.lastDispatchedAt = Date.now();
      sessionEntry.activeChannelId = 'project:osc-err';

      pty.emitData('\x1b]7501;state=working:app=codex\x07');
      assert.equal(
        listBusyCodexShellSessions().some((s) => s.sessionId === sessionId),
        true,
        `${variant.label}: working must mark Codex busy`,
      );
      assert.equal(isManagedPtyBusy(sessionEntry), true, `${variant.label}: must be busy while working`);

      // Malformed unknown suffix state must NOT prematurely clear busy.
      pty.emitData('\x1b]7501;state=error_bogus\x07');
      assert.equal(sessionEntry.busyStartedAt !== null, true, `${variant.label}: malformed state must not clear busy`);

      for (const chunk of variant.chunks) {
        pty.emitData(chunk);
      }

      // Busy clears IMMEDIATELY (even inside the 15s default dispatch grace window — zero timeout wait).
      assert.equal(sessionEntry.busyStartedAt, null, `${variant.label}: busyStartedAt must clear immediately`);
      assert.equal(sessionEntry.activeChannelId, null, `${variant.label}: activeChannelId must clear immediately`);
      assert.equal(
        listBusyCodexShellSessions().some((s) => s.sessionId === sessionId),
        false,
        `${variant.label}: listBusyCodexShellSessions must drop session`,
      );
      assert.equal(
        isManagedPtyBusy(sessionEntry),
        false,
        `${variant.label}: isManagedPtyBusy must be false immediately inside 15s grace window`,
      );

      const snap = getManagedPtySnapshot({ ptyKey });
      assert.equal(snap.busy, false, `${variant.label}: snapshot.busy must be false`);
      assert.equal(snap.state, 'idle', `${variant.label}: snapshot.state must be idle`);
      assert.equal(snap.activeChannelId, null, `${variant.label}: snapshot.activeChannelId must be null`);
      assert.equal(snap.turnCompleted, false, `${variant.label}: failed turn must NOT report turnCompleted=true`);

      assert.equal(lifecycleEvents.length, i + 1, `${variant.label}: must emit exactly one turn_idle`);
      assert.equal(lifecycleEvents[i]?.type, 'turn_idle');
      assert.equal(lifecycleEvents[i]?.turnOutcome, 'error');
      if (variant.label === 'BEL bare') {
        assert.ok(lifecycleEvents[i]?.recentOutput.includes('upstream 500'));
      }
    }

    // Detached idle-after-error PTY is no longer protected from eviction as busy.
    const evictResult = evictHotPtys({
      now: Date.now() + 60 * 60 * 1000,
      idleTtlMs: 1_000,
    });
    assert.ok(
      evictResult.evicted.some((item) => item.ptyKey === ptyKey),
      'idle-after-error Codex PTY must not stay permanently busy-protected in hot PTY pool',
    );
  });

  it('handles repeated error events idempotently and preserves pendingInjection cold-start activeChannelId before working', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-codex-repeat-err-'));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    const pty = createFakeCodexPty(41020);
    const sessionId = '01a26f4c-26e6-7db1-9734-51af9cd30002';
    const ptyKey = `test-codex-repeat-err-${Date.now()}`;
    const { sessionEntry } = spawnManagedPtyEntry({
      ptyKey,
      message: {
        type: 'init',
        projectPath: dir,
        provider: 'codex',
        sessionId,
        hasSession: true,
        cols: 120,
        rows: 36,
      },
      resolvedProjectPath: dir,
      displayProjectPath: dir,
      provider: 'codex',
      sessionId,
      resumeSessionId: sessionId,
      colorScheme: null,
      isLoginCommand: false,
      ws: null,
      taskId: 'proj-repeat-err',
      agentId: 'eng-codex-2',
      dependencies: {
        resolveProviderSessionId: (id) => id,
        spawnPty: () => pty as never,
      },
    });
    const events: ManagedPtyLifecycleEvent[] = [];
    const unsubscribe = subscribeManagedPtyLifecycle((event) => {
      if (event.ptyKey === ptyKey) events.push(event);
    });
    t.after(() => {
      unsubscribe();
      sessionEntry.cancelPendingInjection?.();
      ptySessionsMap.delete(ptyKey);
    });

    // Cold-start error before working while pendingInjection=true must not wipe activeChannelId or emit turn_idle.
    sessionEntry.lastDispatchedAt = Date.now();
    sessionEntry.activeChannelId = 'project:repeat';
    sessionEntry.pendingInjection = true;
    pty.emitData('\x1b]7501;state=error:app=codex\x07');
    assert.equal(sessionEntry.activeChannelId, 'project:repeat');
    assert.equal(events.length, 0);

    // Real turn starts -> ends with repeated error frames in one chunk and subsequent chunk.
    sessionEntry.pendingInjection = false;
    pty.emitData('\x1b]7501;state=working\x07');
    pty.emitData('\x1b]7501;state=error:app=codex\x07\x1b]7501;state=error:app=codex\x1b\\');
    pty.emitData('\x1b]7501;state=error\x07');

    assert.equal(events.length, 1, 'repeated error events must emit turn_idle strictly once');
    assert.equal(events[0]?.turnOutcome, 'error');
    assert.equal(getManagedPtySnapshot({ ptyKey }).busy, false);
    assert.equal(getManagedPtySnapshot({ ptyKey }).turnCompleted, false);

    // Subsequent successful round still works normally.
    sessionEntry.lastDispatchedAt = Date.now();
    sessionEntry.activeChannelId = 'project:repeat';
    pty.emitData('\x1b]7501;state=working\x07');
    assert.equal(getManagedPtySnapshot({ ptyKey }).busy, true);
    pty.emitData('\x1b]7501;state=done:app=codex\x07');
    assert.equal(events.length, 2);
    assert.equal(events[1]?.turnOutcome, 'completed');
    assert.equal(getManagedPtySnapshot({ ptyKey }).busy, false);
    assert.equal(getManagedPtySnapshot({ ptyKey }).turnCompleted, true);
  });

  it('never marks a Codex state=error turn as delivery-confirmed, does not send spurious Enter nudges or re-dispatches, and ignores prior error during pendingInjection', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-codex-dc-err-'));
    const db = new Database(':memory:');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
    db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

    const nodeId = 'node-local-dc-err';
    const agentId = 'eng-codex-dc';
    const sessionId = '01a26f4c-26e6-7db1-9734-51af9cd30003';
    const ptyKey = `test-codex-dc-${Date.now()}`;
    const agentsRepo = createWorkbenchAgentsRepository(() => db);
    const groupRepo = createGroupChatRepository(() => db);

    agentsRepo.createAgent({
      id: agentId,
      nodeId,
      name: '喷火龙',
      isCoordinator: false,
      provider: 'codex',
      sessionId,
      workspaceDir: dir,
      launchCwd: dir,
      avatarPokemonId: 6,
      status: 'active',
    });

    const pty = createFakeCodexPty(41030);
    const { sessionEntry } = spawnManagedPtyEntry({
      ptyKey,
      message: {
        type: 'init',
        projectPath: dir,
        provider: 'codex',
        sessionId,
        hasSession: true,
        cols: 120,
        rows: 36,
      },
      resolvedProjectPath: dir,
      displayProjectPath: dir,
      provider: 'codex',
      sessionId,
      resumeSessionId: sessionId,
      colorScheme: null,
      isLoginCommand: false,
      ws: null,
      taskId: 'proj-dc',
      agentId,
      dependencies: {
        resolveProviderSessionId: (id) => id,
        spawnPty: () => pty as never,
      },
    });

    const groupChatService = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      getNodeId: () => nodeId,
      getNodeName: () => 'Mac-Test',
    });

    let dispatchCalls = 0;
    let nudgeCalls = 0;
    let nextDispatchPendingInjection = false;
    const warnLogs: string[] = [];
    const infoLogs: string[] = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args.map((a) => String(a)).join(' '));
    };
    console.log = (...args: unknown[]) => {
      infoLogs.push(args.map((a) => String(a)).join(' '));
    };

    const coordinator = createGroupChatCoordinator({
      workbenchRoot: dir,
      groupChatService,
      tasksService: {
        readTask: async (id: string) =>
          id === 'proj-dc'
            ? {
                id: 'proj-dc',
                title: '投递确认回归',
                status: 'in_progress',
                repos: [],
                sessions: [{ provider: 'codex', id: sessionId }],
                taskDir: dir,
                readmePath: path.join(dir, 'README.md'),
              }
            : null,
        listTaskMembers: (id: string) =>
          id === 'proj-dc'
            ? [{ agentId, agentNodeId: nodeId, memberRole: 'member', agent: { sessionId, isCoordinator: false } }]
            : [],
      } as never,
      agentsRepository: agentsRepo,
      dispatchPty: () => {
        dispatchCalls += 1;
        const dispatchedAt = Date.now();
        sessionEntry.pendingInjection = nextDispatchPendingInjection;
        sessionEntry.lastDispatchedAt = dispatchedAt;
        sessionEntry.activeChannelId = projectChannelId;
        return {
          status: 'reused',
          ptyKey,
          sessionId,
          provider: 'codex',
          cwd: dir,
          dispatchedAt,
          pendingInjection: nextDispatchPendingInjection,
        };
      },
      nudgePtyEnter: () => {
        nudgeCalls += 1;
        return { nudged: true };
      },
      subscribePtyLifecycle: subscribeManagedPtyLifecycle,
      pollIntervalMs: 60_000,
      deliveryConfirmDelayMs: 45,
      deliveryRetryDelayMs: 45,
      deliveryInjectionPollMs: 10,
      deliveryInjectionMaxWaitMs: 500,
    });
    coordinator.start();

    const ensured = await groupChatService.ensureProjectGroupChannel({
      projectId: 'proj-dc',
      projectNodeId: nodeId,
      projectTitle: '投递确认回归',
      members: [{ agentId, agentNodeId: nodeId, name: '喷火龙', avatarPokemonId: 6 }],
    });
    const projectChannelId = ensured.channel.id;
    const mentionId = `agent:${nodeId}:${agentId}`;

    t.after(async () => {
      console.warn = origWarn;
      console.log = origLog;
      coordinator.stop();
      sessionEntry.cancelPendingInjection?.();
      ptySessionsMap.delete(ptyKey);
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    });

    // 1. Dispatched turn starts working then fails with state=error before confirm delay:
    //    must abort with turn-error warning (NOT confirmed), ZERO Enter nudge, ZERO Stage 2 re-dispatch.
    await groupChatService.sendMessage({
      channelId: projectChannelId,
      senderType: 'user',
      senderName: '黄皮耗子',
      content: 'DC_TURN_1_ERR',
      mentions: [mentionId],
    });
    await waitForCondition(() => dispatchCalls === 1);
    pty.emitData('\x1b]7501;state=working:app=codex\x07');
    pty.emitData('API error 502\r\n\x1b]7501;state=error:app=codex\x1b\\');

    assert.equal(getManagedPtySnapshot({ ptyKey }).turnCompleted, false);
    assert.ok(
      warnLogs.some((line) => line.includes('ended with provider turn error (not confirmed)')),
      'must log turn error abort warning rather than confirming delivery',
    );
    assert.equal(
      infoLogs.some((line) => line.includes('delivery confirmed')),
      false,
      'must never log delivery confirmed for state=error',
    );

    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(nudgeCalls, 0, 'error turn must not trigger Stage 1 Enter nudge on blank prompt');
    assert.equal(dispatchCalls, 1, 'error turn must not trigger blind Stage 2 re-dispatch');

    // 2. Prior turn working -> error while a new dispatch is still in pendingInjection=true
    //    must NOT abort the new dispatch's delivery confirmation; once injection settles without
    //    entering working, Stage 1 Enter nudge still fires as expected.
    warnLogs.length = 0;
    nextDispatchPendingInjection = true;
    await groupChatService.sendMessage({
      channelId: projectChannelId,
      senderType: 'user',
      senderName: '黄皮耗子',
      content: 'DC_TURN_2_PENDING',
      mentions: [mentionId],
    });
    await waitForCondition(() => dispatchCalls === 2);
    pty.emitData('\x1b]7501;state=working\x07');
    pty.emitData('\x1b]7501;state=error\x07');
    assert.equal(
      warnLogs.some((line) => line.includes('ended with provider turn error (not confirmed)')),
      false,
      'prior turn error during pendingInjection must not abort new confirmation',
    );

    // Injection finishes, no working arrives -> Stage 1 Enter nudge fires (proving confirmation stayed alive).
    sessionEntry.pendingInjection = false;
    sessionEntry.lastDispatchedAt = Date.now();
    sessionEntry.lastInjectionCompletedAt = sessionEntry.lastDispatchedAt;
    await waitForCondition(() => nudgeCalls === 1, 500);
    assert.equal(nudgeCalls, 1, 'confirmation must remain active and run Stage 1 nudge after pendingInjection settles');
  });

  it('unblocks deferred schedulePromptInjectionWhenReady input immediately after working -> error clears busyStartedAt', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-codex-defer-err-'));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    const pty = createFakeCodexPty(41040);
    const sessionId = '01a26f4c-26e6-7db1-9734-51af9cd30004';
    const ptyKey = `test-codex-defer-${Date.now()}`;
    const { sessionEntry } = spawnManagedPtyEntry({
      ptyKey,
      message: {
        type: 'init',
        projectPath: dir,
        provider: 'codex',
        sessionId,
        hasSession: true,
        cols: 120,
        rows: 36,
      },
      resolvedProjectPath: dir,
      displayProjectPath: dir,
      provider: 'codex',
      sessionId,
      resumeSessionId: sessionId,
      colorScheme: null,
      isLoginCommand: false,
      ws: null,
      taskId: 'proj-defer',
      agentId: 'eng-codex-defer',
      dependencies: {
        resolveProviderSessionId: (id) => id,
        spawnPty: () => pty as never,
      },
    });
    t.after(() => {
      sessionEntry.cancelPendingInjection?.();
      ptySessionsMap.delete(ptyKey);
    });

    // Turn 1 is actively working.
    pty.emitData('\x1b]7501;state=working:app=codex\x07');
    assert.notEqual(sessionEntry.busyStartedAt, null);

    // Queue a deferred injection while busy.
    sessionEntry.activeChannelId = 'project:deferred';
    schedulePromptInjectionWhenReady(sessionEntry, 'DEFERRED_AFTER_ERROR_PROMPT', {
      readySettleMs: 10,
      idleSettleMs: 10,
      submitDelayMs: 0,
      pasteChunkDelayMs: 0,
      maxWaitMs: 5_000,
    });
    assert.equal(sessionEntry.pendingInjection, true);

    // Trigger readiness marker while still working -> must stay deferred (0 writes).
    pty.emitData('\x1b[?2004h');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(pty.inputs.length, 0, 'deferred input must wait while Codex is working');

    // Working turn fails with OSC 7501 state=error -> clears busyStartedAt, preserves activeChannelId, unblocks injection!
    pty.emitData('\x1b]7501;state=error:app=codex\x1b\\');
    assert.equal(sessionEntry.busyStartedAt, null);
    assert.equal(sessionEntry.activeChannelId, 'project:deferred');

    await waitForCondition(() => pty.inputs.join('').includes('DEFERRED_AFTER_ERROR_PROMPT'), 1000);
    assert.ok(
      pty.inputs.join('').includes('DEFERRED_AFTER_ERROR_PROMPT'),
      'deferred input must inject promptly once state=error clears busy',
    );
    assert.equal(pty.inputs.at(-1), '\r');
  });

  it('end-to-end group-chat integration: drops member busy dot on state=error, flushes queued wakeup immediately, and wakes subsequent round in same PTY', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-codex-e2e-err-'));
    const db = new Database(':memory:');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
    db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

    const nodeId = 'node-local-codex-err';
    const agentId = 'eng-codex-e2e';
    const sessionId = '01a26f4c-26e6-7db1-9734-51af9cd30005';
    const agentsRepo = createWorkbenchAgentsRepository(() => db);
    const groupRepo = createGroupChatRepository(() => db);

    agentsRepo.createAgent({
      id: agentId,
      nodeId,
      name: '喷火龙',
      isCoordinator: false,
      provider: 'codex',
      sessionId,
      workspaceDir: dir,
      launchCwd: dir,
      avatarPokemonId: 6,
      status: 'active',
    });

    const spawnedPtys: FakePtyHandle[] = [];
    const dispatchDeps = {
      resolveProviderSessionId: (id: string) => id,
      getAgentById: (id: string) => agentsRepo.getAgent(id),
      getLocalNodeId: () => nodeId,
      ensureCodexProjectTrusted: () => true,
      spawnPty: () => {
        const fake = createFakeCodexPty(42000 + spawnedPtys.length);
        spawnedPtys.push(fake);
        return fake as never;
      },
    };

    const groupChatService = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      getNodeId: () => nodeId,
      getNodeName: () => 'Mac-Test',
      listTaskPtySnapshots: listManagedPtySnapshotsForTask,
      listAllPtySnapshots: listAllManagedPtySnapshots,
    });

    const coordinator = createGroupChatCoordinator({
      workbenchRoot: dir,
      groupChatService,
      tasksService: {
        readTask: async (id: string) =>
          id === 'proj-codex-err'
            ? {
                id: 'proj-codex-err',
                title: 'Codex 错误清忙回归',
                status: 'in_progress',
                repos: [],
                sessions: [{ provider: 'codex', id: sessionId }],
                taskDir: dir,
                readmePath: path.join(dir, 'README.md'),
              }
            : null,
        listTaskMembers: (id: string) =>
          id === 'proj-codex-err'
            ? [
                {
                  agentId,
                  agentNodeId: nodeId,
                  memberRole: 'member',
                  agent: { sessionId, isCoordinator: false },
                },
              ]
            : [],
      } as never,
      agentsRepository: agentsRepo,
      dispatchPty: (input) =>
        dispatchManagedPtySession(
          {
            ...input,
            timing: {
              readySettleMs: 5,
              idleSettleMs: 5,
              submitDelayMs: 0,
              pasteChunkDelayMs: 0,
              maxWaitMs: 500,
            },
          },
          dispatchDeps,
        ),
      nudgePtyEnter: nudgeManagedPtyEnter,
      listTaskPtySnapshots: listManagedPtySnapshotsForTask,
      listAllPtySnapshots: listAllManagedPtySnapshots,
      subscribePtyLifecycle: subscribeManagedPtyLifecycle,
      pollIntervalMs: 60_000,
      deliveryConfirmDelayMs: 50,
      deliveryRetryDelayMs: 50,
      deliveryInjectionPollMs: 10,
      deliveryInjectionMaxWaitMs: 500,
    });
    coordinator.start();

    const ensured = await groupChatService.ensureProjectGroupChannel({
      projectId: 'proj-codex-err',
      projectNodeId: nodeId,
      projectTitle: 'Codex 错误清忙回归',
      members: [{ agentId, agentNodeId: nodeId, name: '喷火龙', avatarPokemonId: 6 }],
    });
    const projectChannelId = ensured.channel.id;
    const mentionId = `agent:${nodeId}:${agentId}`;

    t.after(async () => {
      coordinator.stop();
      for (const [key, sess] of [...ptySessionsMap.entries()]) {
        if (sess.agentId === agentId) {
          sess.cancelPendingInjection?.();
          ptySessionsMap.delete(key);
        }
      }
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    });

    const getMember = async () => {
      const snap = await groupChatService.collectLocalMembersSnapshot();
      return snap.members.find((m) => m.agentId === agentId);
    };

    // --- Part A: Standalone working -> error drops group member busy dot, next mention wakes normally ---
    await groupChatService.sendMessage({
      channelId: projectChannelId,
      senderType: 'user',
      senderName: '黄皮耗子',
      content: 'ROUND_1_WILL_ERROR',
      mentions: [mentionId],
    });
    await waitForCondition(() => spawnedPtys.length === 1);
    const pty = spawnedPtys[0];
    // Ready Codex cold-start prompt so Turn 1 injects.
    pty.emitData('\x1b[?2004h');
    await waitForCondition(() => pty.inputs.join('').includes('ROUND_1_WILL_ERROR'));

    // Codex enters working -> group member busy dot turns ON.
    pty.emitData('\x1b]7501;state=working:app=codex\x07');
    const busyMember1 = await getMember();
    assert.equal(busyMember1?.busy, true);
    assert.equal(busyMember1?.activeChannelId, projectChannelId);
    assert.equal(busyMember1?.state, 'running');

    // Turn 1 fails with split ST error frame (still well within 15s grace window).
    pty.emitData('Turn failed: rate limited\r\n\x1b]7501;state=err');
    pty.emitData('or:app=codex\x1b\\');

    // Member busy dot MUST disappear immediately!
    const idleAfterErr = await getMember();
    assert.equal(idleAfterErr?.busy, false, 'member busy dot must clear immediately after state=error');
    assert.equal(idleAfterErr?.activeChannelId, null);
    assert.equal(idleAfterErr?.state, 'idle');
    assert.equal(getManagedPtySnapshot({ provider: 'codex', sessionId }).turnCompleted, false);

    // Wait past delivery confirmation window -> zero spurious re-dispatch of ROUND_1_WILL_ERROR.
    const inputsAfterErr = pty.inputs.length;
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(pty.inputs.length, inputsAfterErr, 'delivery confirmation must not nudge or re-dispatch failed Turn 1');

    // Fresh Turn 2 mention wakes the SAME retained Codex PTY normally.
    await groupChatService.sendMessage({
      channelId: projectChannelId,
      senderType: 'user',
      senderName: '黄皮耗子',
      content: 'ROUND_2_AFTER_ERROR',
      mentions: [mentionId],
    });
    await waitForCondition(() => pty.inputs.join('').includes('ROUND_2_AFTER_ERROR'));
    assert.equal(spawnedPtys.length, 1, 'must reuse retained Codex PTY');

    // --- Part B: Message queued while busy flushes IMMEDIATELY when Turn 2 hits state=error ---
    pty.emitData('\x1b]7501;state=working:app=codex\x07');
    assert.equal((await getMember())?.busy, true);

    await groupChatService.sendMessage({
      channelId: projectChannelId,
      senderType: 'user',
      senderName: '黄皮耗子',
      content: 'ROUND_3_QUEUED_WHILE_BUSY',
      mentions: [mentionId],
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(
      pty.inputs.join('').includes('ROUND_3_QUEUED_WHILE_BUSY'),
      false,
      'message arriving while busy must remain queued until turn ends',
    );

    // Turn 2 ends with state=error -> immediately flushes queued Round 3 into the SAME PTY!
    pty.emitData('\x1b]7501;state=error:app=codex\x07');
    await waitForCondition(() => pty.inputs.join('').includes('ROUND_3_QUEUED_WHILE_BUSY'));
    assert.equal(spawnedPtys.length, 1);
    assert.ok(
      pty.inputs.join('').includes('ROUND_3_QUEUED_WHILE_BUSY'),
      'queued wakeup must flush immediately on working -> error without waiting for timeout',
    );

    // Round 3 completes normally -> busy clears and turnCompleted=true.
    pty.emitData('\x1b]7501;state=working:app=codex\x07');
    assert.equal((await getMember())?.busy, true);
    pty.emitData('\x1b]7501;state=done:app=codex\x07');
    const finalMember = await getMember();
    assert.equal(finalMember?.busy, false);
    assert.equal(finalMember?.activeChannelId, null);
    assert.equal(finalMember?.state, 'idle');
    assert.equal(getManagedPtySnapshot({ provider: 'codex', sessionId }).turnCompleted, true);
  });
});

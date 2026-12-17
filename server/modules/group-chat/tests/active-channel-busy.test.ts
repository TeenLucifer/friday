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
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createDeliveryConfirmationManager } from '@/modules/group-chat/delivery-confirmation.js';
import type { GroupChatService } from '@/modules/group-chat/group-chat.service.js';
import { createGroupMembersService } from '@/modules/group-chat/group-members.service.js';
import {
  applyBrowserUserInputState,
  createDec2026SyncCoalescer,
  dispatchManagedPtySession,
  getManagedPtySnapshot,
  listAllManagedPtySnapshots,
  ptySessionsMap,
  spawnManagedPtyEntry,
  type DispatchManagedPtyInput,
  type PtySessionEntry,
} from '@/modules/websocket/index.js';

describe('v3.5.11: real activeChannelId on PTY dispatch and group member snapshots', () => {
  it('sets activeChannelId on actual dispatch, keeps it intact when another channel is rejected as busy, and clears it on idle', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-active-channel-'));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    const db = new Database(':memory:');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
    t.after(() => db.close());

    const repository = createGroupChatRepository(() => db);
    const agentsRepository = createWorkbenchAgentsRepository(() => db);
    const localNodeId = 'node-local-active-ch';
    const sessionId = '11111111-1111-4111-8111-111111111111';

    agentsRepository.createAgent({
      id: 'eng-busy-test',
      nodeId: localNodeId,
      name: '测试工程 1 号',
      isCoordinator: false,
      provider: 'claude',
      sessionId,
      workspaceDir: dir,
      launchCwd: dir,
      status: 'active',
    });

    const ptyKey = `test-active-channel-${Date.now()}`;
    const entry: PtySessionEntry = {
      ptyKey,
      pty: {
        pid: 42424,
        cols: 120,
        rows: 36,
        process: 'claude',
        handleFlowControl: false,
        onData: () => ({ dispose: () => undefined }),
        onExit: () => ({ dispose: () => undefined }),
        write: () => undefined,
        resize: () => undefined,
        clear: () => undefined,
        kill: () => undefined,
        pause: () => undefined,
        resume: () => undefined,
      },
      ws: null,
      buffer: [],
      bufferBytes: 0,
      projectPath: path.resolve(dir),
      sessionId,
      providerSessionId: sessionId,
      pendingClaudeSessionId: null,
      sessionIdPrefix: null,
      provider: 'claude',
      taskId: 'eng-busy-test',
      agentId: 'eng-busy-test',
      activeChannelId: null,
      createdAt: Date.now() - 60_000,
      lastOutputAt: Date.now() - 30_000,
      lastDispatchedAt: null,
      lastInjectionCompletedAt: Date.now() - 30_000,
      lastClaudeStatusUpdatedAt: null,
      lastUserInputAt: null,
      hasUnsubmittedUserInput: false,
      pendingInjection: false,
      externalLockDetected: false,
      externalLockNotified: false,
      hibernating: false,
      exited: false,
      tuiStarted: true,
      onDataHooks: new Set(),
      busyStartedAt: null,
      activityBuffer: '',
      claudeColorScheme: null,
      pendingOutput: '',
      pendingOutputTimer: null,
      pendingOutputStartedAt: 0,
      cursorHiddenDuringCoalesce: false,
      lastOutputSentAt: 0,
      syncCoalescer: createDec2026SyncCoalescer({ onEmit: () => undefined }),
    };

    ptySessionsMap.set(ptyKey, entry);
    t.after(() => {
      entry.cancelPendingInjection?.();
      ptySessionsMap.delete(ptyKey);
    });

    let claudeBusy = false;
    let claudeStatusUpdatedAt = Date.now() - 10_000;
    const readClaudeSessionBusy = () => ({
      pid: 42424,
      sessionId,
      busy: claudeBusy,
      status: claudeBusy ? ('busy' as const) : ('idle' as const),
      startedAt: claudeBusy ? claudeStatusUpdatedAt : null,
      statusUpdatedAt: claudeStatusUpdatedAt,
    });

    const membersService = createGroupMembersService({
      repository,
      agentsRepository,
      getNodeId: () => localNodeId,
      getNodeName: () => 'Mac-Test',
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => listAllManagedPtySnapshots({ readClaudeSessionBusy }),
    });

    // 1. Dispatch from project channel -> succeeds and stamps activeChannelId.
    const firstDispatch = dispatchManagedPtySession(
      {
        taskId: 'eng-busy-test',
        agentId: 'eng-busy-test',
        activeChannelId: 'project:test-project-1',
        provider: 'claude',
        sessionId,
        cwd: dir,
        prompt: 'execute project task',
        skipPendingHandoff: true,
        timing: {
          submitDelayMs: 0,
          postSubmitNudgeDelayMs: 0,
          busyGraceMs: 10_000,
        },
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => localNodeId,
        getAgentById: (id) => agentsRepository.getAgent(id),
        readClaudeSessionBusy,
      },
    );
    assert.equal(firstDispatch.status, 'reused');
    claudeBusy = true;
    claudeStatusUpdatedAt = Date.now();

    const busySnap = getManagedPtySnapshot({ ptyKey, readClaudeSessionBusy });
    assert.equal(busySnap.busy, true);
    assert.equal(busySnap.activeChannelId, 'project:test-project-1');

    const busyMembers = await membersService.listLocalMembers();
    const busyMember = busyMembers.members.find((m) => m.agentId === 'eng-busy-test');
    assert.equal(busyMember?.busy, true);
    assert.equal(busyMember?.activeChannelId, 'project:test-project-1');

    // 2. While busy, another channel attempts dispatch -> rejected as busy and MUST NOT overwrite activeChannelId.
    const secondDispatch = dispatchManagedPtySession(
      {
        taskId: 'eng-busy-test',
        agentId: 'eng-busy-test',
        activeChannelId: 'group',
        provider: 'claude',
        sessionId,
        cwd: dir,
        prompt: 'unrelated main group mention',
        skipPendingHandoff: true,
        timing: {
          submitDelayMs: 0,
          postSubmitNudgeDelayMs: 0,
          busyGraceMs: 10_000,
        },
      },
      {
        resolveProviderSessionId: (id) => id,
        getLocalNodeId: () => localNodeId,
        getAgentById: (id) => agentsRepository.getAgent(id),
        readClaudeSessionBusy,
      },
    );
    assert.equal(secondDispatch.status, 'busy');

    const stillBusySnap = getManagedPtySnapshot({ ptyKey, readClaudeSessionBusy });
    assert.equal(stillBusySnap.busy, true);
    assert.equal(
      stillBusySnap.activeChannelId,
      'project:test-project-1',
      'Rejected busy dispatch from another channel must never overwrite activeChannelId',
    );

    // 3. Once PTY transitions to idle, activeChannelId clears to null on both snapshot and GroupMemberRecord.
    claudeBusy = false;
    claudeStatusUpdatedAt = Date.now() + 5_000;
    entry.pendingInjection = false;
    const idleSnap = getManagedPtySnapshot({ ptyKey, readClaudeSessionBusy });
    assert.equal(idleSnap.busy, false);
    assert.equal(idleSnap.activeChannelId, null);
    assert.equal(entry.activeChannelId, null);

    const idleMembers = await membersService.listLocalMembers();
    const idleMember = idleMembers.members.find((m) => m.agentId === 'eng-busy-test');
    assert.equal(idleMember?.busy, false);
    assert.equal(idleMember?.activeChannelId, null);
  });

  it('preserves activeChannelId across cold-start idle markers and dispatch grace polls, clearing only after real working -> idle', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-active-channel-cold-'));
    t.after(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    // Part A: Codex cold start emits startup `7501;state=idle` before entering `working`.
    let onDataCb: ((chunk: string) => void) | null = null;
    const codexPtyKey = `test-cold-codex-${Date.now()}`;
    const { sessionEntry: codexSession } = spawnManagedPtyEntry({
      ptyKey: codexPtyKey,
      message: {
        type: 'init',
        projectPath: dir,
        provider: 'codex',
        hasSession: false,
        cols: 120,
        rows: 36,
      },
      resolvedProjectPath: dir,
      displayProjectPath: dir,
      provider: 'codex',
      sessionId: null,
      resumeSessionId: '',
      colorScheme: null,
      isLoginCommand: false,
      ws: null,
      taskId: 'eng-cold-codex',
      agentId: 'eng-cold-codex',
      dependencies: {
        resolveProviderSessionId: (id) => id,
        spawnPty: () => ({
          pid: 51515,
          cols: 120,
          rows: 36,
          process: 'codex',
          handleFlowControl: false,
          onData: (cb: (chunk: string) => void) => {
            onDataCb = cb;
            return { dispose: () => undefined };
          },
          onExit: () => ({ dispose: () => undefined }),
          write: () => undefined,
          resize: () => undefined,
          clear: () => undefined,
          kill: () => undefined,
          pause: () => undefined,
          resume: () => undefined,
        }),
      },
    });
    t.after(() => {
      codexSession.cancelPendingInjection?.();
      ptySessionsMap.delete(codexPtyKey);
    });

    // Simulate freshly dispatched turn still in cold-start injection window.
    codexSession.lastDispatchedAt = Date.now();
    codexSession.activeChannelId = 'project:cold-codex';
    codexSession.pendingInjection = true;

    // 1. Startup OSC idle marker while wasBusy === false MUST NOT clear activeChannelId.
    assert.ok(onDataCb, 'spawnManagedPtyEntry should subscribe to shellProcess.onData');
    (onDataCb as (chunk: string) => void)('\x1b]7501;state=idle\x07');
    assert.equal(codexSession.activeChannelId, 'project:cold-codex');

    // Even after pendingInjection completes (still within 15s grace window, before working starts),
    // another startup idle marker or snapshot poll with busyGraceMs=0 MUST NOT wipe activeChannelId.
    codexSession.pendingInjection = false;
    (onDataCb as (chunk: string) => void)('\x1b]7501;state=idle\x07');
    assert.equal(codexSession.activeChannelId, 'project:cold-codex');
    const preWorkingSnap = getManagedPtySnapshot({ ptyKey: codexPtyKey, busyGraceMs: 0 });
    assert.equal(preWorkingSnap.busy, false);
    assert.equal(preWorkingSnap.activeChannelId, null);
    assert.equal(
      codexSession.activeChannelId,
      'project:cold-codex',
      'Snapshot poll inside 15s dispatch grace window must not erase activeChannelId before working begins',
    );

    // 2. Real working starts -> snapshot surfaces busy=true + activeChannelId='project:cold-codex'.
    (onDataCb as (chunk: string) => void)('\x1b]7501;state=working\x07');
    const workingSnap = getManagedPtySnapshot({ ptyKey: codexPtyKey, busyGraceMs: 0 });
    assert.equal(workingSnap.busy, true);
    assert.equal(workingSnap.activeChannelId, 'project:cold-codex');

    // 3. Real working -> idle completion clears activeChannelId cleanly.
    (onDataCb as (chunk: string) => void)('\x1b]7501;state=idle\x07');
    assert.equal(codexSession.activeChannelId, null);
    const doneSnap = getManagedPtySnapshot({ ptyKey: codexPtyKey, busyGraceMs: 0 });
    assert.equal(doneSnap.busy, false);
    assert.equal(doneSnap.activeChannelId, null);

    // Part B: AGY cold start transient idle summary (lastModifiedAt >= lastDispatchedAt) before status flips to running.
    const agySid = '22222222-2222-4222-8222-222222222222';
    const agyPtyKey = `test-cold-agy-${Date.now()}`;
    const agyEntry: PtySessionEntry = {
      ptyKey: agyPtyKey,
      pty: {
        pid: 61616,
        cols: 120,
        rows: 36,
        process: 'agy',
        handleFlowControl: false,
        onData: () => ({ dispose: () => undefined }),
        onExit: () => ({ dispose: () => undefined }),
        write: () => undefined,
        resize: () => undefined,
        clear: () => undefined,
        kill: () => undefined,
        pause: () => undefined,
        resume: () => undefined,
      },
      ws: null,
      buffer: [],
      bufferBytes: 0,
      projectPath: path.resolve(dir),
      sessionId: agySid,
      providerSessionId: agySid,
      pendingClaudeSessionId: null,
      sessionIdPrefix: null,
      provider: 'agy',
      taskId: 'eng-cold-agy',
      agentId: 'eng-cold-agy',
      activeChannelId: 'project:cold-agy',
      createdAt: Date.now(),
      lastOutputAt: Date.now(),
      lastDispatchedAt: Date.now(),
      lastInjectionCompletedAt: Date.now(),
      lastClaudeStatusUpdatedAt: null,
      lastUserInputAt: null,
      hasUnsubmittedUserInput: false,
      pendingInjection: false,
      externalLockDetected: false,
      externalLockNotified: false,
      hibernating: false,
      exited: false,
      tuiStarted: true,
      onDataHooks: new Set(),
      busyStartedAt: null,
      activityBuffer: '',
      claudeColorScheme: null,
      pendingOutput: '',
      pendingOutputTimer: null,
      pendingOutputStartedAt: 0,
      cursorHiddenDuringCoalesce: false,
      lastOutputSentAt: 0,
      syncCoalescer: createDec2026SyncCoalescer({ onEmit: () => undefined }),
    };
    ptySessionsMap.set(agyPtyKey, agyEntry);
    t.after(() => {
      ptySessionsMap.delete(agyPtyKey);
    });

    // High-frequency poll sees transient idle summary while AGY is still starting up (<15s after dispatch).
    const agyStartupSnap = getManagedPtySnapshot({
      ptyKey: agyPtyKey,
      readAgySummary: () => ({
        conversationId: agySid,
        title: '',
        status: 'idle',
        rawStatus: 'IDLE',
        lastModifiedAt: new Date(Date.now() + 500).toISOString(),
        lastUserInputAt: null,
        preview: '',
        lastTranscriptEntry: null,
      }),
    });
    assert.equal(agyStartupSnap.busy, false);
    assert.equal(agyEntry.activeChannelId, 'project:cold-agy');

    // Moment later AGY enters running -> activeChannelId is preserved and surfaced!
    const agyRunningSnap = getManagedPtySnapshot({
      ptyKey: agyPtyKey,
      readAgySummary: () => ({
        conversationId: agySid,
        title: '',
        status: 'running',
        rawStatus: 'RUNNING',
        lastModifiedAt: new Date(Date.now() + 1000).toISOString(),
        lastUserInputAt: null,
        preview: '',
        lastTranscriptEntry: null,
      }),
    });
    assert.equal(agyRunningSnap.busy, true);
    assert.equal(agyRunningSnap.activeChannelId, 'project:cold-agy');

    // Even past 15s cold-start (>25s), read-only getManagedPtySnapshot MUST NOT wipe agyEntry.activeChannelId
    // while still returning activeChannelId=null whenever busy is false.
    agyEntry.lastDispatchedAt = Date.now() - 25_000;
    const agySlowColdSnap = getManagedPtySnapshot({
      ptyKey: agyPtyKey,
      readAgySummary: () => ({
        conversationId: agySid,
        title: '',
        status: 'idle',
        rawStatus: 'IDLE',
        lastModifiedAt: new Date().toISOString(),
        lastUserInputAt: null,
        preview: '',
        lastTranscriptEntry: null,
      }),
    });
    assert.equal(agySlowColdSnap.busy, false);
    assert.equal(agySlowColdSnap.activeChannelId, null);
    assert.equal(agyEntry.activeChannelId, 'project:cold-agy');

    // Direct manual terminal submit in browser clears activeChannelId so manual turns never inherit old channel.
    applyBrowserUserInputState(agyEntry, 'manual prompt\r');
    assert.equal(agyEntry.activeChannelId, null);
  });

  it('passes activeChannelId during delivery-confirmation Stage 2 re-dispatch', async (t) => {
    const dispatchedCalls: DispatchManagedPtyInput[] = [];
    const manager = createDeliveryConfirmationManager({
      groupChatService: {
        repository: {
          listMessages: () => ({ messages: [], hasMoreBefore: false, hasMoreAfter: false }),
        },
      } as unknown as GroupChatService,
      dispatchPty: (input) => {
        dispatchedCalls.push(input);
        return {
          status: 'reused',
          ptyKey: 'pty-stage2',
          sessionId: input.sessionId ?? null,
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      nudgePtyEnter: () => ({ nudged: true }),
      getPtySnapshot: () => ({
        taskId: 'eng-stage2',
        agentId: 'eng-stage2',
        provider: 'agy',
        sessionId: '33333333-3333-4333-8333-333333333333',
        ptyKey: 'pty-stage2',
        cwd: '/tmp',
        alive: true,
        attachedClients: 0,
        busy: false,
        activeChannelId: null,
        state: 'idle',
        turnCompleted: false,
        recentOutput: '',
        lastOutputAt: null,
        lastDispatchedAt: null,
        userTypingActive: false,
        externalLockDetected: false,
        agySummary: null,
        pendingInjection: false,
        lastInjectionCompletedAt: null,
        claudeStatusUpdatedAt: null,
      }),
      hasCustomSnapshotProvider: true,
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
      deliveryConfirmDelayMs: 10,
      deliveryRetryDelayMs: 10,
      deliveryInjectionPollMs: 10,
      deliveryInjectionMaxWaitMs: 100,
      isStopped: () => false,
      now: () => Date.now(),
    });
    t.after(() => manager.clearAll());

    manager.schedule({
      wakeKey: 'wake-stage2',
      taskId: 'eng-stage2',
      agentId: 'eng-stage2',
      channelId: 'project:stage2-retry',
      provider: 'agy',
      sessionId: '33333333-3333-4333-8333-333333333333',
      ptyKey: 'pty-stage2',
      cwd: '/tmp',
      prompt: 'please handle project task',
      dispatchStatus: 'created',
      dispatchedAt: Date.now() - 5_000,
      pendingInjection: false,
      baselineSortKey: '0',
      baselineAgyLastModifiedMs: null,
      baselineClaudeStatusUpdatedAt: null,
    });

    const deadline = Date.now() + 1000;
    while (dispatchedCalls.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(dispatchedCalls.length, 1, 'Stage 2 re-dispatch should fire once');
    assert.equal(
      dispatchedCalls[0]?.activeChannelId,
      'project:stage2-retry',
      'Stage 2 re-dispatch MUST preserve conf.channelId as activeChannelId',
    );
  });
});

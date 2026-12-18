import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cleanupSessionResources,
  createDec2026SyncCoalescer,
  ptySessionsMap,
  stopManagedPtysForAgent,
  type PtySessionEntry,
} from '@/modules/websocket/index.js';
import {
  schedulePromptInjectionWhenReady,
  type PtyInjectionAbortReason,
} from '@/modules/websocket/services/pty-dispatch.service.js';

function createStubSession(overrides: Partial<PtySessionEntry> = {}): {
  session: PtySessionEntry;
  writes: string[];
  killed: () => boolean;
} {
  const writes: string[] = [];
  let isKilled = false;
  const session: PtySessionEntry = {
    pty: {
      pid: 99991,
      cols: 120,
      rows: 36,
      process: 'codex',
      handleFlowControl: false,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      write: (data: string) => {
        writes.push(data);
      },
      resize: () => undefined,
      clear: () => undefined,
      kill: () => {
        isKilled = true;
      },
      pause: () => undefined,
      resume: () => undefined,
    } as unknown as PtySessionEntry['pty'],
    ws: null,
    buffer: [],
    bufferBytes: 0,
    projectPath: '/tmp',
    ptyKey: 'stub-codex-pty',
    providerSessionId: 'sess-stub-1',
    sessionId: 'sess-stub-1',
    pendingClaudeSessionId: null,
    sessionIdPrefix: null,
    provider: 'codex',
    taskId: 'eng-1',
    agentId: 'eng-1',
    activeChannelId: null,
    createdAt: Date.now(),
    lastOutputAt: null,
    lastDispatchedAt: null,
    lastInjectionCompletedAt: null,
    lastClaudeStatusUpdatedAt: null,
    lastUserInputAt: null,
    hasUnsubmittedUserInput: false,
    pendingInjection: false,
    externalLockDetected: false,
    externalLockNotified: false,
    hibernating: false,
    exited: false,
    tuiStarted: false,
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
    ...overrides,
  };
  return { session, writes, killed: () => isKilled };
}

describe('v3.5.19: PTY schedulePromptInjectionWhenReady fail-fast & stopManagedPtysForAgent closeReason', () => {
  it('immediately aborts schedulePromptInjectionWhenReady without waiting 30s when session.exited is already true', () => {
    const { session, writes } = createStubSession({ exited: true });
    const abortReasons: Array<PtyInjectionAbortReason | undefined> = [];
    const startedAt = Date.now();

    schedulePromptInjectionWhenReady(
      session,
      'wakeup prompt',
      { platform: 'win32', maxWaitMs: 30_000 },
      {
        onAborted: (reason) => {
          abortReasons.push(reason);
        },
      },
    );

    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 500, `Expected immediate fail-fast, took ${elapsedMs}ms`);
    assert.deepEqual(abortReasons, ['exited']);
    assert.equal(session.pendingInjection, false);
    assert.equal(session.cancelPendingInjection, undefined);
    assert.equal(session.onDataHooks.size, 0);
    assert.equal(writes.length, 0);
  });

  it('distinguishes hibernating / external_locked / runtime exit abort reasons on schedulePromptInjectionWhenReady', () => {
    // 1. Pre-existing hibernating aborts synchronously with reason='hibernating'
    const hibernatingCase = createStubSession({ hibernating: true });
    const hibernatingReasons: Array<PtyInjectionAbortReason | undefined> = [];
    schedulePromptInjectionWhenReady(
      hibernatingCase.session,
      'prompt',
      { platform: 'win32', maxWaitMs: 30_000 },
      { onAborted: (r) => hibernatingReasons.push(r) },
    );
    assert.deepEqual(hibernatingReasons, ['hibernating']);
    assert.equal(hibernatingCase.session.pendingInjection, false);

    // 2. Pre-existing externalLockDetected aborts synchronously with reason='external_locked'
    const lockedCase = createStubSession({ externalLockDetected: true });
    const lockedReasons: Array<PtyInjectionAbortReason | undefined> = [];
    schedulePromptInjectionWhenReady(
      lockedCase.session,
      'prompt',
      { platform: 'win32', maxWaitMs: 30_000 },
      { onAborted: (r) => lockedReasons.push(r) },
    );
    assert.deepEqual(lockedReasons, ['external_locked']);

    // 3. Mid-wait exit aborts immediately on cleanupSessionResources with reason='exited'
    const midExitCase = createStubSession({ exited: false });
    const midExitReasons: Array<PtyInjectionAbortReason | undefined> = [];
    schedulePromptInjectionWhenReady(
      midExitCase.session,
      'prompt',
      { platform: 'win32', maxWaitMs: 30_000 },
      { onAborted: (r) => midExitReasons.push(r) },
    );
    assert.equal(midExitCase.session.pendingInjection, true);
    assert.equal(midExitCase.session.onDataHooks.size, 1);

    midExitCase.session.exited = true;
    cleanupSessionResources(midExitCase.session);
    assert.deepEqual(midExitReasons, ['exited']);
    assert.equal(midExitCase.session.pendingInjection, false);
    assert.equal(midExitCase.session.onDataHooks.size, 0);
  });

  it('forwards custom closeReason (runtime_config_updated) and preserves default Agent stopped in stopManagedPtysForAgent', () => {
    const closeCalls: Array<{ code: number; reason: string }> = [];
    const mockWs = {
      readyState: 1,
      close: (code: number, reason: string) => {
        closeCalls.push({ code, reason });
      },
    } as unknown as PtySessionEntry['ws'];

    const key1 = 'test-close-reason-runtime';
    const key2 = 'test-close-reason-default';
    const stub1 = createStubSession({
      ptyKey: key1,
      agentId: 'agent-close-1',
      sessionId: 'sess-close-1',
      providerSessionId: 'sess-close-1',
      ws: mockWs,
    });
    const stub2 = createStubSession({
      ptyKey: key2,
      agentId: 'agent-close-2',
      sessionId: 'sess-close-2',
      providerSessionId: 'sess-close-2',
      ws: mockWs,
    });

    ptySessionsMap.set(key1, stub1.session);
    ptySessionsMap.set(key2, stub2.session);

    try {
      const res1 = stopManagedPtysForAgent({
        agentId: 'agent-close-1',
        sessionId: 'sess-close-1',
        provider: 'codex',
        closeReason: 'runtime_config_updated',
      });
      assert.equal(res1.stoppedCount, 1);
      assert.deepEqual(closeCalls[0], { code: 1000, reason: 'runtime_config_updated' });

      const res2 = stopManagedPtysForAgent({
        agentId: 'agent-close-2',
        sessionId: 'sess-close-2',
        provider: 'codex',
      });
      assert.equal(res2.stoppedCount, 1);
      assert.deepEqual(closeCalls[1], { code: 1000, reason: 'Agent stopped' });
    } finally {
      ptySessionsMap.delete(key1);
      ptySessionsMap.delete(key2);
    }
  });
});

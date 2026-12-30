import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';

import {
  DEFAULT_IDLE_PTY_TTL_MS,
  DEFAULT_MAX_HOT_PTYS,
  dispatchManagedPtySession,
  evictHotPtys,
  getHotPtyLastActivityAt,
  handleShellConnection,
  listAllManagedPtySnapshots,
  registerHotPtyProtectionCheck,
  resolveIdlePtyTtlMs,
  resolveMaxHotPtys,
  startHotPtyPoolSweeper,
  stopHotPtyPoolSweeper,
  subscribeManagedPtyLifecycle,
  WS_OPEN_STATE,
  type ManagedPtyLifecycleEvent,
} from '@/modules/websocket/index.js';

type FakePty = {
  pid: number;
  cols: number;
  rows: number;
  killed: boolean;
  writes: string[];
  killExitCode: number | null;
  killSignal: number | null;
  onData: (cb: (chunk: string) => void) => { dispose: () => void };
  onExit: (cb: (event: { exitCode: number; signal?: number }) => void) => { dispose: () => void };
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
  emitData: (chunk: string) => void;
  emitExit: (exitCode?: number, signal?: number) => void;
};

let nextPid = 40_000;

function createFakePty(options?: { killExitCode?: number | null; killSignal?: number | null }): FakePty {
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();

  const proc: FakePty = {
    pid: nextPid++,
    cols: 120,
    rows: 36,
    killed: false,
    writes: [],
    killExitCode: options?.killExitCode ?? null,
    killSignal: options?.killSignal ?? null,
    onData(cb) {
      dataListeners.add(cb);
      return { dispose: () => dataListeners.delete(cb) };
    },
    onExit(cb) {
      exitListeners.add(cb);
      return { dispose: () => exitListeners.delete(cb) };
    },
    write(data) {
      proc.writes.push(data);
    },
    resize(cols, rows) {
      proc.cols = cols;
      proc.rows = rows;
    },
    kill() {
      proc.killed = true;
      // Simulate OS SIGTERM / SIGKILL firing non-zero exit right when killed.
      if (proc.killExitCode !== null) {
        proc.emitExit(proc.killExitCode, proc.killSignal ?? undefined);
      }
    },
    emitData(chunk) {
      for (const cb of [...dataListeners]) cb(chunk);
    },
    emitExit(exitCode = 0, signal) {
      for (const cb of [...exitListeners]) cb({ exitCode, signal });
    },
  };
  return proc;
}

function createFakeSocket() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const frames: string[] = [];

  const socket = {
    readyState: WS_OPEN_STATE,
    frames,
    send(payload: string) {
      frames.push(payload);
    },
    on(event: string, listener: (...args: any[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event: string, listener: (...args: any[]) => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: any[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
  };

  return socket;
}

function drainAllLivePtys(procs: FakePty[]) {
  stopHotPtyPoolSweeper();
  for (const proc of procs) {
    if (!proc.killed) {
      proc.emitExit(0);
    }
  }
}

test('resolveMaxHotPtys and resolveIdlePtyTtlMs parse env overrides and fall back to safe defaults', () => {
  assert.equal(DEFAULT_MAX_HOT_PTYS, 10);
  assert.equal(DEFAULT_IDLE_PTY_TTL_MS, 1_800_000);

  assert.equal(resolveMaxHotPtys({}), 10);
  assert.equal(resolveMaxHotPtys({ FRIDAY_MAX_HOT_PTYS: '6' }), 6);
  assert.equal(resolveMaxHotPtys({ FRIDAY_MAX_HOT_PTYS: '0' }), 10);
  assert.equal(resolveMaxHotPtys({ FRIDAY_MAX_HOT_PTYS: 'not-a-num' }), 10);

  assert.equal(resolveIdlePtyTtlMs({}), 1_800_000);
  assert.equal(resolveIdlePtyTtlMs({ FRIDAY_IDLE_PTY_TTL_MS: '60000' }), 60_000);
  assert.equal(resolveIdlePtyTtlMs({ FRIDAY_IDLE_PTY_TTL_MS: '500' }), 1_800_000);
  assert.equal(resolveIdlePtyTtlMs({ FRIDAY_IDLE_PTY_TTL_MS: '-10' }), 1_800_000);

  assert.equal(
    getHotPtyLastActivityAt({ createdAt: 100, lastOutputAt: 500, lastDispatchedAt: 300, lastUserInputAt: null }),
    500,
  );
  assert.equal(
    getHotPtyLastActivityAt({ createdAt: 100, lastOutputAt: 500, lastDispatchedAt: 300, lastUserInputAt: 900 }),
    900,
  );
});

test('never evicts protected PTYs (_friday, busy/working, browser WS attached, or pending-wakeup protected)', () => {
  const spawned: FakePty[] = [];
  const spawnPty = () => {
    const p = createFakePty({ killExitCode: 143, killSignal: 15 });
    spawned.push(p);
    return p as never;
  };
  let agyRunning = false;
  const baseDeps = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty,
    readAgyConversationSummary: (id: string) =>
      agyRunning && id === 'agy-running-1'
        ? {
            conversationId: id,
            title: 'Running AGY',
            preview: null,
            status: 'running' as const,
            rawStatus: 'RUNNING',
            lastModifiedAt: new Date().toISOString(),
            lastUserInputAt: null,
            lastTranscriptEntry: null,
          }
        : null,
  };

  const unregisterPendingWakeup = registerHotPtyProtectionCheck(
    (session) => session.taskId === 'task-pending-wakeup',
  );

  try {
    // 1. Pinned coordinator `_friday` (detached, idle).
    const fridayRes = dispatchManagedPtySession(
      {
        taskId: '_friday',
        provider: 'codex',
        sessionId: 'sess-friday-resident',
        cwd: os.tmpdir(),
        prompt: 'resident check',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      baseDeps,
    );
    const fridayProc = spawned[spawned.length - 1];
    fridayProc.emitData('\x1b[?2004h');

    // 2. Busy Codex PTY (`working` via OSC 7501).
    const busyCodexRes = dispatchManagedPtySession(
      {
        taskId: 'task-busy-codex',
        provider: 'codex',
        sessionId: 'sess-busy-codex',
        cwd: os.tmpdir(),
        prompt: 'work hard',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      baseDeps,
    );
    const busyCodexProc = spawned[spawned.length - 1];
    busyCodexProc.emitData('\x1b]7501;state=working:app=codex\x07');

    // 3. Running AGY PTY (`status === 'running'` via conversation summary).
    const runningAgyRes = dispatchManagedPtySession(
      {
        taskId: 'task-running-agy',
        provider: 'agy',
        sessionId: 'agy-running-1',
        cwd: os.tmpdir(),
        prompt: 'thinking',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      baseDeps,
    );
    const runningAgyProc = spawned[spawned.length - 1];
    runningAgyProc.emitData('\x1b[?2004h? for shortcuts');
    agyRunning = true;

    // 4. Browser-attached open WebSocket PTY.
    const browserSocket = createFakeSocket();
    handleShellConnection(browserSocket as never, baseDeps);
    browserSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: os.tmpdir(),
        provider: 'claude',
        sessionId: 'sess-browser-watched',
        hasSession: true,
      }),
    );
    const browserProc = spawned[spawned.length - 1];

    // 5. Task with queued unread wakeup protected by predicate.
    const pendingWakeupRes = dispatchManagedPtySession(
      {
        taskId: 'task-pending-wakeup',
        provider: 'codex',
        sessionId: 'sess-pending-wakeup',
        cwd: os.tmpdir(),
        prompt: 'hello',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      baseDeps,
    );
    const pendingWakeupProc = spawned[spawned.length - 1];
    pendingWakeupProc.emitData('\x1b[?2004h');

    // 6. Ordinary unprotected idle PTY -> MUST be evicted.
    const ordinaryRes = dispatchManagedPtySession(
      {
        taskId: 'task-ordinary-idle',
        provider: 'codex',
        sessionId: 'sess-ordinary-idle',
        cwd: os.tmpdir(),
        prompt: 'done',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      baseDeps,
    );
    const ordinaryProc = spawned[spawned.length - 1];
    ordinaryProc.emitData('\x1b[?2004h');

    // Tick 1: records idle fingerprint on unprotected idle PTY without prematurely evicting it.
    const farFuture = Date.now() + 2 * 60 * 60 * 1_000;
    const firstSweep = evictHotPtys({
      now: farFuture,
      maxHotPtys: 0,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      busyGraceMs: 0,
      readAgySummary: baseDeps.readAgyConversationSummary,
    });
    assert.equal(firstSweep.evicted.length, 0, 'first idle sweep must only record fingerprint');
    assert.equal(ordinaryProc.killed, false, 'single sweep must not evict before 2-tick confirmation');

    // Tick 2: consecutive matching idle fingerprint confirms hibernation of ordinary idle PTY only.
    const result = evictHotPtys({
      now: farFuture + 60_000,
      maxHotPtys: 0,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      busyGraceMs: 0,
      readAgySummary: baseDeps.readAgyConversationSummary,
    });

    assert.equal(fridayProc.killed, false, '_friday must never be evicted');
    assert.equal(busyCodexProc.killed, false, 'busy Codex PTY must never be evicted');
    assert.equal(runningAgyProc.killed, false, 'running AGY PTY must never be evicted');
    assert.equal(browserProc.killed, false, 'browser-attached PTY must never be evicted');
    assert.equal(pendingWakeupProc.killed, false, 'pending-wakeup PTY must never be evicted');
    assert.equal(ordinaryProc.killed, true, 'unprotected idle PTY must be evicted on 2nd matching sweep');

    assert.equal(result.evicted.length, 1);
    assert.equal(result.evicted[0].ptyKey, ordinaryRes.ptyKey);
    assert.equal(result.evicted[0].reason, 'idle_ttl');

    // Confirm protected keys still live in pool.
    const liveKeys = new Set(listAllManagedPtySnapshots().map((s) => s.ptyKey));
    assert.ok(liveKeys.has(fridayRes.ptyKey));
    assert.ok(liveKeys.has(busyCodexRes.ptyKey));
    assert.ok(liveKeys.has(runningAgyRes.ptyKey));
    assert.ok(liveKeys.has(pendingWakeupRes.ptyKey));
    assert.equal(liveKeys.has(ordinaryRes.ptyKey), false);
  } finally {
    unregisterPendingWakeup();
    drainAllLivePtys(spawned);
  }
});

test('evicts least-recently-used idle PTYs when exceeding maxHotPtys, suppresses crash alerts, and supports cold resume', async () => {
  const spawned: FakePty[] = [];
  const lifecycleEvents: ManagedPtyLifecycleEvent[] = [];
  const unsubscribe = subscribeManagedPtyLifecycle((event) => {
    lifecycleEvents.push(event);
  });

  const spawnPty = () => {
    // Simulate non-zero OS SIGTERM exit code on kill to prove hibernation NEVER surfaces a crash exit!
    const p = createFakePty({ killExitCode: 143, killSignal: 15 });
    spawned.push(p);
    return p as never;
  };
  const deps = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty,
    readAgyConversationSummary: () => null,
  };

  try {
    // Spawn 4 idle non-protected PTYs spaced slightly apart in activity time.
    const entries: Array<{ ptyKey: string; sessionId: string; proc: FakePty }> = [];
    for (let i = 1; i <= 4; i += 1) {
      const sessionId = `lru-sess-${i}`;
      const res = dispatchManagedPtySession(
        {
          taskId: `task-lru-${i}`,
          provider: 'codex',
          sessionId,
          cwd: os.tmpdir(),
          prompt: `msg ${i}`,
          timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
        },
        deps,
      );
      const proc = spawned[spawned.length - 1];
      proc.emitData('\x1b[?2004h');
      entries.push({ ptyKey: res.ptyKey!, sessionId, proc });
      // Tiny delay so createdAt / lastOutputAt are strictly ordered.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Touch entry #1 (oldest) via fresh output so entry #2 and #3 become the 2 oldest!
    entries[0].proc.emitData('fresh output keeps #1 warm\r\n');

    const nowAfterReady = Date.now() + 5_000;
    const eviction = evictHotPtys({
      now: nowAfterReady,
      maxHotPtys: 2,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      busyGraceMs: 0,
      readAgySummary: () => null,
    });

    assert.equal(eviction.evicted.length, 2);
    assert.deepEqual(
      eviction.evicted.map((e) => e.sessionId),
      ['lru-sess-2', 'lru-sess-3'],
    );
    assert.ok(eviction.evicted.every((e) => e.reason === 'lru_cap'));
    assert.equal(entries[0].proc.killed, false, 'recently active #1 must stay hot');
    assert.equal(entries[1].proc.killed, true, 'oldest #2 must be evicted');
    assert.equal(entries[2].proc.killed, true, 'second oldest #3 must be evicted');
    assert.equal(entries[3].proc.killed, false, 'newest #4 must stay hot');

    // Graceful hibernation MUST emit clean exitCode=0 (NEVER exitCode=143 crash alert!).
    const evictedEvents = lifecycleEvents.filter((e) => e.type === 'exit');
    assert.equal(evictedEvents.length, 2);
    for (const evt of evictedEvents) {
      assert.equal(evt.exitCode, 0);
      assert.equal(evt.signal, null);
      assert.equal(evt.reason, 'lru_cap');
    }

    // Cold wakeup: dispatching again to hibernated `lru-sess-2` seamlessly cold-starts/resumes it!
    const coldResumed = dispatchManagedPtySession(
      {
        taskId: 'task-lru-2',
        provider: 'codex',
        sessionId: 'lru-sess-2',
        cwd: os.tmpdir(),
        prompt: 'wake up from hibernation',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      deps,
    );
    assert.equal(coldResumed.status, 'created');
    assert.equal(coldResumed.sessionId, 'lru-sess-2');
    assert.equal(spawned.length, 5);
  } finally {
    unsubscribe();
    drainAllLivePtys(spawned);
  }
});

test('periodic hot-PTY sweeper automatically hibernates detached PTYs once idle past 30m TTL', (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const spawned: FakePty[] = [];
  const lifecycleEvents: ManagedPtyLifecycleEvent[] = [];
  const unsubscribe = subscribeManagedPtyLifecycle((event) => lifecycleEvents.push(event));

  const spawnPty = () => {
    const p = createFakePty({ killExitCode: 137, killSignal: 9 });
    spawned.push(p);
    return p as never;
  };
  const deps = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty,
    readAgyConversationSummary: () => null,
  };

  try {
    const res = dispatchManagedPtySession(
      {
        taskId: 'task-ttl-idle',
        provider: 'codex',
        sessionId: 'sess-ttl-idle',
        cwd: os.tmpdir(),
        prompt: 'go idle',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      deps,
    );
    const proc = spawned[0];
    proc.emitData('\x1b[?2004h');

    // Start sweeper explicitly with mocked interval/Date clock.
    startHotPtyPoolSweeper({
      intervalMs: 60_000,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      maxHotPtys: DEFAULT_MAX_HOT_PTYS,
      readAgySummary: () => null,
    });

    // At 29 minutes -> still hot and alive.
    context.mock.timers.tick(29 * 60 * 1_000);
    assert.equal(proc.killed, false);

    // Cross the 30-minute threshold -> sweeper hibernates it cleanly with exitCode 0!
    context.mock.timers.tick(2 * 60 * 1_000);
    assert.equal(proc.killed, true);
    assert.equal(listAllManagedPtySnapshots().some((s) => s.ptyKey === res.ptyKey), false);

    const exitEvents = lifecycleEvents.filter((e) => e.type === 'exit' && e.ptyKey === res.ptyKey);
    assert.equal(exitEvents.length, 1);
    assert.equal(exitEvents[0].exitCode, 0);
    assert.equal(exitEvents[0].reason, 'idle_ttl');
  } finally {
    unsubscribe();
    drainAllLivePtys(spawned);
  }
});

test('dispatchManagedPtySession automatically reserves a hot-pool slot via FRIDAY_MAX_HOT_PTYS and browser detach trims overflow', (context) => {
  context.mock.timers.enable({ apis: ['Date'] });
  const prevMax = process.env.FRIDAY_MAX_HOT_PTYS;
  process.env.FRIDAY_MAX_HOT_PTYS = '2';

  const spawned: FakePty[] = [];
  const spawnPty = () => {
    const p = createFakePty({ killExitCode: 143, killSignal: 15 });
    spawned.push(p);
    return p as never;
  };
  const deps = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty,
    readAgyConversationSummary: () => null,
  };

  try {
    // 1. Spawn 2 idle non-protected PTYs spaced apart in clock time.
    dispatchManagedPtySession(
      {
        taskId: 'task-slot-1',
        provider: 'codex',
        sessionId: 'slot-sess-1',
        cwd: os.tmpdir(),
        prompt: 'first',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      deps,
    );
    const p1 = spawned[0];
    p1.emitData('\x1b[?2004h');
    context.mock.timers.tick(20_000);

    dispatchManagedPtySession(
      {
        taskId: 'task-slot-2',
        provider: 'codex',
        sessionId: 'slot-sess-2',
        cwd: os.tmpdir(),
        prompt: 'second',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      deps,
    );
    const p2 = spawned[1];
    p2.emitData('\x1b[?2004h');
    context.mock.timers.tick(20_000);

    assert.equal(p1.killed, false);
    assert.equal(p2.killed, false);

    // 2. Spawning a 3rd non-protected PTY automatically evicts p1 (oldest idle) under FRIDAY_MAX_HOT_PTYS=2.
    dispatchManagedPtySession(
      {
        taskId: 'task-slot-3',
        provider: 'codex',
        sessionId: 'slot-sess-3',
        cwd: os.tmpdir(),
        prompt: 'third',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      deps,
    );
    const p3 = spawned[2];
    p3.emitData('\x1b[?2004h');
    context.mock.timers.tick(20_000);

    assert.equal(p1.killed, true, 'oldest idle PTY p1 must be evicted when 3rd spawns under cap=2');
    assert.equal(p2.killed, false);
    assert.equal(p3.killed, false);

    // 3. Browser opens a 3rd live PTY (protected while open -> p2 & p3 stay alive), then closes browser -> oldest (p2) is trimmed!
    const browserSocket = createFakeSocket();
    handleShellConnection(browserSocket as never, deps);
    browserSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: os.tmpdir(),
        provider: 'claude',
        sessionId: 'slot-browser-4',
        hasSession: true,
      }),
    );
    const p4 = spawned[3];
    assert.equal(p2.killed, false, 'opening protected browser PTY must not evict p2 while within cap=2');
    assert.equal(p3.killed, false);
    assert.equal(p4.killed, false);

    context.mock.timers.tick(20_000);
    browserSocket.emit('close');

    assert.equal(p2.killed, true, 'detaching browser PTY pushes idle count to 3 -> oldest p2 must be evicted');
    assert.equal(p3.killed, false);
    assert.equal(p4.killed, false);
  } finally {
    if (prevMax === undefined) {
      delete process.env.FRIDAY_MAX_HOT_PTYS;
    } else {
      process.env.FRIDAY_MAX_HOT_PTYS = prevMax;
    }
    drainAllLivePtys(spawned);
  }
});

test('v3.6.0 2-tick idle fingerprint resets on intervening activity and protects unrecoverable sessions without sessionId by default', () => {
  const spawned: FakePty[] = [];
  const spawnPty = () => {
    const p = createFakePty({ killExitCode: 143, killSignal: 15 });
    spawned.push(p);
    return p as never;
  };
  const deps = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty,
    readAgyConversationSummary: () => null,
  };

  try {
    // 1. Recoverable Codex session with committed sessionId.
    const recoverableRes = dispatchManagedPtySession(
      {
        taskId: 'task-two-tick',
        provider: 'codex',
        sessionId: 'sess-two-tick-1',
        cwd: os.tmpdir(),
        prompt: 'check two tick',
        timing: { busyGraceMs: 0, readySettleMs: 0, submitDelayMs: 0, maxWaitMs: 1 },
      },
      deps,
    );
    const recoverableProc = spawned[spawned.length - 1];
    recoverableProc.emitData('\x1b[?2004h');

    // 2. Detached plain-shell PTY (unrecoverable: no sessionId resume possible).
    const plainSocket = createFakeSocket();
    handleShellConnection(plainSocket as never, deps);
    plainSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: os.tmpdir(),
        provider: 'plain-shell',
        isPlainShell: true,
        terminalId: `plain-unrecoverable-${Date.now()}`,
      }),
    );
    const plainProc = spawned[spawned.length - 1];
    plainSocket.emit('close');

    // 3. Detached fresh Codex PTY with NO bound sessionId yet (unrecoverable).
    const unboundSocket = createFakeSocket();
    handleShellConnection(unboundSocket as never, { ...deps, resolveProviderSessionId: () => null });
    unboundSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: os.tmpdir(),
        provider: 'codex',
        hasSession: false,
        terminalId: `codex-unbound-${Date.now()}`,
      }),
    );
    const unboundProc = spawned[spawned.length - 1];
    unboundSocket.emit('close');

    const baseNow = Date.now() + 2 * 60 * 60 * 1_000;

    // Sweep 1: records initial idle fingerprint for recoverable session -> NOT evicted yet.
    const sweep1 = evictHotPtys({
      now: baseNow,
      maxHotPtys: 0,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      busyGraceMs: 0,
      readAgySummary: () => null,
    });
    assert.equal(sweep1.evicted.length, 0);
    assert.equal(recoverableProc.killed, false);

    // Intervening output changes the idle fingerprint -> resets 2-tick streak!
    recoverableProc.emitData('late tool output\r\n');

    // Sweep 2 (after activity): fingerprint changed, streak restarts at 1 -> MUST NOT evict!
    const sweep2 = evictHotPtys({
      now: baseNow + 60_000,
      maxHotPtys: 0,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      busyGraceMs: 0,
      readAgySummary: () => null,
    });
    assert.equal(sweep2.evicted.length, 0);
    assert.equal(recoverableProc.killed, false, 'activity between sweeps must reset 2-tick idle confirmation');

    // Sweep 3 (same fingerprint for 2nd consecutive sweep): recoverable session IS evicted,
    // while unrecoverable plain-shell & unbound Codex sessions remain strictly protected!
    const sweep3 = evictHotPtys({
      now: baseNow + 2 * 60_000,
      maxHotPtys: 0,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      busyGraceMs: 0,
      readAgySummary: () => null,
    });
    assert.equal(sweep3.evicted.length, 1);
    assert.equal(sweep3.evicted[0]?.ptyKey, recoverableRes.ptyKey);
    assert.equal(recoverableProc.killed, true);
    assert.equal(plainProc.killed, false, 'plain-shell without recoverable sessionId must not be auto-killed');
    assert.equal(unboundProc.killed, false, 'unbound CLI without sessionId must not be auto-killed');

    // Even a 4th sweep never kills unrecoverable sessions by default.
    const sweep4 = evictHotPtys({
      now: baseNow + 3 * 60_000,
      maxHotPtys: 0,
      idleTtlMs: DEFAULT_IDLE_PTY_TTL_MS,
      busyGraceMs: 0,
      readAgySummary: () => null,
    });
    assert.equal(sweep4.evicted.length, 0);
    assert.equal(plainProc.killed, false);
    assert.equal(unboundProc.killed, false);
  } finally {
    drainAllLivePtys(spawned);
  }
});

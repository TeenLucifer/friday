import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import { WebSocket } from 'ws';

import {
  authenticateTokenOrLocalDispatch,
  getOrCreateLocalDispatchToken,
  isLoopbackAddress,
} from '@/modules/auth/index.js';
import type { AgyConversationStatusSummary } from '@/modules/providers/index.js';
import { createTasksDispatchRouter } from '@/modules/tasks/tasks.dispatch.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  cleanupIdleUnboundDispatchPtys,
  dispatchManagedPtySession,
  formatBracketedPaste,
  getManagedPtySnapshot,
  handleShellConnection,
} from '@/modules/websocket/index.js';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(data);
  return socket;
}

function createFakePty() {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    cols: 120,
    rows: 36,
    inputs: [] as string[],
    killed: false,
    onData(listener: (data: string) => void) {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    emitData(data: string) {
      dataListener?.(data);
    },
    emitExit(exitCode = 0) {
      exitListener?.({ exitCode });
    },
    write(data: string) {
      this.inputs.push(data);
    },
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    },
    kill() {
      this.killed = true;
    },
  };
}

test('dispatchManagedPtySession creates a managed PTY, injects multi-line bracketed paste, reuses when idle, and returns busy when active', () => {
  const spawned: Array<{ args: string[]; cwd: string; proc: ReturnType<typeof createFakePty> }> = [];
  let agyStatus: 'running' | 'idle' = 'idle';
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const readSummary = (id: string): AgyConversationStatusSummary | null => ({
    conversationId: id,
    title: 'Test AGY Task',
    preview: 'Latest preview',
    status: agyStatus,
    rawStatus: agyStatus === 'running' ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
    lastModifiedAt: new Date(Date.now() + 5000).toISOString(),
    lastUserInputAt: new Date().toISOString(),
    lastTranscriptEntry: {
      stepIndex: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: agyStatus === 'running' ? 'RUNNING' : 'DONE',
      createdAt: new Date().toISOString(),
      textPreview: 'Done with round 1',
    },
  });

  const deps = {
    resolveProviderSessionId: (id: string) => id,
    readAgyConversationSummary: readSummary,
    spawnPty: ((_file: string, args: string[], options: { cwd?: string }) => {
      const proc = createFakePty();
      spawned.push({ args, cwd: options.cwd ?? '', proc });
      return proc as never;
    }) as never,
  };

  const multiLinePrompt = '第一行需求\n第二行细节\n第三行验收';
  const created = dispatchManagedPtySession(
    {
      taskId: 'dispatch-test',
      provider: 'agy',
      sessionId,
      prompt: multiLinePrompt,
      cwd: os.tmpdir(),
      addDirs: [process.cwd()],
      timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
    },
    deps,
  );

  assert.equal(created.status, 'created');
  assert.equal(created.sessionId, sessionId);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.join(' ').includes(`agy --resume "${sessionId}"`));
  assert.ok(spawned[0].args.join(' ').includes('--add-dir'));

  // While waiting for TUI bracketed-paste ready signal, a second dispatch must be rejected as busy.
  const whilePending = dispatchManagedPtySession(
    {
      taskId: 'dispatch-test',
      provider: 'agy',
      sessionId,
      prompt: 'duplicate while starting',
      cwd: os.tmpdir(),
      timing: { submitDelayMs: 0, busyGraceMs: 0 },
    },
    deps,
  );
  assert.equal(whilePending.status, 'busy');
  assert.equal(spawned.length, 1);

  // Early \x1b[?2004h during AGY sign-in must NOT prematurely inject the prompt.
  spawned[0].proc.emitData('\x1b[?2004h\x1b[36mSigning in...\x1b[0m\r\n');
  assert.equal(spawned[0].proc.inputs.length, 0);

  // Once AGY renders its real input footer ("? for shortcuts"), prompt is injected with CR-normalized bracketed paste + \r.
  spawned[0].proc.emitData('\x1b[2JReady > \r\n? for shortcuts   accept-edits · Gemini 4 Neon · high');
  assert.deepEqual(spawned[0].proc.inputs, [
    formatBracketedPaste(multiLinePrompt),
    '\r',
  ]);
  assert.ok(spawned[0].proc.inputs[0].startsWith(BRACKETED_PASTE_START));
  assert.ok(spawned[0].proc.inputs[0].endsWith(BRACKETED_PASTE_END));
  assert.equal(spawned[0].proc.inputs[0].includes('\n'), false);
  assert.ok(spawned[0].proc.inputs[0].includes('第一行需求\r第二行细节\r第三行验收'));

  // When AGY marks the conversation RUNNING, dispatch returns busy and does not write or spawn.
  agyStatus = 'running';
  const whileRunning = dispatchManagedPtySession(
    {
      taskId: 'dispatch-test',
      provider: 'agy',
      sessionId,
      prompt: 'should block',
      cwd: os.tmpdir(),
      timing: { submitDelayMs: 0, busyGraceMs: 0 },
    },
    deps,
  );
  assert.equal(whileRunning.status, 'busy');
  assert.equal(spawned.length, 1);

  // Once AGY returns to IDLE, dispatch reuses the exact same live PTY without spawning another.
  agyStatus = 'idle';
  const reused = dispatchManagedPtySession(
    {
      taskId: 'dispatch-test',
      provider: 'agy',
      sessionId,
      prompt: '第二轮任务\n附带多行内容',
      cwd: os.tmpdir(),
      timing: { submitDelayMs: 0, busyGraceMs: 0 },
    },
    deps,
  );
  assert.equal(reused.status, 'reused');
  assert.equal(reused.ptyKey, created.ptyKey);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].proc.inputs.slice(-2), [
    formatBracketedPaste('第二轮任务\n附带多行内容'),
    '\r',
  ]);

  // Browser WebSocket init from a different projectPath still reattaches to this exact managed PTY!
  const ws = createFakeSocket();
  handleShellConnection(ws as never, {
    resolveProviderSessionId: () => null, // Even before SQLite indexing catches up
    readAgyConversationSummary: readSummary,
    spawnPty: deps.spawnPty,
  });
  ws.emit('message', JSON.stringify({
    type: 'init',
    projectPath: process.cwd(), // Deliberately different from dispatch cwd (os.tmpdir())
    provider: 'agy',
    sessionId,
    hasSession: true,
  }));

  assert.equal(spawned.length, 1);
  const parsedFrames = ws.frames.map((frame) => JSON.parse(frame));
  const replay = parsedFrames.find((frame) => frame.type === 'replay');
  assert.ok(replay);
  assert.ok(replay.data.includes('Ready > '));

  const snapshot = getManagedPtySnapshot({
    taskId: 'dispatch-test',
    provider: 'agy',
    sessionId,
    readAgySummary: readSummary,
  });
  assert.equal(snapshot.alive, true);
  assert.equal(snapshot.attachedClients, 1);
  assert.equal(snapshot.turnCompleted, true);
  assert.ok(snapshot.recentOutput.includes('Ready >'));

  spawned[0].proc.emitExit(0);
});

test('AGY dispatch waits past early bracketed-paste/sign-in/trust-prompt until ? for shortcuts renders', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const proc = createFakePty();
  const deps = {
    resolveProviderSessionId: (id: string) => id,
    readAgyConversationSummary: () => null,
    spawnPty: (() => proc as never) as never,
  };

  const result = dispatchManagedPtySession(
    {
      taskId: 'agy-startup-ready-test',
      provider: 'agy',
      prompt: '第一行\n第二行',
      cwd: os.tmpdir(),
      timing: { submitDelayMs: 80, readySettleMs: 300, idleSettleMs: 1200, maxWaitMs: 20_000, busyGraceMs: 0 },
    },
    deps,
  );
  assert.equal(result.status, 'created');

  // 1s: AGY enables bracketed paste and displays sign-in / workspace loading banner.
  proc.emitData('\x1b[?1049h\x1b[?2004hSigning in...\r\nAccessing workspace: D:\\workbench\r\n');
  context.mock.timers.tick(3000);
  assert.deepEqual(proc.inputs, []);

  // 3s: AGY shows workspace trust dialog -> auto-confirms once with \r, does NOT inject prompt yet.
  proc.emitData('Do you trust the contents of this project?\r\n> 1. Yes, trust this folder\r\n');
  context.mock.timers.tick(250);
  assert.deepEqual(proc.inputs, ['\r']);

  // 4s: AGY renders conversation history without input footer yet -> still waits.
  proc.emitData('\x1b[2JHistory line 1\r\nHistory line 2\r\n');
  context.mock.timers.tick(2000);
  assert.deepEqual(proc.inputs, ['\r']);

  // 6s: AGY renders interactive input bar & footer ("? for shortcuts") -> settles 300ms then pastes + enters.
  proc.emitData('> Accept-edits mode\r\n? for shortcuts · Gemini 4 Neon · high');
  context.mock.timers.tick(200);
  assert.deepEqual(proc.inputs, ['\r']); // Still settling.
  context.mock.timers.tick(150);
  assert.deepEqual(proc.inputs, ['\r', formatBracketedPaste('第一行\n第二行')]);
  context.mock.timers.tick(100);
  assert.deepEqual(proc.inputs, ['\r', formatBracketedPaste('第一行\n第二行'), '\r']);

  proc.emitExit(0);
});

test('unbound headless dispatch PTYs (sessionId: null) are reused instead of stacking and can be cleaned up', () => {
  const spawned: Array<ReturnType<typeof createFakePty>> = [];
  const deps = {
    resolveProviderSessionId: (id: string) => id,
    readAgyConversationSummary: () => null,
    spawnPty: (() => {
      const proc = createFakePty();
      spawned.push(proc);
      return proc as never;
    }) as never,
  };

  // 1. First unbound dispatch creates one PTY and finishes injection when ready.
  const first = dispatchManagedPtySession(
    {
      taskId: 'beta-stress-test',
      provider: 'agy',
      prompt: '第一次派活',
      cwd: os.tmpdir(),
      timing: { submitDelayMs: 0, readySettleMs: 0, maxWaitMs: 5000, busyGraceMs: 0 },
    },
    deps,
  );
  assert.equal(first.status, 'created');
  assert.equal(first.sessionId, null);
  assert.equal(spawned.length, 1);

  // While pending injection, another unbound dispatch on the same task returns busy instead of spawning a duplicate.
  const concurrent = dispatchManagedPtySession(
    {
      taskId: 'beta-stress-test',
      provider: 'agy',
      prompt: '并发重复派活',
      cwd: os.tmpdir(),
      timing: { submitDelayMs: 0, readySettleMs: 0, busyGraceMs: 0 },
    },
    deps,
  );
  assert.equal(concurrent.status, 'busy');
  assert.equal(spawned.length, 1);

  // Complete first injection -> PTY becomes idle with sessionId still null.
  spawned[0].emitData('? for shortcuts');
  assert.deepEqual(spawned[0].inputs, [formatBracketedPaste('第一次派活'), '\r']);

  // Second unbound dispatch for same (taskId, provider, cwd) reuses the idle unbound PTY instead of spawning a second one.
  const second = dispatchManagedPtySession(
    {
      taskId: 'beta-stress-test',
      provider: 'agy',
      prompt: '第二次复用空 PTY',
      cwd: os.tmpdir(),
      timing: { submitDelayMs: 0, readySettleMs: 0, busyGraceMs: 0 },
    },
    deps,
  );
  assert.equal(second.status, 'reused');
  assert.equal(second.ptyKey, first.ptyKey);
  assert.equal(spawned.length, 1);

  // Explicit cleanup kills and removes the idle unbound PTY.
  const cleaned = cleanupIdleUnboundDispatchPtys({ taskId: 'beta-stress-test', minIdleMs: 0 });
  assert.equal(cleaned.cleaned, 1);
  assert.deepEqual(cleaned.ptyKeys, [first.ptyKey]);
  assert.equal(spawned[0].killed, true);
});

test('handleShellConnection detects external AGY lock both pre-spawn and at runtime without double-spawning', () => {
  const lockedSessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  let spawnCount = 0;
  const externalSummary: AgyConversationStatusSummary = {
    conversationId: lockedSessionId,
    title: 'External AGY Session',
    preview: 'Running outside CloudCLI',
    status: 'running',
    rawStatus: 'CASCADE_RUN_STATUS_RUNNING',
    lastModifiedAt: '2026-12-03T07:50:00.000Z',
    lastUserInputAt: '2026-12-03T07:49:00.000Z',
    lastTranscriptEntry: {
      stepIndex: 42,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'RUNNING',
      createdAt: '2026-12-03T07:50:00.000Z',
      textPreview: 'Working on external task...',
    },
  };

  // 1. Pre-spawn guard: conversation_summaries.db says RUNNING and no managed PTY exists.
  const preSpawnWs = createFakeSocket();
  handleShellConnection(preSpawnWs as never, {
    resolveProviderSessionId: (id) => id,
    readAgyConversationSummary: () => externalSummary,
    spawnPty: (() => {
      spawnCount += 1;
      return createFakePty() as never;
    }) as never,
  });
  preSpawnWs.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    sessionId: lockedSessionId,
    hasSession: true,
  }));

  assert.equal(spawnCount, 0);
  const preLockFrame = preSpawnWs.frames.map((f) => JSON.parse(f)).find((f) => f.type === 'external_lock');
  assert.ok(preLockFrame);
  assert.equal(preLockFrame.sessionId, lockedSessionId);
  assert.equal(preLockFrame.summary, 'Working on external task...');

  // 2. Runtime guard: DB says IDLE, but external interactive agy holds the lock and outputs "conversation is already open".
  const proc = createFakePty();
  const runtimeWs = createFakeSocket();
  handleShellConnection(runtimeWs as never, {
    resolveProviderSessionId: (id) => id,
    readAgyConversationSummary: () => ({ ...externalSummary, status: 'idle', rawStatus: 'CASCADE_RUN_STATUS_IDLE' }),
    spawnPty: (() => {
      spawnCount += 1;
      return proc as never;
    }) as never,
  });
  runtimeWs.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    sessionId: lockedSessionId,
    hasSession: true,
  }));
  assert.equal(spawnCount, 1);

  proc.emitData('Error: conversation is already open in another process\r\n');
  const runtimeLockFrame = runtimeWs.frames.map((f) => JSON.parse(f)).find((f) => f.type === 'external_lock');
  assert.ok(runtimeLockFrame);
  assert.equal(runtimeLockFrame.provider, 'agy');
  assert.equal(runtimeLockFrame.summary, 'Working on external task...');

  proc.emitExit(1);

  // 3. No false positive: once AGY's TUI has mounted (\x1b[?2004h / \x1b[?1049h), chat history mentioning
  // "conversation is already open" must NOT trigger external_lock.
  const healthyProc = createFakePty();
  const healthyWs = createFakeSocket();
  const healthyId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
  handleShellConnection(healthyWs as never, {
    resolveProviderSessionId: (id) => id,
    readAgyConversationSummary: () => ({ ...externalSummary, conversationId: healthyId, status: 'idle', rawStatus: 'CASCADE_RUN_STATUS_IDLE' }),
    spawnPty: (() => healthyProc as never) as never,
  });
  healthyWs.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    sessionId: healthyId,
    hasSession: true,
  }));
  healthyProc.emitData('\x1b[?1049h\x1b[?2004h');
  healthyProc.emitData('用户反馈之前遇到了 conversation is already open 报错\r\n');
  const falsePositiveFrame = healthyWs.frames.map((f) => JSON.parse(f)).find((f) => f.type === 'external_lock');
  assert.equal(falsePositiveFrame, undefined);
  healthyProc.emitExit(0);
});

test('/api/tasks/:taskId/dispatch external HTTP endpoints are decommissioned and return 410 Gone across all methods', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-dispatch-gone-'));
  const tokenFile = path.join(tempRoot, 'local-dispatch-token');
  const prevTokenPath = process.env.CLOUDCLI_DISPATCH_TOKEN_PATH;
  process.env.CLOUDCLI_DISPATCH_TOKEN_PATH = tokenFile;

  const app = express();
  app.use(express.json());
  app.use(
    '/api/tasks/:taskId/dispatch',
    authenticateTokenOrLocalDispatch,
    createTasksDispatchRouter(),
  );

  const server = await new Promise<http.Server>((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });

  try {
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const localToken = getOrCreateLocalDispatchToken(tokenFile);
    assert.equal(isLoopbackAddress('127.0.0.1'), true);
    assert.equal(isLoopbackAddress('10.10.24.218'), false);

    // Wrong local dispatch token is still rejected before hitting the 410 handler.
    const unauthorized = await fetch(`${baseUrl}/api/tasks/demo-task/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dispatch-Token': 'wrong-token',
      },
      body: JSON.stringify({ provider: 'agy', prompt: 'hello' }),
    });
    assert.equal(unauthorized.status, 401);

    const requests = [
      {
        method: 'POST',
        url: `${baseUrl}/api/tasks/demo-task/dispatch`,
        body: JSON.stringify({ provider: 'agy', prompt: 'legacy dispatch' }),
      },
      { method: 'GET', url: `${baseUrl}/api/tasks/demo-task/dispatch` },
      { method: 'GET', url: `${baseUrl}/api/tasks/demo-task/dispatch/sess-1` },
      { method: 'DELETE', url: `${baseUrl}/api/tasks/demo-task/dispatch` },
    ];

    for (const req of requests) {
      const res = await fetch(req.url, {
        method: req.method,
        headers: {
          'Content-Type': 'application/json',
          'X-Dispatch-Token': localToken,
        },
        ...(req.body ? { body: req.body } : {}),
      });
      assert.equal(res.status, 410, `Expected 410 Gone for ${req.method} ${req.url}`);
      const json = (await res.json()) as {
        success: boolean;
        code: string;
        error: { code: string; message: string };
      };
      assert.equal(json.success, false);
      assert.equal(json.code, 'DISPATCH_API_GONE');
      assert.equal(json.error.code, 'DISPATCH_API_GONE');
      assert.ok(json.error.message.includes('friday-group'));
      assert.ok(json.error.message.includes('send_group_message'));
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevTokenPath === undefined) {
      delete process.env.CLOUDCLI_DISPATCH_TOKEN_PATH;
    } else {
      process.env.CLOUDCLI_DISPATCH_TOKEN_PATH = prevTokenPath;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

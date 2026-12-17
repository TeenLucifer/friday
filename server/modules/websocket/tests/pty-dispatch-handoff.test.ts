import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import { WebSocket } from 'ws';

import {
  HANDOFF_END_MARKER,
  HANDOFF_START_MARKER,
} from '@/modules/agents/index.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createWorkbenchAgentsRepository,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  buildSilentHandoffPrompt,
  dispatchManagedPtySession,
  prependLazyHandoffPrompt,
  schedulePromptInjectionWhenReady,
} from '@/modules/websocket/services/pty-dispatch.service.js';
import { ptySessionsMap } from '@/modules/websocket/services/pty-pool.service.js';
import {
  handleShellConnection,
  maybeScheduleInteractivePendingHandoff,
} from '@/modules/websocket/services/shell-websocket.service.js';

describe('pty-dispatch.service (CR-7 lazy handoff single-shot injection)', () => {
  it('injects 3-line lazy handoff preamble on turn 1, atomically clears pending_handoff_path, and never re-injects on turn 2', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-pty-lazy-handoff-'));
    const db = new Database(':memory:');
    db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    const agentsRepository = createWorkbenchAgentsRepository(() => db);

    const handoffFile = path.join(dir, 'handoff-1700000-agy.md');
    await fs.writeFile(handoffFile, '# Handoff Digest\nPrevious work summary.\n', 'utf8');

    agentsRepository.createAgent({
      id: 'eng-lazy',
      nodeId: 'node-local-test',
      name: '冷启员工',
      isCoordinator: false,
      provider: 'codex',
      sessionId: null,
      workspaceDir: dir,
      launchCwd: dir,
      status: 'active',
    });
    const transcriptPath = path.join(dir, 'original.jsonl');
    await fs.writeFile(transcriptPath, JSON.stringify({ type: 'USER_INPUT', content: 'RAW-ONLY-LAZY' }));
    agentsRepository.insertAgentSessionHistory({
      agentId: 'eng-lazy', nodeId: 'node-local-test', provider: 'agy',
      sessionId: 'original-sid', transcriptPath, handoffPath: handoffFile,
    });
    agentsRepository.setPendingHandoff('eng-lazy', handoffFile, 0);

    const writtenChunks: string[] = [];
    const mockPtyKey = `test-lazy-pty-${Date.now()}`;
    ptySessionsMap.set(mockPtyKey, {
      ptyKey: mockPtyKey,
      pty: {
        pid: 99999,
        cols: 120,
        rows: 36,
        process: 'codex',
        handleFlowControl: false,
        onData: () => ({ dispose: () => undefined }),
        onExit: () => ({ dispose: () => undefined }),
        write: (data: string) => {
          writtenChunks.push(data);
        },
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
      sessionId: null,
      providerSessionId: null,
      pendingClaudeSessionId: null,
      sessionIdPrefix: null,
      provider: 'codex',
      taskId: 'proj-lazy',
      agentId: 'eng-lazy',
      createdAt: Date.now() - 60_000,
      lastOutputAt: Date.now() - 60_000,
      lastDispatchedAt: Date.now() - 60_000,
      lastInjectionCompletedAt: Date.now() - 60_000,
      lastClaudeStatusUpdatedAt: null,
      lastUserInputAt: null,
      hasUnsubmittedUserInput: false,
      pendingInjection: false,
      externalLockDetected: false,
      externalLockNotified: false,
      hibernating: false,
      tuiStarted: true,
      onDataHooks: new Set(),
      busyStartedAt: null,
      activityBuffer: '',
    } as unknown as NonNullable<ReturnType<typeof ptySessionsMap.get>>);

    try {
      const turn1 = dispatchManagedPtySession({
        taskId: 'proj-lazy',
        agentId: 'eng-lazy',
        provider: 'codex',
        cwd: dir,
        prompt: '请帮我查一下今天的日志',
        timing: { submitDelayMs: 0, pasteChunkDelayMs: 0, busyGraceMs: 0 },
      }, { resolveProviderSessionId: (sid) => sid, handoffAgentsRepository: agentsRepository,
        getAgentById: (id) => agentsRepository.getAgent(id), getLocalNodeId: () => 'node-local-test' });
      assert.equal(turn1.status, 'reused');
      await new Promise((resolve) => setTimeout(resolve, 30));
      const turn1Payload = writtenChunks.join('');
      assert.ok(turn1Payload.includes('RAW-ONLY-LAZY'));
      assert.ok(turn1Payload.includes(HANDOFF_START_MARKER));
      assert.ok(turn1Payload.includes(handoffFile));
      assert.ok(turn1Payload.includes('请帮我查一下今天的日志'));

      assert.deepEqual(agentsRepository.getPendingHandoff('eng-lazy'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 1,
      });

      // Turn 2: must NEVER re-inject handoff preamble
      writtenChunks.length = 0;
      const entry = ptySessionsMap.get(mockPtyKey)!;
      entry.lastDispatchedAt = Date.now() - 60_000;
      entry.lastOutputAt = Date.now() - 60_000;
      entry.pendingInjection = false;

      const turn2 = dispatchManagedPtySession({
        taskId: 'proj-lazy',
        agentId: 'eng-lazy',
        provider: 'codex',
        cwd: dir,
        prompt: '第二轮普通对话',
        timing: { submitDelayMs: 0, pasteChunkDelayMs: 0, busyGraceMs: 0 },
      }, { resolveProviderSessionId: (sid) => sid, handoffAgentsRepository: agentsRepository,
        getAgentById: (id) => agentsRepository.getAgent(id), getLocalNodeId: () => 'node-local-test' });
      assert.equal(turn2.status, 'reused');
      const turn2Payload = writtenChunks.join('');
      assert.ok(!turn2Payload.includes(HANDOFF_START_MARKER));
      assert.ok(turn2Payload.includes('第二轮普通对话'));

      // Helper idempotency & marker wrapping checks
      const once = prependLazyHandoffPrompt('hello', handoffFile);
      assert.equal(prependLazyHandoffPrompt(once, handoffFile), once);
      const silent = buildSilentHandoffPrompt({
        agentName: '工程 3 号',
        fromProvider: 'agy',
        targetProvider: 'pi',
        handoffPath: handoffFile,
      });
      assert.ok(silent.startsWith(HANDOFF_START_MARKER));
      assert.ok(silent.endsWith(HANDOFF_END_MARKER));
      assert.ok(silent.includes('send_group_message'));
      assert.ok(silent.includes('memory.md'));
    } finally {
      ptySessionsMap.delete(mockPtyKey);
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('P1-3: waits for adapter inputReadyRegex on opencode/pi/gemini instead of pasting early on idle silence', async () => {
    const written: string[] = [];
    const onDataHooks = new Set<(chunk: string) => void>();
    const mockSession = {
      ptyKey: 'test-opencode-ready',
      pty: {
        write: (data: string) => {
          written.push(data);
        },
      },
      provider: 'opencode',
      pendingInjection: false,
      externalLockDetected: false,
      onDataHooks,
    } as unknown as NonNullable<ReturnType<typeof ptySessionsMap.get>>;

    schedulePromptInjectionWhenReady(mockSession, 'HELLO_OPENCODE', {
      readySettleMs: 15,
      idleSettleMs: 15,
      submitDelayMs: 0,
      pasteChunkDelayMs: 0,
      maxWaitMs: 5000,
    });

    // Emit startup banner without input ready marker; wait 40ms (> idleSettleMs 15ms) -> MUST NOT paste yet!
    for (const hook of onDataHooks) hook('Loading OpenCode plugins...\r\n');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(written.length, 0, 'Must NOT prematurely paste on idle silence before inputReadyRegex');

    // Now emit ready prompt `❯ ` -> MUST paste promptly!
    for (const hook of onDataHooks) hook('❯ ');
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.ok(written.join('').includes('HELLO_OPENCODE'), 'Should inject once adapter inputReadyRegex matches');
    mockSession.cancelPendingInjection?.();
  });

  it('G2-P0-1: real pi v0.73.0 welcome bar with ctrl+c and \\x1b[?2004h triggers readiness immediately without swallowing frame', async () => {
    const writtenWithPaste: string[] = [];
    const hooksWithPaste = new Set<(chunk: string) => void>();
    const piSessionWithPaste = {
      ptyKey: 'test-pi-v073-welcome',
      pty: {
        write: (data: string) => {
          writtenWithPaste.push(data);
        },
      },
      provider: 'pi',
      pendingInjection: false,
      externalLockDetected: false,
      onDataHooks: hooksWithPaste,
    } as unknown as NonNullable<ReturnType<typeof ptySessionsMap.get>>;

    schedulePromptInjectionWhenReady(piSessionWithPaste, 'HELLO_PI_V073', {
      readySettleMs: 15,
      idleSettleMs: 15,
      submitDelayMs: 0,
      pasteChunkDelayMs: 0,
      maxWaitMs: 30_000,
    });

    const realPiWelcome =
      'pi v0.73.0\nescape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more\x1b[?2004h';
    for (const hook of hooksWithPaste) hook(realPiWelcome);
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.ok(
      writtenWithPaste.join('').includes('HELLO_PI_V073'),
      'Real pi v0.73.0 welcome frame with ctrl+c and \\x1b[?2004h must trigger injection immediately',
    );
    piSessionWithPaste.cancelPendingInjection?.();

    // Even when \x1b[?2004h arrives in an earlier chunk, the static footer text alone must NOT be swallowed as busy
    const writtenFooterOnly: string[] = [];
    const hooksFooterOnly = new Set<(chunk: string) => void>();
    const piSessionFooterOnly = {
      ptyKey: 'test-pi-v073-footer',
      pty: {
        write: (data: string) => {
          writtenFooterOnly.push(data);
        },
      },
      provider: 'pi',
      pendingInjection: false,
      externalLockDetected: false,
      onDataHooks: hooksFooterOnly,
    } as unknown as NonNullable<ReturnType<typeof ptySessionsMap.get>>;

    schedulePromptInjectionWhenReady(piSessionFooterOnly, 'HELLO_PI_FOOTER', {
      readySettleMs: 15,
      idleSettleMs: 15,
      submitDelayMs: 0,
      pasteChunkDelayMs: 0,
      maxWaitMs: 30_000,
    });

    for (const hook of hooksFooterOnly) {
      hook('pi v0.73.0\nescape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more');
    }
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.ok(
      writtenFooterOnly.join('').includes('HELLO_PI_FOOTER'),
      'Pi footer text with ctrl+c must match inputReadyRegex without being blocked by busyOutputRegex',
    );
    piSessionFooterOnly.cancelPendingInjection?.();
  });

  it('P2-3: interactive shell welcome banner uses adapter.displayName (Pi / Gemini CLI) instead of falling back to Claude', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-shell-banner-'));
    const sentFrames: Array<Record<string, unknown>> = [];
    const fakeWs = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: (raw: string) => {
        try {
          sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          // ignore
        }
      },
    }) as unknown as WebSocket;

    const spawnedKeys: string[] = [];
    handleShellConnection(fakeWs, {
      resolveProviderSessionId: (id) => id,
      spawnPty: () => ({
        pid: 88888,
        cols: 120,
        rows: 36,
        process: 'pi',
        handleFlowControl: false,
        onData: () => ({ dispose: () => undefined }),
        onExit: () => ({ dispose: () => undefined }),
        write: () => undefined,
        resize: () => undefined,
        clear: () => undefined,
        kill: () => undefined,
        pause: () => undefined,
        resume: () => undefined,
      }) as unknown as NonNullable<ReturnType<typeof ptySessionsMap.get>>['pty'],
    });

    try {
      const beforeKeys = new Set(ptySessionsMap.keys());
      fakeWs.emit(
        'message',
        JSON.stringify({
          type: 'init',
          provider: 'pi',
          projectPath: dir,
          terminalId: 'term-pi-banner',
          hasSession: false,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (const k of ptySessionsMap.keys()) {
        if (!beforeKeys.has(k)) spawnedKeys.push(k);
      }

      const outputFrames = sentFrames
        .filter((f) => f.type === 'output' && typeof f.data === 'string')
        .map((f) => String(f.data))
        .join('');
      assert.ok(outputFrames.includes('Starting new Pi session'), `Expected Pi banner, got: ${outputFrames}`);
      assert.ok(!outputFrames.includes('Claude'));
    } finally {
      for (const key of spawnedKeys) {
        ptySessionsMap.delete(key);
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('P0-8: interactive terminal consumes pending_handoff_path at most once (attempts=1) and schedules injection when TUI ready', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-shell-handoff-'));
    const db = new Database(':memory:');
    db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    const agentsRepository = createWorkbenchAgentsRepository(() => db);
    const handoffFile = path.join(dir, 'handoff-1700000123-claude.md');
    await fs.writeFile(handoffFile, '# Digest\nSwitched from Claude to Gemini.\n', 'utf8');

    agentsRepository.createAgent({
      id: 'eng-shell-handoff',
      nodeId: 'node-local-test',
      name: '终端交接员',
      isCoordinator: false,
      provider: 'gemini',
      sessionId: null,
      workspaceDir: dir,
      launchCwd: dir,
      status: 'active',
    });
    const transcriptPath = path.join(dir, 'original.jsonl');
    await fs.writeFile(transcriptPath, JSON.stringify({ type: 'user', message: { role: 'user', content: 'RAW-ONLY-INTERACTIVE' } }));
    agentsRepository.insertAgentSessionHistory({
      agentId: 'eng-shell-handoff', nodeId: 'node-local-test', provider: 'claude',
      sessionId: 'original-sid', transcriptPath, handoffPath: handoffFile,
    });
    agentsRepository.setPendingHandoff('eng-shell-handoff', handoffFile, 0);

    const written: string[] = [];
    const sentFrames: string[] = [];
    const onDataHooks = new Set<(chunk: string) => void>();
    const fakeWs = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => {
        sentFrames.push(raw);
      },
    } as unknown as WebSocket;
    const mockSession = {
      ptyKey: 'test-shell-handoff',
      ws: fakeWs,
      pty: { write: (d: string) => written.push(d) },
      provider: 'gemini',
      pendingInjection: false,
      externalLockDetected: false,
      onDataHooks,
    } as unknown as NonNullable<ReturnType<typeof ptySessionsMap.get>>;

    try {
      // 1. Pre-ready abort (e.g. PTY exits / restarts before TUI prompt ready) must NOT swallow pending handoff
      const scheduledBeforeAbort = maybeScheduleInteractivePendingHandoff({
        sessionEntry: mockSession,
        agentId: 'eng-shell-handoff',
        provider: 'gemini',
        ws: fakeWs,
        agentsRepository,
        timing: { readySettleMs: 50, submitDelayMs: 0, pasteChunkDelayMs: 0, maxWaitMs: 5000 },
      });
      assert.equal(scheduledBeforeAbort, true);
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-shell-handoff'), {
        pendingHandoffPath: handoffFile,
        pendingHandoffAttempts: 0,
      });
      mockSession.cancelPendingInjection?.();
      assert.equal(mockSession.pendingInjection, false);
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-shell-handoff'), {
        pendingHandoffPath: handoffFile,
        pendingHandoffAttempts: 0,
      });

      // The digest is intact but the original is unavailable. No prompt or claim is allowed.
      await fs.rename(transcriptPath, transcriptPath + '.offline');
      assert.equal(maybeScheduleInteractivePendingHandoff({
        sessionEntry: mockSession, agentId: 'eng-shell-handoff', provider: 'gemini', ws: fakeWs,
        agentsRepository, timing: { maxWaitMs: 0, submitDelayMs: 0 },
      }), true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(written.length, 0);
      assert.ok(sentFrames.join('').includes('AGENT_HANDOFF_SOURCE_UNREADABLE'));
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-shell-handoff'), {
        pendingHandoffPath: handoffFile, pendingHandoffAttempts: 0,
      });
      await fs.rename(transcriptPath + '.offline', transcriptPath);

      // 2. Retry after abort: consumes lazily ONLY when TUI becomes ready and writes once
      const scheduled = maybeScheduleInteractivePendingHandoff({
        sessionEntry: mockSession,
        agentId: 'eng-shell-handoff',
        provider: 'gemini',
        ws: fakeWs,
        agentsRepository,
        timing: { readySettleMs: 10, submitDelayMs: 0, pasteChunkDelayMs: 0, maxWaitMs: 5000 },
      });
      assert.equal(scheduled, true);
      assert.ok(sentFrames.join('').includes('检测到引擎切换交接摘要'));
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-shell-handoff'), {
        pendingHandoffPath: handoffFile,
        pendingHandoffAttempts: 0,
      });

      // Emit ready prompt on Gemini TUI
      for (const hook of onDataHooks) hook('❯ ');
      await new Promise((resolve) => setTimeout(resolve, 40));
      const pasted = written.join('');
      assert.ok(pasted.includes(HANDOFF_START_MARKER));
      assert.ok(pasted.includes(handoffFile));
      assert.ok(pasted.includes('RAW-ONLY-INTERACTIVE'));
      assert.ok(pasted.includes('memory.md'));
      assert.deepEqual(agentsRepository.getPendingHandoff('eng-shell-handoff'), {
        pendingHandoffPath: null,
        pendingHandoffAttempts: 1,
      });

      // Second interactive attach must NOT inject again
      mockSession.pendingInjection = false;
      const scheduledAgain = maybeScheduleInteractivePendingHandoff({
        sessionEntry: mockSession,
        agentId: 'eng-shell-handoff',
        provider: 'gemini',
        ws: fakeWs,
        agentsRepository,
      });
      assert.equal(scheduledAgain, false);
    } finally {
      mockSession.cancelPendingInjection?.();
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

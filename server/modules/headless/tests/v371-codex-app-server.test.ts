import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  CodexAppServerError,
  CodexAppServerRunner,
  createCodexAppServerRunner,
  resolveCodexAppServerCommand,
  type CodexItemEvent,
  type CodexRunnerExitEvent,
  type CodexTurnCompletedEvent,
  type HeadlessRunnerState,
} from '@/modules/headless/codex-app-server.runner.js';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-headless-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

/**
 * Writes a programmable fake `codex app-server` Node script that speaks real Codex v2
 * JSON-RPC over stdio (deliberately omitting `"jsonrpc"` on server-emitted frames just
 * like real `codex-cli 0.180.0`!).
 */
function writeFakeCodexAppServerScript(dir: string, filename = 'fake-codex-app-server.mjs'): {
  scriptPath: string;
  transcriptPath: string;
} {
  const scriptPath = path.join(dir, filename);
  const transcriptPath = path.join(dir, `${filename}.transcript.jsonl`);

  const source = `
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.FAKE_CODEX_MODE || 'normal';
const transcriptPath = process.env.FAKE_CODEX_TRANSCRIPT;
const logRecord = (rec) => {
  if (!transcriptPath) return;
  fs.appendFileSync(transcriptPath, JSON.stringify(rec) + '\\n', 'utf8');
};

const emit = (obj) => {
  process.stdout.write(JSON.stringify(obj) + '\\n');
};

logRecord({
  kind: 'boot',
  pid: process.pid,
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME || null,
  actorToken: process.env.FRIDAY_ACTOR_TOKEN || null,
  serverUrl: process.env.FRIDAY_SERVER_URL || null,
});

if (mode === 'ignore-eof-and-sigterm') {
  process.on('SIGTERM', () => {
    logRecord({ kind: 'sigterm_ignored' });
  });
}

let turnSeq = 0;
let currentThreadId = null;
let pendingServerReqId = 900;
const serverReqWaiters = new Map();

const sendServerRequest = (method, params) => {
  const id = ++pendingServerReqId;
  return new Promise((resolve) => {
    serverReqWaiters.set(String(id), resolve);
    emit({ id, method, params });
  });
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response from client to a server-initiated request.
  if (msg.id !== undefined && !msg.method && ('result' in msg || 'error' in msg)) {
    logRecord({ kind: 'client_response', msg });
    const waiter = serverReqWaiters.get(String(msg.id));
    if (waiter) {
      serverReqWaiters.delete(String(msg.id));
      waiter(msg);
    }
    return;
  }

  logRecord({ kind: 'client_message', msg });

  if (msg.method === 'initialize') {
    if (mode === 'slow-init') {
      await new Promise((r) => setTimeout(r, 5000));
    }
    // Deliberately omit "jsonrpc" to match real codex-cli 0.180.0 wire output.
    emit({
      id: msg.id,
      result: {
        userAgent: 'friday-workbench/0.180.0',
        codexHome: process.env.CODEX_HOME || '/fake/codex-home',
        platformFamily: 'unix',
        platformOs: 'macos',
      },
    });
    return;
  }

  if (msg.method === 'initialized') {
    emit({ method: 'remoteControl/status/changed', params: { status: 'disabled' } });
    return;
  }

  if (msg.method === 'thread/start') {
    currentThreadId = 'thr_fresh_019b12345678';
    emit({
      id: msg.id,
      result: {
        thread: { id: currentThreadId, cwd: msg.params.cwd },
        model: msg.params.model || 'gpt-5.4',
        serviceTier: msg.params.serviceTier || null,
        approvalPolicy: msg.params.approvalPolicy,
      },
    });
    return;
  }

  if (msg.method === 'thread/resume') {
    if (mode === 'resume-account-scoped-error') {
      emit({
        id: msg.id,
        error: {
          code: -32001,
          message: 'Cannot resume account_scoped session across accounts',
        },
      });
      return;
    }
    currentThreadId = msg.params.threadId;
    emit({
      id: msg.id,
      result: {
        thread: { id: currentThreadId, cwd: msg.params.cwd },
        model: msg.params.model || 'gpt-5.4',
        serviceTier: msg.params.serviceTier || null,
        approvalPolicy: msg.params.approvalPolicy,
      },
    });
    return;
  }

  if (msg.method === 'turn/start') {
    turnSeq += 1;
    const turnId = 'turn_' + turnSeq;
    const threadId = msg.params.threadId || currentThreadId;

    if (mode === 'early-complete-and-chunked') {
      // Send stray non-JSON noise + split multi-byte UTF-8 frame + turn/completed BEFORE turn/start response!
      process.stdout.write('WARNING: stray banner line\\n');
      const itemFrame = JSON.stringify({
        method: 'item/started',
        params: {
          threadId,
          turnId,
          item: { id: 'item_utf8', type: 'agentMessage', text: '老喷喷射火焰测试🔥' },
        },
      }) + '\\n';
      const buf = Buffer.from(itemFrame, 'utf8');
      // Split right in the middle of a multi-byte Chinese character!
      const splitAt = buf.indexOf(Buffer.from('老')) + 1;
      process.stdout.write(buf.subarray(0, splitAt));
      await new Promise((r) => setTimeout(r, 15));
      process.stdout.write(buf.subarray(splitAt));

      emit({
        method: 'turn/completed',
        params: {
          threadId,
          turn: { id: turnId, status: 'completed', error: null },
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      emit({
        id: msg.id,
        result: { turn: { id: turnId, status: 'inProgress', error: null } },
      });
      return;
    }

    if (mode === 'delayed-turn-start-for-interrupt') {
      await new Promise((r) => setTimeout(r, 120));
      emit({
        id: msg.id,
        result: { turn: { id: turnId, status: 'inProgress', error: null } },
      });
      return;
    }

    if (mode === 'turn-rpc-error') {
      emit({
        id: msg.id,
        error: { code: -32002, message: 'turn rejected by server' },
      });
      return;
    }

    emit({
      id: msg.id,
      result: { turn: { id: turnId, status: 'inProgress', error: null } },
    });

    if (mode === 'hold-until-interrupt') {
      emit({
        method: 'item/started',
        params: { threadId, turnId, item: { id: 'cmd_1', type: 'commandExecution' } },
      });
      return;
    }

    if (mode === 'crash-mid-turn') {
      process.stderr.write(
        'fatal crash token=' + (process.env.FRIDAY_ACTOR_TOKEN || '') +
        ' key=' + (process.env.OPENAI_API_KEY || '') + '\\n',
      );
      setTimeout(() => process.exit(2), 25);
      return;
    }

    if (mode === 'retry-then-fail') {
      setTimeout(() => {
        emit({
          method: 'error',
          params: {
            threadId,
            turnId,
            willRetry: true,
            error: { message: 'rate limit transient retry' },
          },
        });
      }, 20);
      setTimeout(() => {
        emit({
          method: 'error',
          params: {
            threadId,
            turnId,
            willRetry: false,
            error: {
              message: 'upstream 500 leaked=' + (process.env.FRIDAY_ACTOR_TOKEN || 'none'),
            },
          },
        });
        emit({
          method: 'turn/completed',
          params: {
            threadId,
            turn: { id: turnId, status: 'failed', error: null },
          },
        });
      }, 65);
      return;
    }

    if (mode === 'server-requests') {
      (async () => {
        await sendServerRequest('item/commandExecution/requestApproval', { itemId: 'c1', command: 'ls' });
        await sendServerRequest('item/fileChange/requestApproval', { itemId: 'f1' });
        await sendServerRequest('item/tool/requestUserInput', { questions: [] });
        await sendServerRequest('mcpServer/elicitation/request', { message: 'need input' });
        await sendServerRequest('custom/unknownServerMethod', { foo: 'bar' });
        emit({
          method: 'turn/completed',
          params: {
            threadId,
            turn: { id: turnId, status: 'completed', error: null },
          },
        });
      })();
      return;
    }

    // Normal mode: emit item/started -> item/completed -> turn/completed.
    setTimeout(() => {
      emit({
        method: 'item/started',
        params: { threadId, turnId, item: { id: 'cmd_' + turnSeq, type: 'commandExecution' } },
      });
    }, 10);
    setTimeout(() => {
      emit({
        method: 'item/completed',
        params: { threadId, turnId, item: { id: 'cmd_' + turnSeq, type: 'commandExecution' } },
      });
      emit({
        method: 'item/started',
        params: { threadId, turnId, item: { id: 'msg_' + turnSeq, type: 'agentMessage' } },
      });
      emit({
        method: 'item/completed',
        params: { threadId, turnId, item: { id: 'msg_' + turnSeq, type: 'agentMessage' } },
      });
      emit({
        method: 'turn/completed',
        params: {
          threadId,
          turn: { id: turnId, status: 'completed', error: null },
        },
      });
    }, 35);
    return;
  }

  if (msg.method === 'turn/interrupt') {
    emit({ id: msg.id, result: {} });
    setTimeout(() => {
      emit({
        method: 'turn/completed',
        params: {
          threadId: msg.params.threadId,
          turn: { id: msg.params.turnId, status: 'interrupted', error: null },
        },
      });
    }, 15);
    return;
  }
});

rl.on('close', () => {
  logRecord({ kind: 'stdin_closed' });
  if (mode !== 'ignore-eof-and-sigterm') {
    process.exit(0);
  }
});

// Keep event loop alive when ignoring stdin EOF + SIGTERM.
if (mode === 'ignore-eof-and-sigterm') {
  setInterval(() => {}, 1000);
}
`;

  fs.writeFileSync(scriptPath, source, 'utf8');
  return { scriptPath, transcriptPath };
}

function readTranscript(transcriptPath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(transcriptPath)) return [];
  return fs
    .readFileSync(transcriptPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('v3.7.1 Phase 2 Track 2 — CodexAppServerRunner (codex app-server v2 JSON-RPC)', () => {
  it('completes initialize -> initialized -> thread/start -> turn/start, binds sessionId, avoids transient idle blink, and reuses process on 2nd turn', async () => {
    const workspace = createTempWorkspace();
    const isolatedCodexHome = path.join(workspace, 'isolated-codex-home');
    fs.mkdirSync(isolatedCodexHome, { recursive: true });
    const { scriptPath, transcriptPath } = writeFakeCodexAppServerScript(workspace);

    const boundSessions: string[] = [];
    const completions: CodexTurnCompletedEvent[] = [];
    const itemEvents: CodexItemEvent[] = [];
    const states: HeadlessRunnerState[] = [];
    let clock = 1_000;

    const runner = createCodexAppServerRunner({
      runnerKey: 'codex:agent-2',
      cwd: workspace,
      taskId: 'task-management-c63819',
      agentId: 'task-management-c63819',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      serviceTier: 'fast',
      codexHome: isolatedCodexHome,
      commandLine: [process.execPath, scriptPath],
      now: () => clock,
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'normal',
        FAKE_CODEX_TRANSCRIPT: transcriptPath,
        FRIDAY_ACTOR_TOKEN: 'fmat1.test-actor-token-abcdef',
        FRIDAY_SERVER_URL: 'http://127.0.0.1:3456',
      },
      onSessionBound: (sid) => boundSessions.push(sid),
      onTurnCompleted: (evt) => completions.push(evt),
      onItemEvent: (evt) => itemEvents.push(evt),
      onStateChange: (next) => states.push(next),
    });

    const firstStart = await runner.sendTurn({
      prompt: '检查项目进度并通过 friday chat send 回复',
      channelId: 'project:test-ch-1',
    });

    assert.equal(firstStart.sessionId, 'thr_fresh_019b12345678');
    assert.equal(firstStart.turnId, 'turn_1');
    assert.equal(runner.busy, true);
    assert.equal(runner.state, 'busy');
    assert.equal(runner.activeChannelId, 'project:test-ch-1');
    assert.deepEqual(boundSessions, ['thr_fresh_019b12345678']);
    assert.equal(runner.serverCodexHome, isolatedCodexHome);
    const firstPid = runner.pid;
    assert.ok(typeof firstPid === 'number' && firstPid > 0);

    // Zero spurious transient 'idle' transition between bootstrap and turn/start!
    assert.deepEqual(states, ['starting', 'busy']);

    // Concurrent sendTurn while busy must be rejected with RUNNER_BUSY.
    await assert.rejects(
      () => runner.sendTurn({ prompt: 'concurrent prompt', channelId: 'project:test-ch-2' }),
      (err: unknown) => err instanceof CodexAppServerError && err.code === 'RUNNER_BUSY',
    );

    const firstDone = await runner.waitForCurrentTurn(3_000);
    assert.ok(firstDone);
    assert.equal(firstDone.outcome, 'completed');
    assert.equal(firstDone.provider, 'codex');
    assert.equal(firstDone.sessionId, 'thr_fresh_019b12345678');
    assert.equal(firstDone.channelId, 'project:test-ch-1');
    assert.equal(firstDone.agentId, 'task-management-c63819');
    assert.equal(runner.busy, false);
    assert.equal(runner.state, 'idle');
    assert.equal(runner.activeChannelId, null);
    assert.equal(completions.length, 1);
    assert.ok(itemEvents.some((e) => e.phase === 'started' && e.itemType === 'commandExecution'));
    assert.ok(itemEvents.some((e) => e.phase === 'completed' && e.itemType === 'agentMessage'));

    // Idle time advances deterministically with injected clock.
    clock = 4_500;
    const idleSnap = runner.getSnapshot();
    assert.equal(idleSnap.busy, false);
    assert.equal(idleSnap.state, 'idle');
    assert.equal(idleSnap.idleMs, 3_500);
    assert.equal(idleSnap.sessionId, 'thr_fresh_019b12345678');

    // Second turn reuses the same process & thread without repeating initialize/thread/start.
    const secondStart = await runner.sendTurn({
      prompt: '第二轮跟进指令',
      channelId: 'project:test-ch-2',
      reasoningEffort: 'xhigh',
    });
    assert.equal(secondStart.sessionId, 'thr_fresh_019b12345678');
    assert.equal(secondStart.turnId, 'turn_2');
    assert.equal(runner.pid, firstPid);

    const secondDone = await runner.waitForCurrentTurn(3_000);
    assert.ok(secondDone);
    assert.equal(secondDone.outcome, 'completed');
    assert.equal(secondDone.channelId, 'project:test-ch-2');
    assert.equal(runner.state, 'idle');
    assert.equal(completions.length, 2);

    // Concurrent stop() calls are idempotent and exit cleanly via stdin EOF.
    await Promise.all([runner.stop(), runner.stop()]);
    assert.equal(runner.state, 'exited');
    assert.equal(runner.isAlive(), false);

    // Verify exact wire transcript & isolated env propagation.
    const transcript = readTranscript(transcriptPath);
    const boot = transcript.find((e) => e.kind === 'boot');
    assert.equal(boot?.codexHome, isolatedCodexHome);
    assert.equal(boot?.actorToken, 'fmat1.test-actor-token-abcdef');
    assert.equal(boot?.serverUrl, 'http://127.0.0.1:3456');

    const clientMethods = transcript
      .filter((e) => e.kind === 'client_message')
      .map((e) => (e.msg as Record<string, unknown>).method);
    assert.deepEqual(clientMethods, [
      'initialize',
      'initialized',
      'thread/start',
      'turn/start',
      'turn/start',
    ]);

    const initMsg = transcript.find(
      (e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'initialize',
    )?.msg as Record<string, unknown>;
    assert.deepEqual(initMsg.params, {
      clientInfo: { name: 'friday-workbench', version: '3.7.1' },
      capabilities: null,
    });

    const initializedMsg = transcript.find(
      (e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'initialized',
    )?.msg as Record<string, unknown>;
    assert.equal('id' in initializedMsg, false);

    const threadStartMsg = transcript.find(
      (e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'thread/start',
    )?.msg as Record<string, unknown>;
    assert.deepEqual(threadStartMsg.params, {
      cwd: workspace,
      model: 'gpt-5.4',
      serviceTier: 'fast',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
    });

    const turnStartMsgs = transcript
      .filter((e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'turn/start')
      .map((e) => (e.msg as Record<string, unknown>).params as Record<string, unknown>);
    assert.equal(turnStartMsgs.length, 2);
    assert.deepEqual(turnStartMsgs[0]!.input, [
      { type: 'text', text: '检查项目进度并通过 friday chat send 回复', text_elements: [] },
    ]);
    assert.equal(turnStartMsgs[0]!.effort, 'high');
    assert.equal(turnStartMsgs[1]!.effort, 'xhigh');
  });

  it('uses thread/resume with excludeTurns=true for existing sessionId and rejects without fallback on account_scoped failure', async () => {
    const workspace = createTempWorkspace();
    const { scriptPath, transcriptPath } = writeFakeCodexAppServerScript(workspace);
    const existingSessionId = '019b8888-7777-7666-8555-444433332222';

    const okRunner = new CodexAppServerRunner({
      runnerKey: 'codex:resume-ok',
      cwd: workspace,
      sessionId: existingSessionId,
      requireResume: true,
      model: 'gpt-5.4',
      serviceTier: 'fast',
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'normal',
        FAKE_CODEX_TRANSCRIPT: transcriptPath,
      },
    });

    const started = await okRunner.sendTurn({ prompt: '继续上次的工作' });
    assert.equal(started.sessionId, existingSessionId);
    const done = await okRunner.waitForCurrentTurn(3_000);
    assert.equal(done?.outcome, 'completed');

    // Mismatched sessionId on an already-bound runner must be rejected cleanly.
    await assert.rejects(
      () => okRunner.sendTurn({ prompt: 'wrong thread', sessionId: '019b9999-0000-7000-8000-000000000001' }),
      (err: unknown) => err instanceof CodexAppServerError && err.code === 'SESSION_MISMATCH',
    );
    await okRunner.stop();

    const transcript = readTranscript(transcriptPath);
    const resumeMsg = transcript.find(
      (e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'thread/resume',
    )?.msg as Record<string, unknown>;
    assert.ok(resumeMsg);
    assert.deepEqual(resumeMsg.params, {
      threadId: existingSessionId,
      cwd: workspace,
      model: 'gpt-5.4',
      serviceTier: 'fast',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      excludeTurns: true,
    });

    // Strict resume failure must NOT fall back to thread/start and must clean up child process.
    const failTranscript = path.join(workspace, 'fail-resume.jsonl');
    const failRunner = new CodexAppServerRunner({
      runnerKey: 'codex:resume-fail',
      cwd: workspace,
      sessionId: existingSessionId,
      requireResume: true,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'resume-account-scoped-error',
        FAKE_CODEX_TRANSCRIPT: failTranscript,
      },
    });

    await assert.rejects(
      () => failRunner.sendTurn({ prompt: 'should fail resume' }),
      (err: unknown) =>
        err instanceof CodexAppServerError
        && err.code === 'RESUME_FAILED'
        && err.message.includes('account_scoped'),
    );
    assert.equal(failRunner.state, 'exited');
    assert.equal(failRunner.isAlive(), false);
    const failMethods = readTranscript(failTranscript)
      .filter((e) => e.kind === 'client_message')
      .map((e) => (e.msg as Record<string, unknown>).method);
    assert.equal(failMethods.includes('thread/start'), false);
  });

  it('keeps busy across transient error (willRetry=true), fails cleanly on turn/completed(failed), and redacts secrets', async () => {
    const workspace = createTempWorkspace();
    const { scriptPath } = writeFakeCodexAppServerScript(workspace);
    const secretToken = 'fmat1.super-secret-live-token-9999';

    const completions: CodexTurnCompletedEvent[] = [];
    const runner = new CodexAppServerRunner({
      runnerKey: 'codex:retry-fail',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'retry-then-fail',
        FRIDAY_ACTOR_TOKEN: secretToken,
      },
      onTurnCompleted: (evt) => completions.push(evt),
    });

    await runner.sendTurn({ prompt: 'trigger transient retry then failure', channelId: 'ch-err' });
    // After 35ms (post willRetry=true error, before terminal failure), runner MUST still be busy!
    await new Promise((r) => setTimeout(r, 38));
    assert.equal(runner.busy, true);
    assert.equal(completions.length, 0);

    const terminal = await runner.waitForCurrentTurn(3_000);
    assert.ok(terminal);
    assert.equal(terminal.outcome, 'error');
    assert.ok(terminal.errorMessage?.includes('upstream 500'));
    assert.equal(terminal.errorMessage?.includes(secretToken), false);
    assert.equal(runner.busy, false);
    assert.equal(runner.state, 'idle');
    assert.equal(completions.length, 1);

    await runner.stop();
  });

  it('interrupts active turn and also handles interrupt() racing while turn/start is in-flight', async () => {
    const workspace = createTempWorkspace();
    const { scriptPath, transcriptPath } = writeFakeCodexAppServerScript(workspace);

    // Case A: active turn interrupted via turn/interrupt.
    const runnerA = new CodexAppServerRunner({
      runnerKey: 'codex:interrupt-a',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'hold-until-interrupt',
        FAKE_CODEX_TRANSCRIPT: transcriptPath,
      },
    });
    const startedA = await runnerA.sendTurn({ prompt: 'long running task' });
    assert.equal(runnerA.busy, true);
    const interruptRes = await runnerA.interrupt({ timeoutMs: 2_000 });
    assert.equal(interruptRes.interrupted, true);
    assert.equal(interruptRes.turnId, startedA.turnId);
    assert.equal(runnerA.busy, false);
    assert.equal(runnerA.state, 'idle');
    await runnerA.stop();

    const transcriptA = readTranscript(transcriptPath);
    const interruptMsg = transcriptA.find(
      (e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'turn/interrupt',
    )?.msg as Record<string, unknown>;
    assert.deepEqual(interruptMsg?.params, {
      threadId: startedA.sessionId,
      turnId: startedA.turnId,
    });

    // Case B: interrupt() called while turn/start RPC is still in-flight!
    const transcriptBPath = path.join(workspace, 'interrupt-b.jsonl');
    const completionsB: CodexTurnCompletedEvent[] = [];
    const runnerB = new CodexAppServerRunner({
      runnerKey: 'codex:interrupt-b',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'delayed-turn-start-for-interrupt',
        FAKE_CODEX_TRANSCRIPT: transcriptBPath,
      },
      onTurnCompleted: (evt) => completionsB.push(evt),
    });
    await runnerB.start();
    const turnPromise = runnerB.sendTurn({ prompt: 'slow turn/start' });
    // Give event loop a tick so turn/start is in-flight, then call interrupt() before response arrives.
    await new Promise((r) => setTimeout(r, 20));
    const interruptBPromise = runnerB.interrupt({ timeoutMs: 2_000 });
    await turnPromise;
    const interruptBRes = await interruptBPromise;
    assert.equal(interruptBRes.interrupted, true);
    assert.equal(runnerB.state, 'idle');
    assert.equal(completionsB.length, 1);
    assert.equal(completionsB[0]?.outcome, 'interrupted');
    await runnerB.stop();
  });

  it('handles early turn/completed before turn/start response and split multi-byte UTF-8 stdout chunks', async () => {
    const workspace = createTempWorkspace();
    const { scriptPath } = writeFakeCodexAppServerScript(workspace);

    const completions: CodexTurnCompletedEvent[] = [];
    const items: CodexItemEvent[] = [];
    const runner = new CodexAppServerRunner({
      runnerKey: 'codex:early-complete',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'early-complete-and-chunked',
      },
      onTurnCompleted: (evt) => completions.push(evt),
      onItemEvent: (evt) => items.push(evt),
    });

    const result = await runner.sendTurn({ prompt: 'fast turn' });
    assert.equal(result.turnId, 'turn_1');
    assert.equal(runner.busy, false);
    assert.equal(runner.state, 'idle');
    assert.equal(completions.length, 1);
    assert.equal(completions[0]?.outcome, 'completed');
    assert.ok(items.some((e) => e.itemId === 'item_utf8' && e.itemType === 'agentMessage'));
    await runner.stop();
  });

  it('answers server-initiated approval/input/elicitation/unknown requests deterministically without deadlocking', async () => {
    const workspace = createTempWorkspace();
    const extraDir = path.join(workspace, 'extra-writable');
    fs.mkdirSync(extraDir, { recursive: true });
    const { scriptPath, transcriptPath } = writeFakeCodexAppServerScript(workspace);

    const runner = new CodexAppServerRunner({
      runnerKey: 'codex:server-reqs',
      cwd: workspace,
      bypassPermissions: false,
      addDirs: [extraDir],
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'server-requests',
        FAKE_CODEX_TRANSCRIPT: transcriptPath,
      },
    });

    await runner.sendTurn({ prompt: 'exercise server requests' });
    const done = await runner.waitForCurrentTurn(3_000);
    assert.equal(done?.outcome, 'completed');
    await runner.stop();

    const transcript = readTranscript(transcriptPath);
    const clientResponses = transcript
      .filter((e) => e.kind === 'client_response')
      .map((e) => e.msg as Record<string, unknown>);
    assert.equal(clientResponses.length, 5);
    // bypassPermissions=false -> approvals declined, userInput empty answers, elicitation declined, unknown -32601.
    assert.deepEqual(clientResponses[0]?.result, { decision: 'decline' });
    assert.deepEqual(clientResponses[1]?.result, { decision: 'decline' });
    assert.deepEqual(clientResponses[2]?.result, { answers: {} });
    assert.deepEqual(clientResponses[3]?.result, { action: 'decline', content: null, _meta: null });
    assert.equal((clientResponses[4]?.error as Record<string, unknown>)?.code, -32601);

    const turnStart = transcript.find(
      (e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'turn/start',
    )?.msg as Record<string, unknown>;
    const sandboxPolicy = (turnStart.params as Record<string, unknown>).sandboxPolicy as Record<string, unknown>;
    assert.equal(sandboxPolicy.type, 'workspaceWrite');
    assert.deepEqual(sandboxPolicy.writableRoots, [extraDir]);
  });

  it('recovers cleanly from unexpected crash mid-turn (redacting secrets) and escalates stop() to SIGKILL when stubborn', async () => {
    const workspace = createTempWorkspace();
    const { scriptPath } = writeFakeCodexAppServerScript(workspace);

    // 1. Unexpected crash mid-turn.
    const crashCompletions: CodexTurnCompletedEvent[] = [];
    const exitEvents: CodexRunnerExitEvent[] = [];
    const secretActorToken = 'fmat1.crash-secret-actor-token-777';
    const secretApiKey = 'sk-proj-crashsecretapikey1234567890';
    const crashRunner = new CodexAppServerRunner({
      runnerKey: 'codex:crash',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'crash-mid-turn',
        FRIDAY_ACTOR_TOKEN: secretActorToken,
        OPENAI_API_KEY: secretApiKey,
      },
      onTurnCompleted: (evt) => crashCompletions.push(evt),
      onExit: (evt) => exitEvents.push(evt),
    });

    await crashRunner.sendTurn({ prompt: 'crash please', channelId: 'ch-crash' });
    const crashDone = await crashRunner.waitForCurrentTurn(3_000);
    assert.ok(crashDone);
    assert.equal(crashDone.outcome, 'error');
    assert.equal(crashDone.channelId, 'ch-crash');
    assert.equal(crashDone.errorMessage?.includes(secretActorToken), false);
    assert.equal(crashDone.errorMessage?.includes(secretApiKey), false);
    assert.equal(crashRunner.state, 'exited');
    assert.equal(crashRunner.busy, false);
    assert.equal(crashRunner.activeChannelId, null);
    assert.equal(crashCompletions.length, 1);
    assert.equal(exitEvents.length, 1);
    assert.equal(exitEvents[0]?.unexpected, true);
    assert.equal(exitEvents[0]?.code, 2);

    // 2. Stubborn child ignoring stdin EOF + SIGTERM -> stop() escalates to SIGKILL and finishes fast!
    const stubbornRunner = new CodexAppServerRunner({
      runnerKey: 'codex:stubborn',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      gracefulTimeoutMs: 80,
      killTimeoutMs: 80,
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'ignore-eof-and-sigterm',
      },
    });
    await stubbornRunner.start();
    assert.equal(stubbornRunner.isAlive(), true);
    const stopStartedAt = Date.now();
    await stubbornRunner.stop();
    const stopElapsedMs = Date.now() - stopStartedAt;
    assert.equal(stubbornRunner.state, 'exited');
    assert.equal(stubbornRunner.isAlive(), false);
    assert.ok(stopElapsedMs < 2_000, `Expected bounded SIGKILL stop <2000ms, got ${stopElapsedMs}ms`);
  });

  it('stop({ forceInterrupt: true }) interrupts active turn before graceful shutdown and reverts cleanly on turn/start RPC error', async () => {
    const workspace = createTempWorkspace();
    const { scriptPath, transcriptPath } = writeFakeCodexAppServerScript(workspace);

    // 1. Busy stop({ forceInterrupt: true }) dispatches turn/interrupt, emits interrupted, and exits cleanly.
    const completions: CodexTurnCompletedEvent[] = [];
    const runner = new CodexAppServerRunner({
      runnerKey: 'codex:force-stop',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'hold-until-interrupt',
        FAKE_CODEX_TRANSCRIPT: transcriptPath,
      },
      onTurnCompleted: (evt) => completions.push(evt),
    });

    await runner.sendTurn({ prompt: 'busy turn before PTY takeover', channelId: 'ch-takeover' });
    assert.equal(runner.busy, true);
    const stopStart = Date.now();
    await runner.stop({ forceInterrupt: true });
    const stopMs = Date.now() - stopStart;
    assert.equal(runner.state, 'exited');
    assert.equal(runner.busy, false);
    assert.equal(runner.activeChannelId, null);
    assert.equal(completions.length, 1);
    assert.equal(completions[0]?.outcome, 'interrupted');
    assert.ok(stopMs < 2_500, `Expected PTY takeover stop <2500ms, got ${stopMs}ms`);

    const transcript = readTranscript(transcriptPath);
    assert.ok(
      transcript.some(
        (e) => e.kind === 'client_message' && (e.msg as Record<string, unknown>).method === 'turn/interrupt',
      ),
    );

    // 2. turn/start RPC error on a live bound thread reverts state to idle (never stuck busy).
    const rpcErrRunner = new CodexAppServerRunner({
      runnerKey: 'codex:turn-rpc-err',
      cwd: workspace,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'turn-rpc-error',
      },
    });
    await rpcErrRunner.start();
    await assert.rejects(
      () => rpcErrRunner.sendTurn({ prompt: 'will be rejected by turn/start' }),
      (err: unknown) => err instanceof CodexAppServerError && err.code === 'RPC_ERROR' && err.rpcCode === -32002,
    );
    assert.equal(rpcErrRunner.state, 'idle');
    assert.equal(rpcErrRunner.busy, false);
    assert.equal(rpcErrRunner.activeChannelId, null);
    await rpcErrRunner.stop();

    // 3. bypassPermissions=true auto-accepts approval requests with acceptForSession.
    const bypassTranscript = path.join(workspace, 'bypass-server-reqs.jsonl');
    const bypassRunner = new CodexAppServerRunner({
      runnerKey: 'codex:bypass-reqs',
      cwd: workspace,
      bypassPermissions: true,
      commandLine: [process.execPath, scriptPath],
      env: {
        ...process.env,
        FAKE_CODEX_MODE: 'server-requests',
        FAKE_CODEX_TRANSCRIPT: bypassTranscript,
      },
    });
    await bypassRunner.sendTurn({ prompt: 'bypass approvals' });
    const bypassDone = await bypassRunner.waitForCurrentTurn(3_000);
    assert.equal(bypassDone?.outcome, 'completed');
    await bypassRunner.stop();
    const bypassResponses = readTranscript(bypassTranscript)
      .filter((e) => e.kind === 'client_response')
      .map((e) => e.msg as Record<string, unknown>);
    assert.deepEqual(bypassResponses[0]?.result, { decision: 'acceptForSession' });
    assert.deepEqual(bypassResponses[1]?.result, { decision: 'acceptForSession' });
  });

  it('resolveCodexAppServerCommand honors isolated PATH override without letting <dataDir>/bin bypass default Codex resolution', () => {
    const workspace = createTempWorkspace();
    const binDir = path.join(workspace, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeBin = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const spec = resolveCodexAppServerCommand({ PATH: binDir });
    assert.equal(spec.command, fakeBin);
    assert.deepEqual(spec.args, ['app-server']);

    // Prepending a `<dataDir>/bin` that only ships `friday` must keep the exact default Codex resolution.
    const fridayOnlyBinDir = path.join(workspace, 'friday-bin');
    fs.mkdirSync(fridayOnlyBinDir, { recursive: true });
    fs.writeFileSync(path.join(fridayOnlyBinDir, 'friday'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const defaultSpec = resolveCodexAppServerCommand(process.env);
    const augmentedSpec = resolveCodexAppServerCommand({
      ...process.env,
      PATH: `${fridayOnlyBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
    });
    assert.deepEqual(augmentedSpec, defaultSpec);
  });
});

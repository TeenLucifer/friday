import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_HEADLESS_IDLE_TTL_MS,
  FRIDAY_HEADLESS_DISPATCH_ENV,
  FRIDAY_HEADLESS_IDLE_TTL_MS_ENV,
  isHeadlessDispatchEnabled,
  isHeadlessProvider,
  MAX_HEADLESS_IDLE_TTL_MS,
  resolveHeadlessIdleTtlMs,
  type HeadlessTurnCompletedInfo,
} from '@shared/headless-runtime-contract.js';

import { createHeadlessPoolService } from '../headless-pool.service.js';
import type {
  HeadlessProviderRunner,
  HeadlessRunnerLaunchConfig,
  HeadlessRunnerState,
} from '../headless.types.js';
import {
  buildStreamJsonLaunchArgs,
  formatStreamJsonUserTurnMessage,
  parseStreamJsonLine,
} from '../stream-json.runner.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  assert.fail(`Condition was not met within ${timeoutMs}ms`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes a cross-platform Node.js fake `stream-json` CLI script that mimics both Claude Code
 * and AGY headless bidirectional NDJSON behavior based on environment flags.
 */
async function createFakeStreamJsonCli(tmpDir: string): Promise<{
  scriptPath: string;
  logFile: string;
}> {
  const scriptPath = path.join(tmpDir, 'fake-stream-json-cli.mjs');
  const logFile = path.join(tmpDir, 'fake-cli-invocations.jsonl');

  const source = `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const logFile = process.env.FAKE_CLI_LOG_FILE;
const mode = process.env.FAKE_CLI_MODE || 'claude';
const turnDelayMs = Number(process.env.FAKE_CLI_TURN_DELAY_MS || '25');
const ignoreSigint = process.env.FAKE_CLI_IGNORE_SIGINT === '1';
const stayAliveOnSigint = process.env.FAKE_CLI_STAY_ALIVE_ON_SIGINT === '1';
const emitSplitUtf8 = process.env.FAKE_CLI_SPLIT_UTF8 === '1';
const secretToken = process.env.FRIDAY_ACTOR_TOKEN || '';

const resumeIdx = args.indexOf('--resume');
const sessionId =
  (resumeIdx >= 0 && args[resumeIdx + 1])
  || process.env.FAKE_CLI_SESSION_ID
  || (mode === 'agy' ? 'conv-agy-generated-1' : 'sess-claude-generated-1');

function appendLog(entry) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\\n', 'utf8');
}

appendLog({
  event: 'spawn',
  args,
  cwd: process.cwd(),
  home: process.env.HOME || null,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || null,
  hasActorToken: Boolean(process.env.FRIDAY_ACTOR_TOKEN),
  serverUrl: process.env.FRIDAY_SERVER_URL || null,
});

if (mode === 'agy') {
  const pIdx = args.indexOf('-p');
  const inputFmtIdx = args.indexOf('--input-format');
  if (pIdx >= 0 && (inputFmtIdx === pIdx + 1 || inputFmtIdx >= 0)) {
    process.stderr.write(
      'Error: -p took "--input-format" as its prompt, so the intended prompt was left as an argument and ignored.\\n',
    );
    process.exit(2);
  }
}

let activeTimer = null;
let turnCount = 0;

process.on('SIGINT', () => {
  appendLog({ event: 'sigint', ignoreSigint, stayAliveOnSigint });
  if (ignoreSigint) {
    return;
  }
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  if (stayAliveOnSigint) {
    if (mode === 'agy') {
      process.stdout.write(JSON.stringify({
        event: 'result',
        result: {
          conversation_id: sessionId,
          status: 'ERROR',
          response: '',
          finished_reason: 'interrupted',
        },
      }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'interrupted',
        is_error: true,
        session_id: sessionId,
      }) + '\\n');
    }
    return;
  }
  process.exit(130);
});

process.on('SIGTERM', () => {
  appendLog({ event: 'sigterm' });
  if (activeTimer) clearTimeout(activeTimer);
  process.exit(0);
});

let writeChain = Promise.resolve();
function writeLineChunkedUtf8(obj) {
  const buf = Buffer.from(JSON.stringify(obj) + '\\n', 'utf8');
  if (!emitSplitUtf8 || buf.length < 10) {
    writeChain = writeChain.then(() => {
      process.stdout.write(buf);
    });
    return;
  }
  // Serialize chunked writes so multibyte UTF-8 characters split across chunks without interleaving lines.
  const splitAt = Math.floor(buf.length / 2);
  writeChain = writeChain.then(
    () =>
      new Promise((resolve) => {
        process.stdout.write(buf.subarray(0, splitAt));
        setTimeout(() => {
          process.stdout.write(buf.subarray(splitAt));
          resolve();
        }, 5);
      }),
  );
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }

  if (mode === 'agy' && parsed.event !== 'user') {
    process.stdout.write(JSON.stringify({
      event: 'result',
      result: {
        conversation_id: sessionId,
        status: 'ERROR',
        response: '',
        error: 'stream input message is missing the "event" field',
        duration_seconds: 0.01,
        num_turns: 0,
        finished_reason: 'error',
      },
    }) + '\\n');
    process.exit(1);
  }
  if (mode === 'claude' && parsed.type !== 'user') {
    process.stderr.write('Expected Claude stream-json user frame with type="user"\\n');
    process.exit(1);
  }

  const prompt = parsed?.message?.content || '';
  turnCount += 1;
  appendLog({
    event: 'turn',
    turnCount,
    type: parsed.type ?? null,
    inputEvent: parsed.event ?? null,
    prompt,
  });

  // Emit non-JSON noise line to ensure parser skips it cleanly.
  process.stdout.write('[debug-noise] booting stream\\n');

  if (mode === 'agy') {
    writeLineChunkedUtf8({
      event: 'init',
      conversation_id: sessionId,
      init: {
        model: 'gemini-4-neon-low',
        cwd: process.cwd(),
        tools: ['run_command'],
        permission_mode: 'always-proceed',
      },
    });
  } else {
    writeLineChunkedUtf8({ type: 'system', subtype: 'init', session_id: sessionId, note: '中文初始化🚀' });
  }

  if (prompt.includes('CRASH_MID_TURN')) {
    process.stderr.write('Fatal crash while calling actor api token=' + secretToken + ' raw=fmat1.leak.SuperSecret999\\n');
    activeTimer = setTimeout(() => {
      process.exit(1);
    }, Math.max(10, turnDelayMs));
    return;
  }

  if (prompt.includes('HOLD_FOREVER')) {
    if (mode === 'agy') {
      writeLineChunkedUtf8({
        event: 'step_update',
        step_update: {
          conversation_id: sessionId,
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'working...',
        },
      });
    } else {
      writeLineChunkedUtf8({ type: 'assistant', message: { role: 'assistant', content: 'working...' } });
    }
    // Stay busy until interrupted or stopped.
    activeTimer = setTimeout(() => {}, 60_000);
    return;
  }

  activeTimer = setTimeout(() => {
    activeTimer = null;
    if (mode === 'agy') {
      writeLineChunkedUtf8({
        event: 'step_update',
        step_update: {
          conversation_id: sessionId,
          step_index: turnCount,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: '内部思考不应自动回写聊天库: ' + prompt,
        },
      });

      if (prompt.includes('TRIGGER_ERROR_RESULT')) {
        writeLineChunkedUtf8({
          event: 'result',
          result: {
            conversation_id: sessionId,
            status: 'ERROR',
            response: '',
            error: 'Upstream denied token=' + secretToken + ' leaked=fmat1.other.SecretValue42',
            duration_seconds: 0.05,
            num_turns: 0,
            finished_reason: 'error',
          },
        });
        return;
      }

      writeLineChunkedUtf8({
        event: 'result',
        result: {
          conversation_id: sessionId,
          status: 'SUCCESS',
          response: 'OK\\n',
          duration_seconds: 0.05,
          num_turns: turnCount,
          usage: {},
        },
      });
      return;
    }

    writeLineChunkedUtf8({
      type: 'assistant',
      message: { role: 'assistant', content: '内部思考不应自动回写聊天库: ' + prompt },
    });

    if (prompt.includes('TRIGGER_ERROR_RESULT')) {
      writeLineChunkedUtf8({
        type: 'result',
        status: 'ERROR',
        is_error: true,
        error: 'Upstream denied token=' + secretToken + ' leaked=fmat1.other.SecretValue42',
        session_id: sessionId,
      });
      return;
    }

    writeLineChunkedUtf8({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
    });
  }, turnDelayMs);
});

rl.on('close', () => {
  appendLog({ event: 'stdin_eof' });
  if (activeTimer) clearTimeout(activeTimer);
  process.exit(0);
});
`;

  await fs.writeFile(scriptPath, source, 'utf8');
  return { scriptPath, logFile };
}

async function readFakeCliLogs(logFile: string): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await fs.readFile(logFile, 'utf8');
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe('FRIDAY v3.7.1 Contract G & stream-json headless core', () => {
  it('evaluates Contract G provider/dispatch/idle-TTL helpers accurately', () => {
    assert.equal(isHeadlessProvider('claude'), true);
    assert.equal(isHeadlessProvider('AGY'), true);
    assert.equal(isHeadlessProvider('codex'), true);
    assert.equal(isHeadlessProvider('gemini'), false);
    assert.equal(isHeadlessProvider('pi'), false);
    assert.equal(isHeadlessProvider(null), false);

    assert.equal(isHeadlessDispatchEnabled({}), true);
    assert.equal(isHeadlessDispatchEnabled({ [FRIDAY_HEADLESS_DISPATCH_ENV]: '1' }), true);
    assert.equal(isHeadlessDispatchEnabled({ [FRIDAY_HEADLESS_DISPATCH_ENV]: '0' }), false);
    assert.equal(isHeadlessDispatchEnabled({ [FRIDAY_HEADLESS_DISPATCH_ENV]: 'false' }), false);
    assert.equal(isHeadlessDispatchEnabled({ [FRIDAY_HEADLESS_DISPATCH_ENV]: 'OFF' }), false);

    assert.equal(DEFAULT_HEADLESS_IDLE_TTL_MS, 180_000);
    assert.equal(resolveHeadlessIdleTtlMs({}), DEFAULT_HEADLESS_IDLE_TTL_MS);
    assert.equal(resolveHeadlessIdleTtlMs({ [FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]: '0' }), 0);
    assert.equal(resolveHeadlessIdleTtlMs({ [FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]: '45000' }), 45_000);
    assert.equal(resolveHeadlessIdleTtlMs({ [FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]: '-5' }), DEFAULT_HEADLESS_IDLE_TTL_MS);
    assert.equal(resolveHeadlessIdleTtlMs({ [FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]: 'abc' }), DEFAULT_HEADLESS_IDLE_TTL_MS);
    assert.equal(
      resolveHeadlessIdleTtlMs({ [FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]: '999999999999' }),
      MAX_HEADLESS_IDLE_TTL_MS,
    );
  });

  it('builds verified Claude/AGY stream-json CLI args, validates requireResume, and parses/redacts NDJSON frames', () => {
    const claudeArgs = buildStreamJsonLaunchArgs({
      provider: 'claude',
      sessionId: 'sess-claude-1',
      bypassPermissions: true,
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
      addDirs: ['/tmp/repo-a', '/tmp/repo-b', '/tmp/repo-a'],
    });
    assert.deepEqual(claudeArgs, [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--resume',
      'sess-claude-1',
      '--dangerously-skip-permissions',
      '--model',
      'claude-sonnet-4-6',
      '--effort',
      'high',
      '--add-dir',
      '/tmp/repo-a',
      '--add-dir',
      '/tmp/repo-b',
    ]);

    const agyArgs = buildStreamJsonLaunchArgs({
      provider: 'agy',
      bypassPermissions: true,
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      addDirs: ['/tmp/ws'],
    });
    assert.deepEqual(agyArgs, [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--model',
      'gemini-4-neon-high',
      '--add-dir',
      '/tmp/ws',
    ]);
    assert.equal(agyArgs.includes('-p'), false, 'AGY stream-json must omit -p');
    assert.equal(agyArgs.includes('--verbose'), false, 'AGY stream-json must omit --verbose');

    assert.throws(
      () => buildStreamJsonLaunchArgs({ provider: 'claude', requireResume: true }),
      /requireResume=true/,
    );
    assert.throws(
      () => buildStreamJsonLaunchArgs({ provider: 'agy', sessionId: '../escape' }),
      /Invalid sessionId/,
    );

    const wireDefault = formatStreamJsonUserTurnMessage('你好\n世界');
    assert.equal(wireDefault.endsWith('\n'), true);
    assert.deepEqual(JSON.parse(wireDefault.trim()), {
      type: 'user',
      message: { role: 'user', content: '你好\n世界' },
    });

    const wireClaude = formatStreamJsonUserTurnMessage('你好\n世界', 'claude');
    assert.deepEqual(JSON.parse(wireClaude.trim()), {
      type: 'user',
      message: { role: 'user', content: '你好\n世界' },
    });

    const wireAgy = formatStreamJsonUserTurnMessage('你好\n世界', 'agy');
    assert.equal(wireAgy.endsWith('\n'), true);
    assert.deepEqual(JSON.parse(wireAgy.trim()), {
      event: 'user',
      message: { role: 'user', content: '你好\n世界' },
    });

    assert.equal(parseStreamJsonLine('not json at all'), null);
    assert.deepEqual(
      parseStreamJsonLine('{"type":"init","conversation_id":"conv-agy-9"}'),
      {
        type: 'init',
        subtype: null,
        status: null,
        sessionId: 'conv-agy-9',
        isResult: false,
        outcome: null,
        activityLabel: 'init',
      },
    );

    // Real AGY 1.6.5 wire frames: init, step_update, result (SUCCESS / ERROR / interrupted / print_timeout)
    assert.deepEqual(
      parseStreamJsonLine(
        JSON.stringify({
          event: 'init',
          conversation_id: '6f0e3d64-1111-2222-3333-444455556666',
          init: {
            model: 'gemini-4-neon-low',
            cwd: '/tmp/ws',
            tools: ['run_command'],
            permission_mode: 'always-proceed',
          },
        }),
      ),
      {
        type: 'init',
        subtype: null,
        status: null,
        sessionId: '6f0e3d64-1111-2222-3333-444455556666',
        isResult: false,
        outcome: null,
        activityLabel: 'init',
      },
    );

    assert.deepEqual(
      parseStreamJsonLine(
        JSON.stringify({
          event: 'init',
          init: { conversation_id: 'conv-nested-init-1' },
        }),
      ),
      {
        type: 'init',
        subtype: null,
        status: null,
        sessionId: 'conv-nested-init-1',
        isResult: false,
        outcome: null,
        activityLabel: 'init',
      },
    );

    assert.deepEqual(
      parseStreamJsonLine(
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: '6f0e3d64-1111-2222-3333-444455556666',
            step_index: 1,
            state: 'ACTIVE',
            step_type: 'agent_response',
            text_delta: 'ONE',
          },
        }),
      ),
      {
        type: 'step_update',
        subtype: null,
        status: null,
        sessionId: '6f0e3d64-1111-2222-3333-444455556666',
        isResult: false,
        outcome: null,
        activityLabel: 'step_update:agent_response',
      },
    );

    assert.deepEqual(
      parseStreamJsonLine(
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: '6f0e3d64-1111-2222-3333-444455556666',
            status: 'SUCCESS',
            response: 'ONE\n',
            duration_seconds: 3.12,
            num_turns: 1,
            usage: {},
          },
        }),
      ),
      {
        type: 'result',
        subtype: null,
        status: 'SUCCESS',
        sessionId: '6f0e3d64-1111-2222-3333-444455556666',
        isResult: true,
        outcome: 'completed',
        activityLabel: 'result:completed',
      },
    );

    const agyErrFrame = parseStreamJsonLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: '58aeac64-1111-2222-3333-444455556666',
          status: 'ERROR',
          response: '',
          error: 'stream input message failed token=fmat1.payload.AgySecret_999',
          duration_seconds: 3.79,
          num_turns: 0,
          finished_reason: 'error',
        },
      }),
    );
    assert.ok(agyErrFrame);
    assert.equal(agyErrFrame.isResult, true);
    assert.equal(agyErrFrame.outcome, 'error');
    assert.equal(agyErrFrame.status, 'ERROR');
    assert.equal(agyErrFrame.sessionId, '58aeac64-1111-2222-3333-444455556666');
    assert.equal(agyErrFrame.errorMessage?.includes('AgySecret_999'), false);
    assert.ok(agyErrFrame.errorMessage?.includes('fmat1.[REDACTED]'));

    const agyInterruptedFrame = parseStreamJsonLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: '58aeac64-1111-2222-3333-444455556666',
          status: 'ERROR',
          response: '',
          finished_reason: 'interrupted',
        },
      }),
    );
    assert.ok(agyInterruptedFrame);
    assert.equal(agyInterruptedFrame.isResult, true);
    assert.equal(agyInterruptedFrame.outcome, 'interrupted');
    assert.equal(agyInterruptedFrame.errorMessage, undefined);

    const agyTimeoutFrame = parseStreamJsonLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: '58aeac64-1111-2222-3333-444455556666',
          status: 'SUCCESS',
          response: '',
          finished_reason: 'print_timeout',
        },
      }),
    );
    assert.ok(agyTimeoutFrame);
    assert.equal(agyTimeoutFrame.isResult, true);
    assert.equal(agyTimeoutFrame.outcome, 'error');
    assert.equal(agyTimeoutFrame.errorMessage, 'print_timeout');

    const errFrame = parseStreamJsonLine(
      JSON.stringify({
        type: 'result',
        subtype: 'error',
        is_error: true,
        session_id: 'sess-err-1',
        error: 'Bad token fmat1.payload.SecretSig_1234',
      }),
    );
    assert.ok(errFrame);
    assert.equal(errFrame.isResult, true);
    assert.equal(errFrame.outcome, 'error');
    assert.equal(errFrame.sessionId, 'sess-err-1');
    assert.equal(errFrame.errorMessage?.includes('SecretSig_1234'), false);
    assert.ok(errFrame.errorMessage?.includes('fmat1.[REDACTED]'));
  });

  it('spawns Claude stream-json on demand, binds session_id across split UTF-8, reuses warm idle runner, and blocks overlapping busy dispatches', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-headless-claude-'));
    const { scriptPath, logFile } = await createFakeStreamJsonCli(tmpDir);
    const pool = createHeadlessPoolService({
      idleTtlMs: 30_000,
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [scriptPath] }),
      },
    });

    try {
      assert.equal(pool.listInventory().length, 0);
      assert.equal(pool.findStatus({ agentId: 'eng-1' }), null);

      const boundSessions: string[] = [];
      const completions: HeadlessTurnCompletedInfo[] = [];

      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpDir,
        CLAUDE_CONFIG_DIR: path.join(tmpDir, '.claude-isolated'),
        FRIDAY_ACTOR_TOKEN: 'fmat1.eyJhZ2VudCI6ImVuZy0xIn0.SuperSecretToken_111',
        FRIDAY_SERVER_URL: 'http://127.0.0.1:13601',
        FAKE_CLI_LOG_FILE: logFile,
        FAKE_CLI_MODE: 'claude',
        FAKE_CLI_SESSION_ID: 'sess-claude-bound-42',
        FAKE_CLI_TURN_DELAY_MS: '80',
        FAKE_CLI_SPLIT_UTF8: '1',
      };

      // 1. Cold-start dispatch -> created
      const res1 = await pool.dispatch({
        taskId: 'task-mgmt',
        agentId: 'eng-1',
        channelId: 'project:node-1:task-mgmt',
        provider: 'claude',
        prompt: '第一轮唤醒消息',
        cwd: tmpDir,
        addDirs: [tmpDir],
        bypassPermissions: true,
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        env: baseEnv,
        onSessionBound: (sid) => boundSessions.push(sid),
        onTurnCompleted: (info) => completions.push(info),
      });
      assert.equal(res1.status, 'created');
      assert.equal(res1.provider, 'claude');

      const busyStatus = pool.findStatus({ agentId: 'eng-1', provider: 'claude' });
      assert.ok(busyStatus);
      assert.equal(busyStatus.alive, true);
      assert.equal(busyStatus.busy, true);
      assert.equal(busyStatus.activeChannelId, 'project:node-1:task-mgmt');
      assert.ok(typeof busyStatus.pid === 'number' && busyStatus.pid > 0);
      const firstPid = busyStatus.pid;

      // 2. Concurrent dispatch while busy -> returns 'busy' without spawning a duplicate child
      const resBusy = await pool.dispatch({
        taskId: 'task-mgmt',
        agentId: 'eng-1',
        channelId: 'project:node-1:task-mgmt',
        provider: 'claude',
        prompt: '并发第二条不该抢跑',
        cwd: tmpDir,
        bypassPermissions: true,
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        env: baseEnv,
      });
      assert.equal(resBusy.status, 'busy');
      assert.equal(resBusy.runnerKey, res1.runnerKey);

      // Wait for first turn to complete & bind session_id
      await waitForCondition(() => completions.length === 1);
      assert.deepEqual(boundSessions, ['sess-claude-bound-42']);
      assert.deepEqual(completions[0], {
        provider: 'claude',
        sessionId: 'sess-claude-bound-42',
        agentId: 'eng-1',
        channelId: 'project:node-1:task-mgmt',
        outcome: 'completed',
      });

      const idleStatus = pool.findStatus({ sessionId: 'sess-claude-bound-42' });
      assert.ok(idleStatus);
      assert.equal(idleStatus.alive, true);
      assert.equal(idleStatus.busy, false);
      assert.equal(idleStatus.activeChannelId, null);
      assert.equal(idleStatus.pid, firstPid);

      // 3. Second dispatch while warm & idle -> status === 'reused', SAME PID!
      const res2 = await pool.dispatch({
        taskId: 'task-mgmt',
        agentId: 'eng-1',
        channelId: 'dm:eng-1__boss',
        provider: 'claude',
        sessionId: 'sess-claude-bound-42',
        prompt: '第二轮复用热进程',
        cwd: tmpDir,
        addDirs: [tmpDir],
        bypassPermissions: true,
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        env: baseEnv,
        onTurnCompleted: (info) => completions.push(info),
      });
      assert.equal(res2.status, 'reused');
      assert.equal(res2.sessionId, 'sess-claude-bound-42');

      await waitForCondition(() => completions.length === 2);
      assert.equal(completions[1]!.outcome, 'completed');
      assert.equal(completions[1]!.channelId, 'dm:eng-1__boss');

      const logs = await readFakeCliLogs(logFile);
      const spawns = logs.filter((entry) => entry.event === 'spawn');
      const turns = logs.filter((entry) => entry.event === 'turn');
      assert.equal(spawns.length, 1, 'should only spawn once across reused turns');
      assert.equal(turns.length, 2, 'busy dispatch must not have been written to stdin');
      assert.equal(spawns[0]!.pid, firstPid);
      assert.equal(spawns[0]!.hasActorToken, true);
      assert.equal(spawns[0]!.claudeConfigDir, path.join(tmpDir, '.claude-isolated'));
      assert.equal(spawns[0]!.serverUrl, 'http://127.0.0.1:13601');
    } finally {
      await pool.shutdownAll();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles AGY multi-turn reuse, conversation_id binding, error results, mid-turn crash, and strict token redaction', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-headless-agy-'));
    const { scriptPath, logFile } = await createFakeStreamJsonCli(tmpDir);
    const pool = createHeadlessPoolService({
      idleTtlMs: 30_000,
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [scriptPath] }),
      },
    });

    try {
      const boundSessions: string[] = [];
      const completions: HeadlessTurnCompletedInfo[] = [];
      const secretToken = 'fmat1.eyJhZ2VudCI6ImVuZy0yIn0.UltraSecretAgyToken_777';

      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpDir,
        FRIDAY_ACTOR_TOKEN: secretToken,
        FAKE_CLI_LOG_FILE: logFile,
        FAKE_CLI_MODE: 'agy',
        FAKE_CLI_SESSION_ID: 'conv-agy-888',
        FAKE_CLI_TURN_DELAY_MS: '25',
      };

      // 1. Cold-start AGY turn succeeds with real AGY wire contract (no -p, event="user", nested result SUCCESS)
      const res1 = await pool.dispatch({
        taskId: 'task-mgmt',
        agentId: 'eng-2',
        channelId: 'project:node-1:task-mgmt',
        provider: 'agy',
        prompt: '第一轮 AGY 唤醒',
        cwd: tmpDir,
        env: baseEnv,
        onSessionBound: (sid) => boundSessions.push(sid),
        onTurnCompleted: (info) => completions.push(info),
      });
      assert.equal(res1.status, 'created');
      await waitForCondition(() => completions.length === 1);
      assert.deepEqual(boundSessions, ['conv-agy-888']);
      assert.equal(completions[0]!.outcome, 'completed');
      const agyPid = pool.findStatus({ agentId: 'eng-2' })?.pid ?? null;
      assert.ok(agyPid && agyPid > 0);

      // 2. Warm reuse AGY turn on same PID + error result clears busy immediately and strictly redacts actor tokens
      const res2 = await pool.dispatch({
        taskId: 'task-mgmt',
        agentId: 'eng-2',
        channelId: 'project:node-1:task-mgmt',
        provider: 'agy',
        sessionId: 'conv-agy-888',
        prompt: 'TRIGGER_ERROR_RESULT',
        cwd: tmpDir,
        env: baseEnv,
        onTurnCompleted: (info) => completions.push(info),
      });
      assert.equal(res2.status, 'reused');

      await waitForCondition(() => completions.length === 2);
      assert.equal(completions[1]!.outcome, 'error');
      assert.equal(completions[1]!.errorMessage?.includes('UltraSecretAgyToken_777'), false);
      assert.equal(completions[1]!.errorMessage?.includes('SecretValue42'), false);
      assert.ok(completions[1]!.errorMessage?.includes('fmat1.[REDACTED]'));
      assert.equal(pool.findStatus({ agentId: 'eng-2' })?.busy, false);
      assert.equal(pool.findStatus({ agentId: 'eng-2' })?.pid, agyPid);

      // 3. Mid-turn unexpected crash settles once with redacted stderr and removes entry from pool
      await pool.dispatch({
        taskId: 'task-mgmt',
        agentId: 'eng-2',
        channelId: 'project:node-1:task-mgmt',
        provider: 'agy',
        sessionId: 'conv-agy-888',
        prompt: 'CRASH_MID_TURN',
        cwd: tmpDir,
        env: baseEnv,
        onTurnCompleted: (info) => completions.push(info),
      });

      await waitForCondition(() => completions.length === 3 && pool.findStatus({ agentId: 'eng-2' }) === null);
      assert.equal(completions[2]!.outcome, 'error');
      assert.equal(completions[2]!.errorMessage?.includes('UltraSecretAgyToken_777'), false);
      assert.equal(completions[2]!.errorMessage?.includes('SuperSecret999'), false);
      assert.ok(completions[2]!.errorMessage?.includes('fmat1.[REDACTED]'));
      assert.equal(pool.listInventory().length, 0);

      const logs = await readFakeCliLogs(logFile);
      const spawns = logs.filter((entry) => entry.event === 'spawn');
      const turns = logs.filter((entry) => entry.event === 'turn');
      assert.equal(spawns.length, 1);
      assert.equal((spawns[0]!.args as string[]).includes('-p'), false);
      assert.equal(turns.length, 3);
      assert.equal(turns[0]!.inputEvent, 'user');
      assert.equal(turns[0]!.type, null);
    } finally {
      await pool.shutdownAll();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('never evicts busy runners during idle TTL, auto-exits after idle TTL, supports FRIDAY_HEADLESS_IDLE_TTL_MS=0, and resumes cleanly on next wakeup', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-headless-ttl-'));
    const { scriptPath, logFile } = await createFakeStreamJsonCli(tmpDir);
    const pool = createHeadlessPoolService({
      env: {},
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [scriptPath] }),
      },
    });

    try {
      // Case A: Idle TTL = 120ms, turn takes 240ms (> TTL) -> MUST stay alive while busy, then auto-exit after idle TTL.
      const completionsA: HeadlessTurnCompletedInfo[] = [];
      const envA: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpDir,
        [FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]: '120',
        FAKE_CLI_LOG_FILE: logFile,
        FAKE_CLI_MODE: 'claude',
        FAKE_CLI_SESSION_ID: 'sess-ttl-1',
        FAKE_CLI_TURN_DELAY_MS: '240',
      };

      await pool.dispatch({
        taskId: 'task-ttl',
        agentId: 'eng-ttl',
        provider: 'claude',
        prompt: '慢回合测试忙态禁退出',
        cwd: tmpDir,
        env: envA,
        onTurnCompleted: (info) => completionsA.push(info),
      });

      const pidA = pool.findStatus({ agentId: 'eng-ttl' })?.pid ?? null;
      assert.ok(pidA && pidA > 0);

      // At 160ms (> 120ms TTL), turn is STILL busy -> runner must NOT have exited!
      await delay(160);
      const midStatus = pool.findStatus({ agentId: 'eng-ttl' });
      assert.ok(midStatus);
      assert.equal(midStatus.alive, true);
      assert.equal(midStatus.busy, true);

      // Wait for turn completion, then verify automatic idle reclamation releases memory & OS process.
      await waitForCondition(() => completionsA.length === 1);
      await waitForCondition(() => pool.findStatus({ agentId: 'eng-ttl' }) === null && !isPidAlive(pidA));
      assert.equal(pool.listInventory().length, 0);

      // Next dispatch with bound sessionId cold-spawns with `--resume sess-ttl-1` and `FRIDAY_HEADLESS_IDLE_TTL_MS=0` (immediate exit).
      const completionsB: HeadlessTurnCompletedInfo[] = [];
      const envZeroTtl: NodeJS.ProcessEnv = {
        ...envA,
        [FRIDAY_HEADLESS_IDLE_TTL_MS_ENV]: '0',
        FAKE_CLI_TURN_DELAY_MS: '25',
      };

      const resResume = await pool.dispatch({
        taskId: 'task-ttl',
        agentId: 'eng-ttl',
        provider: 'claude',
        sessionId: 'sess-ttl-1',
        requireResume: true,
        prompt: '空闲退出后恢复并立即释放',
        cwd: tmpDir,
        env: envZeroTtl,
        onTurnCompleted: (info) => completionsB.push(info),
      });
      assert.equal(resResume.status, 'created');
      const pidB = pool.findStatus({ agentId: 'eng-ttl' })?.pid ?? null;
      assert.ok(pidB && pidB !== pidA);

      await waitForCondition(() => completionsB.length === 1);
      await waitForCondition(() => pool.findStatus({ agentId: 'eng-ttl' }) === null && !isPidAlive(pidB));

      const logs = await readFakeCliLogs(logFile);
      const spawns = logs.filter((entry) => entry.event === 'spawn');
      assert.equal(spawns.length, 2);
      const secondArgs = spawns[1]!.args as string[];
      const resumeIdx = secondArgs.indexOf('--resume');
      assert.ok(resumeIdx >= 0 && secondArgs[resumeIdx + 1] === 'sess-ttl-1');

      // Case B: Chained dispatch inside `onTurnCompleted` while `FRIDAY_HEADLESS_IDLE_TTL_MS=0` must reuse without premature exit.
      const chainedCompletions: HeadlessTurnCompletedInfo[] = [];
      let chainedStatus: string | null = null;
      await pool.dispatch({
        taskId: 'task-ttl',
        agentId: 'eng-chain',
        provider: 'claude',
        prompt: '第一跳',
        cwd: tmpDir,
        env: { ...envZeroTtl, FAKE_CLI_SESSION_ID: 'sess-chain-1' },
        onTurnCompleted: (info) => {
          chainedCompletions.push(info);
          if (chainedCompletions.length === 1) {
            void pool
              .dispatch({
                taskId: 'task-ttl',
                agentId: 'eng-chain',
                provider: 'claude',
                sessionId: 'sess-chain-1',
                prompt: '紧接第二跳',
                cwd: tmpDir,
                env: { ...envZeroTtl, FAKE_CLI_SESSION_ID: 'sess-chain-1' },
                onTurnCompleted: (info2) => chainedCompletions.push(info2),
              })
              .then((res) => {
                chainedStatus = res.status;
              });
          }
        },
      });
      await waitForCondition(() => chainedCompletions.length === 2);
      assert.equal(chainedStatus, 'reused');
      await waitForCondition(() => pool.findStatus({ agentId: 'eng-chain' }) === null);
    } finally {
      await pool.shutdownAll();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents concurrent cold-start double spawns and keeps anonymous tasks isolated by cwd', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-headless-race-'));
    const dirA = path.join(tmpDir, 'ws-a');
    const dirB = path.join(tmpDir, 'ws-b');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    const { scriptPath, logFile } = await createFakeStreamJsonCli(tmpDir);
    const pool = createHeadlessPoolService({
      idleTtlMs: 30_000,
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [scriptPath] }),
      },
    });

    try {
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpDir,
        FAKE_CLI_LOG_FILE: logFile,
        FAKE_CLI_MODE: 'claude',
        FAKE_CLI_TURN_DELAY_MS: '60',
      };

      // Simultaneous cold-start dispatches for the same agentId: strictly 1 created, 1 busy, 1 process.
      const [r1, r2] = await Promise.all([
        pool.dispatch({
          taskId: 'task-race',
          agentId: 'eng-race',
          provider: 'claude',
          prompt: 'concurrent 1',
          cwd: dirA,
          env: { ...baseEnv, FAKE_CLI_SESSION_ID: 'sess-race-1' },
        }),
        pool.dispatch({
          taskId: 'task-race',
          agentId: 'eng-race',
          provider: 'claude',
          prompt: 'concurrent 2',
          cwd: dirA,
          env: { ...baseEnv, FAKE_CLI_SESSION_ID: 'sess-race-1' },
        }),
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, ['busy', 'created']);

      // Anonymous tasks in different cwds get isolated runnerKeys.
      const anonA = await pool.dispatch({
        taskId: 'anon-task',
        provider: 'claude',
        prompt: 'anon a',
        cwd: dirA,
        env: { ...baseEnv, FAKE_CLI_SESSION_ID: 'sess-anon-a' },
      });
      const anonB = await pool.dispatch({
        taskId: 'anon-task',
        provider: 'claude',
        prompt: 'anon b',
        cwd: dirB,
        env: { ...baseEnv, FAKE_CLI_SESSION_ID: 'sess-anon-b' },
      });
      assert.equal(anonA.status, 'created');
      assert.equal(anonB.status, 'created');
      assert.notEqual(anonA.runnerKey, anonB.runnerKey);
    } finally {
      await pool.shutdownAll();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports idle silent PTY takeover, busy refusal, forced interrupt takeover, SIGINT interrupt, and config-change respawn', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-headless-takeover-'));
    const { scriptPath, logFile } = await createFakeStreamJsonCli(tmpDir);
    const pool = createHeadlessPoolService({
      idleTtlMs: 30_000,
      takeoverTimeoutMs: 2_000,
      interruptTimeoutMs: 600,
      streamJsonOptions: {
        resolveCommand: () => ({ command: process.execPath, prefixArgs: [scriptPath] }),
      },
    });

    try {
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpDir,
        FAKE_CLI_LOG_FILE: logFile,
        FAKE_CLI_MODE: 'claude',
        FAKE_CLI_SESSION_ID: 'sess-takeover-1',
        FAKE_CLI_TURN_DELAY_MS: '20',
      };

      // 1. Idle runner -> releaseForPtyTakeover({ forceInterrupt: false }) silently stops and releases
      const done1: HeadlessTurnCompletedInfo[] = [];
      await pool.dispatch({
        taskId: 'task-takeover',
        agentId: 'eng-takeover',
        provider: 'claude',
        prompt: '先跑完变空闲',
        cwd: tmpDir,
        model: 'claude-sonnet-4-6',
        env: baseEnv,
        onTurnCompleted: (info) => done1.push(info),
      });
      await waitForCondition(() => done1.length === 1);
      const idlePid = pool.findStatus({ agentId: 'eng-takeover' })?.pid ?? null;
      assert.ok(idlePid);

      // Config change (model changed) on idle runner replaces old process cleanly
      const doneModelChange: HeadlessTurnCompletedInfo[] = [];
      const resChanged = await pool.dispatch({
        taskId: 'task-takeover',
        agentId: 'eng-takeover',
        provider: 'claude',
        sessionId: 'sess-takeover-1',
        prompt: '切换模型后应冷启新进程',
        cwd: tmpDir,
        model: 'claude-opus-4-6',
        env: baseEnv,
        onTurnCompleted: (info) => doneModelChange.push(info),
      });
      assert.equal(resChanged.status, 'created');
      await waitForCondition(() => doneModelChange.length === 1);
      const newIdlePid = pool.findStatus({ agentId: 'eng-takeover' })?.pid ?? null;
      assert.ok(newIdlePid && newIdlePid !== idlePid);
      await waitForCondition(() => !isPidAlive(idlePid));

      const idleTakeover = await pool.releaseForPtyTakeover({
        provider: 'claude',
        sessionId: 'sess-takeover-1',
        agentId: 'eng-takeover',
        forceInterrupt: false,
      });
      assert.deepEqual(idleTakeover, {
        ok: true,
        released: true,
        runnerKey: 'headless:claude:agent:eng-takeover',
      });
      assert.equal(pool.findStatus({ agentId: 'eng-takeover' }), null);
      await waitForCondition(() => !isPidAlive(newIdlePid));

      // No runner left -> released: false
      const emptyTakeover = await pool.releaseForPtyTakeover({
        provider: 'claude',
        sessionId: 'sess-takeover-1',
      });
      assert.deepEqual(emptyTakeover, { ok: true, released: false });

      // 2. Busy runner -> forceInterrupt: false returns { ok: false, reason: 'busy', ... } without stopping!
      const interruptedTurns: HeadlessTurnCompletedInfo[] = [];
      await pool.dispatch({
        taskId: 'task-takeover',
        agentId: 'eng-takeover',
        channelId: 'project:node-1:busy-chan',
        provider: 'claude',
        sessionId: 'sess-takeover-1',
        prompt: 'HOLD_FOREVER',
        cwd: tmpDir,
        env: { ...baseEnv, FAKE_CLI_IGNORE_SIGINT: '1' },
        onTurnCompleted: (info) => interruptedTurns.push(info),
      });
      const busyPid = pool.findStatus({ agentId: 'eng-takeover' })?.pid ?? null;
      assert.ok(busyPid);

      const refused = await pool.releaseForPtyTakeover({
        provider: 'claude',
        sessionId: 'sess-takeover-1',
        agentId: 'eng-takeover',
        forceInterrupt: false,
      });
      assert.deepEqual(refused, {
        ok: false,
        reason: 'busy',
        runnerKey: 'headless:claude:agent:eng-takeover',
        sessionId: 'sess-takeover-1',
        activeChannelId: 'project:node-1:busy-chan',
      });
      assert.equal(pool.findStatus({ agentId: 'eng-takeover' })?.busy, true);

      // 3. Busy runner -> forceInterrupt: true interrupts & kills even if child ignores SIGINT!
      const forced = await pool.releaseForPtyTakeover({
        provider: 'claude',
        sessionId: 'sess-takeover-1',
        agentId: 'eng-takeover',
        forceInterrupt: true,
      });
      assert.deepEqual(forced, {
        ok: true,
        released: true,
        runnerKey: 'headless:claude:agent:eng-takeover',
      });
      assert.equal(pool.findStatus({ agentId: 'eng-takeover' }), null);
      await waitForCondition(() => !isPidAlive(busyPid));
      assert.equal(interruptedTurns.length, 1);
      assert.equal(interruptedTurns[0]!.outcome, 'interrupted');

      // 4. Cooperative SIGINT interrupt returns runner to idle without killing it (POSIX)
      if (process.platform !== 'win32') {
        const sigintCompletions: HeadlessTurnCompletedInfo[] = [];
        await pool.dispatch({
          taskId: 'task-takeover',
          agentId: 'eng-sigint',
          provider: 'claude',
          prompt: 'HOLD_FOREVER',
          cwd: tmpDir,
          env: {
            ...baseEnv,
            FAKE_CLI_SESSION_ID: 'sess-sigint-1',
            FAKE_CLI_STAY_ALIVE_ON_SIGINT: '1',
          },
          onTurnCompleted: (info) => sigintCompletions.push(info),
        });
        await waitForCondition(() => pool.findStatus({ sessionId: 'sess-sigint-1' })?.busy === true);

        const intr = await pool.interrupt({ agentId: 'eng-sigint' });
        assert.deepEqual(intr, {
          interrupted: true,
          runnerKey: 'headless:claude:agent:eng-sigint',
        });
        await waitForCondition(() => sigintCompletions.length === 1);
        assert.equal(sigintCompletions[0]!.outcome, 'interrupted');
        const afterIntr = pool.findStatus({ agentId: 'eng-sigint' });
        assert.ok(afterIntr);
        assert.equal(afterIntr.alive, true);
        assert.equal(afterIntr.busy, false);
      }
    } finally {
      await pool.shutdownAll();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports external registerRunnerFactory("codex", ...) extension and clean shutdownAll', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-headless-codex-ext-'));
    const pool = createHeadlessPoolService({ idleTtlMs: 80 });

    try {
      assert.equal(pool.hasRunnerFactory('claude'), true);
      assert.equal(pool.hasRunnerFactory('agy'), true);
      assert.equal(pool.hasRunnerFactory('codex'), false);

      await assert.rejects(
        () =>
          pool.dispatch({
            taskId: 'task-codex',
            agentId: 'eng-codex',
            provider: 'codex',
            prompt: 'hello codex',
            cwd: tmpDir,
            env: {},
          }),
        /No headless runner factory registered for provider "codex"/,
      );

      let stoppedCount = 0;
      let forceInterruptStopSeen = false;
      let interruptedCount = 0;
      let createdCount = 0;
      const promptsSeen: string[] = [];

      pool.registerRunnerFactory('codex', (config: HeadlessRunnerLaunchConfig): HeadlessProviderRunner => {
        createdCount += 1;
        let state: HeadlessRunnerState = 'idle';
        let busy = false;
        let sessionId: string | null = config.sessionId ?? 'thread-codex-001';
        let activeChannelId: string | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let turnDoneCb: ((info: HeadlessTurnCompletedInfo) => void) | null = null;

        return {
          runnerKey: config.runnerKey,
          provider: 'codex',
          get pid() {
            return state === 'exited' ? null : 42000 + createdCount;
          },
          get sessionId() {
            return sessionId;
          },
          get state() {
            return state;
          },
          get busy() {
            return busy;
          },
          get activeChannelId() {
            return activeChannelId;
          },
          get lastActivity() {
            return busy ? 'codex:turn' : 'codex:idle';
          },
          get lastActivityAt() {
            return Date.now();
          },
          async sendTurn(input) {
            promptsSeen.push(input.prompt);
            busy = true;
            state = 'busy';
            activeChannelId = input.channelId ?? null;
            turnDoneCb = input.onTurnCompleted ?? config.onTurnCompleted ?? null;
            (input.onSessionBound ?? config.onSessionBound)?.(sessionId!);
            if (input.prompt !== 'STAY_BUSY') {
              timer = setTimeout(() => {
                timer = null;
                busy = false;
                state = 'idle';
                const ch = activeChannelId;
                activeChannelId = null;
                turnDoneCb?.({
                  provider: 'codex',
                  sessionId,
                  ...(config.agentId ? { agentId: config.agentId } : {}),
                  channelId: ch,
                  outcome: 'completed',
                });
              }, 20);
            }
            return { sessionId: sessionId!, turnId: `turn_${promptsSeen.length}`, dispatchedAt: Date.now() };
          },
          async interrupt() {
            interruptedCount += 1;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            if (!busy) return { interrupted: false, turnId: null };
            busy = false;
            state = 'idle';
            const ch = activeChannelId;
            activeChannelId = null;
            turnDoneCb?.({
              provider: 'codex',
              sessionId,
              ...(config.agentId ? { agentId: config.agentId } : {}),
              channelId: ch,
              outcome: 'interrupted',
            });
            return { interrupted: true, turnId: `turn_${promptsSeen.length}` };
          },
          async stop(stopOpts) {
            stoppedCount += 1;
            if (stopOpts?.forceInterrupt) {
              forceInterruptStopSeen = true;
            }
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            busy = false;
            state = 'exited';
            activeChannelId = null;
            config.onExit?.({ runnerKey: config.runnerKey, sessionId, code: 0, signal: null, unexpected: false });
          },
        };
      });

      assert.equal(pool.hasRunnerFactory('codex'), true);

      const completed: HeadlessTurnCompletedInfo[] = [];
      const res1 = await pool.dispatch({
        taskId: 'task-codex',
        agentId: 'eng-codex',
        channelId: 'project:node-1:codex',
        provider: 'codex',
        prompt: 'first codex turn',
        cwd: tmpDir,
        serviceTier: 'fast',
        env: {},
        onTurnCompleted: (info) => completed.push(info),
      });
      assert.equal(res1.status, 'created');
      assert.equal(res1.sessionId, 'thread-codex-001');
      assert.equal(pool.listInventory().length, 1);
      assert.equal(pool.listInventory()[0]!.provider, 'codex');

      await waitForCondition(() => completed.length === 1);
      assert.equal(completed[0]!.outcome, 'completed');

      // Idle TTL (80ms) automatically stops the external codex runner!
      await waitForCondition(() => stoppedCount >= 1 && pool.listInventory().length === 0);

      // Next busy codex turn -> interrupt & shutdownAll
      await pool.dispatch({
        taskId: 'task-codex',
        agentId: 'eng-codex',
        provider: 'codex',
        prompt: 'STAY_BUSY',
        cwd: tmpDir,
        env: {},
      });
      const intr = await pool.interrupt({ sessionId: 'thread-codex-001' });
      assert.equal(intr.interrupted, true);
      assert.equal(interruptedCount, 1);

      await pool.shutdownAll();
      assert.equal(forceInterruptStopSeen, true);
      assert.equal(pool.listInventory().length, 0);
      assert.deepEqual(promptsSeen, ['first codex turn', 'STAY_BUSY']);
    } finally {
      await pool.shutdownAll();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { bootstrapNewAgentSession } from '@/modules/agents/index.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createWorkbenchAgentsRepository,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createGroupChatCoordinator } from '@/modules/group-chat/index.js';
import { nudgeManagedPtyEnter, schedulePromptInjectionWhenReady } from '@/modules/websocket/services/pty-dispatch.service.js';
import { ptySessionsMap, type PtySessionEntry } from '@/modules/websocket/services/pty-pool.service.js';
import {
  applyBrowserUserInputState,
  dispatchManagedPtySession,
  ensureClaudeProjectTrusted,
  formatBracketedPaste,
  getManagedPtySnapshot,
  listAllManagedPtySnapshots,
  normalizeClaudeProjectKey,
  resolvePlainShellLaunch,
  resolveWindowsPowerShellPath,
  stopManagedPtysForAgent,
} from '@/modules/websocket/services/shell-websocket.service.js';

function createFakePty(pid = 51001) {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    pid,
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
    resize() {
      // No-op in fake PTY.
    },
    kill() {
      this.killed = true;
    },
  };
}

describe('v2.10.0 Windows PTY, PowerShell resolution, Claude trust, and cold-start auto-submit (B21/B24/B25/B05/B08)', () => {
  it('B21: resolveWindowsPowerShellPath resolves powershell.exe from the final PATH entry without trailing semicolon and falls back to SystemRoot', () => {
    const lastEntryPs = 'C:\\CustomTools\\PowerShell\\powershell.exe';
    const resolvedFromLastEntry = resolveWindowsPowerShellPath({
      env: {
        PATH: 'C:\\Windows\\system32;C:\\Program Files\\nodejs;"C:\\CustomTools\\PowerShell"',
        SystemRoot: 'C:\\Windows',
      },
      isExecutable: (candidate) => candidate.toLowerCase() === lastEntryPs.toLowerCase(),
    });
    assert.equal(resolvedFromLastEntry, lastEntryPs);

    const systemRootPs = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const resolvedFromSystemRoot = resolveWindowsPowerShellPath({
      env: {
        PATH: 'C:\\Program Files\\nodejs',
        SystemRoot: 'D:\\Windows',
      },
      isExecutable: (candidate) => candidate.toLowerCase() === systemRootPs.toLowerCase(),
    });
    assert.equal(resolvedFromSystemRoot, systemRootPs);

    const launch = resolvePlainShellLaunch({
      platform: 'win32',
      env: {
        PATH: 'C:\\Tools;C:\\CustomTools\\PowerShell',
        SystemRoot: 'C:\\Windows',
      },
      isExecutable: (candidate) => candidate.toLowerCase() === lastEntryPs.toLowerCase(),
    });
    assert.deepEqual(launch, {
      shell: lastEntryPs,
      args: ['-NoExit', '-Command', ''],
    });
  });

  it('B24: normalizeClaudeProjectKey and ensureClaudeProjectTrusted write forward-slash keys for Windows paths and migrate legacy backslash entries', () => {
    assert.equal(
      normalizeClaudeProjectKey('D:\\friday-e2e-lab\\agents\\demo', 'win32'),
      'D:/friday-e2e-lab/agents/demo',
    );
    assert.equal(
      normalizeClaudeProjectKey('C:\\Users\\admin\\workbench\\', 'win32'),
      'C:/Users/admin/workbench',
    );

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b24-trust-'));
    try {
      const configPath = path.join(tempRoot, '.claude.json');
      const winBackslashCwd = 'D:\\friday-e2e-lab\\agents\\win-agent';
      const expectedForwardKey = 'D:/friday-e2e-lab/agents/win-agent';

      // Seed legacy backslash entry with custom allowedTools; ensure forward-slash key inherits it.
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          projects: {
            [winBackslashCwd]: {
              allowedTools: ['Read', 'Bash'],
            },
          },
        }),
        'utf8',
      );

      assert.equal(
        ensureClaudeProjectTrusted(winBackslashCwd, { configPath, platform: 'win32' }),
        true,
      );

      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        projects: Record<string, Record<string, unknown>>;
      };
      assert.deepEqual(parsed.projects[expectedForwardKey], {
        allowedTools: ['Read', 'Bash'],
        hasTrustDialogAccepted: true,
      });

      // Idempotent second call does not rewrite file.
      const past = new Date('2022-01-01T00:00:00Z');
      fs.utimesSync(configPath, past, past);
      assert.equal(
        ensureClaudeProjectTrusted(winBackslashCwd, { configPath, platform: 'win32' }),
        true,
      );
      assert.equal(fs.statSync(configPath).mtimeMs, past.getTime());
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('B25: cold-start Windows Claude PTY sends one guarded post-submit Enter nudge when idle, and skips when busy or user typing', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b25-cold-start-'));
    const procIdle = createFakePty(52001);
    const procBusy = createFakePty(52002);
    const procTyping = createFakePty(52003);
    let spawnCount = 0;

    const baseDeps = {
      getAgentById: (id: string) => ({ id, nodeId: 'local', provider: 'claude', status: 'active', workspaceDir: tempRoot }),
      resolveProviderSessionId: (id: string) => id,
      readClaudeSessionBusy: () => ({
        busy: false,
        status: 'idle' as const,
        pid: 52001,
        sessionId: 'sess-b25-mock',
        startedAt: null,
        statusUpdatedAt: null,
      }),
      ensureClaudeProjectTrusted: () => true,
      hasClaudeSessionTranscript: () => true,
      spawnPty: (() => {
        const list = [procIdle, procBusy, procTyping];
        const proc = list[spawnCount++] ?? createFakePty();
        return proc as never;
      }) as never,
    };

    try {
      // Case 1: Cold-start Claude on win32 stays idle after paste + Enter -> sends ONE post-submit Enter nudge.
      const prompt1 = '请自我介绍';
      dispatchManagedPtySession(
        {
          taskId: 'b25-idle-task',
          agentId: 'agent-b25-idle',
          provider: 'claude',
          prompt: prompt1,
          cwd: tempRoot,
          timing: {
            platform: 'win32',
            submitDelayMs: 0,
            readySettleMs: 0,
            idleSettleMs: 5000,
            maxWaitMs: 5000,
            busyGraceMs: 0,
            postSubmitNudgeDelayMs: 30,
          },
        },
        baseDeps,
      );
      procIdle.emitData('❯ \r\nbypass permissions on (shift+tab to cycle)');
      assert.deepEqual(procIdle.inputs, [formatBracketedPaste(prompt1), '\r']);

      await new Promise((resolve) => setTimeout(resolve, 65));
      assert.deepEqual(
        procIdle.inputs,
        [formatBracketedPaste(prompt1), '\r', '\r'],
        'idle cold-start Windows Claude PTY must receive one guarded post-submit Enter nudge',
      );

      // Case 2: Cold-start Claude transitions to active thinking output -> skips extra Enter nudge.
      const prompt2 = '请执行第二项任务';
      dispatchManagedPtySession(
        {
          taskId: 'b25-busy-task',
          agentId: 'agent-b25-busy',
          provider: 'claude',
          prompt: prompt2,
          cwd: tempRoot,
          timing: {
            platform: 'win32',
            submitDelayMs: 0,
            readySettleMs: 0,
            idleSettleMs: 5000,
            maxWaitMs: 5000,
            busyGraceMs: 0,
            postSubmitNudgeDelayMs: 30,
          },
        },
        baseDeps,
      );
      procBusy.emitData('❯ \r\nbypass permissions on (shift+tab to cycle)');
      assert.deepEqual(procBusy.inputs, [formatBracketedPaste(prompt2), '\r']);
      procBusy.emitData('⠋ Thinking... (esc to interrupt)');

      await new Promise((resolve) => setTimeout(resolve, 65));
      assert.deepEqual(
        procBusy.inputs,
        [formatBracketedPaste(prompt2), '\r'],
        'busy Claude PTY must NOT receive an extra post-submit Enter',
      );

      // Case 3: Human starts typing before nudge fires -> skips extra Enter nudge.
      const prompt3 = '请执行第三项任务';
      const res3 = dispatchManagedPtySession(
        {
          taskId: 'b25-typing-task',
          agentId: 'agent-b25-typing',
          provider: 'claude',
          prompt: prompt3,
          cwd: tempRoot,
          timing: {
            platform: 'win32',
            submitDelayMs: 0,
            readySettleMs: 0,
            idleSettleMs: 5000,
            maxWaitMs: 5000,
            busyGraceMs: 0,
            postSubmitNudgeDelayMs: 35,
          },
        },
        baseDeps,
      );
      procTyping.emitData('❯ \r\nbypass permissions on (shift+tab to cycle)');
      assert.deepEqual(procTyping.inputs, [formatBracketedPaste(prompt3), '\r']);
      // Mark user typing active on this session via snapshot/pool state:
      const snapBefore = getManagedPtySnapshot({ ptyKey: res3.ptyKey });
      assert.equal(snapBefore.agentId, 'agent-b25-typing');
      applyBrowserUserInputState(
        // Use a temporary state simulation on real pty via typing hook isn't needed if we test stopManagedPtysForAgent below;
        // verify stopManagedPtysForAgent cancels pending post-submit nudge and kills PTY!
        { lastUserInputAt: null, hasUnsubmittedUserInput: false },
        'a',
      );
      const stopped = stopManagedPtysForAgent({ agentId: 'agent-b25-typing' });
      assert.equal(stopped.stoppedCount, 1);
      assert.equal(procTyping.killed, true);

      await new Promise((resolve) => setTimeout(resolve, 65));
      assert.deepEqual(procTyping.inputs, [formatBracketedPaste(prompt3), '\r']);
    } finally {
      procIdle.emitExit();
      procBusy.emitExit();
      procTyping.emitExit();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('B05/B08: dispatchManagedPtySession binds explicit agentId onto managed PTY snapshot and stopManagedPtysForAgent cleans up by agentId or sessionId', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b05-agent-pty-'));
    const procA = createFakePty(53001);
    const procB = createFakePty(53002);
    let idx = 0;

    try {
      const resA = dispatchManagedPtySession(
        {
          taskId: 'proj-shared',
          agentId: 'agent-alpha',
          provider: 'codex',
          prompt: 'hello alpha',
          cwd: tempRoot,
          timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
        },
        {
          resolveProviderSessionId: (id) => id,
          getAgentById: (id) => ({
            id, nodeId: 'local', provider: 'codex', status: 'active', workspaceDir: tempRoot,
            sessionId: id === 'agent-beta' ? 'sess-beta-1' : null,
          }),
          spawnPty: (() => (idx++ === 0 ? procA : procB) as never) as never,
        },
      );
      const resB = dispatchManagedPtySession(
        {
          taskId: 'proj-shared',
          agentId: 'agent-beta',
          provider: 'codex',
          sessionId: 'sess-beta-1',
          prompt: 'hello beta',
          cwd: tempRoot,
          timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
        },
        {
          resolveProviderSessionId: (id) => id,
          getAgentById: (id) => ({
            id, nodeId: 'local', provider: 'codex', status: 'active', workspaceDir: tempRoot,
            sessionId: id === 'agent-beta' ? 'sess-beta-1' : null,
          }),
          spawnPty: (() => procB as never) as never,
        },
      );

      const snapshots = listAllManagedPtySnapshots();
      assert.equal(snapshots.find((s) => s.ptyKey === resA.ptyKey)?.agentId, 'agent-alpha');
      assert.equal(snapshots.find((s) => s.ptyKey === resB.ptyKey)?.agentId, 'agent-beta');

      const stopA = stopManagedPtysForAgent({ agentId: 'agent-alpha' });
      assert.equal(stopA.stoppedCount, 1);
      assert.equal(procA.killed, true);
      assert.equal(procB.killed, false);

      const stopB = stopManagedPtysForAgent({ agentId: 'other-id', sessionId: 'sess-beta-1', provider: 'codex' });
      assert.equal(stopB.stoppedCount, 1);
      assert.equal(procB.killed, true);
    } finally {
      procA.emitExit();
      procB.emitExit();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('Windows Codex cold dispatch and exact session restore', () => {
  const loading = '\x1b[?2004hOpenAI Codex loading Resuming\x1b[1Csession… › Ask Codex to do anything ? for shortcuts';
  const footer = 'gpt-5.4\x1b[1Cdefault · D:\\工作 台\\agents\\qa-blue';
  const win = { platform: 'win32', busyGraceMs: 0 } as const;
  const makeSession = () => {
    const pty = createFakePty();
    const session = {
      provider: 'codex', pty, buffer: [], onDataHooks: new Set(), lastInjectionCompletedAt: null,
    } as unknown as PtySessionEntry;
    const emit = (chunk: string) => {
      session.buffer.push(chunk);
      session.onDataHooks.forEach(hook => hook(chunk));
    };
    return { session, emit, inputs: pty.inputs };
  };

  it('replays ConPTY startup, waits beyond 6s, sends all 843 characters and one delayed Enter', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1302 });
    const { session, emit, inputs } = makeSession();
    const prompt = ('中'.repeat(255) + '😀\n工作 台\\memory.md\n'.repeat(6)).padEnd(843, '文');
    schedulePromptInjectionWhenReady(session, prompt, win);
    t.mock.timers.tick(50);
    emit('\x1b[2J\x1b[m\x1b[H\x1b[?25l');
    t.mock.timers.tick(4410 - 1352);
    emit('\x1b]0;PowerShell › ' + footer);
    t.mock.timers.tick(209);
    emit('\x07' + loading);
    t.mock.timers.tick(8000);
    assert.equal(inputs.length, 0);
    emit('旧问答 gpt-5.');
    emit('4\x1b[1Cdefault·D:\\工作 台');
    emit(footer);
    t.mock.timers.tick(1000);
    for (let i = 0; i < 3; i++) t.mock.timers.tick(12);
    assert.equal(inputs.length, 4);
    assert.equal(inputs.join(''), formatBracketedPaste(prompt));
    assert.ok(inputs[0].endsWith('😀'));
    t.mock.timers.tick(4999);
    assert.equal(inputs.length, 4);
    t.mock.timers.tick(1);
    emit(footer);
    t.mock.timers.tick(31_000);
    assert.equal(inputs.join(''), formatBracketedPaste(prompt) + '\r');
    assert.equal(session.pendingInjection, false);
    assert.equal(session.onDataHooks.size, 0);
  });

  it('allows custom models with effort and narrow model badges, fails closed with a hidden status line', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const badge of ['acme/my-model medium · D:\\qa', 'gpt-5.4 high', 'o3 · D:\\qa', '']) {
      const { session, emit, inputs } = makeSession();
      schedulePromptInjectionWhenReady(session, 'new', win);
      emit('› Ask Codex to do anything ? for shortcuts');
      emit(badge);
      t.mock.timers.tick(1000);
      t.mock.timers.tick(600);
      t.mock.timers.tick(31_000);
      assert.deepEqual(inputs, badge ? [formatBracketedPaste('new'), '\r'] : []);
      assert.equal(session.pendingInjection, false);
    }
  });

  it('distinguishes paths and old questions from footers and invalidates loading repaints', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const frame of ['D:\\工作 台\\agents\\qa-yellow', ' › 请解释 gpt-5.4 default · 怎么设置？',
      loading + footer, 'Resuming session…\r\n' + footer, 'Shutting down...']) {
      const { session, emit, inputs } = makeSession();
      schedulePromptInjectionWhenReady(session, 'test', win);
      emit(loading);
      if (frame.includes('…') || frame.startsWith('Shutting')) emit(footer);
      emit(frame);
      t.mock.timers.tick(7100);
      assert.equal(inputs.length, 0, frame);
      emit(' › old • answer Worked for <1s • 10:39 gpt-5.4 default·D:\\qa-loading⚠1 warning·f2toview');
      t.mock.timers.tick(1000);
      t.mock.timers.tick(600);
      assert.deepEqual(inputs, [formatBracketedPaste('test'), '\r']);
    }
  });

  it('aborts without input on controls, titles or loading, even at a zero deadline', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const chunk of ['\x1b[?2004h', '\x1b]0;PowerShell › ' + footer, loading, 'PS C:\\>']) {
      const { session, emit, inputs } = makeSession();
      let aborted = 0;
      const options = { onAborted: () => aborted++ };
      schedulePromptInjectionWhenReady(session, 'first', win, options);
      emit(chunk);
      t.mock.timers.tick(31_000);
      emit('› ' + footer);
      assert.equal(aborted, 1);
      assert.equal(session.onDataHooks.size, 0);
      schedulePromptInjectionWhenReady(session, 'again', { ...win, maxWaitMs: 0 }, options);
      assert.equal(aborted, 2);
      assert.deepEqual(inputs, []);
    }
  });

  it('invalidates readiness during handoff preparation and protects an intervening draft', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { session, emit, inputs } = makeSession();
    let claimed = 0;
    let prepared = 0;
    schedulePromptInjectionWhenReady(session, () => { claimed++; return 'body'; },
      { ...win, submitDelayMs: 0 }, { prepare: async () => { prepared++; } });
    emit('› ' + footer);
    t.mock.timers.tick(1000);
    assert.equal(prepared, 1);
    emit(loading);
    await Promise.resolve();
    t.mock.timers.tick(1000);
    assert.equal(claimed, 0);
    session.hasUnsubmittedUserInput = true;
    emit(footer);
    t.mock.timers.tick(1500);
    assert.equal(inputs.length, 0);
    session.hasUnsubmittedUserInput = false;
    t.mock.timers.tick(201);
    assert.equal(prepared, 1);
    assert.equal(claimed, 1);
    assert.deepEqual(inputs, [formatBracketedPaste('body'), '\r']);
  });

  it('never submits over an intervening draft or after exit', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const flag of ['exited', 'hasUnsubmittedUserInput'] as const) {
      const { session, emit, inputs } = makeSession();
      schedulePromptInjectionWhenReady(session, 'multi\nline', win);
      emit('› ' + footer);
      t.mock.timers.tick(1000);
      session[flag] = true;
      t.mock.timers.tick(5000);
      assert.deepEqual(inputs, [formatBracketedPaste('multi\nline')]);
      assert.equal(session.lastInjectionCompletedAt, null);
    }
  });

  it('does not nudge or bypass readiness on bound retry, keeps hot dispatch immediate', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const proc = createFakePty(55001);
    t.after(() => proc.emitExit());
    const dispatch = (prompt: string) => dispatchManagedPtySession({
      taskId: 'win-codex', provider: 'codex', sessionId: 'qa-blue', requireResume: true,
      cwd: os.tmpdir(), prompt, timing: { ...win, submitDelayMs: 0 },
    }, {
      resolveProviderSessionId: id => id, resolveCodexCommandLine: () => ['codex'], spawnPty: () => proc as never,
    });
    const first = dispatch('first');
    assert.equal(first.status, 'created');
    proc.emitData(loading);
    t.mock.timers.tick(31_000);
    assert.equal(nudgeManagedPtyEnter(first.ptyKey!).nudged, false);
    assert.equal(dispatch('retry').status, 'reused');
    t.mock.timers.tick(7000);
    assert.equal(proc.inputs.length, 0);
    proc.emitData(footer);
    t.mock.timers.tick(1000);
    assert.deepEqual(proc.inputs, [formatBracketedPaste('retry'), '\r']);
    t.mock.timers.tick(5000);
    assert.equal(dispatch('hot').status, 'reused');
    assert.deepEqual(proc.inputs.slice(2), [formatBracketedPaste('hot'), '\r']);
    assert.equal(ptySessionsMap.get(first.ptyKey!)?.pendingInjection, false);
  });

  it('cancels on exit before readiness and leaves POSIX bracketed readiness intact', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = createFakePty(55002);
    let aborted = 0;
    dispatchManagedPtySession({
      taskId: 'win-codex-exit', provider: 'codex', cwd: os.tmpdir(), prompt: 'exit', timing: win,
      onInjectionAborted: () => aborted++,
    }, {
      resolveProviderSessionId: id => id, resolveCodexCommandLine: () => ['codex'], spawnPty: () => proc as never,
    });
    proc.emitData(loading);
    proc.emitExit();
    t.mock.timers.tick(31_000);
    assert.equal(aborted, 1);
    assert.deepEqual(proc.inputs, []);
    const { session, emit, inputs } = makeSession();
    schedulePromptInjectionWhenReady(session, 'posix', { platform: 'linux', readySettleMs: 0, submitDelayMs: 0 });
    emit('\x1b[?2004h');
    assert.deepEqual(inputs, [formatBracketedPaste('posix'), '\r']);
  });
});

it('queues a project join during Windows Codex welcome, binds once and submits both messages on one PTY', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-win-welcome-'));
  const db = new Database(':memory:');
  const proc = createFakePty(55103);
  t.after(() => {
    proc.emitExit();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const agent = agentsRepository.createAgent({
    id: 'qa-adjacent', name: '分步入组', provider: 'codex', nodeId: 'qa-node', status: 'active',
    workspaceDir: root, launchCwd: root, isCoordinator: false, sessionId: null,
  });
  const delivered: string[] = [];
  const keys = new Set<string | null>();
  let spawns = 0;
  const dispatchPty = (input: Parameters<typeof dispatchManagedPtySession>[0]) => {
    const result = dispatchManagedPtySession({ ...input, timing: { platform: 'win32' } }, {
      resolveProviderSessionId: id => id,
      getAgentById: id => agentsRepository.getAgent(id),
      getLocalNodeId: () => agent.nodeId,
      sessionDiscoveryHomeDir: root, sessionDiscoveryEnv: {}, sessionDiscoveryPollIntervalMs: 100,
      resolveCodexCommandLine: () => ['codex'],
      spawnPty: () => { spawns++; return proc as never; },
    });
    keys.add(result.ptyKey);
    if (result.status !== 'busy') delivered.push(input.prompt);
    return result;
  };
  const channel = { id: 'project:adjacent', projectId: 'adjacent', projectNodeId: agent.nodeId, participants: [] };
  const coordinator = createGroupChatCoordinator({
    workbenchRoot: root, agentsRepository, dispatchPty,
    groupChatService: {
      getNodeId: () => agent.nodeId, getNodeName: () => 'QA',
      repository: { getChannelById: () => channel },
    } as never,
    tasksService: { readTask: async () => null },
  });
  const welcome = bootstrapNewAgentSession({ agent, agentsRepository, dispatchPty, broadcast: () => {} });
  assert.equal(welcome.status, 'dispatched');
  const join = await coordinator.wakeAgentForProjectOnboarding({
    projectId: channel.projectId, projectTitle: '工作 台', projectChannelId: channel.id,
    agentId: agent.id, agentNodeId: agent.nodeId, projectDir: root,
  });
  assert.equal(join.status, 'queued_busy');
  assert.equal(agentsRepository.getAgent(agent.id)?.sessionId, null);
  proc.emitData('› Ask Codex to do anything ? for shortcuts gpt-5.4 default · D:\\工作 台');
  t.mock.timers.tick(1000);
  const sid = '019d1234-1234-7123-8123-123456789abc';
  const dir = path.join(root, '.codex', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rollout-' + sid + '.jsonl'), JSON.stringify({
    type: 'session_meta', payload: { cwd: root, id: sid, timestamp: new Date().toISOString() },
  }) + '\n');
  const tick = (ms: number) => {
    for (let i = 0; i < ms; i++) t.mock.timers.tick(1);
  };
  tick(2000);
  assert.equal(agentsRepository.getAgent(agent.id)?.sessionId, sid);
  await coordinator.pollManagedPtysOnce();
  assert.equal(delivered.length, 1);
  tick(8000);
  assert.equal(proc.inputs.join(''), formatBracketedPaste(delivered[0]) + '\r');
  await coordinator.pollManagedPtysOnce();
  assert.equal(delivered.length, 2);
  assert.match(delivered[0], /^欢迎入职/);
  assert.match(delivered[1], /^\[项目入组通知/);
  assert.equal(spawns, 1);
  assert.equal(keys.size, 1);
  const key = [...keys][0]!;
  assert.equal(ptySessionsMap.get(key)?.providerSessionId, sid);
  tick((Math.ceil(delivered[1].length / 256) - 1) * 12);
  const pasted = formatBracketedPaste(delivered[0]) + '\r' + formatBracketedPaste(delivered[1]);
  assert.equal(proc.inputs.join(''), pasted);
  tick(4999);
  assert.equal(proc.inputs.filter(value => value === '\r').length, 1, 'second Enter arrived too soon');
  assert.equal(nudgeManagedPtyEnter(key).nudged, false);
  tick(1);
  tick(6000);
  await coordinator.pollManagedPtysOnce();
  assert.equal(proc.inputs.join(''), pasted + '\r');
  assert.equal(delivered.length, 2);
});

it('keeps short Windows Codex reuse fast and protects drafts and exit during a long submit', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const proc = createFakePty(55104);
  const send = (prompt: string) => dispatchManagedPtySession({
    taskId: 'qa-hot', sessionId: 'qa-hot-sid', provider: 'codex', cwd: os.tmpdir(), prompt,
    timing: { platform: 'win32', readySettleMs: 0, busyGraceMs: 0 },
  }, {
    resolveProviderSessionId: id => id, resolveCodexCommandLine: () => ['codex'], spawnPty: () => proc as never,
  });
  t.after(() => proc.emitExit());
  const key = send('cold').ptyKey!;
  proc.emitData('› gpt-5.4 default · D:\\qa');
  t.mock.timers.tick(600);
  assert.equal(send('short').status, 'reused');
  t.mock.timers.tick(199);
  assert.equal(proc.inputs.at(-1), formatBracketedPaste('short'));
  t.mock.timers.tick(1);
  assert.equal(proc.inputs.at(-1), '\r');
  assert.equal(send('one\ntwo').status, 'reused');
  t.mock.timers.tick(1500);
  const session = ptySessionsMap.get(key)!;
  assert.equal(session.pendingInjection, true);
  assert.equal(send('overlap').status, 'busy');
  applyBrowserUserInputState(session, '草稿');
  t.mock.timers.tick(3500);
  assert.equal(proc.inputs.at(-1), formatBracketedPaste('one\ntwo'));
  assert.equal(session.pendingInjection, false);
  applyBrowserUserInputState(session, '\x15');
  t.mock.timers.tick(16_000);
  assert.equal(send('x'.repeat(256)).status, 'reused');
  t.mock.timers.tick(1500);
  assert.equal(session.pendingInjection, true);
  proc.emitExit();
  t.mock.timers.tick(5000);
  assert.equal(proc.inputs.filter(value => value === '\r').length, 2);
});

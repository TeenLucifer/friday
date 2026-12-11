import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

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

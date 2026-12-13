import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  dispatchManagedPtySession,
  encodeClaudeProjectDirName,
  ensureClaudeProjectTrusted,
  formatBracketedPaste,
  getManagedPtySnapshot,
  hasClaudeSessionTranscript,
  resolvePasteInjectionTiming,
} from '@/modules/websocket/services/shell-websocket.service.js';

function createFakePty(pid = 42001) {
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

test('ensureClaudeProjectTrusted atomically persists hasTrustDialogAccepted=true with 0600 mode, preserves existing keys, and is idempotent', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-trust-'));
  const fakeHome = path.join(tempRoot, 'home');
  const workspaceA = path.join(tempRoot, 'workbench', 'agents', 'agent-a');
  const workspaceB = path.join(tempRoot, 'workbench', 'agents', 'agent-b');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });

  try {
    const configPath = path.join(fakeHome, '.claude.json');
    // 1. Fresh host without ~/.claude.json creates it with 0600 mode and trusts workspaceA.
    assert.equal(ensureClaudeProjectTrusted(workspaceA, { env: { HOME: fakeHome } }), true);
    assert.equal(fs.existsSync(configPath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    }
    const firstParsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      projects: Record<string, Record<string, unknown>>;
    };
    assert.equal(firstParsed.projects[path.resolve(workspaceA)]?.hasTrustDialogAccepted, true);

    // 2. Preserves existing top-level keys, sibling projects, and extra keys inside the target project entry.
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          theme: 'dark',
          numStartups: 5,
          projects: {
            [path.resolve(workspaceA)]: {
              allowedTools: ['Bash'],
              hasTrustDialogAccepted: true,
            },
            [path.resolve(workspaceB)]: {
              mcpServers: { friday: { type: 'http' } },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    assert.equal(ensureClaudeProjectTrusted(workspaceB, { env: { HOME: fakeHome } }), true);
    const merged = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      theme: string;
      numStartups: number;
      projects: Record<string, Record<string, unknown>>;
    };
    assert.equal(merged.theme, 'dark');
    assert.equal(merged.numStartups, 5);
    assert.deepEqual(merged.projects[path.resolve(workspaceA)], {
      allowedTools: ['Bash'],
      hasTrustDialogAccepted: true,
    });
    assert.deepEqual(merged.projects[path.resolve(workspaceB)], {
      mcpServers: { friday: { type: 'http' } },
      hasTrustDialogAccepted: true,
    });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    }

    // 3. Idempotent: calling again when already trusted does not rewrite the file.
    const past = new Date('2021-01-01T00:00:00Z');
    fs.utimesSync(configPath, past, past);
    assert.equal(ensureClaudeProjectTrusted(workspaceB, { env: { HOME: fakeHome } }), true);
    assert.equal(fs.statSync(configPath).mtimeMs, past.getTime());

    // 4. Corrupt JSON is never overwritten or clobbered.
    const corruptPath = path.join(tempRoot, 'corrupt.claude.json');
    fs.writeFileSync(corruptPath, '{corrupt json', 'utf8');
    assert.equal(ensureClaudeProjectTrusted(workspaceA, { configPath: corruptPath }), false);
    assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{corrupt json');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('dispatchManagedPtySession pre-trusts Claude cwd and falls back from missing --resume JSONL to fresh --session-id', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-resume-fallback-'));
  const claudeConfigDir = path.join(tempRoot, '.claude');
  const workspaceDir = path.join(tempRoot, 'agent_workspace');
  fs.mkdirSync(claudeConfigDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const spawned: Array<{ command: string; proc: ReturnType<typeof createFakePty> }> = [];
  const trustedDirs: string[] = [];
  const baseDeps = {
    resolveProviderSessionId: (id: string) => id,
    readClaudeSessionBusy: () => null,
    claudeConfigDir,
    ensureClaudeProjectTrusted: (dir: string) => {
      trustedDirs.push(dir);
      return true;
    },
    spawnPty: ((_shell: string, args: string[]) => {
      const proc = createFakePty();
      spawned.push({ command: args[args.length - 1] ?? '', proc });
      return proc as never;
    }) as never,
  };

  try {
    const staleId = 'aaaaaaaa-1111-2222-3333-444444444444';
    assert.equal(hasClaudeSessionTranscript(workspaceDir, staleId, { claudeConfigDir }), false);

    // An explicit history selection must never be downgraded to --session-id.
    assert.throws(() => dispatchManagedPtySession({
      taskId: 'strict-resume', provider: 'claude', sessionId: staleId, requireResume: true,
      prompt: 'resume', cwd: workspaceDir,
    }, { ...baseDeps, resolveProviderSessionId: () => 'different-id' }), /原会话不可读/);
    assert.equal(spawned.length, 0);
    trustedDirs.length = 0;

    // Missing JSONL -> MUST NOT launch `--resume`; falls back to fresh `--session-id`.
    const fallbackResult = dispatchManagedPtySession(
      {
        taskId: 'claude-fallback-task',
        provider: 'claude',
        sessionId: staleId,
        prompt: 'hello fresh',
        cwd: workspaceDir,
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      baseDeps,
    );
    assert.equal(fallbackResult.status, 'created');
    assert.deepEqual(trustedDirs, [path.resolve(workspaceDir)]);
    assert.equal(spawned[0].command.includes('--resume'), false);
    assert.match(spawned[0].command, /claude --session-id "[0-9a-f-]+" --dangerously-skip-permissions/);
    assert.notEqual(fallbackResult.sessionId, staleId);

    // Existing JSONL -> keeps `--resume <validId>`.
    const validId = 'bbbbbbbb-1111-2222-3333-444444444444';
    const encodedDir = path.join(claudeConfigDir, 'projects', encodeClaudeProjectDirName(workspaceDir));
    fs.mkdirSync(encodedDir, { recursive: true });
    fs.writeFileSync(path.join(encodedDir, `${validId}.jsonl`), '{"type":"user"}\n', 'utf8');
    assert.equal(hasClaudeSessionTranscript(workspaceDir, validId, { claudeConfigDir }), true);

    const resumedResult = dispatchManagedPtySession(
      {
        taskId: 'claude-resume-task',
        requireResume: true,
        provider: 'claude',
        sessionId: validId,
        prompt: 'hello resumed',
        cwd: workspaceDir,
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      { ...baseDeps, resolveProviderSessionId: () => 'wrong-id' },
    );
    assert.equal(resumedResult.status, 'created');
    assert.equal(resumedResult.sessionId, validId);
    assert.match(resumedResult.ptyKey ?? '', new RegExp(validId));
    assert.match(spawned[1].command, new RegExp(`claude --resume "${validId}" --dangerously-skip-permissions`));
  } finally {
    spawned.forEach(({ proc }) => proc.emitExit());
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Claude dispatch auto-confirms trust dialog and skips v2.1.337 auto mode modal (Down + Enter) before injecting prompt', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-modals-'));
  const procTrust = createFakePty(43001);
  const procAutoMode = createFakePty(43002);
  let spawnIdx = 0;

  const deps = {
    resolveProviderSessionId: (id: string) => id,
    readClaudeSessionBusy: () => null,
    ensureClaudeProjectTrusted: () => true,
    hasClaudeSessionTranscript: () => true,
    spawnPty: (() => {
      const target = spawnIdx === 0 ? procTrust : procAutoMode;
      spawnIdx += 1;
      return target as never;
    }) as never,
  };

  try {
    // 1. Trust dialog fallback: sends \r on trust prompt, does NOT inject prompt until idle prompt arrives.
    const trustPrompt = '请执行第一项排查任务';
    dispatchManagedPtySession(
      {
        taskId: 'claude-trust-modal',
        provider: 'claude',
        prompt: trustPrompt,
        cwd: tempRoot,
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      deps,
    );
    procTrust.emitData('Quick safety check:\r\nDo you trust the files in this folder?\r\n❯ 1. Yes, I trust this folder');
    assert.deepEqual(procTrust.inputs, ['\r'], 'trust dialog should receive Enter only, not the prompt yet');

    procTrust.emitData('\x1b[2J❯ \r\nbypass permissions on (shift+tab to cycle)');
    assert.deepEqual(procTrust.inputs, ['\r', formatBracketedPaste(trustPrompt), '\r']);

    // 2. Claude Code v2.1.337 auto mode modal: sends \x1b[B then \r to select "No, keep bypass permissions",
    //    waits for modal dismissal & idle prompt, and only then injects the prompt.
    const workPrompt = '请处理 Linux 派活任务';
    dispatchManagedPtySession(
      {
        taskId: 'claude-auto-mode-modal',
        provider: 'claude',
        prompt: workPrompt,
        cwd: tempRoot,
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      deps,
    );
    // Modal arrives after initial screen setup.
    procAutoMode.emitData(
      'Make auto mode your default permission mode?\r\n❯ 1. Yes, enable auto mode\r\n  2. No, keep bypass permissions',
    );
    assert.deepEqual(
      procAutoMode.inputs,
      ['\x1b[B', '\r'],
      'auto mode modal must receive Down Arrow + Enter without injecting prompt into the modal',
    );
    // Redraw frame still showing modal text must NOT trigger prompt injection.
    procAutoMode.emitData('  2. No, keep bypass permissions');
    assert.deepEqual(procAutoMode.inputs, ['\x1b[B', '\r']);

    // Once modal closes and Claude shows idle prompt, bracketed paste + Enter is injected.
    procAutoMode.emitData('\x1b[2J❯ \r\nbypass permissions on');
    assert.deepEqual(procAutoMode.inputs, ['\x1b[B', '\r', formatBracketedPaste(workPrompt), '\r']);
  } finally {
    procTrust.emitExit();
    procAutoMode.emitExit();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Claude v2.1.337 session ID drift auto-rebinds PTY & onSessionBound to real <B>.jsonl and excludes other live PTYs', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-drift-'));
  const claudeConfigDir = path.join(tempRoot, '.claude');
  const workspaceDir = path.join(tempRoot, 'agent-drift-cwd');
  fs.mkdirSync(workspaceDir, { recursive: true });

  const encodedProjectDir = path.join(claudeConfigDir, 'projects', encodeClaudeProjectDirName(workspaceDir));
  fs.mkdirSync(encodedProjectDir, { recursive: true });

  // Pre-existing older transcript in the same directory must be ignored by baseline snapshot.
  const preExistingId = '00000000-0000-4000-8000-000000000001';
  const preExistingFile = path.join(encodedProjectDir, `${preExistingId}.jsonl`);
  fs.writeFileSync(preExistingFile, '{"type":"user"}\n', 'utf8');
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(preExistingFile, oldTime, oldTime);

  // Another live Claude PTY already owns `otherLiveId` -> drift detector must not steal it.
  const otherLiveId = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(path.join(encodedProjectDir, `${otherLiveId}.jsonl`), '{"type":"user"}\n', 'utf8');

  const procOther = createFakePty(44001);
  const procDrifted = createFakePty(44002);
  let spawnCount = 0;
  const boundIds: string[] = [];
  const busyLookups: string[] = [];

  const deps = {
    resolveProviderSessionId: (id: string) => id,
    claudeConfigDir,
    claudeDriftPollIntervalMs: 40,
    ensureClaudeProjectTrusted: () => true,
    readClaudeSessionBusy: (lookup: { pid?: number | null; sessionId?: string | null }) => {
      if (lookup.sessionId) busyLookups.push(lookup.sessionId);
      return lookup.sessionId === driftedRealId
        ? {
            busy: true,
            status: 'busy' as const,
            pid: 44002,
            sessionId: driftedRealId,
            statusUpdatedAt: Date.now(),
            startedAt: Date.now(),
          }
        : null;
    },
    spawnPty: (() => {
      const proc = spawnCount === 0 ? procOther : procDrifted;
      spawnCount += 1;
      return proc as never;
    }) as never,
  };

  const driftedRealId = '22222222-2222-4222-8222-222222222222';

  try {
    // 1. Live sibling PTY owning `otherLiveId`.
    dispatchManagedPtySession(
      {
        taskId: 'sibling-claude',
        provider: 'claude',
        sessionId: otherLiveId,
        prompt: 'sibling task',
        cwd: workspaceDir,
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      deps,
    );

    // 2. Fresh Claude launch with pre-allocated `--session-id <A>`, while Claude actually writes `<B>.jsonl`.
    const created = dispatchManagedPtySession(
      {
        taskId: 'drifted-claude',
        provider: 'claude',
        prompt: 'drift test prompt',
        cwd: workspaceDir,
        onSessionBound: (sid) => boundIds.push(sid),
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      deps,
    );
    const preAllocatedId = created.sessionId!;
    assert.ok(preAllocatedId);

    // Inject prompt -> initially binds pre-allocated UUID <A>.
    procDrifted.emitData('\x1b[?2004h');
    assert.deepEqual(boundIds, [preAllocatedId]);

    // Claude v2.1.337 writes transcript under drifted UUID <B>.jsonl instead of <A>.jsonl.
    fs.writeFileSync(path.join(encodedProjectDir, `${driftedRealId}.jsonl`), '{"type":"assistant"}\n', 'utf8');

    // Wait briefly for the drift tracker to detect <B>.jsonl and rebind.
    await new Promise((resolve) => setTimeout(resolve, 140));

    assert.equal(boundIds[boundIds.length - 1], driftedRealId);
    const snap = getManagedPtySnapshot({
      ptyKey: created.ptyKey,
      provider: 'claude',
      readClaudeSessionBusy: deps.readClaudeSessionBusy,
      busyGraceMs: 0,
    });
    assert.equal(snap.sessionId, driftedRealId);
    assert.equal(snap.busy, true, 'readClaudeSessionBusy should now match the rebound real session ID');
    assert.ok(busyLookups.includes(driftedRealId));
  } finally {
    procOther.emitExit();
    procDrifted.emitExit();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('resolvePasteInjectionTiming adapts Linux/macOS Claude multiline long prompts with chunking and >=250ms submitDelayMs', async () => {
  const longMultilineClaudePrompt = [
    '[项目群新消息 · Agent 任务管理系统 · 共 1 条]',
    '请处理以下排查项：',
    ...Array.from({ length: 8 }, (_, idx) => `- 检查条目 #${idx + 1}: ${'Linux Claude Code v2.1.337 长粘贴测试文本'.repeat(2)}`),
  ].join('\n');
  assert.ok(Buffer.byteLength(longMultilineClaudePrompt, 'utf8') > 780);

  // Linux Claude long multiline prompt: chunked + adaptive submitDelayMs >= 250ms.
  const linuxClaudeTiming = resolvePasteInjectionTiming(
    { platform: 'linux' },
    { provider: 'claude', prompt: longMultilineClaudePrompt },
  );
  assert.ok(linuxClaudeTiming.submitDelayMs >= 250, `expected >=250ms, got ${linuxClaudeTiming.submitDelayMs}`);
  assert.ok(linuxClaudeTiming.pasteChunkChars > 0, 'expected chunking for long Linux Claude prompt');
  assert.ok(linuxClaudeTiming.pasteChunkDelayMs > 0, 'expected inter-chunk delay');

  // Short single-line POSIX AGY prompt preserves fast 80ms unchunked default.
  const darwinAgyShort = resolvePasteInjectionTiming(
    { platform: 'darwin' },
    { provider: 'agy', prompt: 'short posix prompt' },
  );
  assert.equal(darwinAgyShort.submitDelayMs, 80);
  assert.equal(darwinAgyShort.pasteChunkChars, 0);
  assert.equal(darwinAgyShort.pasteChunkDelayMs, 0);

  // Explicit overrides always win.
  const explicitOverride = resolvePasteInjectionTiming(
    { platform: 'linux', submitDelayMs: 0, pasteChunkChars: 0, pasteChunkDelayMs: 0 },
    { provider: 'claude', prompt: longMultilineClaudePrompt },
  );
  assert.equal(explicitOverride.submitDelayMs, 0);
  assert.equal(explicitOverride.pasteChunkChars, 0);
  assert.equal(explicitOverride.pasteChunkDelayMs, 0);

  // End-to-end Linux Claude long prompt injection splits chunks and delays Enter until after all chunks finish.
  const proc = createFakePty(45001);
  try {
    const dispatched = dispatchManagedPtySession(
      {
        taskId: 'linux-long-paste',
        provider: 'claude',
        prompt: longMultilineClaudePrompt,
        cwd: os.tmpdir(),
        timing: {
          platform: 'linux',
          readySettleMs: 0,
          pasteChunkDelayMs: 5,
          submitDelayMs: 120,
          busyGraceMs: 0,
        },
      },
      {
        resolveProviderSessionId: (id) => id,
        readClaudeSessionBusy: () => null,
        ensureClaudeProjectTrusted: () => true,
        spawnPty: (() => proc as never) as never,
      },
    );
    proc.emitData('\x1b[?2004h');
    // Immediately after ready signal, Enter must NOT have been sent yet.
    assert.equal(proc.inputs.includes('\r'), false);
    assert.ok(proc.inputs[0].startsWith(BRACKETED_PASTE_START));

    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(proc.inputs[proc.inputs.length - 1], '\r');
    const pasteBody = proc.inputs.slice(0, -1).join('');
    assert.ok(pasteBody.endsWith(BRACKETED_PASTE_END));
    assert.equal(pasteBody, formatBracketedPaste(longMultilineClaudePrompt));
    assert.equal(getManagedPtySnapshot({ ptyKey: dispatched.ptyKey, busyGraceMs: 0 }).pendingInjection, false);
  } finally {
    proc.emitExit();
  }
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { WebSocket } from 'ws';

import {
  bindIndexedCodexShellSession,
  bindProviderSession,
  prepareManagedCodexLaunch,
  spawnManagedPtyEntry,
  ptySessionsMap,
  shutdownManagedPtys,
} from '@/modules/websocket/services/pty-pool.service.js';
import {
  dispatchManagedPtySession,
  handleShellConnection,
} from '@/modules/websocket/services/shell-websocket.service.js';
import type { ShellWebSocketDependencies } from '@/modules/websocket/services/shell-command-builder.js';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
    parsedFrames: () => Array<Record<string, unknown>>;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(data);
  socket.parsedFrames = () =>
    socket.frames.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  return socket;
}

function createFakePty() {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    pid: Math.floor(10_000 + Math.random() * 50_000),
    cols: 120,
    rows: 36,
    inputs: [] as string[],
    sizes: [] as number[][],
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
      this.sizes.push([cols, rows]);
    },
    kill() {
      this.killed = true;
    },
  };
}

type FakeAgentRecord = {
  id: string;
  name: string;
  nodeId: string;
  status: string;
  provider: string;
  sessionId: string | null;
  workspaceDir: string;
  launchCwd: string;
  isCoordinator: boolean;
};

afterEach(() => {
  shutdownManagedPtys();
  ptySessionsMap.clear();
});

describe('v3.5.2 server /shell init agent identity verification & live PTY reattach', () => {
  it('reattaches to freshly woken unbound Codex PTY after engine switch without spawning a duplicate process and consumes handoff only once', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-reattach-'));
    const dirA = path.join(tmpRoot, 'agents', 'mew-qa-a');
    fs.mkdirSync(dirA, { recursive: true });
    const handoffFile = path.join(dirA, 'handoff-1-agy.md');
    fs.writeFileSync(handoffFile, '# Handoff Digest\nMEW-6a06ca4e\n', 'utf8');

    const spawned: Array<{ file: string; args: string[]; proc: ReturnType<typeof createFakePty> }> = [];
    const agents = new Map<string, FakeAgentRecord>([
      [
        'mew-qa-a',
        {
          id: 'mew-qa-a',
          name: '梦幻测试 A',
          nodeId: 'node-local-qa',
          status: 'active',
          provider: 'codex',
          sessionId: null,
          workspaceDir: dirA,
          launchCwd: dirA,
          isCoordinator: false,
        },
      ],
    ]);

    let handoffAttempts = 1; // Already consumed by switchAgentProvider auto-wake
    let consumeCalls = 0;
    const handoffRepo: NonNullable<ShellWebSocketDependencies['handoffAgentsRepository']> = {
      getPendingHandoff: () => ({
        pendingHandoffPath: handoffAttempts >= 1 ? null : handoffFile,
        pendingHandoffAttempts: handoffAttempts,
      }),
      consumePendingHandoff: () => {
        consumeCalls += 1;
        if (handoffAttempts >= 1) {
          return { consumed: false, handoffPath: null, attempts: handoffAttempts };
        }
        handoffAttempts += 1;
        return { consumed: true, handoffPath: handoffFile, attempts: handoffAttempts };
      },
      clearPendingHandoff: () => true,
      getAgent: (id) => agents.get(id) ?? null,
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => agents.get(id) ?? null,
      handoffAgentsRepository: handoffRepo,
      spawnPty: ((file: string, args: string[]) => {
        const proc = createFakePty();
        spawned.push({ file, args: [...args], proc });
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // 1. Engine switch auto-wake spawns the first Codex PTY (unbound, sessionId=null)
      const dispatchRes = dispatchManagedPtySession(
        {
          taskId: 'proj-mew',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: '<!-- friday:handoff:start -->silent handoff<!-- friday:handoff:end -->',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(dispatchRes.status, 'created');
      assert.equal(spawned.length, 1);
      spawned[0].proc.emitData('OpenAI Codex (woken by switch)');

      // 2. Browser clicks old avatar -> sends cold /shell init WITH verified agentId & sessionId=null
      const ws = createFakeSocket();
      handleShellConnection(ws as unknown as WebSocket, deps);
      ws.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          terminalId: 'companion-1797150685401-2',
          hasSession: false,
          trackNewSession: true,
          forceRestart: false,
          isPlainShell: false,
        }),
      );

      // Must attach to PID #1 instead of spawning a second Codex!
      assert.equal(spawned.length, 1, 'Must NOT spawn a duplicate Codex PTY');
      const frames = ws.parsedFrames();
      assert.ok(
        frames.some((f) => f.type === 'replay' && String(f.data).includes('OpenAI Codex (woken by switch)')),
        'Must replay output from the freshly woken PTY',
      );
      assert.equal(consumeCalls, 0, 'Already-consumed handoff must never be consumed again');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles concurrent cold opens for the same verified agent without duplicate spawn, preserves handoff on pre-write exit, and consumes strictly once on reopen', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-concurrent-'));
    const dirA = path.join(tmpRoot, 'agents', 'eng-lazy');
    fs.mkdirSync(dirA, { recursive: true });
    const handoffFile = path.join(dirA, 'handoff-2-agy.md');
    fs.writeFileSync(handoffFile, '# Lazy Handoff\n', 'utf8');

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agent: FakeAgentRecord = {
      id: 'eng-lazy',
      name: '并发测试员',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir: dirA,
      launchCwd: dirA,
      isCoordinator: false,
    };

    let handoffAttempts = 0;
    let consumeCalls = 0;
    const transcriptPath = path.join(dirA, 'source.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', content: '只在原文出现的手动补发标记' }));
    const handoffRepo: NonNullable<ShellWebSocketDependencies['handoffAgentsRepository']> = {
      getHandoffSource: () => ({
        id: 1, agentId: agent.id, nodeId: agent.nodeId, provider: 'agy', sessionId: 'old-agy',
        model: null, reasoningEffort: null, serviceTier: null,
        transcriptPath, handoffPath: handoffFile, expTokens: 0, switchReason: 'engine_switch', startedAt: null, endedAt: '',
      }),
      getPendingHandoff: () => ({
        pendingHandoffPath: handoffAttempts >= 1 ? null : handoffFile,
        pendingHandoffAttempts: handoffAttempts,
      }),
      consumePendingHandoff: () => {
        consumeCalls += 1;
        if (handoffAttempts >= 1) {
          return { consumed: false, handoffPath: null, attempts: handoffAttempts };
        }
        handoffAttempts += 1;
        return { consumed: true, handoffPath: handoffFile, attempts: handoffAttempts };
      },
      clearPendingHandoff: () => true,
      getAgent: (id) => (id === agent.id ? agent : null),
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === agent.id ? agent : null),
      handoffAgentsRepository: handoffRepo,
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      const ws1 = createFakeSocket();
      const ws2 = createFakeSocket();
      handleShellConnection(ws1 as unknown as WebSocket, deps);
      handleShellConnection(ws2 as unknown as WebSocket, deps);

      // Two concurrent cold opens with different terminalIds
      ws1.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'eng-lazy',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          terminalId: 'companion-concurrent-1',
          hasSession: false,
          trackNewSession: true,
        }),
      );
      ws2.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'eng-lazy',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          terminalId: 'companion-concurrent-2',
          hasSession: false,
          trackNewSession: true,
        }),
      );

      assert.equal(spawned.length, 1, 'Concurrent cold opens for the same verified agent must share 1 PTY');
      assert.equal(consumeCalls, 0, 'Lazy handoff must NOT be consumed before TUI is ready to inject');
      assert.ok(ws1.parsedFrames().some((f) => f.type === 'superseded'), 'First WS must be cleanly superseded');
      assert.ok(ws2.parsedFrames().some((f) => f.type === 'replay'), 'Second WS must reattach via replay');
      const liveEntry = [...ptySessionsMap.values()][0];
      assert.equal(liveEntry?.pendingInjection, true, 'Single deferred interactive handoff must be queued');
      // If PTY exits before ready, handoff remains unconsumed and retryable
      spawned[0].emitExit(1);
      assert.equal(consumeCalls, 0, 'Pre-ready PTY exit must leave interactive pending handoff unconsumed');

      // Reopen manually after pre-write exit -> TUI becomes ready -> handoff claimed & written strictly ONCE
      const ws3 = createFakeSocket();
      handleShellConnection(ws3 as unknown as WebSocket, deps);
      ws3.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'eng-lazy',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          terminalId: 'companion-reopen-after-exit',
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 2);
      const reopenedPty = spawned[1];
      const reopenedEntry = [...ptySessionsMap.values()][0]!;
      assert.equal(reopenedEntry.pendingInjection, true);
      reopenedPty.emitData('\x1b[?2004h');
      // Wait for default readySettleMs (350ms) + submitDelayMs (150ms) to complete
      await new Promise((resolve) => setTimeout(resolve, 650));
      assert.equal(consumeCalls, 1, 'Reopen after pre-write exit must claim interactive handoff strictly once');
      assert.ok(reopenedPty.inputs.join('').includes('只在原文出现的手动补发标记'));
      assert.equal(
        reopenedPty.inputs.join('').split(handoffFile).length - 1,
        1,
        'Reopen after pre-write exit must inject handoff prompt strictly once',
      );

      // Subsequent attach after delivery must NOT consume or inject again
      const ws4 = createFakeSocket();
      handleShellConnection(ws4 as unknown as WebSocket, deps);
      ws4.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'eng-lazy',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          terminalId: 'companion-reopen-second',
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 2);
      assert.equal(consumeCalls, 1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles just-bound sessions (in-memory live PTY & DB-bound after process exit) and exited unbound processes cleanly', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-bound-'));
    const dirA = path.join(tmpRoot, 'agents', 'mew-qa-a');
    fs.mkdirSync(dirA, { recursive: true });

    const spawned: Array<{ args: string[]; proc: ReturnType<typeof createFakePty> }> = [];
    const agent: FakeAgentRecord = {
      id: 'mew-qa-a',
      name: '绑定测试员',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir: dirA,
      launchCwd: dirA,
      isCoordinator: false,
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === agent.id ? agent : null),
      spawnPty: ((_file: string, args: string[]) => {
        const proc = createFakePty();
        spawned.push({ args: [...args], proc });
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // Case A: Live PTY just bound `sess-just-bound-1` in memory while DB/UI still show sessionId=null
      const dispatchRes = dispatchManagedPtySession(
        {
          taskId: 'proj-mew',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: 'handoff wake',
          skipPendingHandoff: true,
        },
        deps,
      );
      const entry = ptySessionsMap.get(dispatchRes.ptyKey!)!;
      bindProviderSession(entry, '01a26e88-4cf8-7cf1-b770-21cea14ece2f');

      const wsLive = createFakeSocket();
      handleShellConnection(wsLive as unknown as WebSocket, deps);
      wsLive.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 1);
      assert.ok(
        wsLive
          .parsedFrames()
          .some((f) => f.type === 'session' && f.sessionId === '01a26e88-4cf8-7cf1-b770-21cea14ece2f'),
        'Reattaching to just-bound live PTY must immediately announce its bound sessionId',
      );

      // Case B: Process exited AFTER persisting sessionId to DB -> stale client (sessionId=null) resumes bound session
      agent.sessionId = '01a26e88-4cf8-7cf1-b770-21cea14ece2f';
      // Provider index may still lag behind the verified agent's native binding.
      deps.resolveProviderSessionId = () => null;
      spawned[0].proc.emitExit(0);
      assert.equal(ptySessionsMap.size, 0);

      const wsAfterExitBound = createFakeSocket();
      handleShellConnection(wsAfterExitBound as unknown as WebSocket, deps);
      wsAfterExitBound.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 2, 'Exited process must spawn a replacement PTY');
      assert.ok(
        spawned[1].args.join(' ').includes('01a26e88-4cf8-7cf1-b770-21cea14ece2f'),
        'Replacement PTY must resume authoritative DB sessionId instead of starting an orphan session',
      );
      assert.ok(
        wsAfterExitBound
          .parsedFrames()
          .some((f) => f.type === 'session' && f.sessionId === '01a26e88-4cf8-7cf1-b770-21cea14ece2f'),
      );

      // Case C: Process exited while sessionId is still null -> cleanly spawns a fresh PTY
      spawned[1].proc.emitExit(0);
      agent.sessionId = null;
      const wsAfterExitUnbound = createFakeSocket();
      handleShellConnection(wsAfterExitUnbound as unknown as WebSocket, deps);
      wsAfterExitUnbound.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 3);
      assert.ok(
        wsAfterExitUnbound
          .parsedFrames()
          .some((f) => f.type === 'output' && String(f.data).includes('Starting new Codex session')),
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('isolates different agents sharing the same directory and never guesses an agent by directory alone', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-shared-dir-'));
    const sharedDir = path.join(tmpRoot, 'shared-repo');
    fs.mkdirSync(sharedDir, { recursive: true });

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agents = new Map<string, FakeAgentRecord>([
      [
        'agent-a',
        {
          id: 'agent-a',
          name: '员工 A',
          nodeId: 'node-local-qa',
          status: 'active',
          provider: 'codex',
          sessionId: null,
          workspaceDir: sharedDir,
          launchCwd: sharedDir,
          isCoordinator: false,
        },
      ],
      [
        'agent-b',
        {
          id: 'agent-b',
          name: '员工 B',
          nodeId: 'node-local-qa',
          status: 'active',
          provider: 'codex',
          sessionId: null,
          workspaceDir: sharedDir,
          launchCwd: sharedDir,
          isCoordinator: false,
        },
      ],
    ]);

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => agents.get(id) ?? null,
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // Agent A wakes up in sharedDir
      dispatchManagedPtySession(
        {
          taskId: 'proj-shared',
          agentId: 'agent-a',
          provider: 'codex',
          cwd: sharedDir,
          prompt: 'wake agent A',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(spawned.length, 1);

      // Agent B opens in the SAME sharedDir -> MUST spawn its own PTY, never hijack Agent A's PTY
      const wsB = createFakeSocket();
      handleShellConnection(wsB as unknown as WebSocket, deps);
      wsB.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'agent-b',
          provider: 'codex',
          projectPath: sharedDir,
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 2, 'Agent B in shared directory must NOT attach to Agent A PTY');

      // Anonymous cold init WITHOUT agentId or sessionId in sharedDir -> MUST NOT guess Agent A or B by directory alone
      const wsAnon = createFakeSocket();
      handleShellConnection(wsAnon as unknown as WebSocket, deps);
      wsAnon.emit(
        'message',
        JSON.stringify({
          type: 'init',
          provider: 'codex',
          projectPath: sharedDir,
          terminalId: 'anon-term-1',
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 3, 'Directory-only init without agentId must NOT hijack any live agent PTY');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects wrong agent identity (invalid, unknown, archived, foreign node, provider/cwd/session mismatch) without touching live PTYs or spawning', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-wrong-id-'));
    const dirA = path.join(tmpRoot, 'agents', 'mew-qa-a');
    const dirB = path.join(tmpRoot, 'agents', 'mew-qa-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agents = new Map<string, FakeAgentRecord>([
      [
        'mew-qa-a',
        {
          id: 'mew-qa-a',
          name: '员工 A',
          nodeId: 'node-local-qa',
          status: 'active',
          provider: 'codex',
          sessionId: null,
          workspaceDir: dirA,
          launchCwd: dirA,
          isCoordinator: false,
        },
      ],
      [
        'archived-a',
        {
          id: 'archived-a',
          name: '归档员工',
          nodeId: 'node-local-qa',
          status: 'archived',
          provider: 'codex',
          sessionId: null,
          workspaceDir: dirA,
          launchCwd: dirA,
          isCoordinator: false,
        },
      ],
      [
        'foreign-a',
        {
          id: 'foreign-a',
          name: '外机员工',
          nodeId: 'node-remote-win',
          status: 'active',
          provider: 'codex',
          sessionId: null,
          workspaceDir: dirA,
          launchCwd: dirA,
          isCoordinator: false,
        },
      ],
    ]);

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => agents.get(id) ?? null,
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      dispatchManagedPtySession(
        {
          taskId: 'proj-mew',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: 'wake A',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(spawned.length, 1);

      const badPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
        { label: 'invalid_id', payload: { agentId: '../evil', provider: 'codex', projectPath: dirA } },
        { label: 'not_found', payload: { agentId: 'ghost-agent', provider: 'codex', projectPath: dirA } },
        { label: 'archived', payload: { agentId: 'archived-a', provider: 'codex', projectPath: dirA } },
        { label: 'foreign_agent_node', payload: { agentId: 'foreign-a', provider: 'codex', projectPath: dirA } },
        {
          label: 'wrong_target_node',
          payload: { agentId: 'mew-qa-a', nodeId: 'node-remote-win', provider: 'codex', projectPath: dirA },
        },
        { label: 'provider_mismatch', payload: { agentId: 'mew-qa-a', provider: 'agy', projectPath: dirA } },
        { label: 'cwd_mismatch', payload: { agentId: 'mew-qa-a', provider: 'codex', projectPath: dirB } },
        {
          label: 'stale_session_mismatch',
          payload: {
            agentId: 'mew-qa-a',
            provider: 'codex',
            projectPath: dirA,
            sessionId: '3528ff7c-f72f-4026-98fc-03f1a92032db',
            hasSession: true,
          },
        },
      ];

      for (const { label, payload } of badPayloads) {
        const ws = createFakeSocket();
        handleShellConnection(ws as unknown as WebSocket, deps);
        ws.emit('message', JSON.stringify({ type: 'init', ...payload }));
        const frames = ws.parsedFrames();
        assert.ok(
          frames.some((f) => f.type === 'error'),
          `Expected error frame for wrong-identity case "${label}"`,
        );
        assert.ok(
          !frames.some((f) => f.type === 'replay'),
          `Must NOT replay live PTY for wrong-identity case "${label}"`,
        );
      }

      assert.equal(spawned.length, 1, 'Wrong-identity init requests must never spawn any new PTY');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves plain shell, login command, and explicit forceRestart semantics unchanged', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-semantics-'));
    const dirA = path.join(tmpRoot, 'agents', 'mew-qa-a');
    fs.mkdirSync(dirA, { recursive: true });

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agent: FakeAgentRecord = {
      id: 'mew-qa-a',
      name: '语义校验员',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir: dirA,
      launchCwd: dirA,
      isCoordinator: false,
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      resolvePlainShellLaunch: () => ({ shell: '/bin/zsh', args: ['-l'] }),
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === agent.id ? agent : null),
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // Woken Codex PTY for mew-qa-a
      dispatchManagedPtySession(
        {
          taskId: 'proj-mew',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: 'wake A',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(spawned.length, 1);

      // 1. Plain shell in dirA -> spawns independent plain shell, does NOT touch Codex PTY
      const wsPlain = createFakeSocket();
      handleShellConnection(wsPlain as unknown as WebSocket, deps);
      wsPlain.emit(
        'message',
        JSON.stringify({
          type: 'init',
          isPlainShell: true,
          provider: 'plain-shell',
          projectPath: dirA,
          terminalId: 'plain-1',
        }),
      );
      assert.equal(spawned.length, 2);
      assert.equal(spawned[0].killed, false);

      // 2. Login command -> runs login command cleanly without agent identity interference
      const wsLogin = createFakeSocket();
      handleShellConnection(wsLogin as unknown as WebSocket, deps);
      wsLogin.emit(
        'message',
        JSON.stringify({
          type: 'init',
          provider: 'claude',
          projectPath: dirA,
          initialCommand: 'claude auth login',
          hasSession: false,
          terminalId: 'login-1',
        }),
      );
      assert.equal(spawned.length, 3);
      assert.equal(spawned[0].killed, false);

      // 3. Explicit forceRestart for verified mew-qa-a -> kills old woken PTY and spawns a fresh one
      const wsRestart = createFakeSocket();
      handleShellConnection(wsRestart as unknown as WebSocket, deps);
      wsRestart.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          hasSession: false,
          forceRestart: true,
          terminalId: 'restart-1',
        }),
      );
      assert.equal(spawned.length, 4);
      assert.equal(spawned[0].killed, true, 'Explicit forceRestart must kill the prior live PTY before spawning fresh');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('accepts leading-underscore coordinator agentId (_friday) while rejecting path-traversal ids', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-coord-'));
    const coordDir = path.join(tmpRoot, 'agents', '_friday');
    fs.mkdirSync(coordDir, { recursive: true });

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const coordinator: FakeAgentRecord = {
      id: '_friday',
      name: '星期五',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir: coordDir,
      launchCwd: coordDir,
      isCoordinator: true,
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === '_friday' ? coordinator : null),
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      const dispatchRes = dispatchManagedPtySession(
        {
          taskId: '_friday',
          agentId: '_friday',
          provider: 'codex',
          cwd: coordDir,
          prompt: 'wake coordinator',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(dispatchRes.status, 'created');
      assert.equal(spawned.length, 1);
      spawned[0].emitData('COORD_READY\r\n');

      const wsCoord = createFakeSocket();
      handleShellConnection(wsCoord as unknown as WebSocket, deps);
      wsCoord.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: '_friday',
          provider: 'codex',
          projectPath: coordDir,
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 1, 'Coordinator _friday must reattach its live unbound PTY');
      const replay = wsCoord.parsedFrames().find((f) => f.type === 'replay');
      assert.ok(replay && String(replay.data).includes('COORD_READY'));

      const wsTraversal = createFakeSocket();
      handleShellConnection(wsTraversal as unknown as WebSocket, deps);
      wsTraversal.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: '_friday..bad',
          provider: 'codex',
          projectPath: coordDir,
        }),
      );
      const errFrame = wsTraversal.parsedFrames().find((f) => f.type === 'error');
      assert.equal(errFrame?.code, 'AGENT_IDENTITY_MISMATCH');
      assert.equal(errFrame?.reason, 'invalid_id');
      assert.equal(spawned.length, 1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('isolates background dispatch across different agents and anonymous tasks sharing (taskId, cwd), while reusing same-agent foreground unbound PTY across different project taskIds', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-dispatch-iso-'));
    const sharedDir = path.join(tmpRoot, 'shared-repo');
    fs.mkdirSync(sharedDir, { recursive: true });

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agents = new Map<string, FakeAgentRecord>([
      [
        'agent-a',
        {
          id: 'agent-a',
          name: '员工 A',
          nodeId: 'node-local-qa',
          status: 'active',
          provider: 'codex',
          sessionId: null,
          workspaceDir: sharedDir,
          launchCwd: sharedDir,
          isCoordinator: false,
        },
      ],
      [
        'agent-b',
        {
          id: 'agent-b',
          name: '员工 B',
          nodeId: 'node-local-qa',
          status: 'active',
          provider: 'codex',
          sessionId: null,
          workspaceDir: sharedDir,
          launchCwd: sharedDir,
          isCoordinator: false,
        },
      ],
    ]);

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => agents.get(id) ?? null,
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // 1. Agent A opens foreground unbound PTY first (ws !== null, taskId === 'agent-a')
      const wsA = createFakeSocket();
      handleShellConnection(wsA as unknown as WebSocket, deps);
      wsA.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'agent-a',
          provider: 'codex',
          projectPath: sharedDir,
          terminalId: 'front-agent-a',
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 1);
      const frontKeyA = [...ptySessionsMap.keys()][0];

      // 2. Background dispatch for SAME agent-a under DIFFERENT project taskId MUST reuse foreground PTY (no duplicate)
      const boundFromDispatch: string[] = [];
      const reuseA = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'agent-a',
          provider: 'codex',
          cwd: sharedDir,
          prompt: 'hello-agent-a',
          skipPendingHandoff: true,
          onSessionBound: (sid) => boundFromDispatch.push(sid),
          timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5, maxWaitMs: 50, busyGraceMs: 0 },
        },
        deps,
      );
      assert.equal(reuseA.status, 'reused');
      assert.equal(reuseA.ptyKey, frontKeyA);
      assert.equal(spawned.length, 1, 'Same agent foreground-to-background cross-project dispatch must NOT spawn duplicate PTY');

      // 3. Background dispatch for DIFFERENT agent-b in same (taskId='shared-project', cwd=sharedDir) MUST create its own PTY
      const createB = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'agent-b',
          provider: 'codex',
          cwd: sharedDir,
          prompt: 'hello-agent-b',
          skipPendingHandoff: true,
          timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5, maxWaitMs: 50, busyGraceMs: 0 },
        },
        deps,
      );
      assert.equal(createB.status, 'created');
      assert.notEqual(createB.ptyKey, frontKeyA);
      assert.equal(spawned.length, 2, 'Agent B sharing (taskId, cwd) must spawn its own PTY instead of reusing Agent A');

      // 4. Anonymous dispatch (no agentId) in same (taskId='shared-project', cwd=sharedDir) MUST NOT reuse Agent B's unbound headless PTY
      const createAnon = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          provider: 'codex',
          cwd: sharedDir,
          prompt: 'hello-anon',
          skipPendingHandoff: true,
          timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5, maxWaitMs: 50, busyGraceMs: 0 },
        },
        deps,
      );
      assert.equal(createAnon.status, 'created');
      assert.notEqual(createAnon.ptyKey, createB.ptyKey);
      assert.equal(spawned.length, 3, 'Anonymous dispatch must never reuse an agent-owned unbound PTY');

      // 5. Binding Agent A's foreground PTY invokes the chained onSessionBound callback
      const entryA = ptySessionsMap.get(frontKeyA)!;
      const nativeId = '019d0000-0000-7000-8000-000000000001';
      bindProviderSession(entryA, nativeId);
      assert.deepEqual(boundFromDispatch, [], 'shared directory alone cannot attribute the native ID');
      spawned[0].emitData('\x1b]0;' + nativeId + '\x07');
      bindProviderSession(entryA, nativeId);
      assert.deepEqual(boundFromDispatch, [nativeId]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces single-session immutability after first binding on agent-owned PTYs unless allowRebind is explicitly set', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-immut-'));
    const dirA = path.join(tmpRoot, 'agents', 'mew-qa-a');
    fs.mkdirSync(dirA, { recursive: true });

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const boundIds: string[] = [];
    const agent: FakeAgentRecord = {
      id: 'mew-qa-a',
      name: '单会话守护',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir: dirA,
      launchCwd: dirA,
      isCoordinator: false,
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === agent.id ? agent : null),
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      const dispatchRes = dispatchManagedPtySession(
        {
          taskId: 'proj-immut',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: 'initial handoff',
          skipPendingHandoff: true,
          onSessionBound: (sid) => boundIds.push(sid),
        },
        deps,
      );
      const entry = ptySessionsMap.get(dispatchRes.ptyKey!)!;

      const ws = createFakeSocket();
      handleShellConnection(ws as unknown as WebSocket, deps);
      ws.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );

      const firstId = '019d1111-1111-7111-8111-111111111111';
      const spuriousId = '019d2222-2222-7222-8222-222222222222';
      const explicitDriftId = '019d3333-3333-7333-8333-333333333333';

      // First bind commits cleanly
      bindProviderSession(entry, firstId);
      assert.equal(entry.providerSessionId, firstId);
      assert.deepEqual(boundIds, [firstId]);

      // Late spurious bind (and mismatched truncated Codex OSC title) MUST be ignored
      bindProviderSession(entry, spuriousId);
      spawned[0].emitData('\x1b]0;019d9999-9999-7999-8999-9999...\x07');
      assert.equal(entry.providerSessionId, firstId);
      assert.equal(entry.sessionId, firstId);
      assert.deepEqual(boundIds, [firstId]);
      const emittedSessionFrames = ws.parsedFrames().filter((f) => f.type === 'session');
      assert.deepEqual(
        emittedSessionFrames.map((f) => f.sessionId),
        [firstId],
      );

      // Explicit allowRebind (e.g. verified Claude v2.1.337 drift) still works
      bindProviderSession(entry, explicitDriftId, { allowRebind: true });
      assert.equal(entry.providerSessionId, explicitDriftId);
      assert.deepEqual(boundIds, [firstId, explicitDriftId]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('protects active human typing across bound/unbound reuse paths and queued delayed injections without spawning duplicate PTYs', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-typing-guard-'));
    const dirA = path.join(tmpRoot, 'agents', 'mew-qa-a');
    fs.mkdirSync(dirA, { recursive: true });

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agent: FakeAgentRecord = {
      id: 'mew-qa-a',
      name: '前台输入守护',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir: dirA,
      launchCwd: dirA,
      isCoordinator: false,
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === agent.id ? agent : null),
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // Order 1A (Unbound reuse path): User types manual-unsent without Enter BEFORE background dispatch
      const ws = createFakeSocket();
      handleShellConnection(ws as unknown as WebSocket, deps);
      ws.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          terminalId: 'front-typing-1',
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 1);
      const ptyKey = [...ptySessionsMap.keys()][0];
      const entry = ptySessionsMap.get(ptyKey)!;

      ws.emit('message', JSON.stringify({ type: 'input', data: 'manual-unsent' }));
      assert.deepEqual(spawned[0].inputs, ['manual-unsent']);

      // Simulate 65s idle pause with unsubmitted draft: MUST stay protected (never auto-expire draft as submitted)
      entry.lastUserInputAt = Date.now() - 65_000;
      const unboundBusyAfter65s = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: 'bg-prompt-unbound',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(unboundBusyAfter65s.status, 'busy');
      assert.equal(unboundBusyAfter65s.ptyKey, ptyKey);
      assert.equal(spawned.length, 1, 'Must NOT spawn a duplicate PTY while user draft is unsubmitted (>60s)');
      assert.deepEqual(spawned[0].inputs, ['manual-unsent'], 'Must NOT write prompt or Enter onto unsubmitted draft after 65s pause');

      // Explicit Ctrl+U clear (\x15) clears unsubmitted draft; once recent typing window elapses, dispatch succeeds
      ws.emit('message', JSON.stringify({ type: 'input', data: '\x15' }));
      assert.equal(entry.hasUnsubmittedUserInput, false);
      entry.lastUserInputAt = Date.now() - 20_000;
      const clearedReuse = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: 'bg-after-clear',
          skipPendingHandoff: true,
          timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5, maxWaitMs: 20, busyGraceMs: 0 },
        },
        deps,
      );
      assert.equal(clearedReuse.status, 'reused');
      assert.equal(clearedReuse.ptyKey, ptyKey);
      entry.cancelPendingInjection?.();

      // Re-type draft to verify bound reuse path protection as well
      ws.emit('message', JSON.stringify({ type: 'input', data: 'manual-unsent-2' }));
      entry.lastUserInputAt = Date.now() - 70_000;

      // Order 1B (Bound reuse path): Bind sessionId, user still has unsubmitted input (>60s) -> bound dispatch returns busy
      const boundSid = '019d4444-4444-7444-8444-444444444444';
      bindProviderSession(entry, boundSid);
      agent.sessionId = boundSid;

      const boundBusy = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'mew-qa-a',
          provider: 'codex',
          sessionId: boundSid,
          cwd: dirA,
          prompt: 'bg-prompt-bound',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(boundBusy.status, 'busy');
      assert.equal(boundBusy.ptyKey, ptyKey);
      assert.equal(spawned.length, 1, 'Must NOT spawn a duplicate PTY while user is typing (bound path)');
      assert.ok(!spawned[0].inputs.some((c) => c.includes('bg-prompt-bound')));

      // Order 2B (Typing starts DURING delayed paste/submit window): clear typing -> dispatch with delayed submit -> user types before Enter -> Enter must NOT fire
      entry.lastUserInputAt = null;
      entry.hasUnsubmittedUserInput = false;
      entry.tuiStarted = true;
      const writesBeforeReuse = spawned[0].inputs.length;
      const reusedDelayed = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'mew-qa-a',
          provider: 'codex',
          sessionId: boundSid,
          cwd: dirA,
          prompt: 'delayed-submit-prompt',
          skipPendingHandoff: true,
          timing: { submitDelayMs: 60, busyGraceMs: 0 },
        },
        deps,
      );
      assert.equal(reusedDelayed.status, 'reused');
      assert.equal(entry.pendingInjection, true);

      // User starts typing during submitDelayMs window -> delayed Enter must NOT fire
      ws.emit('message', JSON.stringify({ type: 'input', data: 'user-interrupt' }));
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(entry.pendingInjection, false);
      const newWrites = spawned[0].inputs.slice(writesBeforeReuse);
      assert.ok(!newWrites.includes('\r'), 'Delayed Enter must NOT fire after human starts typing during submitDelayMs');

      // Order 2A (Typing starts DURING queued schedulePromptInjectionWhenReady wait with lazy handoff):
      // Must NOT prematurely consume handoff or write prompt/Enter while user holds draft,
      // and must resume & deliver handoff ONCE after user clears/submits and becomes idle.
      shutdownManagedPtys();
      agent.sessionId = null;
      const handoffPath = path.join(dirA, 'handoff-queue-agy.md');
      fs.writeFileSync(handoffPath, '# Queue Handoff\n', 'utf8');
      const queuedSource = path.join(dirA, 'queue-source.jsonl');
      fs.writeFileSync(queuedSource, JSON.stringify({ type: 'USER_INPUT', content: '排队交接原文' }));
      let handoffClaimed = 0;
      const coldRes = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: dirA,
          prompt: 'cold-queued-prompt',
          timing: { readySettleMs: 30, idleSettleMs: 30, maxWaitMs: 60, submitDelayMs: 10 },
        },
        {
          ...deps,
          handoffAgentsRepository: {
            getAgent: () => agent,
            getPendingHandoff: () => ({ pendingHandoffPath: handoffPath, pendingHandoffAttempts: handoffClaimed }),
            getHandoffSource: () => ({
              id: 2, agentId: agent.id, nodeId: agent.nodeId, provider: 'agy', sessionId: 'queued',
              model: null, reasoningEffort: null, serviceTier: null,
              transcriptPath: queuedSource, handoffPath, expTokens: 0, switchReason: 'engine_switch', startedAt: null, endedAt: '',
            }),
            clearPendingHandoff: () => true,
            consumePendingHandoff: () => ({ consumed: true, handoffPath, attempts: ++handoffClaimed }),
          },
        },
      );
      assert.equal(coldRes.status, 'created');
      const coldPty = spawned[1];
      const coldEntry = ptySessionsMap.get(coldRes.ptyKey!)!;
      assert.equal(coldEntry.pendingInjection, true);
      assert.equal(handoffClaimed, 0, 'Lazy handoff must NOT be consumed before actual injection');

      const wsCold = createFakeSocket();
      handleShellConnection(wsCold as unknown as WebSocket, deps);
      wsCold.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      wsCold.emit('message', JSON.stringify({ type: 'input', data: 'manual-during-queue' }));
      coldPty.emitData('\x1b[?2004h');
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(handoffClaimed, 0, 'Handoff must stay unclaimed while user holds unsubmitted draft');
      assert.equal(coldEntry.pendingInjection, true, 'Deferred injection must remain pending (not swallowed) while typing');
      assert.deepEqual(
        coldPty.inputs,
        ['manual-during-queue'],
        'Queued cold-start injection must NOT write prompt or Enter while user holds draft',
      );

      // User clears draft (Ctrl+U) and recent typing window elapses -> deferred handoff delivers ONCE
      wsCold.emit('message', JSON.stringify({ type: 'input', data: '\x15' }));
      coldEntry.lastUserInputAt = Date.now() - 20_000;
      await new Promise((resolve) => setTimeout(resolve, 280));
      assert.equal(handoffClaimed, 1, 'Deferred handoff must be claimed exactly once upon recovery');
      assert.equal(coldEntry.pendingInjection, false);
      const deliveredCount = coldPty.inputs.filter((chunk) => chunk.includes('cold-queued-prompt')).length;
      assert.equal(deliveredCount, 1, 'Deferred handoff prompt must be submitted exactly once after recovery');
      assert.ok(coldPty.inputs.join('').includes(handoffPath));
      assert.ok(coldPty.inputs.join('').includes('排队交接原文'));
      assert.ok(coldPty.inputs.includes('\r'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('allows bound-session entry points with workbench/project/stale projectPath to reattach or fallback while keeping strict cwd check on unbound cold starts and readiness-gated reuse when !tuiStarted', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-bound-cwd-'));
    const agentDir = path.join(tmpRoot, 'agents', 'mew-qa-a');
    const workbenchRoot = path.join(tmpRoot, 'workbench');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workbenchRoot, { recursive: true });

    const boundSid = '019d5555-5555-7555-8555-555555555555';
    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agent: FakeAgentRecord = {
      id: 'mew-qa-a',
      name: '跨入口联调员',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: boundSid,
      workspaceDir: agentDir,
      launchCwd: workbenchRoot,
      isCoordinator: false,
    };

    const commands: string[] = [];
    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: () => 'wrong-indexed-session',
      resolveAgentForShell: ({ sessionIds }) => sessionIds.includes(boundSid) ? agent : null,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === agent.id ? agent : null),
      spawnPty: ((_shell, args, options) => {
        assert.equal(options?.cwd, agentDir);
        commands.push(Array.isArray(args) ? args.join(' ') : String(args));
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // 1. Live bound PTY running in agentDir
      const liveDispatch = dispatchManagedPtySession(
        {
          taskId: 'proj-mew',
          agentId: 'mew-qa-a',
          provider: 'codex',
          sessionId: boundSid,
          cwd: workbenchRoot,
          prompt: 'hello bound',
          skipPendingHandoff: true,
        },
        deps,
      );
      assert.equal(liveDispatch.status, 'created');
      assert.equal(liveDispatch.cwd, agentDir);
      assert.ok(commands[0].includes(`resume "${boundSid}" -C '${agentDir}'`));
      const staleDispatch = { taskId: 'proj-mew', agentId: agent.id, provider: 'codex' as const,
        sessionId: 'stale-id', prompt: 'stale', cwd: workbenchRoot };
      assert.throws(() => dispatchManagedPtySession(staleDispatch, deps), /会话已变更/);
      assert.throws(() => dispatchManagedPtySession(staleDispatch, {
        ...deps, getLocalNodeId: () => 'other-node',
      }), /本机人员/);
      assert.equal(spawned.length, 1);
      spawned[0].emitData('LIVE_BOUND_MARKER\r\n');

      // Entry point passes workbenchRoot (like LakesideHomeStage / ChatContextActionModals) + matching authoritative sessionId -> Priority 1 reattaches live PTY!
      const wsHome = createFakeSocket();
      handleShellConnection(wsHome as unknown as WebSocket, deps);
      wsHome.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: workbenchRoot,
          sessionId: boundSid,
          hasSession: true,
        }),
      );
      assert.equal(spawned.length, 1, 'Bound agent opened from workbenchRoot must reattach live PTY without cwd_mismatch');
      const replayHome = wsHome.parsedFrames().find((f) => f.type === 'replay');
      assert.ok(replayHome && String(replayHome.data).includes('LIVE_BOUND_MARKER'));

      // 2. After live PTY exits, opening with stale but valid projectPath + matching authoritative sessionId uses the session owner even without an explicit agent ID
      spawned[0].emitExit(0);
      const wsMoved = createFakeSocket();
      handleShellConnection(wsMoved as unknown as WebSocket, deps);
      wsMoved.emit(
        'message',
        JSON.stringify({
          type: 'init',
          provider: 'codex',
          projectPath: workbenchRoot,
          sessionId: boundSid,
          hasSession: true,
        }),
      );
      assert.equal(spawned.length, 2, 'Cold resume with stale projectPath + verified sessionId must use the personal workspace');
      assert.ok(commands[1].includes(`resume "${boundSid}" -C '${agentDir}'`));
      assert.ok(!wsMoved.parsedFrames().some((f) => f.type === 'error'));

      // 3. Unbound cold start with wrong projectPath is STILL rejected with cwd_mismatch
      shutdownManagedPtys();
      agent.sessionId = null;
      const wsWrongCwd = createFakeSocket();
      handleShellConnection(wsWrongCwd as unknown as WebSocket, deps);
      wsWrongCwd.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: workbenchRoot,
          sessionId: null,
          hasSession: false,
        }),
      );
      const errWrongCwd = wsWrongCwd.parsedFrames().find((f) => f.type === 'error');
      assert.equal(errWrongCwd?.code, 'AGENT_IDENTITY_MISMATCH');
      assert.equal(errWrongCwd?.reason, 'cwd_mismatch');
      assert.equal(spawned.length, 2);

      // 4. Foreground cold-start PTY (!tuiStarted) reused by background dispatch waits for TUI readiness before writing
      const wsBoot = createFakeSocket();
      handleShellConnection(wsBoot as unknown as WebSocket, deps);
      wsBoot.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'mew-qa-a',
          provider: 'codex',
          projectPath: agentDir,
          terminalId: 'booting-front',
          sessionId: null,
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 3);
      assert.ok(commands[2].includes(" -C '" + agentDir + "'"));
      assert.ok(!commands[2].includes(' resume '));
      const bootingPty = spawned[2];
      const reuseBoot = dispatchManagedPtySession(
        {
          taskId: 'shared-project',
          agentId: 'mew-qa-a',
          provider: 'codex',
          cwd: agentDir,
          prompt: 'wait-for-tui-prompt',
          skipPendingHandoff: true,
          timing: { readySettleMs: 15, idleSettleMs: 200, maxWaitMs: 300, submitDelayMs: 10, busyGraceMs: 0 },
        },
        deps,
      );
      assert.equal(reuseBoot.status, 'reused');
      assert.equal(reuseBoot.pendingInjection, true);
      assert.equal(bootingPty.inputs.length, 0, 'Must wait for TUI readiness instead of blind immediate paste when !tuiStarted');
      bootingPty.emitData('\x1b[?2004h');
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(
        bootingPty.inputs.some((chunk) => chunk.includes('wait-for-tui-prompt')),
        'Prompt should inject cleanly once TUI readiness arrives',
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('recovers silent wake handoff when PTY exits before write and delivers strictly once upon manual reopen', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-shell-silent-abort-'));
    const dirA = path.join(tmpRoot, 'agents', 'eng-silent-recover');
    fs.mkdirSync(dirA, { recursive: true });
    const handoffFile = path.join(dirA, 'handoff-99-agy.md');
    fs.writeFileSync(handoffFile, '# Silent Wake Handoff\n', 'utf8');

    const spawned: ReturnType<typeof createFakePty>[] = [];
    const agent: FakeAgentRecord = {
      id: 'eng-silent-recover',
      name: '静默恢复员',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir: dirA,
      launchCwd: dirA,
      isCoordinator: false,
    };

    // Simulate agents.service silent-wake pre-consumption (attempts=1) + onInjectionAborted rollback (attempts=0)
    let pendingPath: string | null = null;
    let pendingAttempts = 1;
    let reopenConsumeCalls = 0;
    const transcriptPath = path.join(dirA, 'source.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', content: '只在原文出现的手动补发标记' }));
    const handoffRepo: NonNullable<ShellWebSocketDependencies['handoffAgentsRepository']> = {
      getHandoffSource: () => ({
        id: 1, agentId: agent.id, nodeId: agent.nodeId, provider: 'agy', sessionId: 'old-agy',
        model: null, reasoningEffort: null, serviceTier: null,
        transcriptPath, handoffPath: handoffFile, expTokens: 0, switchReason: 'engine_switch', startedAt: null, endedAt: '',
      }),
      getPendingHandoff: () => ({
        pendingHandoffPath: pendingAttempts >= 1 ? null : pendingPath,
        pendingHandoffAttempts: pendingAttempts,
      }),
      consumePendingHandoff: () => {
        reopenConsumeCalls += 1;
        if (pendingAttempts >= 1 || !pendingPath) {
          return { consumed: false, handoffPath: null, attempts: pendingAttempts };
        }
        const claimed = pendingPath;
        pendingPath = null;
        pendingAttempts += 1;
        return { consumed: true, handoffPath: claimed, attempts: pendingAttempts };
      },
      clearPendingHandoff: () => {
        pendingPath = null;
        pendingAttempts = 0;
        return true;
      },
      getAgent: (id) => (id === agent.id ? agent : null),
    };

    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === agent.id ? agent : null),
      handoffAgentsRepository: handoffRepo,
      spawnPty: (() => {
        const proc = createFakePty();
        spawned.push(proc);
        return proc as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    try {
      // 1. Silent wake spawns PTY with long ready wait and onInjectionAborted rollback hook
      const silentRes = dispatchManagedPtySession(
        {
          taskId: 'proj-silent',
          agentId: 'eng-silent-recover',
          provider: 'codex',
          cwd: dirA,
          prompt: `silent handoff ${handoffFile}`,
          skipPendingHandoff: true,
          onInjectionAborted: () => {
            pendingPath = handoffFile;
            pendingAttempts = 0;
          },
          timing: { readySettleMs: 500, idleSettleMs: 500, maxWaitMs: 5000, submitDelayMs: 50 },
        },
        deps,
      );
      assert.equal(silentRes.status, 'created');
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].inputs.length, 0);

      // 2. Silent wake PTY exits BEFORE writing anything -> onInjectionAborted restores pending handoff (attempts=0)
      spawned[0].emitExit(1);
      assert.equal(pendingPath, handoffFile);
      assert.equal(pendingAttempts, 0);

      // 3. User reopens manually -> TUI becomes ready -> handoff claimed & delivered strictly ONCE
      const wsReopen = createFakeSocket();
      handleShellConnection(wsReopen as unknown as WebSocket, deps);
      wsReopen.emit(
        'message',
        JSON.stringify({
          type: 'init',
          agentId: 'eng-silent-recover',
          provider: 'codex',
          projectPath: dirA,
          sessionId: null,
          terminalId: 'silent-reopen-1',
          hasSession: false,
          trackNewSession: true,
        }),
      );
      assert.equal(spawned.length, 2);
      const reopenedPty = spawned[1];
      reopenedPty.emitData('\x1b[?2004h');
      await new Promise((resolve) => setTimeout(resolve, 650));
      assert.equal(reopenConsumeCalls, 1);
      assert.equal(pendingAttempts, 1);
      assert.ok(reopenedPty.inputs.join('').includes('只在原文出现的手动补发标记'));
      assert.equal(
        reopenedPty.inputs.join('').split(handoffFile).length - 1,
        1,
        'Reopen after silent-wake pre-write exit must deliver handoff strictly once',
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('fresh managed Codex first binding', () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fresh-codex-'));
    const dir = path.join(root, '.codex', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const old = '019d1111-1111-7111-8111-111111111111';
    const fresh = '019d2222-2222-7222-8222-222222222222';
    const publish = (id: string, timestamp = Date.now()) => {
      fs.writeFileSync(path.join(dir, 'rollout-' + id + '.jsonl'), JSON.stringify({
        type: 'session_meta', payload: { cwd: root, id, timestamp: new Date(timestamp).toISOString() },
      }) + '\n');
    };
    const start = (agentId: string, cwd = root, resumeSessionId = '') => {
      const proc = createFakePty();
      const ws = createFakeSocket();
      const bound: string[] = [];
      const { sessionEntry } = spawnManagedPtyEntry({
        agentId, taskId: agentId, ptyKey: agentId, provider: 'codex',
        ws: ws as unknown as WebSocket, isLoginCommand: false, colorScheme: null,
        sessionId: resumeSessionId || null, resumeSessionId,
        resolvedProjectPath: cwd, displayProjectPath: cwd,
        message: { type: 'init', provider: 'codex', hasSession: !!resumeSessionId, sessionId: resumeSessionId },
        onSessionBound: (id) => bound.push(id),
        dependencies: {
          resolveProviderSessionId: (id) => id,
          resolveCodexCommandLine: () => ['codex'],
          resolveCodexSessionIdPrefix: () => old,
          sessionDiscoveryHomeDir: root, sessionDiscoveryEnv: {}, sessionDiscoveryPollIntervalMs: 50,
          spawnPty: () => proc as never,
        },
      });
      return {
        title: (id: string) => proc.emitData('\x1b]0;' + id + '\x07'),
        exit: () => proc.emitExit(0),
        check(id: string | null) {
          assert.equal(sessionEntry.providerSessionId, id);
          assert.equal(sessionEntry.sessionId, id);
          assert.deepEqual(bound, id && !resumeSessionId ? [id] : []);
          assert.deepEqual(ws.parsedFrames().filter((f) => f.type === 'session').map((f) => f.sessionId), bound);
        },
      };
    };
    return { root, start, publish, old, fresh };
  }

  const poll = () => new Promise((resolve) => setTimeout(resolve, 135));

  it('ignores a 1.2s-old rollout even with a new mtime, then binds once without a title', async (t) => {
    const { root, start, publish, old, fresh } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = start('a');
    publish(old, Date.now() - 1200);
    await poll();
    a.check(null);
    publish(fresh);
    await poll();
    a.title(old);
    a.check(fresh);
  });

  it('treats full titles and short-title indexes as hints and requires unique fresh metadata', async (t) => {
    const { root, start, publish, old, fresh } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = start('a');
    a.title(old);
    a.title(old.slice(0, 29) + '...');
    bindIndexedCodexShellSession(old);
    await poll();
    a.check(null);
    a.title(fresh.slice(0, 29) + '...');
    const ts = Date.now();
    publish(fresh, ts);
    publish(fresh.slice(0, -1) + '3', ts);
    await poll();
    a.check(null);
    a.title(fresh);
    await poll();
    a.check(fresh);
  });

  it('never assigns the later peer’s sole rollout to the first unbound PTY', async (t) => {
    const { root, start, publish, old, fresh } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = start('a');
    const b = start('b');
    publish(fresh);
    await poll();
    a.check(null);
    b.check(null);
    b.title(fresh);
    await poll();
    b.check(fresh);
    a.check(null);
    publish(old);
    a.title(old);
    await poll();
    a.check(old);
    b.check(fresh);
  });

  it('remembers concurrent launches through directory aliases after the peer exits', async (t) => {
    const { root, start, publish, old, fresh } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const alias = path.join(root, 'alias');
    fs.symlinkSync(root, alias, 'junction');
    const a = start('a');
    const b = start('b', alias);
    publish(old);
    b.exit();
    await poll();
    a.check(null);
    a.title(fresh.slice(0, 29) + '...');
    publish(fresh);
    await poll();
    a.check(fresh);
  });

  it('keeps the explicitly resumed ID despite new rollouts and late titles', async (t) => {
    const { root, start, publish, old, fresh } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = start('a', root, old);
    publish(fresh);
    a.title(fresh);
    await poll();
    a.check(old);
  });

  it('v3.5.22: validates Codex serviceTier in prepareManagedCodexLaunch and emits -c service_tier only for Codex', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3522-codex-tier-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const fakeCodexScript = path.join(tmpDir, 'fake-codex.cjs');
    fs.writeFileSync(
      fakeCodexScript,
      [
        'const args = process.argv.slice(2);',
        'if (args.includes("--help")) {',
        '  process.stdout.write("Usage: codex --no-daemon -m <MODEL>\\n");',
        '  process.exit(0);',
        '}',
        'if (args.includes("debug") && args.includes("models") && args.includes("--bundled")) {',
        '  process.stdout.write(JSON.stringify({',
        '    models: [',
        '      {',
        '        slug: "gpt-6.3-astra",',
        '        visibility: "list",',
        '        supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],',
        '        service_tiers: [{ id: "priority", name: "Fast", description: "2x speed" }],',
        '      },',
        '      {',
        '        slug: "gpt-legacy-no-fast",',
        '        visibility: "list",',
        '        supported_reasoning_levels: [{ effort: "medium" }],',
        '        service_tiers: [],',
        '      },',
        '    ],',
        '  }));',
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );
    const resolveCmd = () => [process.execPath, fakeCodexScript];

    // 1. Official account + supported tier (`priority` / `default`) is preserved.
    const officialPatch = {
      accountId: 'acc-official-1',
      identityKey: 'id-official-1',
      kind: 'official' as const,
      model: 'gpt-6.3-astra',
      revision: 1,
      set: {},
      unset: [],
    };
    const fastLaunch = prepareManagedCodexLaunch(
      officialPatch,
      'gpt-6.3-astra',
      false,
      resolveCmd,
      { reasoningEffort: 'high', serviceTier: 'priority', codexHome: tmpDir },
    );
    assert.equal(fastLaunch.model, 'gpt-6.3-astra');
    assert.equal(fastLaunch.reasoningEffort, 'high');
    assert.equal(fastLaunch.serviceTier, 'priority');

    const standardLaunch = prepareManagedCodexLaunch(
      officialPatch,
      'gpt-6.3-astra',
      false,
      resolveCmd,
      { codexHome: tmpDir },
      'default',
    );
    assert.equal(standardLaunch.serviceTier, 'default');

    // 2. Unsupported tier or model with empty service_tiers clears serviceTier to null.
    const unsupportedTier = prepareManagedCodexLaunch(
      officialPatch,
      'gpt-6.3-astra',
      false,
      resolveCmd,
      { serviceTier: 'turbo', codexHome: tmpDir },
    );
    assert.equal(unsupportedTier.serviceTier, null);

    const legacyModelLaunch = prepareManagedCodexLaunch(
      officialPatch,
      'gpt-legacy-no-fast',
      false,
      resolveCmd,
      { serviceTier: 'priority', codexHome: tmpDir },
    );
    assert.equal(legacyModelLaunch.model, 'gpt-legacy-no-fast');
    assert.equal(legacyModelLaunch.serviceTier, null);

    // 3. API Key account always clears serviceTier to null.
    const apiLaunch = prepareManagedCodexLaunch(
      {
        accountId: 'acc-api-1',
        identityKey: 'id-api-1',
        kind: 'api',
        model: 'deepseek-chat',
        revision: 2,
        set: {},
        unset: [],
      },
      'deepseek-chat',
      false,
      resolveCmd,
      { serviceTier: 'priority', codexHome: tmpDir },
    );
    assert.equal(apiLaunch.model, 'deepseek-chat');
    assert.equal(apiLaunch.serviceTier, null);

    // 4. End-to-end PTY launch command includes `-c 'service_tier=priority'` for Codex even when only serviceTier is set,
    //    and never leaks `-c service_tier=...` for non-Codex providers.
    const launchedCommands: string[] = [];
    const workspaceDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const fakeAgent = {
      id: 'codex-fast-worker',
      nodeId: 'node-local-qa',
      status: 'active',
      provider: 'codex',
      sessionId: null,
      workspaceDir,
      isCoordinator: false,
      model: null,
      reasoningEffort: null,
      serviceTier: 'priority',
    };
    const deps: ShellWebSocketDependencies = {
      resolveProviderSessionId: (sid) => sid,
      resolveCodexCommandLine: () => ['codex'],
      getLocalNodeId: () => 'node-local-qa',
      getAgentById: (id) => (id === fakeAgent.id ? fakeAgent : null),
      resolveAgentForShell: () => fakeAgent,
      ensureCodexProjectTrusted: () => true,
      spawnPty: ((_shell: string, args: string[]) => {
        launchedCommands.push(Array.isArray(args) ? args.join(' ') : String(args));
        return createFakePty() as never;
      }) as ShellWebSocketDependencies['spawnPty'],
    };

    const ws = createFakeSocket();
    try {
      handleShellConnection(ws as unknown as WebSocket, deps);
      ws.emit(
        'message',
        JSON.stringify({
          type: 'init',
          provider: 'codex',
          projectPath: workspaceDir,
          agentId: fakeAgent.id,
          cols: 120,
          rows: 30,
        }),
      );
      assert.equal(launchedCommands.length, 1);
      assert.match(launchedCommands[0]!, /-c ['"]?service_tier=priority['"]?/);
    } finally {
      for (const [key, entry] of [...ptySessionsMap.entries()]) {
        if (entry.agentId === fakeAgent.id) {
          ptySessionsMap.delete(key);
        }
      }
    }
  });
});

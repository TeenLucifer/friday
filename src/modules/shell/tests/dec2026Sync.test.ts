import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import {
  resolveShellInitProjectPath,
  useShellConnection,
} from '@/modules/shell/hooks/useShellConnection';
import {
  createDec2026SyncCoalescer,
  DEC_SYNC_END,
  DEC_SYNC_QUERY,
  DEC_SYNC_START,
} from '@/modules/shell/utils/dec2026Sync';
import type { Project, ProjectSession } from '@/shared/types';

vi.mock('@/modules/shell/utils/socket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getShellWebSocketUrl: () => 'ws://127.0.0.1:3001/shell?token=test',
  };
});

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  emitMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('frontend DEC 2026 sync coalescing and session.provider init handling', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  test('pure coalescer passes normal output synchronously, merges split DEC 2026 chunks, and flushes unclosed frames on timeout', () => {
    vi.useFakeTimers();
    try {
      const emitted: string[] = [];
      const coalescer = createDec2026SyncCoalescer({
        onEmit: (data) => emitted.push(data),
        syncTimeoutMs: 40,
      });

      // Normal output: 0ms synchronous
      coalescer.push('hello');
      expect(emitted).toEqual(['hello']);

      // Split marker + multi-chunk sync frame
      coalescer.push(`before\x1b[?20`);
      expect(emitted).toEqual(['hello', 'before']);
      coalescer.push(`26h\x1b[2Kredraw\x1b[?202`);
      expect(emitted).toEqual(['hello', 'before']);
      coalescer.push('6l');
      expect(emitted).toEqual(['hello', 'before', `${DEC_SYNC_START}\x1b[2Kredraw${DEC_SYNC_END}`]);

      // Unclosed sync frame flushes after 40ms safety timeout
      coalescer.push(`${DEC_SYNC_START}unclosed`);
      expect(emitted).toHaveLength(3);
      vi.advanceTimersByTime(40);
      expect(emitted).toEqual([
        'hello',
        'before',
        `${DEC_SYNC_START}\x1b[2Kredraw${DEC_SYNC_END}`,
        `${DEC_SYNC_START}unclosed`,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('useShellConnection buffers split DEC 2026 WS output frames before terminal.write and sends session.provider in init', () => {
    const writes: string[] = [];
    const terminal = {
      cols: 100,
      rows: 30,
      options: { disableStdin: false },
      element: { clientWidth: 800, clientHeight: 400, style: { visibility: '' } },
      write: (data: string, cb?: () => void) => {
        writes.push(data);
        cb?.();
      },
      resize: vi.fn(),
      refresh: vi.fn(),
      scrollToBottom: vi.fn(),
      reset: vi.fn(),
    } as unknown as Terminal;
    const fitAddon = { fit: vi.fn() } as unknown as FitAddon;

    const project: Project = { projectId: 'p1', displayName: 'workbench', fullPath: '/Users/dev/workbench' };
    // Session carries `provider: 'codex'` WITHOUT `__provider`.
    const session: ProjectSession = {
      id: '01a23bee-9dea-7ca1-a638-edd3a530fbd2',
      summary: '排查 agy 慢速瓶颈',
      provider: 'codex',
    };

    renderHook(() => useShellConnection({
      wsRef: { current: null },
      terminalRef: { current: terminal },
      fitAddonRef: { current: fitAddon },
      selectedProjectRef: { current: project },
      selectedSessionRef: { current: session },
      initialCommandRef: { current: null },
      isPlainShellRef: { current: false },
      bypassPermissionsRef: { current: false },
      isDarkModeRef: { current: true },
      onProcessCompleteRef: { current: null },
      isInitialized: true,
      autoConnect: true,
      isActive: true,
      closeSocket: vi.fn(),
      clearTerminalScreen: vi.fn(),
    }));

    expect(MockWebSocket.instances).toHaveLength(1);
    const socket = MockWebSocket.instances[0];

    act(() => {
      socket.emitOpen();
    });

    // Verify init message carries `provider: 'codex'` (never falls back to global selectedProvider).
    const initFrame = JSON.parse(socket.sent[0]) as { type: string; provider: string; sessionId: string };
    expect(initFrame.type).toBe('init');
    expect(initFrame.provider).toBe('codex');
    expect(initFrame.sessionId).toBe('01a23bee-9dea-7ca1-a638-edd3a530fbd2');

    // Verify split DEC 2026 output frames across 2 WS messages result in a SINGLE terminal.write.
    act(() => {
      socket.emitMessage({ type: 'output', data: `${DEC_SYNC_START}\x1b[2K\r` });
    });
    expect(writes).toEqual([]);

    act(() => {
      socket.emitMessage({ type: 'output', data: `Ink frame content${DEC_SYNC_END}` });
    });
    expect(writes).toEqual([`${DEC_SYNC_START}\x1b[2K\rInk frame content${DEC_SYNC_END}`]);

    // Ordinary output without 2026 writes immediately (0ms).
    act(() => {
      socket.emitMessage({ type: 'output', data: 'echo ok' });
    });
    expect(writes).toEqual([
      `${DEC_SYNC_START}\x1b[2K\rInk frame content${DEC_SYNC_END}`,
      'echo ok',
    ]);

    // Defensive client-side stripping of any leaked DECRQM 2026 query in output or replay frames.
    act(() => {
      socket.emitMessage({ type: 'output', data: 'pre\x1b[?2026' });
      socket.emitMessage({ type: 'output', data: '$ppost' });
      socket.emitMessage({ type: 'replay', data: `history${DEC_SYNC_QUERY}end`, cols: 100, rows: 30 });
    });
    expect(writes).toEqual([
      `${DEC_SYNC_START}\x1b[2K\rInk frame content${DEC_SYNC_END}`,
      'echo ok',
      'pre',
      'post',
      'historyend',
    ]);
  });

  test('useShellConnection forwards optional agentId in /shell init for member terminals (including _friday) and omits it for plain Shell, login/command, and anonymous terminals', () => {
    const makeTerminal = () =>
      ({
        cols: 120,
        rows: 32,
        options: { disableStdin: false },
        element: { clientWidth: 800, clientHeight: 400, style: { visibility: '' } },
        write: vi.fn(),
        resize: vi.fn(),
        refresh: vi.fn(),
        scrollToBottom: vi.fn(),
        reset: vi.fn(),
      }) as unknown as Terminal;
    const fitAddon = { fit: vi.fn() } as unknown as FitAddon;
    const project: Project = { projectId: 'p1', displayName: 'mew-qa-a', fullPath: '/tmp/wb/agents/mew-qa-a' };

    const openInitFrame = (opts: {
      agentId?: string;
      isPlainShell?: boolean;
      initialCommand?: string | null;
      provider?: 'codex' | 'claude' | 'agy';
    }) => {
      const before = MockWebSocket.instances.length;
      const hook = renderHook(() => useShellConnection({
        wsRef: { current: null },
        terminalRef: { current: makeTerminal() },
        fitAddonRef: { current: fitAddon },
        selectedProjectRef: { current: project },
        selectedSessionRef: { current: null },
        initialCommandRef: { current: opts.initialCommand ?? null },
        agentIdRef: { current: opts.agentId },
        providerRef: { current: opts.provider ?? 'codex' },
        isPlainShellRef: { current: Boolean(opts.isPlainShell) },
        bypassPermissionsRef: { current: false },
        isDarkModeRef: { current: false },
        onProcessCompleteRef: { current: null },
        isInitialized: true,
        autoConnect: true,
        isActive: true,
        closeSocket: vi.fn(),
        clearTerminalScreen: vi.fn(),
      }));
      const socket = MockWebSocket.instances[before];
      act(() => {
        socket.emitOpen();
      });
      const frame = JSON.parse(socket.sent[0]) as Record<string, unknown>;
      hook.unmount();
      return frame;
    };

    // 1. Cold-start member terminal sends trimmed agentId.
    const memberFrame = openInitFrame({ agentId: ' mew-qa-a ', provider: 'codex' });
    expect(memberFrame.agentId).toBe('mew-qa-a');
    expect(memberFrame.sessionId).toBeNull();
    expect(memberFrame.hasSession).toBe(false);
    expect(memberFrame.trackNewSession).toBe(true);

    // 2. Underscore-prefixed coordinator ID (`_friday`) is preserved verbatim.
    const coordinatorFrame = openInitFrame({ agentId: '_friday', provider: 'agy' });
    expect(coordinatorFrame.agentId).toBe('_friday');

    // 3. Plain Shell NEVER sends agentId even if a stale ref holds one.
    const plainShellFrame = openInitFrame({ agentId: 'mew-qa-a', isPlainShell: true });
    expect('agentId' in plainShellFrame).toBe(false);
    expect(plainShellFrame.isPlainShell).toBe(true);

    // 4. Login / initialCommand terminal NEVER sends agentId.
    const loginFrame = openInitFrame({ agentId: 'mew-qa-a', initialCommand: 'codex auth login' });
    expect('agentId' in loginFrame).toBe(false);

    // 5. Anonymous terminal (missing or blank agentId) omits agentId key.
    const anonFrame = openInitFrame({ agentId: '   ', provider: 'codex' });
    expect('agentId' in anonFrame).toBe(false);
  });

  test('useShellConnection sends empty projectPath for unbound remote agent with fallback/placeholder project while preserving explicit cwd and plain shell paths', () => {
    const makeTerminal = () =>
      ({
        cols: 120,
        rows: 32,
        options: { disableStdin: false },
        write: vi.fn(),
        resize: vi.fn(),
        refresh: vi.fn(),
        scrollToBottom: vi.fn(),
        reset: vi.fn(),
      }) as unknown as Terminal;
    const fitAddon = { fit: vi.fn() } as unknown as FitAddon;

    const openInitFrameWithProject = (opts: {
      project: Project;
      agentId?: string;
      isPlainShell?: boolean;
      nodeId?: string;
      provider?: 'codex' | 'claude' | 'agy';
    }) => {
      const before = MockWebSocket.instances.length;
      const hook = renderHook(() => useShellConnection({
        wsRef: { current: null },
        terminalRef: { current: makeTerminal() },
        fitAddonRef: { current: fitAddon },
        selectedProjectRef: { current: opts.project },
        selectedSessionRef: { current: null },
        initialCommandRef: { current: null },
        nodeIdRef: { current: opts.nodeId },
        agentIdRef: { current: opts.agentId },
        providerRef: { current: opts.provider ?? 'codex' },
        isPlainShellRef: { current: Boolean(opts.isPlainShell) },
        bypassPermissionsRef: { current: false },
        isDarkModeRef: { current: false },
        onProcessCompleteRef: { current: null },
        isInitialized: true,
        autoConnect: true,
        isActive: true,
        closeSocket: vi.fn(),
        clearTerminalScreen: vi.fn(),
      }));
      const socket = MockWebSocket.instances[before];
      act(() => {
        socket.emitOpen();
      });
      const frame = JSON.parse(socket.sent[0]) as Record<string, unknown>;
      hook.unmount();
      return frame;
    };

    const winFallbackProject: Project = {
      projectId: 'win-wb',
      displayName: 'workbench',
      path: 'D:\\workbench',
      fullPath: 'D:\\workbench',
      nodeId: 'node-win',
      isFallbackProject: true,
    };
    const dotPlaceholderProject: Project = {
      projectId: 'workbench:node-win',
      displayName: '裂空座',
      path: '.',
      fullPath: '.',
      nodeId: 'node-win',
      isFallbackProject: true,
    };
    const explicitRemoteAgentProject: Project = {
      projectId: 'companion:node-win:D:\\workbench\\agents\\agent-e70247',
      displayName: '裂空座',
      path: 'D:\\workbench\\agents\\agent-e70247',
      fullPath: 'D:\\workbench\\agents\\agent-e70247',
      nodeId: 'node-win',
    };
    const explicitLocalAgentProject: Project = {
      projectId: 'companion:local:/Users/dev/workbench/agents/eng-2',
      displayName: '工程 2 号',
      path: '/Users/dev/workbench/agents/eng-2',
      fullPath: '/Users/dev/workbench/agents/eng-2',
      nodeId: 'local',
    };

    // 1. Remote unbound agent with fallback workbenchRoot -> MUST send projectPath: '' (no cwd_mismatch)
    const remoteFallbackFrame = openInitFrameWithProject({
      project: winFallbackProject,
      nodeId: 'node-win',
      agentId: 'agent-e70247',
      provider: 'codex',
    });
    expect(remoteFallbackFrame.agentId).toBe('agent-e70247');
    expect(remoteFallbackFrame.projectPath).toBe('');
    expect(remoteFallbackFrame.sessionId).toBeNull();

    // 2. Remote unbound agent with '.' placeholder -> MUST send projectPath: ''
    const remoteDotFrame = openInitFrameWithProject({
      project: dotPlaceholderProject,
      nodeId: 'node-win',
      agentId: 'agent-e70247',
      provider: 'codex',
    });
    expect(remoteDotFrame.agentId).toBe('agent-e70247');
    expect(remoteDotFrame.projectPath).toBe('');

    // 3. Explicit real agent workspaceDir (remote & local) -> MUST preserve exact projectPath
    const explicitRemoteFrame = openInitFrameWithProject({
      project: explicitRemoteAgentProject,
      nodeId: 'node-win',
      agentId: 'agent-e70247',
      provider: 'codex',
    });
    expect(explicitRemoteFrame.projectPath).toBe('D:\\workbench\\agents\\agent-e70247');

    const explicitLocalFrame = openInitFrameWithProject({
      project: explicitLocalAgentProject,
      nodeId: 'local',
      agentId: 'eng-2',
      provider: 'agy',
    });
    expect(explicitLocalFrame.projectPath).toBe('/Users/dev/workbench/agents/eng-2');

    // 4. Plain Shell & anonymous terminal with fallback workbenchRoot -> STILL send D:\workbench
    const plainShellFrame = openInitFrameWithProject({
      project: winFallbackProject,
      nodeId: 'node-win',
      isPlainShell: true,
    });
    expect(plainShellFrame.projectPath).toBe('D:\\workbench');
    expect('agentId' in plainShellFrame).toBe(false);

    expect(resolveShellInitProjectPath(winFallbackProject, undefined)).toBe('D:\\workbench');
    expect(resolveShellInitProjectPath({ ...dotPlaceholderProject, isFallbackProject: false }, 'agent-e70247')).toBe('');
  });
});

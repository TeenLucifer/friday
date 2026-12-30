import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import Shell from '@/modules/shell/Shell';
import ShellConnectionOverlay from '@/modules/shell/ShellConnectionOverlay';
import {
  isShellHeadlessBusyLock,
  useShellConnection,
  type ShellHeadlessBusyLockInfo,
} from '@/modules/shell/hooks/useShellConnection';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { Project } from '@/shared/types';
import { __resetOverlayStackForTests } from '@/shared/ui/overlayStack';

const LOCAL_NODE_ID = 'node-local-mac';

const shellRuntimeMock = vi.hoisted(() => ({
  result: null as Record<string, unknown> | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/modules/shell/hooks/useShellRuntime', () => ({
  useShellRuntime: () => shellRuntimeMock.result,
}));

vi.mock('@/modules/shell/hooks/useShellImages', () => ({
  useShellImages: () => ({
    status: { busy: false, error: false, message: '' },
    clearStatus: vi.fn(),
  }),
}));

vi.mock('@/modules/shell/ShellContextMenu', () => ({
  default: () => null,
}));

vi.mock('@/modules/shell/TerminalShortcutsPanel', () => ({
  default: () => null,
}));

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close() {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ reason: '' } as CloseEvent);
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  emitMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

const SAMPLE_PROJECT: Project = {
  projectId: 'friday',
  name: 'friday',
  displayName: 'FRIDAY',
  path: '/tmp/friday',
  fullPath: '/tmp/friday',
};

function makeShellRuntimeStub(overrides: Record<string, unknown> = {}) {
  return {
    terminalContainerRef: { current: null },
    terminalRef: { current: null },
    wsRef: { current: null },
    isConnected: true,
    isInitialized: true,
    isConnecting: false,
    hasReceivedOutput: false,
    connectionError: null,
    runtimeNotice: null,
    isScrolledUp: false,
    isClaudeThemeOutdated: false,
    externalLock: null,
    viewportState: null,
    hasViewportMismatch: false,
    connectToShell: vi.fn(),
    retryExternalLock: vi.fn(),
    disconnectFromShell: vi.fn(),
    claimViewport: vi.fn(),
    syncTerminalLayout: vi.fn(),
    scrollToBottom: vi.fn(),
    ...overrides,
  };
}

describe('v3.7.1 Phase 2 Track 4 — Headless busy takeover overlay & useShellConnection', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    localStorage.setItem('auth-token', 'test-shell-token');
    setCurrentSelfPeerId(LOCAL_NODE_ID);
    __resetOverlayStackForTests();
    shellRuntimeMock.result = makeShellRuntimeStub();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.removeItem('auth-token');
    __resetOverlayStackForTests();
    setCurrentSelfPeerId('');
  });

  test('v3.7.2: useShellConnection silently auto-reconnects ONCE with forceRestart: true on legacy headless_busy without popping a blocking modal, and guards against infinite loops', () => {
    vi.stubGlobal('WebSocket', MockWebSocket);

    const wsRef = { current: null as WebSocket | null };
    const terminalStub = {
      cols: 120,
      rows: 36,
      element: { clientWidth: 800, clientHeight: 400, style: { visibility: '' } },
      options: { disableStdin: false },
      write: vi.fn(),
      reset: vi.fn(),
      resize: vi.fn(),
      refresh: vi.fn(),
      scrollToBottom: vi.fn(),
    };
    const terminalRef = { current: terminalStub as unknown as never };
    const fitAddonRef = { current: { fit: vi.fn() } as unknown as never };
    const closeSocket = vi.fn(() => {
      if (wsRef.current) {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    });

    const { result } = renderHook(() =>
      useShellConnection({
        wsRef,
        terminalRef,
        fitAddonRef,
        selectedProjectRef: { current: SAMPLE_PROJECT },
        selectedSessionRef: { current: { id: 'sess-headless-1', provider: 'claude' } as Project['sessions'] extends Array<infer S> ? S : never },
        initialCommandRef: { current: null },
        agentIdRef: { current: 'eng-1' },
        providerRef: { current: 'claude' },
        isPlainShellRef: { current: false },
        bypassPermissionsRef: { current: true },
        isDarkModeRef: { current: false },
        onProcessCompleteRef: { current: null },
        isInitialized: true,
        autoConnect: true,
        closeSocket,
        clearTerminalScreen: vi.fn(),
      }),
    );

    expect(MockWebSocket.instances).toHaveLength(1);
    const firstSock = MockWebSocket.instances[0]!;
    act(() => {
      firstSock.emitOpen();
    });
    expect(firstSock.sent[0]?.type).toBe('init');
    expect(firstSock.sent[0]?.forceRestart).toBe(false);

    // 1. Legacy peer replies with `headless_busy` -> silently auto-reconnects with `forceRestart: true`,
    //    never setting `headlessBusy` or popping up the blocking modal.
    act(() => {
      firstSock.emitMessage({
        type: 'headless_busy',
        agentId: 'eng-1',
        provider: 'claude',
        sessionId: 'sess-headless-1',
        activeChannelId: 'project:alpha',
        message: '工程 1 号正在后台回复项目群消息，接管将中断本轮后台执行。',
      });
      firstSock.close();
    });

    expect(result.current.headlessBusy).toBeNull();
    expect(isShellHeadlessBusyLock(result.current.externalLock)).toBe(false);
    expect(result.current.connectionError).toBeNull();
    expect(MockWebSocket.instances).toHaveLength(2);

    const secondSock = MockWebSocket.instances[1]!;
    act(() => {
      secondSock.emitOpen();
    });
    expect(secondSock.sent[0]?.type).toBe('init');
    expect(secondSock.sent[0]?.forceRestart).toBe(true);
    expect(secondSock.sent[0]?.sessionId).toBe('sess-headless-1');

    // 2. Anti-loop guard: if a stubborn peer STILL returns `headless_busy` after `forceRestart: true`,
    //    do NOT spawn a 3rd socket or pop the headless_busy modal; surface clean error instead.
    act(() => {
      secondSock.emitMessage({
        type: 'headless_busy',
        agentId: 'eng-1',
        provider: 'claude',
        sessionId: 'sess-headless-1',
        activeChannelId: 'project:alpha',
        message: '后台任务尚未释放终端。',
      });
    });

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(result.current.headlessBusy).toBeNull();
    expect(result.current.externalLock).toBeNull();
    expect(result.current.connectionError).toBe('后台任务尚未释放终端。');
    expect(result.current.isConnected).toBe(false);

    // 3. Explicit manual retry resets the single-attempt guard and allows takeover again,
    //    then receiving `output` clears the guard cleanly.
    act(() => {
      result.current.retryExternalLock();
    });
    expect(MockWebSocket.instances).toHaveLength(3);
    const thirdSock = MockWebSocket.instances[2]!;
    act(() => {
      thirdSock.emitOpen();
      thirdSock.emitMessage({ type: 'headless_busy', provider: 'claude', sessionId: 'sess-headless-1' });
    });
    expect(MockWebSocket.instances).toHaveLength(4);
    const fourthSock = MockWebSocket.instances[3]!;
    act(() => {
      fourthSock.emitOpen();
      fourthSock.emitMessage({ type: 'output', data: 'Resumed session\r\n' });
    });
    expect(fourthSock.sent[0]?.forceRestart).toBe(true);
    expect(result.current.hasReceivedOutput).toBe(true);
    expect(result.current.connectionError).toBeNull();
    expect(result.current.headlessBusy).toBeNull();
  });

  test('Shell & ShellConnectionOverlay render headless_busy takeover prompt in both full and minimal (companion drawer) modes', () => {
    const retryExternalLock = vi.fn();
    const headlessBusyLock: ShellHeadlessBusyLockInfo = {
      lockKind: 'headless_busy',
      provider: 'codex',
      sessionId: 'thread-codex-9',
      agentId: 'eng-2',
      activeChannelId: 'project:alpha',
      message: 'Codex 后台任务运行中，接管前需中断当前回合。',
      title: null,
      summary: null,
      lastModifiedAt: null,
    };

    shellRuntimeMock.result = makeShellRuntimeStub({
      externalLock: headlessBusyLock,
      retryExternalLock,
    });

    // 1. Full Shell mode
    const { rerender } = render(
      <Shell selectedProject={SAMPLE_PROJECT} provider="codex" agentId="eng-2" />,
    );
    const overlay = screen.getByTestId('shell-overlay-headless-busy');
    expect(overlay.textContent).toContain('后台任务执行中');
    expect(overlay.textContent).toContain('Codex 后台任务运行中');
    expect(within(overlay).getByTestId('shell-headless-provider-badge').textContent).toBe('Codex');
    expect(screen.queryByTestId('shell-external-lock-overlay')).toBeNull();

    fireEvent.click(screen.getByTestId('shell-headless-takeover-btn'));
    expect(retryExternalLock).toHaveBeenCalledWith({ forceRestart: true });

    fireEvent.click(screen.getByTestId('shell-headless-retry-btn'));
    expect(retryExternalLock).toHaveBeenCalledWith({ forceRestart: false });

    // 2. Minimal (Companion drawer) mode also renders headless_busy overlay!
    retryExternalLock.mockClear();
    rerender(
      <Shell selectedProject={SAMPLE_PROJECT} provider="codex" agentId="eng-2" minimal />,
    );
    expect(screen.getByTestId('shell-overlay-headless-busy')).toBeTruthy();
    fireEvent.click(screen.getByTestId('shell-headless-takeover-btn'));
    expect(retryExternalLock).toHaveBeenCalledWith({ forceRestart: true });

    // 3. Regular external_lock (non-headless) still renders standard shell-external-lock-overlay.
    shellRuntimeMock.result = makeShellRuntimeStub({
      externalLock: {
        provider: 'agy',
        sessionId: 'conv-ext-1',
        message: '外部 AGY 进程正在占用会话',
      },
      retryExternalLock,
    });
    rerender(<Shell selectedProject={SAMPLE_PROJECT} provider="agy" agentId="eng-3" />);
    expect(screen.queryByTestId('shell-overlay-headless-busy')).toBeNull();
    expect(screen.getByTestId('shell-external-lock-overlay')).toBeTruthy();
  });

  test('ShellConnectionOverlay renders clean fallback copy when headlessBusyInfo is omitted', () => {
    const onForceTakeover = vi.fn();
    render(
      <ShellConnectionOverlay
        mode="headless_busy"
        description=""
        loadingLabel="加载中"
        connectLabel="连接"
        connectTitle="连接"
        connectingLabel="连接中"
        onConnect={vi.fn()}
        onForceTakeover={onForceTakeover}
      />,
    );
    const overlay = screen.getByTestId('shell-overlay-headless-busy');
    expect(overlay.textContent).toContain('停止后台并接管终端');
    fireEvent.click(screen.getByTestId('shell-headless-takeover-btn'));
    expect(onForceTakeover).toHaveBeenCalledTimes(1);
  });
});

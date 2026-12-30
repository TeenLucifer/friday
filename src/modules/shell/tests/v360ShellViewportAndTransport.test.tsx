import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import React from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SHELL_HEARTBEAT_INTERVAL_MS,
  SHELL_WAKE_GRACE_MS,
  useShellConnection,
} from '@/modules/shell/hooks/useShellConnection';
import Shell from '@/modules/shell/Shell';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import type { Project, ProjectSession } from '@/shared/types';

vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = { disableStdin: false };
    element = document.createElement('div');
    textarea = document.createElement('textarea');
    buffer = { active: { type: 'normal' as const, baseY: 0, viewportY: 0, length: 1, getLine: () => null } };
    parser = { registerCsiHandler: () => ({ dispose() {} }), registerOscHandler: () => ({ dispose() {} }) };
    loadAddon() {}
    open(container: HTMLElement) {
      container.appendChild(this.element);
    }
    attachCustomKeyEventHandler() {}
    attachCustomWheelEventHandler() {}
    onData() {
      return { dispose() {} };
    }
    onScroll() {
      return { dispose() {} };
    }
    onWriteParsed() {
      return { dispose() {} };
    }
    write(_data: string, cb?: () => void) {
      cb?.();
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    refresh() {}
    reset() {}
    scrollToBottom() {}
    focus() {}
    dispose() {}
    getSelection() {
      return '';
    }
    hasSelection() {
      return false;
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
  },
}));

vi.mock('@xterm/addon-image', () => ({ ImageAddon: class {} }));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss() {}
    dispose() {}
  },
}));
vi.mock('@/modules/shell/utils/mobileTerminalSelection', () => ({
  installMobileTerminalSelection: () => ({ dispose() {} }),
}));
vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    getNodePlatform: () => 'darwin',
    nodes: [],
    selfPeerId: 'local-node',
  }),
}));

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: FakeSocket[] = [];

  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closeCalls = 0;

  constructor() {
    FakeSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = FakeSocket.CLOSED;
    this.closeCalls += 1;
  }

  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  }
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value });

function renderConnectionHook(options?: { autoConnect?: boolean; onSyncLayout?: ReturnType<typeof vi.fn> }) {
  const write = vi.fn((_data: string, cb?: () => void) => cb?.());
  const clearTerminalScreen = vi.fn();
  const wsRef = ref<WebSocket | null>(null);
  const isViewportHeldByOtherRef = ref(false);
  const closeSocket = vi.fn(() => {
    const socket = wsRef.current;
    wsRef.current = null;
    socket?.close();
  });
  const terminal = {
    write,
    cols: 80,
    rows: 24,
    options: { disableStdin: false },
    element: document.createElement('div'),
    resize: vi.fn((cols: number, rows: number) => {
      terminal.cols = cols;
      terminal.rows = rows;
    }),
    refresh: vi.fn(),
    reset: vi.fn(),
    scrollToBottom: vi.fn(),
  };
  const fitAddon = {
    fit: vi.fn(),
    proposeDimensions: () => ({ cols: 80, rows: 24 }),
  };

  const view = renderHook(() =>
    useShellConnection({
      wsRef,
      terminalRef: ref(terminal as unknown as Terminal | null),
      fitAddonRef: ref(fitAddon as unknown as FitAddon | null),
      selectedProjectRef: ref<Project | null | undefined>({ fullPath: '/tmp/work', path: '/tmp/work' } as Project),
      selectedSessionRef: ref<ProjectSession | null | undefined>(null),
      initialCommandRef: ref<string | null | undefined>(null),
      isPlainShellRef: ref(true),
      bypassPermissionsRef: ref(false),
      isDarkModeRef: ref(false),
      onProcessCompleteRef: ref<((exitCode: number) => void) | null | undefined>(null),
      isInitialized: true,
      autoConnect: options?.autoConnect ?? false,
      closeSocket,
      clearTerminalScreen,
      onSyncLayout: options?.onSyncLayout,
      onViewportHeldByOtherChange: (held) => {
        isViewportHeldByOtherRef.current = held;
      },
    }),
  );

  return { view, write, terminal, wsRef, isViewportHeldByOtherRef, closeSocket, clearTerminalScreen };
}

describe('v3.6.0 Shell shared viewport Fit-here, generation guard, and anti-sleep heartbeat', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('suppresses automatic post-replay resize when another window owns PTY viewport and claims explicitly', () => {
    const onSyncLayout = vi.fn();
    const { view, isViewportHeldByOtherRef } = renderConnectionHook({ onSyncLayout });

    act(() => {
      view.result.current.connectToShell();
    });
    const socket = FakeSocket.instances[0]!;
    act(() => {
      socket.onopen?.();
    });

    const initFrame = socket.parsedSent()[0];
    expect(initFrame?.type).toBe('init');
    expect(initFrame?.sharedViewport).toBe(true);
    expect(typeof initFrame?.clientId).toBe('string');

    socket.sent.length = 0;

    // Server reports another window owns a 140x40 viewport, then replays history.
    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'viewport_state',
          ownerClientId: 'win-other',
          isOwner: false,
          cols: 140,
          rows: 40,
          clientCount: 2,
        }),
      });
      socket.onmessage?.({
        data: JSON.stringify({ type: 'replay', data: 'running output', cols: 140, rows: 40 }),
      });
    });

    expect(isViewportHeldByOtherRef.current).toBe(true);
    expect(view.result.current.hasViewportMismatch).toBe(true);
    // Must NOT passively steal resize after replay!
    expect(onSyncLayout).not.toHaveBeenCalled();
    expect(socket.parsedSent().some((f) => f.type === 'resize')).toBe(false);

    // Explicit Fit-here claim invokes onSyncLayout with claimViewport=true.
    act(() => {
      view.result.current.claimViewport();
    });
    expect(isViewportHeldByOtherRef.current).toBe(false);
    expect(onSyncLayout).toHaveBeenCalledWith(
      expect.objectContaining({ forceSendResize: true, claimViewport: true }),
    );
  });

  it('renders light pixel-style Fit-here chip in Shell UI when mismatched and dismisses after claiming', async () => {
    const project = {
      projectId: 'p1',
      name: 'demo',
      displayName: 'demo',
      path: '/tmp/demo',
      fullPath: '/tmp/demo',
    } as Project;

    render(
      <ThemeProvider>
        <Shell selectedProject={project} isPlainShell autoConnect />
      </ThemeProvider>,
    );

    const socket = FakeSocket.instances[0]!;
    expect(socket).toBeTruthy();

    act(() => {
      socket.onopen?.();
      socket.onmessage?.({ data: JSON.stringify({ type: 'output', data: '$ ' }) });
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'viewport_state',
          ownerClientId: 'remote-window',
          isOwner: false,
          cols: 140,
          rows: 42,
          clientCount: 2,
        }),
      });
    });

    const chip = screen.getByTestId('shell-viewport-owner-chip');
    expect(chip.textContent).toContain('由其他窗口控制尺寸');
    expect(chip.textContent).toContain('适应此窗口');

    socket.sent.length = 0;
    fireEvent.click(screen.getByTestId('shell-viewport-fit-btn'));

    // Chip hides immediately on optimistic claim; server broadcasts confirmed ownership.
    expect(screen.queryByTestId('shell-viewport-owner-chip')).toBeNull();
  });

  it('rejects stale events, replay callbacks, and timers from an earlier connectionGeneration', () => {
    vi.useFakeTimers();
    const { view, write } = renderConnectionHook();

    act(() => {
      view.result.current.connectToShell();
    });
    const gen1Socket = FakeSocket.instances[0]!;
    const gen1Number = view.result.current.connectionGeneration;
    const staleOpen = gen1Socket.onopen!;
    const staleMessage = gen1Socket.onmessage!;
    const staleClose = gen1Socket.onclose!;
    const staleError = gen1Socket.onerror!;

    act(() => {
      gen1Socket.onopen?.();
    });

    // Advance to trigger gen1 ping timer so a pong timeout is armed.
    act(() => {
      vi.advanceTimersByTime(SHELL_HEARTBEAT_INTERVAL_MS);
    });
    expect(gen1Socket.parsedSent().some((f) => f.type === 'ping')).toBe(true);

    // Reconnect starts generation 2.
    act(() => {
      view.result.current.retryExternalLock();
    });
    const gen2Socket = FakeSocket.instances[1]!;
    expect(view.result.current.connectionGeneration).toBeGreaterThan(gen1Number);

    act(() => {
      gen2Socket.onopen?.();
      // Replay late gen1 events and expire gen1's old pong timeout window.
      staleOpen();
      staleMessage({ data: JSON.stringify({ type: 'output', data: 'stale gen1 frame' }) });
      staleClose({ code: 1006, reason: 'stale drop' });
      staleError();
      vi.advanceTimersByTime(SHELL_WAKE_GRACE_MS + 5_000);
    });

    // Gen 2 remains healthy and clean!
    expect(view.result.current.isConnected).toBe(true);
    expect(view.result.current.connectionError).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('survives system clock jump / lid-close sleep via wake grace probe and drops dead sockets after grace expires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T10:00:00Z'));

    const { view } = renderConnectionHook({ autoConnect: true });
    const socket = FakeSocket.instances[0]!;
    act(() => {
      socket.onopen?.();
      socket.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'ready$ ' }) });
    });
    socket.sent.length = 0;

    // Simulate OS lid-close sleep jumping wall clock forward by +2 minutes when heartbeat wakes.
    vi.setSystemTime(new Date('2026-12-29T10:02:00Z'));
    act(() => {
      vi.advanceTimersByTime(SHELL_HEARTBEAT_INTERVAL_MS);
    });

    // Must NOT immediately drop connection; sends fresh wake-grace ping instead.
    expect(view.result.current.isConnected).toBe(true);
    expect(socket.parsedSent().some((f) => f.type === 'ping')).toBe(true);

    // Server replies pong inside the 6s wake grace window -> socket stays alive!
    act(() => {
      vi.advanceTimersByTime(SHELL_WAKE_GRACE_MS - 1_000);
      socket.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: Date.now() }) });
      vi.advanceTimersByTime(2_000);
    });
    expect(view.result.current.isConnected).toBe(true);

    // Now simulate visibilitychange wake when server is truly dead (no pong arrives).
    socket.sent.length = 0;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(socket.parsedSent().some((f) => f.type === 'ping')).toBe(true);

    // After SHELL_WAKE_GRACE_MS with zero response, dead socket is closed cleanly.
    act(() => {
      vi.advanceTimersByTime(SHELL_WAKE_GRACE_MS + 100);
    });
    expect(socket.closeCalls).toBeGreaterThanOrEqual(1);
    expect(view.result.current.isConnected).toBe(false);
  });
});

import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import React from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import ShellConnectionOverlay from '@/modules/shell/ShellConnectionOverlay';
import ShellMinimalView from '@/modules/shell/ShellMinimalView';
import type { Project, ProjectSession } from '@/shared/types';

vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];

  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor() {
    FakeSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }
}

const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value });

function renderShellHook() {
  const write = vi.fn();
  const clearTerminalScreen = vi.fn();
  const wsRef = ref<WebSocket | null>(null);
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
    resize: vi.fn(),
    refresh: vi.fn(),
    scrollToBottom: vi.fn(),
  };
  const terminalRef = ref(terminal as unknown as Terminal | null);
  const view = renderHook(() =>
    useShellConnection({
      wsRef,
      terminalRef,
      fitAddonRef: ref({ fit: vi.fn() } as unknown as FitAddon | null),
      selectedProjectRef: ref<Project | null | undefined>({ fullPath: '/tmp/work', path: '/tmp/work' } as Project),
      selectedSessionRef: ref<ProjectSession | null | undefined>(null),
      initialCommandRef: ref<string | null | undefined>(null),
      isPlainShellRef: ref(true),
      bypassPermissionsRef: ref(false),
      isDarkModeRef: ref(true),
      onProcessCompleteRef: ref<((exitCode: number) => void) | null | undefined>(null),
      isInitialized: true,
      autoConnect: false,
      closeSocket,
      clearTerminalScreen,
    }),
  );
  return { view, write, closeSocket };
}

describe('UX-09 Shell connecting / error + retry status feedback', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('tracks hasReceivedOutput and exposes connectionError on error frame / socket error, clearing on retry', () => {
    const { view } = renderShellHook();

    act(() => {
      view.result.current.connectToShell();
    });
    expect(view.result.current.isConnecting).toBe(true);
    expect(view.result.current.hasReceivedOutput).toBe(false);
    expect(view.result.current.connectionError).toBeNull();

    const first = FakeSocket.instances[0]!;
    act(() => {
      first.onopen?.();
    });
    expect(view.result.current.isConnected).toBe(true);
    expect(view.result.current.hasReceivedOutput).toBe(false);

    // Server error frame surfaces connectionError without dropping socket.
    act(() => {
      first.onmessage?.({ data: JSON.stringify({ type: 'error', message: 'Invalid project path' }) });
    });
    expect(view.result.current.connectionError).toBe('Invalid project path');

    // Retry tears down errored socket and opens a clean connection.
    act(() => {
      view.result.current.retryExternalLock();
    });
    expect(view.result.current.connectionError).toBeNull();
    expect(FakeSocket.instances.length).toBe(2);

    const second = FakeSocket.instances[1]!;
    act(() => {
      second.onopen?.();
      second.onmessage?.({ data: JSON.stringify({ type: 'output', data: '$ ' }) });
    });
    expect(view.result.current.hasReceivedOutput).toBe(true);
    expect(view.result.current.connectionError).toBeNull();

    // Socket transport failure reports actionable error message.
    act(() => {
      second.onerror?.();
    });
    assert.ok(view.result.current.connectionError?.includes('无法连接终端服务'));
  });

  it('renders explicit error alert with retry button in ShellConnectionOverlay and supports minimal mode overlays', () => {
    const onRetry = vi.fn();
    const containerRef = React.createRef<HTMLDivElement>();

    render(
      <ShellMinimalView
        terminalContainerRef={containerRef}
        overlay={
          <ShellConnectionOverlay
            mode="error"
            description="连接失败"
            loadingLabel="正在初始化终端…"
            connectLabel="连接终端"
            connectTitle="连接终端"
            connectingLabel="正在连接…"
            errorMessage="PTY spawn failed"
            onConnect={onRetry}
          />
        }
      />,
    );

    const alert = screen.getByTestId('shell-overlay-error');
    assert.ok(alert.textContent?.includes('PTY spawn failed'));
    fireEvent.click(screen.getByTestId('shell-retry-btn'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

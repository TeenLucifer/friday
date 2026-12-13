import { act, renderHook } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import type { Project, ProjectSession } from '@/shared/types';

// Only the URL builder is stubbed: it reads a stored auth token and would bail
// before a socket is ever constructed. `parseShellMessage` stays real, because
// what is under test is how a parsed frame is dispatched.
vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;

  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor() {
    FakeSocket.last = this;
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }
}

const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value });

function renderConnection() {
  const write = vi.fn();
  const clearTerminalScreen = vi.fn();
  const wsRef = ref<WebSocket | null>(null);
  const closeSocket = vi.fn(() => { const socket = wsRef.current; wsRef.current = null; socket?.close(); });
  const terminal = { write, cols: 80, rows: 24, options: { disableStdin: false }, element: document.createElement('div'), resize: vi.fn(), refresh: vi.fn() };
  const terminalRef = ref(terminal as unknown as Terminal | null);
  const options = {
    wsRef, terminalRef, terminalIdRef: ref<string | undefined>(undefined),
    fitAddonRef: ref({ fit: vi.fn() } as unknown as FitAddon | null),
    selectedProjectRef: ref<Project | null | undefined>({ fullPath: '/tmp/gone', path: '/tmp/gone' } as Project),
    selectedSessionRef: ref<ProjectSession | null | undefined>(null),
    initialCommandRef: ref<string | null | undefined>(null),
    isPlainShellRef: ref(false), bypassPermissionsRef: ref(false), isDarkModeRef: ref(true),
    onProcessCompleteRef: ref<((exitCode: number) => void) | null | undefined>(null),
    isInitialized: true, autoConnect: false, closeSocket, clearTerminalScreen,
  };
  const view = renderHook(() => useShellConnection(options));

  act(() => {
    view.result.current.connectToShell();
  });
  act(() => {
    FakeSocket.last?.onopen?.();
  });

  return { view, write, terminal, wsRef, options, clearTerminalScreen, closeSocket, socket: FakeSocket.last! };
}

describe('shell socket error frames', () => {
  beforeEach(() => {
    FakeSocket.last = null;
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not close a Neovim pane when the document contains a process exit message', () => {
    const { options, socket } = renderConnection();
    options.terminalIdRef.current = 'ed-test';
    options.isPlainShellRef.current = true;
    const complete = vi.fn();
    options.onProcessCompleteRef.current = complete;
    const output = (data: string) => act(() => socket.onmessage?.({ data: JSON.stringify({ type: 'output', data }) }));
    output('Process exited with code 0');
    output('log: Process exited with code 42');
    expect(complete).not.toHaveBeenCalled();
    output('\r\n\x1b[33mProcess exited with code 0\x1b[0m\r\n');
    expect(complete).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('writes the server error into the terminal instead of dropping it', () => {
    const { write, socket } = renderConnection();

    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'Invalid project path' }),
      });
    });

    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toContain('Invalid project path');
  });

  it('keeps the socket open so the message it just wrote is not cleared', () => {
    const { clearTerminalScreen, closeSocket, socket } = renderConnection();

    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'Invalid session ID' }),
      });
    });

    expect(clearTerminalScreen).not.toHaveBeenCalled();
    expect(closeSocket).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(1);
  });

  it('falls back to a generic label when the frame carries no message', () => {
    const { write, socket } = renderConnection();

    act(() => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'error' }) });
    });

    expect(write.mock.calls[0][0]).toContain('Shell error');
  });

  it('still writes plain output frames unchanged', () => {
    const { write, socket } = renderConnection();

    act(() => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'hello' }) });
    });

    expect(write).toHaveBeenCalledWith('hello');
  });

  it('replays history without stdin feedback or intermediate painting, then restores live input', () => {
    const { write, terminal, socket } = renderConnection();
    socket.sent.length = 0;
    const data = '\x1b[c\x1b]10;?\x07\x1b]11;?\x07history';
    act(() => socket.onmessage?.({ data: JSON.stringify({ type: 'replay', data, cols: 120, rows: 40 }) }));
    expect(terminal.options.disableStdin).toBe(true);
    expect(terminal.element.style.visibility).toBe('hidden');
    expect(terminal.resize).toHaveBeenCalledWith(120, 40);
    expect(write.mock.calls[0][0]).toBe(data);
    act(() => write.mock.calls[0][1]());
    expect(terminal.options.disableStdin).toBe(false);
    expect(terminal.element.style.visibility).toBe('');
    expect(terminal.refresh).toHaveBeenCalledOnce();
    expect(socket.sent.map((frame) => JSON.parse(frame).type)).toEqual(['resize']);
  });

  it('only the newest replay may re-enable stdin while earlier output is still queued', () => {
    const { write, terminal, socket } = renderConnection();
    act(() => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'replay', data: 'first' }) });
      socket.onmessage?.({ data: JSON.stringify({ type: 'replay', data: 'second' }) });
      write.mock.calls[0][1]();
    });
    expect(terminal.options.disableStdin).toBe(true);
    act(() => write.mock.calls[1][1]());
    expect(terminal.options.disableStdin).toBe(false);
    expect(terminal.refresh).toHaveBeenCalledOnce();
  });

  it('asks an idle Codex to repaint after same-size replay without sending keystrokes', () => {
    vi.useFakeTimers();
    const { options, terminal, write, socket } = renderConnection();
    socket.sent.length = 0;
    options.selectedSessionRef.current = { id: 'codex-thread', __provider: 'codex' } as ProjectSession;
    act(() => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'replay', data: 'history', cols: 80, rows: 24 }) });
      write.mock.calls[0][1]();
    });
    expect(socket.sent.map(frame => JSON.parse(frame))).toEqual([{ type: 'resize', cols: 81, rows: 24 }]);
    act(() => vi.advanceTimersByTime(50));
    expect(socket.sent.map(frame => JSON.parse(frame))).toEqual([
      { type: 'resize', cols: 81, rows: 24 }, { type: 'resize', cols: 80, rows: 24 },
    ]);
    expect(terminal.options.disableStdin).toBe(false);
    vi.useRealTimers();
  });

  it('a delayed repaint cannot resize a detached terminal', () => {
    vi.useFakeTimers();
    const { options, write, socket } = renderConnection();
    socket.sent.length = 0;
    options.selectedSessionRef.current = { id: 'codex-thread', __provider: 'codex' } as ProjectSession;
    act(() => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'replay', data: 'history', cols: 80, rows: 24 }) });
      write.mock.calls[0][1]();
      socket.onclose?.();
      vi.advanceTimersByTime(50);
    });
    expect(socket.sent.map(frame => JSON.parse(frame))).toEqual([{ type: 'resize', cols: 81, rows: 24 }]);
    vi.useRealTimers();
  });

  it('late events and delayed init from a detached socket cannot write or clear the current terminal', () => {
    vi.useFakeTimers();
    const { view, write, clearTerminalScreen, socket: old } = renderConnection();
    old.sent.length = 0;
    const callbacks = { open: old.onopen!, message: old.onmessage!, close: old.onclose!, error: old.onerror! };
    act(() => view.result.current.disconnectFromShell());
    clearTerminalScreen.mockClear();
    act(() => view.result.current.connectToShell());
    const current = FakeSocket.last!;
    act(() => {
      current.onopen?.();
      callbacks.open();
      callbacks.message({ data: JSON.stringify({ type: 'output', data: 'stale output' }) });
      callbacks.close();
      callbacks.error();
      vi.advanceTimersByTime(1000);
    });
    expect(view.result.current.isConnected).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(clearTerminalScreen).not.toHaveBeenCalled();
    expect(old.sent).toEqual([]);
    expect(current.sent.map((frame) => JSON.parse(frame).type)).toEqual(['init']);
  });

  it('a network disconnect retains the last terminal screen', () => {
    const { socket, clearTerminalScreen } = renderConnection();
    act(() => socket.onclose?.());
    expect(clearTerminalScreen).not.toHaveBeenCalled();
  });
});

import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import React from 'react';
import { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import { useShellTerminal } from '@/modules/shell/hooks/useShellTerminal';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import type { Project } from '@/shared/types';

type MockBuffer = {
  type: 'normal' | 'alternate';
  baseY: number;
  viewportY: number;
};

type MockCsiRegistration = {
  id: { prefix?: string; intermediates?: string; final: string };
  callback: (params: (number | number[])[]) => boolean | Promise<boolean>;
};

type MockTerminalInstance = {
  cols: number;
  rows: number;
  element: HTMLDivElement;
  viewport: HTMLDivElement;
  buffer: { active: MockBuffer };
  wheelHandler?: (event: WheelEvent) => boolean;
  scrollListeners: Array<() => void>;
  writeParsedListeners: Array<() => void>;
  csiHandlers: MockCsiRegistration[];
  scrollToBottomCalls: number;
  scrollToLineCalls: number[];
  scrollLinesCalls: number[];
  written: string[];
  viewportRefreshCalls: number;
};

const { mockTerminals, webglStats } = vi.hoisted(() => ({
  mockTerminals: [] as MockTerminalInstance[],
  webglStats: { created: 0, disposed: 0 },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 100;
    rows = 30;
    options: Record<string, unknown>;
    element: HTMLDivElement;
    viewport: HTMLDivElement;
    textarea = document.createElement('textarea');
    buffer = { active: { type: 'normal' as const, baseY: 200, viewportY: 200 } };
    wheelHandler?: (event: WheelEvent) => boolean;
    scrollListeners: Array<() => void> = [];
    writeParsedListeners: Array<() => void> = [];
    csiHandlers: MockCsiRegistration[] = [];
    scrollToBottomCalls = 0;
    scrollToLineCalls: number[] = [];
    scrollLinesCalls: number[] = [];
    written: string[] = [];
    viewportRefreshCalls = 0;
    parser = {
      registerCsiHandler: (
        id: { prefix?: string; intermediates?: string; final: string },
        callback: (params: (number | number[])[]) => boolean | Promise<boolean>,
      ) => {
        this.csiHandlers.push({ id, callback });
        return { dispose() {} };
      },
    };
    _core = {
      viewport: {
        _refresh: () => {
          this.viewportRefreshCalls += 1;
        },
      },
    };

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      this.element = document.createElement('div');
      this.element.className = 'xterm';
      this.viewport = document.createElement('div');
      this.viewport.className = 'xterm-viewport';
      Object.defineProperty(this.viewport, 'scrollHeight', { value: 3680, configurable: true });
      Object.defineProperty(this.viewport, 'clientHeight', { value: 480, configurable: true });
      this.viewport.scrollTop = 3200;
      const screen = document.createElement('div');
      screen.className = 'xterm-screen';
      screen.getBoundingClientRect = () => ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 800,
        bottom: 480,
        width: 800,
        height: 480,
        toJSON: () => ({}),
      });
      this.element.appendChild(this.viewport);
      this.element.appendChild(screen);
      this.element.appendChild(this.textarea);
      mockTerminals.push(this as unknown as MockTerminalInstance);
    }

    loadAddon() {}
    open(container: HTMLElement) {
      container.appendChild(this.element);
    }
    attachCustomKeyEventHandler() {}
    attachCustomWheelEventHandler(handler: (event: WheelEvent) => boolean) {
      this.wheelHandler = handler;
    }
    onData() {
      return { dispose() {} };
    }
    onScroll(listener: () => void) {
      this.scrollListeners.push(listener);
      return { dispose() {} };
    }
    onWriteParsed(listener: () => void) {
      this.writeParsedListeners.push(listener);
      return { dispose() {} };
    }
    scrollLines(amount: number) {
      this.scrollLinesCalls.push(amount);
      const next = Math.max(0, Math.min(this.buffer.active.baseY, this.buffer.active.viewportY + amount));
      if (next !== this.buffer.active.viewportY) {
        this.buffer.active.viewportY = next;
        this.viewport.scrollTop = next * 16;
        for (const listener of this.scrollListeners) listener();
      }
    }
    scrollToBottom() {
      this.scrollToBottomCalls += 1;
      if (this.buffer.active.viewportY !== this.buffer.active.baseY) {
        this.buffer.active.viewportY = this.buffer.active.baseY;
      }
    }
    scrollToLine(line: number) {
      this.scrollToLineCalls.push(line);
      this.buffer.active.viewportY = Math.max(0, Math.min(this.buffer.active.baseY, line));
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    write(data: string, callback?: () => void) {
      this.written.push(data);
      callback?.();
    }
    getSelection() {
      return '';
    }
    hasSelection() {
      return false;
    }
    refresh() {}
    reset() {}
    dispose() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@xterm/addon-clipboard', () => ({ ClipboardAddon: class {} }));
vi.mock('@xterm/addon-image', () => ({ ImageAddon: class {} }));
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() {
      webglStats.created += 1;
    }
    onContextLoss() {}
    dispose() {
      webglStats.disposed += 1;
    }
  },
}));
vi.mock('@/modules/shell/utils/mobileTerminalSelection', () => ({
  installMobileTerminalSelection: () => ({ dispose() {} }),
}));
vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static last: FakeWebSocket | null = null;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor() {
    FakeWebSocket.last = this;
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }
}

const project = {
  projectId: 'workbench',
  name: 'workbench',
  displayName: 'workbench',
  path: 'D:\\workbench',
  fullPath: 'D:\\workbench',
} as Project;

const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(ThemeProvider, null, children);

function mountShellTerminal(initialActive = true, socket: WebSocket | null = null) {
  const container = document.createElement('div');
  Object.defineProperty(container, 'clientWidth', { value: 900, configurable: true });
  Object.defineProperty(container, 'clientHeight', { value: 480, configurable: true });
  document.body.appendChild(container);

  // Match useShellRuntime's stable callback so rerenders cannot dispose the test PTY.
  const closeSocket = vi.fn();
  const view = renderHook(
    ({ isActive }: { isActive: boolean }) => {
      const terminalContainerRef = React.useRef<HTMLDivElement>(container);
      const terminalRef = React.useRef<Terminal | null>(null);
      const fitAddonRef = React.useRef<FitAddon | null>(null);
      const wsRef = React.useRef<WebSocket | null>(socket);

      return useShellTerminal({
        terminalContainerRef,
        terminalRef,
        fitAddonRef,
        wsRef,
        selectedProject: project,
        minimal: false,
        isRestarting: false,
        isActive,
        closeSocket,
      });
    },
    { wrapper, initialProps: { isActive: initialActive } },
  );

  return { ...view, container, terminal: mockTerminals[mockTerminals.length - 1] };
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  mockTerminals.length = 0;
  webglStats.created = 0;
  webglStats.disposed = 0;
  FakeWebSocket.last = null;
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('syncTerminalLayout reconciles .xterm-viewport.scrollTop and refreshes internal viewport after tab detach', () => {
  const { result, terminal } = mountShellTerminal();

  terminal.viewport.scrollTop = 0;
  const refreshesBefore = terminal.viewportRefreshCalls;

  act(() => {
    result.current.syncTerminalLayout({ forceSendResize: true });
  });

  assert.equal(terminal.viewport.scrollTop, 3200);
  assert.ok(terminal.viewportRefreshCalls > refreshesBefore);
});

test('capture-phase wheel rescues a detached scrollTop=0 before xterm processes the wheel delta', () => {
  const { terminal } = mountShellTerminal();

  let scrollTopSeenByXterm = -1;
  terminal.element.addEventListener('wheel', () => {
    scrollTopSeenByXterm = terminal.viewport.scrollTop;
  });

  terminal.viewport.scrollTop = 0;

  terminal.element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));

  assert.equal(scrollTopSeenByXterm, 3200);
});

test('custom wheel handler accumulates sub-row macOS trackpad deltas smoothly and updates isScrolledUp', () => {
  const { result, terminal } = mountShellTerminal();

  assert.ok(terminal.wheelHandler);
  // Row height is 480 / 30 = 16px. Four -5px trackpad ticks total -20px -> -1 line with -4px remainder.
  for (let i = 0; i < 3; i += 1) {
    act(() => {
      const handled = terminal.wheelHandler!(new WheelEvent('wheel', { deltaY: -5, deltaMode: 0, cancelable: true }));
      assert.equal(handled, false);
    });
  }
  assert.deepEqual(terminal.scrollLinesCalls, []);

  act(() => {
    terminal.wheelHandler!(new WheelEvent('wheel', { deltaY: -5, deltaMode: 0, cancelable: true }));
  });
  assert.deepEqual(terminal.scrollLinesCalls, [-1]);
  assert.equal(terminal.buffer.active.viewportY, 199);

  // Scrolling up further shows the scroll-to-bottom indicator immediately.
  act(() => {
    terminal.wheelHandler!(new WheelEvent('wheel', { deltaY: -160, deltaMode: 0, cancelable: true }));
  });
  assert.equal(terminal.buffer.active.viewportY, 189);
  assert.equal(result.current.isScrolledUp, true);

  // Scrolling down reaches the exact bottom cleanly.
  act(() => {
    terminal.wheelHandler!(new WheelEvent('wheel', { deltaY: 320, deltaMode: 0, cancelable: true }));
  });
  assert.equal(terminal.buffer.active.viewportY, 200);
  assert.equal(result.current.isScrolledUp, false);
});

test('phantom non-user scroll reset to top heals back to bottom instead of trapping at row 0', () => {
  const { terminal } = mountShellTerminal();

  // Simulate browser firing a scroll event at row 0 without any user scroll interaction while pinned to bottom.
  terminal.buffer.active.viewportY = 0;
  terminal.viewport.scrollTop = 0;

  act(() => {
    terminal.viewport.dispatchEvent(new Event('scroll'));
  });

  assert.equal(terminal.buffer.active.viewportY, 200);
  assert.equal(terminal.viewport.scrollTop, 3200);
});

test('WebglAddon attaches only when active and releases context when hidden in Dockview', () => {
  const { rerender } = mountShellTerminal(true);

  assert.equal(webglStats.created, 1);
  assert.equal(webglStats.disposed, 0);

  rerender({ isActive: false });
  assert.equal(webglStats.disposed, 1);

  rerender({ isActive: true });
  assert.equal(webglStats.created, 2);
});

test('useShellConnection buffers output while hidden and flushes it once the tab becomes active', async () => {
  const terminal = {
    cols: 100,
    rows: 30,
    element: document.createElement('div'),
    options: { disableStdin: false },
    written: [] as string[],
    write(data: string, cb?: () => void) {
      this.written.push(data);
      cb?.();
    },
    refresh: vi.fn(),
    reset: vi.fn(),
    resize: vi.fn(),
    scrollToBottom: vi.fn(),
  };
  document.body.appendChild(terminal.element);
  const onSyncLayout = vi.fn();

  const { rerender } = renderHook(
    ({ isActive }: { isActive: boolean }) =>
      useShellConnection({
        wsRef: React.useRef<WebSocket | null>(null),
        terminalRef: React.useRef<Terminal | null>(terminal as unknown as Terminal),
        fitAddonRef: React.useRef<FitAddon | null>({ fit: vi.fn() } as unknown as FitAddon),
        selectedProjectRef: React.useRef<Project | null | undefined>(project),
        selectedSessionRef: React.useRef(null),
        initialCommandRef: React.useRef(null),
        isPlainShellRef: React.useRef(true),
        bypassPermissionsRef: React.useRef(false),
        isDarkModeRef: React.useRef(true),
        onProcessCompleteRef: React.useRef(null),
        isInitialized: true,
        autoConnect: true,
        isActive,
        closeSocket: vi.fn(),
        clearTerminalScreen: vi.fn(),
        onSyncLayout,
      }),
    { initialProps: { isActive: false } },
  );

  assert.ok(FakeWebSocket.last);
  act(() => {
    FakeWebSocket.last!.onopen?.();
    FakeWebSocket.last!.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'line-1\r\n' }) });
    FakeWebSocket.last!.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'line-2\r\n' }) });
  });

  // Output arriving while hidden must not write into the detached/zero-height xterm instance.
  assert.deepEqual(terminal.written, []);

  // Switching back to the tab flushes buffered output cleanly and triggers layout sync.
  rerender({ isActive: true });
  await act(async () => {
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
  });

  assert.deepEqual(terminal.written, ['line-1\r\nline-2\r\n']);
  assert.equal(onSyncLayout.mock.calls.length, 1);
});

test('useShellTerminal swallows DECRQM 2026 CSI queries and avoids viewport refresh thrash on alternate buffer writes', () => {
  const { terminal } = mountShellTerminal();

  const decrqmHandler = terminal.csiHandlers.find(
    (entry) => entry.id.prefix === '?' && entry.id.intermediates === '$' && entry.id.final === 'p',
  );
  assert.ok(decrqmHandler, 'expected fallback CSI handler for DECRQM');
  assert.equal(decrqmHandler.callback([2026]), true);
  assert.equal(decrqmHandler.callback([2004]), false);

  // Alternate screen writes must never force DOM viewport _refresh or scrollToBottom jitter.
  terminal.buffer.active = { type: 'alternate', baseY: 0, viewportY: 0 };
  const refreshesBefore = terminal.viewportRefreshCalls;
  const scrollToBottomBefore = terminal.scrollToBottomCalls;
  act(() => {
    for (const listener of terminal.writeParsedListeners) listener();
  });
  assert.equal(terminal.viewportRefreshCalls, refreshesBefore);
  assert.equal(terminal.scrollToBottomCalls, scrollToBottomBefore);
});

test('split container reflows fit the same terminal and send the final visible PTY size without window resize', () => {
  vi.useFakeTimers();
  try {
    let notify = () => {};
    vi.stubGlobal('ResizeObserver', class extends ResizeObserverStub {
      constructor(callback: () => void) { super(); notify = callback; }
    });
    const socket = new FakeWebSocket();
    const { container, terminal, unmount } = mountShellTerminal(true, socket as unknown as WebSocket);
    const fit = vi.spyOn(FitAddon.prototype, 'fit').mockImplementation(() => {
      terminal.cols = Math.floor(container.clientWidth / 9);
      terminal.rows = Math.floor(container.clientHeight / 16);
    });
    const resize = (width: number, height: number) => {
      Object.defineProperty(container, 'clientWidth', { value: width });
      Object.defineProperty(container, 'clientHeight', { value: height });
      act(() => notify());
    };
    const settle = () => act(() => { vi.advanceTimersByTime(500); });
    settle();
    socket.sent.length = 0;
    fit.mockClear();
    resize(450, 480);
    resize(540, 480);
    settle();
    resize(900, 240);
    settle();
    resize(0, 0);
    settle();
    resize(900, 480);
    settle();
    assert.equal(mockTerminals.length, 1);
    assert.equal(fit.mock.calls.length, 3);
    assert.deepEqual(socket.sent.map((frame) => JSON.parse(frame)), [
      { type: 'resize', cols: 60, rows: 30 },
      { type: 'resize', cols: 100, rows: 15 },
      { type: 'resize', cols: 100, rows: 30 },
    ]);

    // At 60 Hz a trailing-only timer never fires during the gesture.
    const drag = (columns: boolean) => {
      for (let step = 1; step <= 32; step += 1) {
        resize(columns ? 900 - step * 9 : 900, columns ? 480 : 480 - step * 8);
        act(() => { vi.advanceTimersByTime(16); });
      }
    };
    socket.sent.length = 0;
    drag(true);
    assert.equal(socket.sent.length, 0, 'ordinary terminal keeps its original debounce');
    settle();
    assert.equal(socket.sent.length, 1);
    resize(900, 480);
    settle();
    container.dataset.shellResize = 'continuous';
    for (const columns of [true, false]) {
      socket.sent.length = 0;
      drag(columns);
      const samples = socket.sent.map((frame) => JSON.parse(frame));
      assert.ok(samples.length >= 3 && samples.length < 32, 'split PTY gets bounded intermediate sizes');
      assert.ok(new Set(samples.map((frame) => columns ? frame.cols : frame.rows)).size >= 3);
      settle();
      assert.deepEqual(JSON.parse(socket.sent.at(-1)!), {
        type: 'resize', cols: columns ? 68 : 100, rows: columns ? 30 : 14,
      });
      assert.equal(terminal.cols, columns ? 68 : 100);
      assert.equal(terminal.rows, columns ? 30 : 14);
    }
    assert.equal(mockTerminals.length, 1);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import Shell from '@/modules/shell/Shell';
import ShellContextMenu from '@/modules/shell/ShellContextMenu';
import type * as ShellRuntimeModule from '@/modules/shell/hooks/useShellRuntime';
import { parseOsc52WritePayload, useShellTerminal } from '@/modules/shell/hooks/useShellTerminal';

const mocks = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn(async () => true),
  useShellRuntimeSpy: vi.fn(),
  lastTerminal: null as {
    hasSelection: ReturnType<typeof vi.fn>;
    getSelection: ReturnType<typeof vi.fn>;
    clearSelection: ReturnType<typeof vi.fn>;
    input: ReturnType<typeof vi.fn>;
    oscHandlers: Map<number, (data: string) => boolean>;
    keyHandler: ((event: KeyboardEvent) => boolean) | null;
  } | null,
}));

vi.mock('@/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    copyTextToClipboard: mocks.copyTextToClipboard,
  };
});

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: true, themeMode: 'dark', setThemeMode: vi.fn() }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [{ id: 'local', platform: 'darwin' }],
    getNodePlatform: () => 'darwin',
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));

vi.mock('@xterm/addon-image', () => ({
  ImageAddon: class {},
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    dispose = vi.fn();
    onContextLoss = vi.fn();
  },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    element: HTMLElement | null = null;
    textarea: HTMLTextAreaElement | null = null;
    buffer = { active: { type: 'normal', baseY: 0, viewportY: 0, length: 24, cursorY: 0, getLine: () => null } };
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => '');
    clearSelection = vi.fn();
    input = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    reset = vi.fn();
    refresh = vi.fn();
    loadAddon = vi.fn();
    oscHandlers = new Map<number, (data: string) => boolean>();
    keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
    parser = {
      registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
      registerOscHandler: vi.fn((ident: number, cb: (data: string) => boolean) => {
        this.oscHandlers.set(ident, cb);
        return { dispose: vi.fn() };
      }),
    };
    constructor() {
      mocks.lastTerminal = this;
    }
    open(container: HTMLElement) {
      const root = document.createElement('div');
      root.className = 'xterm';
      const screenEl = document.createElement('div');
      screenEl.className = 'xterm-screen';
      const textarea = document.createElement('textarea');
      root.appendChild(screenEl);
      root.appendChild(textarea);
      container.appendChild(root);
      this.element = root;
      this.textarea = textarea;
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    attachCustomWheelEventHandler = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onScroll = vi.fn(() => ({ dispose: vi.fn() }));
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    onWriteParsed = vi.fn(() => ({ dispose: vi.fn() }));
    registerLinkProvider = vi.fn(() => ({ dispose: vi.fn() }));
  },
}));

vi.mock('@/modules/shell/hooks/useShellRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof ShellRuntimeModule>();
  return {
    ...actual,
    useShellRuntime: (options: Parameters<typeof ShellRuntimeModule.useShellRuntime>[0]) => {
      mocks.useShellRuntimeSpy(options);
      return {
        terminalContainerRef: { current: null },
        terminalRef: { current: null },
        wsRef: { current: null },
        isConnected: false,
        isInitialized: false,
        isConnecting: false,
        hasReceivedOutput: false,
        connectionError: null,
        runtimeNotice: null,
        isScrolledUp: false,
        isClaudeThemeOutdated: false,
        externalLock: null,
        connectToShell: vi.fn(),
        retryExternalLock: vi.fn(),
        disconnectFromShell: vi.fn(),
        syncTerminalLayout: vi.fn(),
        scrollToBottom: vi.fn(),
      };
    },
  };
});

describe('v3.5.21 Track 2: Neovim Visual copy, right-click isolation, write-only OSC 52, and Claude bypassPermissions default', () => {
  beforeEach(() => {
    mocks.copyTextToClipboard.mockClear();
    mocks.useShellRuntimeSpy.mockClear();
    mocks.lastTerminal = null;
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      clipboard: {
        readText: vi.fn(async () => 'TOP_SECRET_CLIPBOARD'),
        writeText: vi.fn(async () => undefined),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('ShellContextMenu stops normal right-click mousedown/mouseup before xterm while keeping Shift+Right-Click pass-through', () => {
    const containerRef = createRef<HTMLDivElement>();
    const terminalRef = {
      current: {
        getSelection: () => '',
        paste: vi.fn(),
        selectAll: vi.fn(),
        clear: vi.fn(),
        focus: vi.fn(),
        options: { disableStdin: false },
      } as unknown as Terminal,
    };

    render(
      <>
        <div ref={containerRef}>
          <div data-testid="fake-xterm-screen" />
        </div>
        <ShellContextMenu containerRef={containerRef} terminalRef={terminalRef} />
      </>,
    );

    const xtermScreen = screen.getByTestId('fake-xterm-screen');
    const seenDown = vi.fn();
    const seenUp = vi.fn();
    xtermScreen.addEventListener('mousedown', seenDown);
    xtermScreen.addEventListener('mouseup', seenUp);

    // Normal right-click (button=2, shiftKey=false) MUST NOT reach xterm mouse-reporting listeners,
    // and MUST NOT preventDefault on mousedown so browser still dispatches contextmenu.
    const normalDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
    const normalUp = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 2 });
    act(() => {
      xtermScreen.dispatchEvent(normalDown);
      xtermScreen.dispatchEvent(normalUp);
    });
    expect(seenDown).not.toHaveBeenCalled();
    expect(seenUp).not.toHaveBeenCalled();
    expect(normalDown.defaultPrevented).toBe(false);

    // Shift+Right-Click MUST still reach xterm / TUI cleanly.
    const shiftDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2, shiftKey: true });
    const shiftUp = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 2, shiftKey: true });
    act(() => {
      xtermScreen.dispatchEvent(shiftDown);
      xtermScreen.dispatchEvent(shiftUp);
    });
    expect(seenDown).toHaveBeenCalledTimes(1);
    expect(seenUp).toHaveBeenCalledTimes(1);
  });

  test('ShellContextMenu reads fallback Neovim Visual selection when xterm selection is empty, enables Copy, and discards stale late replies', async () => {
    const containerRef = createRef<HTMLDivElement>();
    let xtermSelection = '';
    const terminalRef = {
      current: {
        getSelection: () => xtermSelection,
        paste: vi.fn(),
        selectAll: vi.fn(),
        clear: vi.fn(),
        focus: vi.fn(),
        options: { disableStdin: false },
      } as unknown as Terminal,
    };

    let resolveFirst: ((val: string | null) => void) | null = null;
    const readFallback = vi.fn<() => Promise<string | null>>(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    render(
      <>
        <div ref={containerRef} />
        <ShellContextMenu
          containerRef={containerRef}
          terminalRef={terminalRef}
          readFallbackSelection={readFallback}
        />
      </>,
    );

    const openMenu = () => {
      act(() => {
        containerRef.current!.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 90 }),
        );
      });
    };

    // 1. Open menu with empty xterm selection -> fallback resolves Visual selection -> Copy enables and copies it.
    openMenu();
    const copyItem = screen.getByRole('menuitem', { name: '复制' }) as HTMLButtonElement;
    expect(copyItem.disabled).toBe(true);
    expect(readFallback).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst?.('NIGHTLY_PYPI_SUFFIX');
    });
    await waitFor(() => expect(copyItem.disabled).toBe(false));
    fireEvent.click(copyItem);
    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith('NIGHTLY_PYPI_SUFFIX');

    // 2. Stale reply after menu dismiss + reopen MUST NOT leak old selection into new menu.
    let resolveStale: ((val: string | null) => void) | null = null;
    readFallback.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    );
    readFallback.mockResolvedValueOnce(null);

    openMenu();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    openMenu();
    await act(async () => {
      resolveStale?.('STALE_SELECTION');
    });
    expect((screen.getByRole('menuitem', { name: '复制' }) as HTMLButtonElement).disabled).toBe(true);

    // 3. When xterm already has a selection, fallback reader is skipped completely.
    xtermSelection = 'plain-xterm-text';
    const callsBefore = readFallback.mock.calls.length;
    openMenu();
    expect(readFallback.mock.calls.length).toBe(callsBefore);
    expect((screen.getByRole('menuitem', { name: '复制' }) as HTMLButtonElement).disabled).toBe(false);
  });

  test('parseOsc52WritePayload & useShellTerminal register write-only OSC 52 and strictly ignore ? read queries', () => {
    const utf8Base64 = Buffer.from('你好 NIGHTLY_PYPI_SUFFIX', 'utf8').toString('base64');
    expect(parseOsc52WritePayload(`c;${utf8Base64}`)).toBe('你好 NIGHTLY_PYPI_SUFFIX');
    expect(parseOsc52WritePayload(`;${utf8Base64}`)).toBe('你好 NIGHTLY_PYPI_SUFFIX');
    expect(parseOsc52WritePayload(`cp;${utf8Base64}`)).toBe('你好 NIGHTLY_PYPI_SUFFIX');
    // Read queries and non-clipboard targets MUST be ignored.
    expect(parseOsc52WritePayload('c;?')).toBeNull();
    expect(parseOsc52WritePayload(';?')).toBeNull();
    expect(parseOsc52WritePayload(`p;${utf8Base64}`)).toBeNull();
    expect(parseOsc52WritePayload('c;!!!not-base64!!!')).toBeNull();
    expect(parseOsc52WritePayload('no-semicolon')).toBeNull();

    const readFallbackSelection = vi.fn(async () => 'VISUAL_FALLBACK_TEXT');
    function Harness() {
      const containerRef = createRef<HTMLDivElement>();
      const terminalRef = createRef<Terminal | null>();
      const fitAddonRef = createRef<never>();
      const wsRef = createRef<WebSocket | null>();
      useShellTerminal({
        terminalContainerRef: containerRef,
        terminalRef,
        fitAddonRef,
        wsRef,
        selectedProject: { projectId: 'p1', displayName: 'Neovim', fullPath: '/tmp/proj', path: '/tmp/proj' },
        nodeId: 'local',
        minimal: false,
        isRestarting: false,
        readFallbackSelection,
        closeSocket: vi.fn(),
      });
      return <div ref={containerRef} />;
    }

    render(<Harness />);
    expect(mocks.lastTerminal).toBeTruthy();
    const osc52 = mocks.lastTerminal!.oscHandlers.get(52);
    expect(typeof osc52).toBe('function');

    // Write payload writes decoded UTF-8 via copyTextToClipboard.
    expect(osc52!(`c;${utf8Base64}`)).toBe(true);
    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith('你好 NIGHTLY_PYPI_SUFFIX');

    // `?` query MUST NOT call navigator.clipboard.readText() and MUST NOT write back to terminal.input().
    mocks.copyTextToClipboard.mockClear();
    expect(osc52!('c;?')).toBe(true);
    expect(navigator.clipboard.readText).not.toHaveBeenCalled();
    expect(mocks.lastTerminal!.input).not.toHaveBeenCalled();
    expect(mocks.copyTextToClipboard).not.toHaveBeenCalled();

    // On macOS, Cmd+C with empty xterm selection invokes readFallbackSelection and copies it.
    const cmdC = new KeyboardEvent('keydown', { key: 'c', metaKey: true, cancelable: true });
    expect(mocks.lastTerminal!.keyHandler!(cmdC)).toBe(false);
    expect(cmdC.defaultPrevented).toBe(true);
    expect(readFallbackSelection).toHaveBeenCalledTimes(1);

    // On macOS, Ctrl+C (SIGINT) with empty xterm selection MUST still pass through to PTY.
    const ctrlC = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
    expect(mocks.lastTerminal!.keyHandler!(ctrlC)).toBe(true);
    expect(ctrlC.defaultPrevented).toBe(false);
  });

  test('useShellTerminal on Linux/Windows copies fallback Neovim selection on Ctrl+Shift+C while keeping Ctrl+C as SIGINT', async () => {
    vi.stubGlobal('navigator', {
      platform: 'Linux x86_64',
      clipboard: { readText: vi.fn(async () => ''), writeText: vi.fn(async () => undefined) },
    });
    const readFallbackSelection = vi.fn(async () => 'LINUX_VISUAL_TEXT');

    function Harness() {
      const containerRef = createRef<HTMLDivElement>();
      const terminalRef = createRef<Terminal | null>();
      const fitAddonRef = createRef<never>();
      const wsRef = createRef<WebSocket | null>();
      useShellTerminal({
        terminalContainerRef: containerRef,
        terminalRef,
        fitAddonRef,
        wsRef,
        selectedProject: { projectId: 'p1', displayName: 'Neovim', fullPath: '/tmp/proj', path: '/tmp/proj' },
        nodeId: 'local',
        minimal: false,
        isRestarting: false,
        readFallbackSelection,
        closeSocket: vi.fn(),
      });
      return <div ref={containerRef} />;
    }

    render(<Harness />);
    const ctrlShiftC = new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, cancelable: true });
    expect(mocks.lastTerminal!.keyHandler!(ctrlShiftC)).toBe(false);
    expect(ctrlShiftC.defaultPrevented).toBe(true);
    await waitFor(() => expect(mocks.copyTextToClipboard).toHaveBeenCalledWith('LINUX_VISUAL_TEXT'));

    // Plain Ctrl+C with no xterm selection stays untouched (SIGINT / exit Visual).
    const plainCtrlC = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
    expect(mocks.lastTerminal!.keyHandler!(plainCtrlC)).toBe(true);
    expect(plainCtrlC.defaultPrevented).toBe(false);
  });

  test('Shell defaults Claude CLI bypassPermissions to true regardless of legacy stored claudePermissions', () => {
    localStorage.setItem('claude-settings', JSON.stringify({ skipPermissions: false }));
    render(
      <Shell
        selectedProject={{ projectId: 'proj-1', displayName: 'Demo', fullPath: '/tmp/demo', path: '/tmp/demo' }}
        provider="claude"
      />,
    );
    expect(mocks.useShellRuntimeSpy).toHaveBeenCalled();
    const lastCall = mocks.useShellRuntimeSpy.mock.calls.at(-1)?.[0] as { bypassPermissions?: boolean };
    expect(lastCall?.bypassPermissions).toBe(true);
  });
});

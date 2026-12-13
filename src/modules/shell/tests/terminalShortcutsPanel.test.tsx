import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';

import TerminalShortcutsPanel from '@/modules/shell/TerminalShortcutsPanel';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, opts: { defaultValue: string }) => opts.defaultValue }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(
  isConnected = true,
  pasteMode?: { bracketedPasteMode?: boolean; ignoreBracketedPasteMode?: boolean },
) {
  const send = vi.fn();
  const scrollToBottom = vi.fn();
  const wsRef = { current: { send, readyState: WebSocket.OPEN } as unknown as WebSocket };
  const paste = vi.fn((data: string) => send(JSON.stringify({ type: 'input', data })));
  const terminalRef = {
    current: {
      scrollToBottom,
      paste,
      modes: { bracketedPasteMode: Boolean(pasteMode?.bracketedPasteMode) },
      options: {
        disableStdin: false,
        ...(pasteMode?.ignoreBracketedPasteMode !== undefined
          ? { ignoreBracketedPasteMode: pasteMode.ignoreBracketedPasteMode }
          : {}),
      },
    } as unknown as Terminal,
  };
  render(<TerminalShortcutsPanel wsRef={wsRef} terminalRef={terminalRef} isConnected={isConnected} />);
  return { send, wsRef, scrollToBottom, terminalRef, paste };
}

function tap(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

it('exposes Ctrl+C and all arrows immediately and sends terminal control sequences', () => {
  const { send, scrollToBottom } = setup();
  expect(screen.getAllByRole('button')).toHaveLength(8);
  expect(screen.queryByText(/^(CTRL|ALT)$/i)).toBeNull();
  for (const key of ['Esc', 'Tab', 'Ctrl+C', '←', '↑', '↓', '→']) tap(key);
  for (const key of ['⇧ Tab', 'Alt + Tab', 'Alt + Esc', 'Alt + Ctrl+C', '回到底部']) {
    tap('更多快捷键');
    tap(key);
  }
  expect(send.mock.calls.map(([data]) => JSON.parse(data))).toEqual(
    ['\x1b', '\t', '\x03', '\x1b[D', '\x1b[A', '\x1b[B', '\x1b[C', '\x1b[Z', '\x1b\t', '\x1b\x1b', '\x1b\x03']
      .map((data) => ({ type: 'input', data })),
  );
  expect(scrollToBottom).toHaveBeenCalledTimes(1);
});

it('sends clipboard text to the original connection only', async () => {
  const { send, wsRef } = setup();
  const readText = vi.fn(async () => '剪贴板');
  vi.stubGlobal('navigator', { clipboard: { readText } });
  tap('更多快捷键');
  tap('粘贴');
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'input', data: '剪贴板' });
  tap('更多快捷键');
  tap('粘贴');
  const newSend = vi.fn();
  wsRef.current = { send: newSend, readyState: WebSocket.OPEN } as unknown as WebSocket;
  await Promise.resolve();
  expect(newSend).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
});

it('blocks touch input while disconnected', () => {
  const { send } = setup(false);
  tap('Ctrl+C');
  tap('更多快捷键');
  expect(screen.getAllByRole('button')).toHaveLength(8);
  expect(send).not.toHaveBeenCalled();
});

it('previews multi-line paste, cancels without writing and sends the exact confirmed text once', async () => {
  const { send, paste } = setup();
  const text = '第一行\r\n第二行';
  vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => text) } });
  const open = async () => {
    tap('更多快捷键');
    await act(async () => { tap('粘贴'); });
    expect(screen.getByTestId('touch-paste-confirm').querySelector('pre')?.textContent).toBe('第一行\n第二行');
    expect(send).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
  };
  await open();
  tap('取消');
  await open();
  fireEvent.keyDown(document, { key: 'Escape' });
  await open();
  const confirm = screen.getByTestId('touch-paste-confirm-confirm');
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(paste).toHaveBeenCalledExactlyOnceWith(text);
  expect(send).toHaveBeenCalledOnce();
  expect(screen.queryByTestId('touch-paste-confirm')).toBeNull();
});

it.each(['socket', 'terminal', 'read-only', 'closed'])('discards pending text on %s change', async (change) => {
  const { send, paste, terminalRef, wsRef } = setup();
  vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => 'line\n') } });
  tap('更多快捷键');
  await act(async () => { tap('粘贴'); });
  if (change === 'socket') wsRef.current = { ...wsRef.current } as WebSocket;
  if (change === 'terminal') terminalRef.current = { ...terminalRef.current } as Terminal;
  if (change === 'read-only') terminalRef.current.options.disableStdin = true;
  if (change === 'closed') Object.defineProperty(wsRef.current, 'readyState', { value: WebSocket.CLOSED });
  fireEvent.click(screen.getByTestId('touch-paste-confirm-confirm'));
  expect(send).not.toHaveBeenCalled();
  expect(paste).not.toHaveBeenCalled();
  expect(screen.queryByTestId('touch-paste-confirm')).toBeNull();
});

it('limits preview length without truncating the confirmed paste', async () => {
  const { paste } = setup();
  const text = 'long\n' + 'x'.repeat(1000);
  vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => text) } });
  tap('更多快捷键');
  await act(async () => { tap('粘贴'); });
  const preview = screen.getByTestId('touch-paste-confirm').querySelector('pre')!;
  expect(preview.textContent?.length).toBeLessThanOrEqual(501);
  expect(paste).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('touch-paste-confirm-confirm'));
  expect(paste).toHaveBeenCalledExactlyOnceWith(text);
});

it('pastes safe multiline text once without confirmation when bracketedPasteMode is active, but still confirms unsafe control chars or ignored mode', async () => {
  const { send, paste, terminalRef } = setup(true, { bracketedPasteMode: true });
  const safeMultiline = '第一行\n\t第二行';
  vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => safeMultiline) } });

  tap('更多快捷键');
  await act(async () => { tap('粘贴'); });
  expect(screen.queryByTestId('touch-paste-confirm')).toBeNull();
  expect(paste).toHaveBeenCalledExactlyOnceWith(safeMultiline);
  expect(send).toHaveBeenCalledOnce();

  // Unsafe control chars (ESC closing bracketed paste / 8-bit CSI / nested / C0 control) must require confirmation
  // and strip unsafe control characters on confirm so bracketed paste cannot be prematurely terminated.
  const unsafeCases: Array<[string, string]> = [
    ['a\x1b[201~\nb', 'a\nb'],
    ['a\x9b201~\nb', 'a\nb'],
    ['\x1b[20\x1b[201~1~ok\x03\nnext', 'ok\nnext'],
    ['single\x1b[201~run', 'singlerun'],
  ];
  for (const [unsafeText, expectedSanitized] of unsafeCases) {
    paste.mockClear();
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => unsafeText) } });
    tap('更多快捷键');
    await act(async () => { tap('粘贴'); });
    expect(screen.getByTestId('touch-paste-confirm')).toBeTruthy();
    expect(paste).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('touch-paste-confirm-confirm'));
    expect(paste).toHaveBeenCalledExactlyOnceWith(expectedSanitized);
    expect(screen.queryByTestId('touch-paste-confirm')).toBeNull();
  }

  // Control-char-only clipboard writes nothing even when confirmed
  paste.mockClear();
  vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => '\x1b[201~\x03') } });
  tap('更多快捷键');
  await act(async () => { tap('粘贴'); });
  fireEvent.click(screen.getByTestId('touch-paste-confirm-confirm'));
  expect(paste).not.toHaveBeenCalled();

  // ignoreBracketedPasteMode: true still requires confirmation for normal multiline text
  paste.mockClear();
  terminalRef.current.options.ignoreBracketedPasteMode = true;
  vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => 'line-a\nline-b') } });
  tap('更多快捷键');
  await act(async () => { tap('粘贴'); });
  expect(screen.getByTestId('touch-paste-confirm')).toBeTruthy();
  expect(paste).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('touch-paste-confirm-confirm'));
  expect(paste).toHaveBeenCalledExactlyOnceWith('line-a\nline-b');
});

it('still blocks bracketed-paste shortcuts write when read-only or disconnected mid-read', async () => {
  const { send, paste, terminalRef, wsRef } = setup(true, { bracketedPasteMode: true });
  let resolveText!: (value: string) => void;
  vi.stubGlobal('navigator', { clipboard: { readText: () => new Promise<string>((r) => { resolveText = r; }) } });

  tap('更多快捷键');
  tap('粘贴');
  Object.defineProperty(wsRef.current, 'readyState', { value: WebSocket.CLOSED });
  await act(async () => { resolveText('line1\nline2'); });
  expect(paste).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  // Read-only terminal also refuses paste
  Object.defineProperty(wsRef.current, 'readyState', { value: WebSocket.OPEN });
  terminalRef.current.options.disableStdin = true;
  vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => 'line1\nline2') } });
  tap('更多快捷键');
  await act(async () => { tap('粘贴'); });
  expect(paste).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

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

function setup(isConnected = true) {
  const send = vi.fn();
  const scrollToBottom = vi.fn();
  const wsRef = { current: { send, readyState: WebSocket.OPEN } as unknown as WebSocket };
  const paste = vi.fn((data: string) => send(JSON.stringify({ type: 'input', data })));
  const terminalRef = { current: { scrollToBottom, paste, options: { disableStdin: false } } as unknown as Terminal };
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

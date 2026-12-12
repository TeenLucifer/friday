import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import ShellContextMenu from '@/modules/shell/ShellContextMenu';

const copyText = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    copyTextToClipboard: copyText,
  };
});

function setup(selection = 'selected terminal text', readOnly = false, sessionKey = 'sess-1') {
  const containerRef = createRef<HTMLDivElement>();
  const terminal = { getSelection: () => selection, paste: vi.fn(), selectAll: vi.fn(), clear: vi.fn(), focus: vi.fn(), options: { disableStdin: readOnly } };
  const terminalRef = { current: terminal as unknown as Terminal | null };
  const app = render(
    <>
      <div ref={containerRef} />
      <ShellContextMenu containerRef={containerRef} terminalRef={terminalRef} sessionKey={sessionKey} />
    </>,
  );
  const open = () => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 });
    act(() => { containerRef.current!.dispatchEvent(event); });
    return event;
  };
  return { ...app, open, terminal, terminalRef, containerRef };
}

beforeEach(() => {
  copyText.mockClear();
  vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { readText: vi.fn(async () => 'pasted text') } });
});
afterEach(() => vi.unstubAllGlobals());

test('only terminal right-click is replaced, and copy uses the terminal selection', async () => {
  const { open, terminal } = setup();
  expect(open().defaultPrevented).toBe(true);
  expect(screen.getByRole('menu', { name: '终端菜单' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: '复制' }));
  await waitFor(() => expect(copyText).toHaveBeenCalledWith('selected terminal text'));
  expect(terminal.focus).toHaveBeenCalled();
  const outside = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  document.body.dispatchEvent(outside);
  expect(outside.defaultPrevented).toBe(false);
});

test('paste goes through xterm paste rather than raw input, and select all keeps the terminal focused', async () => {
  const { open, terminal } = setup();
  open();
  fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  await waitFor(() => expect(terminal.paste).toHaveBeenCalledWith('pasted text'));
  expect(screen.queryByRole('menu')).toBeNull();
  open();
  fireEvent.click(screen.getByRole('menuitem', { name: '全选' }));
  expect(terminal.selectAll).toHaveBeenCalledOnce();
  expect(terminal.focus).toHaveBeenCalled();
});

test('HTTP clipboard restrictions show the native paste shortcut and do not fake a paste', () => {
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  const { open, terminal } = setup('');
  open();
  expect((screen.getByRole('menuitem', { name: '复制' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('menuitem', { name: /粘贴/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('status').textContent).toContain('⌘V');
  const pasteKey = new KeyboardEvent('keydown', { key: 'v', metaKey: true, bubbles: true, cancelable: true });
  act(() => { window.dispatchEvent(pasteKey); });
  expect(pasteKey.defaultPrevented).toBe(false);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(terminal.paste).not.toHaveBeenCalled();
});

test('Escape dismisses the menu without sending an interrupt to the terminal', () => {
  const { open } = setup();
  open();
  const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => { document.body.dispatchEvent(key); });
  expect(key.defaultPrevented).toBe(true);
  expect(screen.queryByRole('menu')).toBeNull();
});

test('clipboard permission failure leaves a useful shortcut hint', async () => {
  navigator.clipboard.readText = vi.fn(async () => { throw new Error('Denied'); });
  const { open, terminal } = setup();
  open();
  fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('⌘V'));
  expect(terminal.paste).not.toHaveBeenCalled();
});

test('an outstanding clipboard read cannot paste into a replaced or inactive terminal', async () => {
  let resolve!: (text: string) => void;
  navigator.clipboard.readText = () => new Promise((done) => { resolve = done; });
  const { open, terminal, unmount } = setup();
  open();
  fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  unmount();
  await act(async () => { resolve('old paste'); });
  expect(terminal.paste).not.toHaveBeenCalled();
});

test('read-only terminals do not offer paste', () => {
  const { open } = setup('', true);
  open();
  expect((screen.getByRole('menuitem', { name: /粘贴/ }) as HTMLButtonElement).disabled).toBe(true);
});

test('clear menu item clears the terminal buffer and restores focus', () => {
  const { open, terminal } = setup('');
  open();
  fireEvent.click(screen.getByRole('menuitem', { name: '清屏' }));
  expect(terminal.clear).toHaveBeenCalledOnce();
  expect(terminal.focus).toHaveBeenCalled();
  expect(screen.queryByRole('menu')).toBeNull();
});

test('171 desktop right-click multiline paste requires confirmation: zero writes before confirm, cancel writes nothing, confirm writes once', async () => {
  navigator.clipboard.readText = vi.fn(async () => 'QA-line-1\nQA-line-2');
  const { open, terminal } = setup('');

  // 1. Click paste -> zero writes before confirm, opens confirmation dialog
  open();
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  });
  expect(terminal.paste).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByTestId('shell-multiline-paste-preview').textContent).toContain('QA-line-1');

  // 2. Cancel -> zero writes
  fireEvent.click(screen.getByTestId('shell-multiline-paste-confirm-cancel'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(terminal.paste).not.toHaveBeenCalled();

  // 3. Re-open & confirm -> writes exact multiline payload once
  open();
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  });
  expect(terminal.paste).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('shell-multiline-paste-confirm-confirm'));
  expect(terminal.paste).toHaveBeenCalledTimes(1);
  expect(terminal.paste).toHaveBeenCalledWith('QA-line-1\nQA-line-2');
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('171 native paste event intercepts multiline text before xterm writes, lets single-line & image pastes pass through, and discards on session switch', () => {
  const { containerRef, terminal, rerender, terminalRef } = setup('', false, 'sess-A');

  const dispatchPaste = (text: string, files: File[] = []) => {
    const evt = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(evt, 'clipboardData', {
      value: {
        files,
        items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
        getData: (type: string) => (type === 'text/plain' ? text : ''),
      },
    });
    act(() => {
      containerRef.current!.dispatchEvent(evt);
    });
    return evt;
  };

  // Single-line native paste is NOT intercepted (xterm handles it directly)
  const singleEvt = dispatchPaste('echo ok');
  expect(singleEvt.defaultPrevented).toBe(false);
  expect(screen.queryByRole('dialog')).toBeNull();

  // Image paste is NOT intercepted (useShellImages handles screenshot uploads)
  const imgFile = new File(['png'], 'shot.png', { type: 'image/png' });
  const imgEvt = dispatchPaste('line1\nline2', [imgFile]);
  expect(imgEvt.defaultPrevented).toBe(false);
  expect(screen.queryByRole('dialog')).toBeNull();

  // Multiline native paste IS intercepted with zero writes before confirmation
  const multiEvt = dispatchPaste('QA-line-1\nQA-line-2');
  expect(multiEvt.defaultPrevented).toBe(true);
  expect(terminal.paste).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();

  // Switching session discards the pending confirmation cleanly with zero writes
  rerender(
    <>
      <div ref={containerRef} />
      <ShellContextMenu containerRef={containerRef} terminalRef={terminalRef} sessionKey="sess-B" />
    </>,
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(terminal.paste).not.toHaveBeenCalled();

  // Confirming after a fresh native multiline paste writes once
  const multiEvt2 = dispatchPaste('cmd-1\r\ncmd-2');
  expect(multiEvt2.defaultPrevented).toBe(true);
  fireEvent.click(screen.getByTestId('shell-multiline-paste-confirm-confirm'));
  expect(terminal.paste).toHaveBeenCalledTimes(1);
  expect(terminal.paste).toHaveBeenCalledWith('cmd-1\r\ncmd-2');
});

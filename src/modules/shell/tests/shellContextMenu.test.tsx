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

function setup(
  selection = 'selected terminal text',
  readOnly = false,
  sessionKey = 'sess-1',
  pasteMode?: { bracketedPasteMode?: boolean; ignoreBracketedPasteMode?: boolean },
) {
  const containerRef = createRef<HTMLDivElement>();
  const terminal = {
    getSelection: () => selection,
    paste: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    focus: vi.fn(),
    modes: { bracketedPasteMode: Boolean(pasteMode?.bracketedPasteMode) },
    options: {
      disableStdin: readOnly,
      ...(pasteMode?.ignoreBracketedPasteMode !== undefined
        ? { ignoreBracketedPasteMode: pasteMode.ignoreBracketedPasteMode }
        : {}),
    },
  };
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

test('bracketedPasteMode bypasses confirmation for normal multiline paste on keyboard & right-click without adding Enter, while preserving image/read-only/session checks', async () => {
  const { open, terminal, containerRef, rerender, terminalRef } = setup('', false, 'sess-bp-1', {
    bracketedPasteMode: true,
  });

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

  // 1. Native keyboard paste of normal multiline text (with tabs & Chinese) -> single terminal.paste, no dialog, no extra Enter
  const payload = '第一行\n\t第二行\r\n第三行';
  const evt = dispatchPaste(payload);
  expect(evt.defaultPrevented).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(terminal.paste).toHaveBeenCalledTimes(1);
  expect(terminal.paste).toHaveBeenCalledWith(payload);

  // 2. Right-click paste of normal multiline text -> single terminal.paste, no dialog, no extra Enter
  navigator.clipboard.readText = vi.fn(async () => 'alpha\nbeta');
  open();
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(terminal.paste).toHaveBeenCalledTimes(2);
  expect(terminal.paste).toHaveBeenLastCalledWith('alpha\nbeta');

  // 3. Image paste still passes through untouched even under bracketedPasteMode
  const imgFile = new File(['png'], 'shot.png', { type: 'image/png' });
  const imgEvt = dispatchPaste('img\ncaption', [imgFile]);
  expect(imgEvt.defaultPrevented).toBe(false);
  expect(terminal.paste).toHaveBeenCalledTimes(2);

  // 4. Session change during async right-click clipboard read still discards paste
  let resolveClipboard!: (value: string) => void;
  navigator.clipboard.readText = () => new Promise((resolve) => { resolveClipboard = resolve; });
  open();
  fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  rerender(
    <>
      <div ref={containerRef} />
      <ShellContextMenu containerRef={containerRef} terminalRef={terminalRef} sessionKey="sess-bp-2" />
    </>,
  );
  await act(async () => { resolveClipboard('stale\nmultiline'); });
  expect(terminal.paste).toHaveBeenCalledTimes(2);

  // 5. Read-only terminal blocks both keyboard and right-click paste even under bracketedPasteMode
  terminal.options.disableStdin = true;
  const roEvt = dispatchPaste('ro-1\nro-2');
  expect(roEvt.defaultPrevented).toBe(false);
  expect(terminal.paste).toHaveBeenCalledTimes(2);
});

test('bracketedPasteMode still requires confirmation when text contains unsafe control chars or ignoreBracketedPasteMode is enabled', async () => {
  const { open, terminal, containerRef } = setup('', false, 'sess-ctrl', {
    bracketedPasteMode: true,
  });

  const dispatchPaste = (text: string) => {
    const evt = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(evt, 'clipboardData', {
      value: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? text : ''),
      },
    });
    act(() => {
      containerRef.current!.dispatchEvent(evt);
    });
    return evt;
  };

  // ESC bracket-escape sequence (\x1b[201~), 8-bit CSI (\x9b), and single-line ESC must ALL require confirmation
  // and strip unsafe control chars on confirm so xterm's bracketed paste wrapper can never be closed early.
  const controlCases: Array<[string, string]> = [
    ['safe\x1b[201~\nrm -rf /', 'safe\nrm -rf /'],
    ['safe\x9b201~\necho pwn', 'safe\necho pwn'],
    ['\x1b[20\x1b[201~1~nested\x1b[200~\nnext', 'nested\nnext'],
    ['single\x1b[201~echo pwn', 'singleecho pwn'],
  ];
  for (const [payload, expectedSanitized] of controlCases) {
    terminal.paste.mockClear();
    const evt = dispatchPaste(payload);
    expect(evt.defaultPrevented).toBe(true);
    expect(terminal.paste).not.toHaveBeenCalled();
    expect(screen.getByTestId('shell-multiline-paste-confirm')).toBeTruthy();
    expect(screen.getByTestId('shell-multiline-paste-preview').textContent).toBe(expectedSanitized);
    fireEvent.click(screen.getByTestId('shell-multiline-paste-confirm-confirm'));
    expect(terminal.paste).toHaveBeenCalledTimes(1);
    expect(terminal.paste).toHaveBeenCalledWith(expectedSanitized);
    expect(expectedSanitized).not.toMatch(/\x1b|\x9b/);
    expect(screen.queryByTestId('shell-multiline-paste-confirm')).toBeNull();
  }

  // Control-char-only payload writes nothing even if user clicks confirm
  terminal.paste.mockClear();
  dispatchPaste('\x1b[201~\x03');
  fireEvent.click(screen.getByTestId('shell-multiline-paste-confirm-confirm'));
  expect(terminal.paste).not.toHaveBeenCalled();

  // Right-click paste with ESC control char also requires confirmation and strips controls on confirm
  terminal.paste.mockClear();
  navigator.clipboard.readText = vi.fn(async () => 'line1\x1b[201~\nline2');
  open();
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));
  });
  expect(terminal.paste).not.toHaveBeenCalled();
  expect(screen.getByTestId('shell-multiline-paste-confirm')).toBeTruthy();
  fireEvent.click(screen.getByTestId('shell-multiline-paste-confirm-confirm'));
  expect(terminal.paste).toHaveBeenCalledTimes(1);
  expect(terminal.paste).toHaveBeenCalledWith('line1\nline2');

  // ignoreBracketedPasteMode: true forces confirmation even for normal multiline text
  terminal.paste.mockClear();
  terminal.options.ignoreBracketedPasteMode = true;
  const ignoredEvt = dispatchPaste('plain-1\nplain-2');
  expect(ignoredEvt.defaultPrevented).toBe(true);
  expect(terminal.paste).not.toHaveBeenCalled();
  expect(screen.getByTestId('shell-multiline-paste-confirm')).toBeTruthy();
  fireEvent.click(screen.getByTestId('shell-multiline-paste-confirm-confirm'));
  expect(terminal.paste).toHaveBeenCalledTimes(1);
  expect(terminal.paste).toHaveBeenCalledWith('plain-1\nplain-2');
});

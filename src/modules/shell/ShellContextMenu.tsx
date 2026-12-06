import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';

import { copyTextToClipboard } from '@/shared/utils';

type ShellContextMenuProps = {
  containerRef: RefObject<HTMLDivElement>;
  terminalRef: RefObject<Terminal | null>;
};

/** Used by Shell's active full and minimal terminals for terminal actions instead of the browser's page menu. */
export default function ShellContextMenu({ containerRef, terminalRef }: ShellContextMenuProps) {
  const { t } = useTranslation('chat');
  // Snapshot the selected terminal text before the menu can move browser focus.
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string; readOnly: boolean; error?: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const pasteShortcut = /Mac/.test(navigator.platform) ? '⌘V' : 'Ctrl+V';
  const canReadClipboard = typeof navigator.clipboard?.readText === 'function';
  const pasteHint = t('shell.contextMenu.pasteHint', { shortcut: pasteShortcut });

  useEffect(() => {
    mounted.current = true;
    const container = containerRef.current;
    const open = (event: MouseEvent) => {
      // Shift+Right-Click bypasses the custom menu so mouse-mode TUIs or browser tools stay reachable.
      if (!terminalRef.current || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY, selection: terminalRef.current.getSelection(), readOnly: Boolean(terminalRef.current.options.disableStdin) });
    };
    container?.addEventListener('contextmenu', open, true);
    return () => {
      mounted.current = false;
      container?.removeEventListener('contextmenu', open, true);
    };
  }, [containerRef, terminalRef]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = () => setMenu(null);
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) dismiss(); };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        terminalRef.current?.focus();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
        terminalRef.current?.focus();
        dismiss();
      }
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [menu, terminalRef]);

  if (!menu) return null;
  const finish = () => { setMenu(null); terminalRef.current?.focus(); };
  const paste = async () => {
    const terminal = terminalRef.current;
    if (!terminal || terminal.options.disableStdin) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!mounted.current || terminalRef.current !== terminal || terminal.options.disableStdin) return;
      if (text) {
        // xterm applies bracketed paste and newline handling; raw socket input would bypass them.
        terminal.paste(text);
      }
      finish();
    } catch {
      if (mounted.current) setMenu((current) => current ? { ...current, error: pasteHint } : null);
      terminal.focus();
    }
  };
  const entryClass = 'flex w-full items-center justify-between rounded px-3 py-1.5 text-left text-sm hover:bg-accent disabled:cursor-default disabled:opacity-40';
  return createPortal(
    <div ref={menuRef} role="menu" aria-label={t('shell.contextMenu.label')}
      className="fixed z-[10000] w-52 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 216)), top: Math.max(8, Math.min(menu.y, window.innerHeight - (menu.error || !canReadClipboard ? 170 : 116))) }}
      onMouseDown={(event) => event.preventDefault()}
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}>
      <button type="button" role="menuitem" className={entryClass} disabled={!menu.selection}
        onClick={() => { void copyTextToClipboard(menu.selection); finish(); }}>{t('shell.contextMenu.copy')}</button>
      <button type="button" role="menuitem" className={entryClass} disabled={!canReadClipboard || menu.readOnly}
        title={!canReadClipboard ? pasteHint : undefined} onClick={() => void paste()}>
        {t('shell.contextMenu.paste')}<span className="text-xs text-muted-foreground">{pasteShortcut}</span>
      </button>
      <button type="button" role="menuitem" className={entryClass}
        onClick={() => { terminalRef.current?.selectAll(); finish(); }}>{t('shell.contextMenu.selectAll')}</button>
      {(menu.error || !canReadClipboard) && <p role="status" className="border-t border-border px-3 py-2 text-xs text-muted-foreground">{menu.error || pasteHint}</p>}
    </div>, document.body,
  );
}

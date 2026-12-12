import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ClipboardPaste, Copy, Eraser, TextSelect } from 'lucide-react';
import type { Terminal } from '@xterm/xterm';

import { ConfirmDialog } from '@/shared/ui';
import { copyTextToClipboard } from '@/shared/utils';

type ShellContextMenuProps = {
  containerRef: RefObject<HTMLDivElement>;
  terminalRef: RefObject<Terminal | null>;
  /** Changes whenever the active terminal session/connection changes; discards any pending multiline paste. */
  sessionKey?: string;
};

type PendingMultilinePaste = {
  text: string;
  lineCount: number;
  terminal: Terminal;
  sessionKey: string;
};

const MULTILINE_RE = /\r|\n/;
const PREVIEW_MAX_LINES = 8;
const PREVIEW_MAX_CHARS = 500;

function isMultilineText(text: string): boolean {
  return MULTILINE_RE.test(text);
}

function countLines(text: string): number {
  return text.replace(/\r\n?/g, '\n').split('\n').length;
}

function buildPastePreview(text: string): { preview: string; truncated: boolean } {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const slicedLines = lines.slice(0, PREVIEW_MAX_LINES).join('\n');
  if (slicedLines.length > PREVIEW_MAX_CHARS) {
    return { preview: `${slicedLines.slice(0, PREVIEW_MAX_CHARS)}…`, truncated: true };
  }
  return { preview: slicedLines, truncated: lines.length > PREVIEW_MAX_LINES };
}

function hasClipboardImageFiles(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  if (Array.from(data.files || []).some((file) => file.type.startsWith('image/'))) return true;
  return Array.from(data.items || []).some((item) => item.kind === 'file' && item.type.startsWith('image/'));
}

/** Used by Shell's active full and minimal terminals for terminal actions & 171 multiline paste confirmation. */
export default function ShellContextMenu({ containerRef, terminalRef, sessionKey = '' }: ShellContextMenuProps) {
  const { t } = useTranslation('chat');
  // Snapshot the selected terminal text before the menu can move browser focus.
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string; readOnly: boolean; error?: string } | null>(null);
  const [pendingPaste, setPendingPaste] = useState<PendingMultilinePaste | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const pasteShortcut = /Mac/.test(navigator.platform) ? '⌘V' : 'Ctrl+V';
  const canReadClipboard = typeof navigator.clipboard?.readText === 'function';
  const pasteHint = t('shell.contextMenu.pasteHint', { shortcut: pasteShortcut });

  // Discard any unconfirmed multiline paste whenever the terminal session / connection changes.
  useEffect(() => {
    setPendingPaste(null);
  }, [sessionKey]);

  useEffect(() => {
    mounted.current = true;
    const container = containerRef.current;
    const open = (event: MouseEvent) => {
      // Shift+Right-Click bypasses the custom menu so mouse-mode TUIs or browser tools stay reachable.
      if (!terminalRef.current || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu({
        x: event.clientX,
        y: event.clientY,
        selection: terminalRef.current.getSelection(),
        readOnly: Boolean(terminalRef.current.options.disableStdin),
      });
    };
    const handleNativePaste = (event: ClipboardEvent) => {
      const terminal = terminalRef.current;
      if (!terminal || terminal.options.disableStdin) return;
      if (hasClipboardImageFiles(event.clipboardData)) return;
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (!text || !isMultilineText(text)) return;
      // 171: Intercept multiline native paste (Cmd+V / Ctrl+V) before xterm writes anything.
      event.preventDefault();
      event.stopImmediatePropagation();
      setMenu(null);
      setPendingPaste({
        text,
        lineCount: countLines(text),
        terminal,
        sessionKey: sessionKeyRef.current,
      });
    };
    container?.addEventListener('contextmenu', open, true);
    container?.addEventListener('paste', handleNativePaste, true);
    return () => {
      mounted.current = false;
      container?.removeEventListener('contextmenu', open, true);
      container?.removeEventListener('paste', handleNativePaste, true);
    };
  }, [containerRef, terminalRef]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = () => setMenu(null);
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) dismiss();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        terminalRef.current?.focus();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const enabledButtons = [
          ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') || []),
        ];
        if (enabledButtons.length === 0) return;
        const idx = enabledButtons.indexOf(document.activeElement as HTMLButtonElement);
        const nextIdx =
          idx === -1
            ? (event.key === 'ArrowDown' ? 0 : enabledButtons.length - 1)
            : (idx + (event.key === 'ArrowDown' ? 1 : enabledButtons.length - 1)) % enabledButtons.length;
        enabledButtons[nextIdx]?.focus();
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

  const finish = () => {
    setMenu(null);
    terminalRef.current?.focus();
  };

  const paste = async () => {
    const terminal = terminalRef.current;
    const capturedSessionKey = sessionKeyRef.current;
    if (!terminal || terminal.options.disableStdin) return;
    try {
      const text = await navigator.clipboard.readText();
      if (
        !mounted.current
        || terminalRef.current !== terminal
        || terminal.options.disableStdin
        || sessionKeyRef.current !== capturedSessionKey
      ) {
        return;
      }
      if (text) {
        if (isMultilineText(text)) {
          // 171: Never write multiline clipboard content before explicit user confirmation.
          setMenu(null);
          setPendingPaste({
            text,
            lineCount: countLines(text),
            terminal,
            sessionKey: capturedSessionKey,
          });
          return;
        }
        // xterm applies bracketed paste and newline handling; raw socket input would bypass them.
        terminal.paste(text);
      }
      finish();
    } catch {
      if (mounted.current) setMenu((current) => (current ? { ...current, error: pasteHint } : null));
      terminal.focus();
    }
  };

  const handleConfirmMultilinePaste = () => {
    const pending = pendingPaste;
    setPendingPaste(null);
    if (!pending) return;
    if (
      !mounted.current
      || terminalRef.current !== pending.terminal
      || pending.terminal.options.disableStdin
      || sessionKeyRef.current !== pending.sessionKey
    ) {
      return;
    }
    pending.terminal.paste(pending.text);
    pending.terminal.focus();
  };

  const handleCancelMultilinePaste = () => {
    setPendingPaste(null);
    terminalRef.current?.focus();
  };

  const previewInfo = pendingPaste ? buildPastePreview(pendingPaste.text) : null;
  const entryClass =
    'flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors hover:bg-[var(--gba-cta)] focus:bg-[var(--gba-cta)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-45';

  return (
    <>
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            data-escape-layer
            role="menu"
            aria-label={t('shell.contextMenu.label')}
            className="friday-gba-menu friday-gba-step-enter fixed z-[10000] min-w-[188px] max-w-[240px] p-1.5 text-popover-foreground"
            style={{
              left: Math.max(8, Math.min(menu.x, window.innerWidth - 216)),
              top: Math.max(8, Math.min(menu.y, window.innerHeight - (menu.error || !canReadClipboard ? 204 : 156))),
            }}
            onMouseDown={(event) => event.preventDefault()}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <button
              type="button"
              role="menuitem"
              className={entryClass}
              disabled={!menu.selection}
              onClick={() => {
                void copyTextToClipboard(menu.selection);
                finish();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span>{t('shell.contextMenu.copy')}</span>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={entryClass}
              disabled={!canReadClipboard || menu.readOnly}
              title={!canReadClipboard ? pasteHint : undefined}
              onClick={() => void paste()}
            >
              <span className="inline-flex items-center gap-2">
                <ClipboardPaste className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span>{t('shell.contextMenu.paste')}</span>
              </span>
              <span className="text-[10px] text-muted-foreground">{pasteShortcut}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={entryClass}
              onClick={() => {
                terminalRef.current?.selectAll();
                finish();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <TextSelect className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span>{t('shell.contextMenu.selectAll')}</span>
              </span>
            </button>
            <div className="my-1 border-t border-[var(--surface-hairline)]" role="separator" />
            <button
              type="button"
              role="menuitem"
              className={entryClass}
              onClick={() => {
                terminalRef.current?.clear();
                finish();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Eraser className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span>{t('shell.contextMenu.clear', { defaultValue: '清屏' })}</span>
              </span>
            </button>
            {(menu.error || !canReadClipboard) && (
              <p role="status" className="mt-1 border-t border-[var(--surface-hairline)] px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground">
                {menu.error || pasteHint}
              </p>
            )}
          </div>,
          document.body,
        )}

      <ConfirmDialog
        open={Boolean(pendingPaste)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleCancelMultilinePaste();
        }}
        title="确认粘贴多行内容"
        description={
          pendingPaste
            ? `包含 ${pendingPaste.lineCount} 行文本，直接粘贴到终端可能会立即逐行执行命令。确认粘贴？`
            : undefined
        }
        confirmLabel="确认粘贴"
        cancelLabel="取消"
        onConfirm={handleConfirmMultilinePaste}
        testId="shell-multiline-paste-confirm"
      >
        {previewInfo && (
          <div className="space-y-1.5">
            <pre
              data-testid="shell-multiline-paste-preview"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-all border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-2.5 font-mono text-xs leading-relaxed text-foreground"
            >
              {previewInfo.preview}
            </pre>
            {previewInfo.truncated && pendingPaste && (
              <p className="text-[11px] text-muted-foreground">
                仅预览前 {PREVIEW_MAX_LINES} 行，共 {pendingPaste.lineCount} 行
              </p>
            )}
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}

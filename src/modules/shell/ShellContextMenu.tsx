import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ClipboardPaste, Copy, Eraser, TextSelect } from 'lucide-react';
import type { Terminal } from '@xterm/xterm';

import {
  hasUnsafePasteControlChars,
  isMultilinePasteText,
  sanitizeTerminalPasteText,
  shouldConfirmTerminalPaste,
} from '@/modules/shell/utils/terminalPasteGuard';
import { ConfirmDialog } from '@/shared/ui';
import { copyTextToClipboard } from '@/shared/utils';

type ShellContextMenuProps = {
  containerRef: RefObject<HTMLDivElement>;
  terminalRef: RefObject<Terminal | null>;
  /** Changes whenever the active terminal session/connection changes; discards any pending multiline paste. */
  sessionKey?: string;
  /** Optional async fallback selection reader when a mouse-mode TUI (e.g. Neovim Visual) owns selection. */
  readFallbackSelection?: () => Promise<string | null>;
};

type PendingMultilinePaste = {
  text: string;
  lineCount: number;
  hasUnsafeControls: boolean;
  terminal: Terminal;
  sessionKey: string;
};

const PREVIEW_MAX_LINES = 8;
const PREVIEW_MAX_CHARS = 500;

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
export default function ShellContextMenu({
  containerRef,
  terminalRef,
  sessionKey = '',
  readFallbackSelection,
}: ShellContextMenuProps) {
  const { t } = useTranslation('chat');
  // Snapshot the selected terminal text before the menu can move browser focus.
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string; readOnly: boolean; error?: string } | null>(null);
  const [pendingPaste, setPendingPaste] = useState<PendingMultilinePaste | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const selectionRequestSeqRef = useRef(0);
  const readFallbackSelectionRef = useRef(readFallbackSelection);
  const sessionKeyRef = useRef(sessionKey);
  useEffect(() => {
    readFallbackSelectionRef.current = readFallbackSelection;
    sessionKeyRef.current = sessionKey;
  }, [readFallbackSelection, sessionKey]);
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
    const interceptRightMouse = (event: MouseEvent) => {
      // Stop normal right-click mousedown/mouseup in capture phase before xterm's mouse-reporting
      // listener forwards button-2 events to mouse-mode TUIs (e.g. Neovim), preventing double
      // popup menus or unwanted Visual selection mutation while keeping native contextmenu intact.
      if (!terminalRef.current || event.button !== 2 || event.shiftKey) return;
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    const open = (event: MouseEvent) => {
      // Shift+Right-Click bypasses the custom menu so mouse-mode TUIs or browser tools stay reachable.
      if (!terminalRef.current || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      const xtermSelection = terminalRef.current.getSelection();
      const readOnly = Boolean(terminalRef.current.options.disableStdin);
      const requestSeq = ++selectionRequestSeqRef.current;
      const fallbackReader = readFallbackSelectionRef.current;
      setMenu({
        x: event.clientX,
        y: event.clientY,
        selection: xtermSelection,
        readOnly,
      });
      if (!xtermSelection && fallbackReader) {
        void fallbackReader()
          .then((fallbackSelection) => {
            if (!mounted.current || selectionRequestSeqRef.current !== requestSeq) return;
            if (typeof fallbackSelection === 'string' && fallbackSelection.length > 0) {
              setMenu((current) =>
                current && !current.selection ? { ...current, selection: fallbackSelection } : current,
              );
            }
          })
          .catch(() => undefined);
      }
    };
    const handleNativePaste = (event: ClipboardEvent) => {
      const terminal = terminalRef.current;
      if (!terminal || terminal.options.disableStdin) return;
      if (hasClipboardImageFiles(event.clipboardData)) return;
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (!text) return;
      const requiresConfirm = shouldConfirmTerminalPaste(terminal, text);
      const directProtectedMultiline = !requiresConfirm && isMultilinePasteText(text);
      if (!requiresConfirm && !directProtectedMultiline) return;
      // Intercept multiline or control-char native paste before xterm writes anything.
      event.preventDefault();
      event.stopImmediatePropagation();
      setMenu(null);
      if (directProtectedMultiline) {
        // Active bracketedPasteMode safely wraps normal multiline text in a single paste without appending Enter.
        terminal.paste(text);
        return;
      }
      setPendingPaste({
        text,
        lineCount: countLines(text),
        hasUnsafeControls: hasUnsafePasteControlChars(text),
        terminal,
        sessionKey: sessionKeyRef.current,
      });
    };
    container?.addEventListener('mousedown', interceptRightMouse, true);
    container?.addEventListener('mouseup', interceptRightMouse, true);
    container?.addEventListener('contextmenu', open, true);
    container?.addEventListener('paste', handleNativePaste, true);
    return () => {
      mounted.current = false;
      selectionRequestSeqRef.current += 1;
      container?.removeEventListener('mousedown', interceptRightMouse, true);
      container?.removeEventListener('mouseup', interceptRightMouse, true);
      container?.removeEventListener('contextmenu', open, true);
      container?.removeEventListener('paste', handleNativePaste, true);
    };
  }, [containerRef, terminalRef]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = () => {
      selectionRequestSeqRef.current += 1;
      setMenu(null);
    };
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
    selectionRequestSeqRef.current += 1;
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
        if (shouldConfirmTerminalPaste(terminal, text)) {
          // Never write unprotected multiline or control-char clipboard content before explicit user confirmation.
          setMenu(null);
          setPendingPaste({
            text,
            lineCount: countLines(text),
            hasUnsafeControls: hasUnsafePasteControlChars(text),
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
    const safeText = sanitizeTerminalPasteText(pending.text);
    if (safeText) {
      pending.terminal.paste(safeText);
    }
    pending.terminal.focus();
  };

  const handleCancelMultilinePaste = () => {
    setPendingPaste(null);
    terminalRef.current?.focus();
  };

  const sanitizedPendingText = pendingPaste ? sanitizeTerminalPasteText(pendingPaste.text) : '';
  const previewInfo = pendingPaste ? buildPastePreview(sanitizedPendingText) : null;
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
        title={pendingPaste && pendingPaste.lineCount === 1 && pendingPaste.hasUnsafeControls ? '确认粘贴包含控制字符的内容' : '确认粘贴多行内容'}
        description={
          pendingPaste
            ? pendingPaste.hasUnsafeControls
              ? sanitizedPendingText
                ? '检测到危险控制字符，确认粘贴将自动去除控制字符后再写入（防止提前结束整段粘贴保护）。'
                : '剪贴板仅包含危险控制字符，去除后无可粘贴文本，确认后不会写入终端。'
              : `包含 ${pendingPaste.lineCount} 行文本，直接粘贴到终端可能会立即逐行执行命令。确认粘贴？`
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

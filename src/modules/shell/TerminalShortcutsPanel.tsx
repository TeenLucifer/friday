import { type MutableRefObject, useEffect, useRef, useState } from 'react';
import {
  Clipboard,
  Ellipsis,
  ArrowDownToLine,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Terminal } from '@xterm/xterm';

import { ConfirmDialog } from '@/shared/ui';
import { sendSocketMessage } from '@/modules/shell/utils/socket';
import {
  hasUnsafePasteControlChars,
  isMultilinePasteText,
  sanitizeTerminalPasteText,
  shouldConfirmTerminalPaste,
} from '@/modules/shell/utils/terminalPasteGuard';

type PasteRequest = {
  request: number;
  socket: WebSocket;
  terminal: Terminal;
  text: string;
};

type TerminalShortcutsPanelProps = {
  wsRef: MutableRefObject<WebSocket | null>;
  terminalRef: MutableRefObject<Terminal | null>;
  isConnected: boolean;
  bottomOffset?: string;
};

const preventFocusSteal = (e: React.PointerEvent) => e.preventDefault();

const KEY_BTN =
  'friday-gba-btn-secondary flex min-h-[44px] min-w-0 select-none items-center justify-center gap-1 bg-[var(--surface-bubble)] text-xs font-medium text-foreground active:bg-primary active:text-primary-foreground disabled:opacity-40';

const EXTRA_KEYS = [
  ['⇧ Tab', '\x1b[Z'],
  ['Alt + Tab', '\x1b\t'],
  ['Alt + Esc', '\x1b\x1b'],
  ['Alt + Ctrl+C', '\x1b\x03'],
] as const;

const DIRECTIONS = [
  ['←', ArrowLeft, '\x1b[D'],
  ['↑', ArrowUp, '\x1b[A'],
  ['↓', ArrowDown, '\x1b[B'],
  ['→', ArrowRight, '\x1b[C'],
] as const;

/** Shell uses these touch controls for keys missing from the software keyboard. */
export default function TerminalShortcutsPanel({
  wsRef,
  terminalRef,
  isConnected,
  bottomOffset = 'bottom-0',
}: TerminalShortcutsPanelProps) {
  const { t } = useTranslation('settings');
  // Keep the auxiliary row out of the way until explicitly requested.
  const [expanded, setExpanded] = useState(false);

  // Keep a multi-line preview bound to its original terminal until confirmation.
  const [pendingPaste, setPendingPaste] = useState<PasteRequest | null>(null);

  // Invalidate delayed clipboard callbacks when the panel disconnects or unmounts.
  const pasteSequence = useRef(0);
  useEffect(() => () => {
    pasteSequence.current += 1;
    setPendingPaste(null);
  }, [isConnected, wsRef, terminalRef]);

  function canPaste({ request, socket, terminal }: PasteRequest) {
    return isConnected && request === pasteSequence.current
      && socket === wsRef.current && socket.readyState === WebSocket.OPEN
      && terminal === terminalRef.current && !terminal.options.disableStdin;
  }

  function settlePaste(item: PasteRequest, confirmed: boolean) {
    if (item.request !== pasteSequence.current) return;
    const write = confirmed && canPaste(item);
    pasteSequence.current += 1;
    setPendingPaste(null);
    // xterm handles bracketed paste, line endings and the existing onData transport.
    // Strip unsafe control characters on the write path so confirmed pastes can never close the bracket early.
    if (write) {
      const safeText = sanitizeTerminalPasteText(item.text);
      if (safeText) item.terminal.paste(safeText);
    }
  }

  function send(sequence: string) {
    if (!isConnected || terminalRef.current?.options?.disableStdin) return;
    sendSocketMessage(wsRef.current, { type: 'input', data: sequence });
    setExpanded(false);
  }

  async function paste() {
    const request = ++pasteSequence.current;
    const socket = wsRef.current;
    const terminal = terminalRef.current;
    setExpanded(false);
    if (!socket || !terminal || terminal.options.disableStdin) return;
    try {
      const text = await navigator.clipboard?.readText();
      if (!text) return;
      const item = { request, socket, terminal, text };
      if (!canPaste(item)) return;
      // Bypass confirmation only for safe multiline text when xterm bracketedPasteMode is active.
      if (shouldConfirmTerminalPaste(terminal, text)) setPendingPaste(item);
      else settlePaste(item, true);
    } catch {
      // Clipboard unavailable or permission denied. No input should be sent.
    }
  }

  // Bound the rendered preview while stripping unsafe control characters to match what confirm actually writes.
  const sanitizedPendingText = pendingPaste ? sanitizeTerminalPasteText(pendingPaste.text) : '';
  const preview = sanitizedPendingText.slice(0, 500).split(/\r\n|[\r\n]/, 8).join('\n');
  const truncated = Boolean(
    pendingPaste && (sanitizedPendingText.length > 500 || sanitizedPendingText.replace(/\r\n?/g, '\n') !== preview),
  );
  const common = {
    type: 'button' as const,
    disabled: !isConnected,
    onPointerDown: preventFocusSteal,
    className: KEY_BTN,
  };

  return (
    <div className={'pointer-events-none fixed inset-x-0 z-20 md:hidden ' + bottomOffset}>
      {pendingPaste && isConnected && (
        <ConfirmDialog
          open
          testId="touch-paste-confirm"
          title={!isMultilinePasteText(pendingPaste.text) && hasUnsafePasteControlChars(pendingPaste.text) ? '确认粘贴包含控制字符的内容' : '确认粘贴多行内容'}
          description={
            <>
              {hasUnsafePasteControlChars(pendingPaste.text)
                ? sanitizedPendingText
                  ? '检测到危险控制字符，确认粘贴将自动去除控制字符后再写入（防止提前结束整段粘贴保护）。'
                  : '剪贴板仅包含危险控制字符，去除后无可粘贴文本，确认后不会写入终端。'
                : '换行可能执行命令。'}
              {truncated ? '仅预览部分内容，确认后粘贴全文。' : ''}
              <pre className="mt-2 max-h-[35dvh] overflow-auto whitespace-pre-wrap break-all bg-muted p-3 font-mono text-xs text-foreground">
                {preview}{truncated ? '…' : ''}
              </pre>
            </>
          }
          confirmLabel="确认粘贴"
          onOpenChange={(open) => { if (!open) settlePaste(pendingPaste, false); }}
          onConfirm={() => settlePaste(pendingPaste, true)}
        />
      )}
      <div className="pointer-events-auto bg-[var(--surface-sidebar)] px-1 py-1">
        {expanded && isConnected && (
          <div className="friday-gba-modal friday-gba-step-enter mb-1 grid grid-cols-3 gap-1 p-1">
            <button {...common} onClick={() => void paste()}>
              <Clipboard size={15} />{t('terminalShortcuts.paste', { defaultValue: '粘贴' })}
            </button>
            <button {...common} onClick={() => { terminalRef.current?.scrollToBottom(); setExpanded(false); }}>
              <ArrowDownToLine size={15} />{t('terminalShortcuts.scrollDown', { defaultValue: '回到底部' })}
            </button>
            {EXTRA_KEYS.map(([label, sequence]) => (
              <button key={label} {...common} onClick={() => send(sequence)}>{label}</button>
            ))}
          </div>
        )}
        <div className="grid grid-cols-[1fr_1fr_1.4fr_repeat(5,1fr)] gap-0.5">
          <button {...common} onClick={() => send('\x1b')}>Esc</button>
          <button {...common} onClick={() => send('\t')}>Tab</button>
          <button {...common} onClick={() => send('\x03')}>Ctrl+C</button>
          {DIRECTIONS.map(([label, Icon, sequence]) => (
            <button key={label} {...common} aria-label={label} onClick={() => send(sequence)}>
              <Icon size={16} />
            </button>
          ))}
          <button {...common} aria-label="更多快捷键" aria-expanded={isConnected && expanded} onClick={() => setExpanded(!expanded)}>
            <Ellipsis size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}

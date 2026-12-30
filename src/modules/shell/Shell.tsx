import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import '@xterm/xterm/css/xterm.css';
import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import { isShellHeadlessBusyLock } from '@/modules/shell/hooks/useShellConnection';
import { useShellRuntime } from '@/modules/shell/hooks/useShellRuntime';
import { useShellImages } from '@/modules/shell/hooks/useShellImages';
import { sendSocketMessage } from '@/modules/shell/utils/socket';
import type { TerminalFileLinkTarget } from '@/modules/shell/utils/terminalLinks';
import { ConfirmDialog, PixelBusyMatrix } from '@/shared/ui';
import { getSessionTitle, resolveSessionProvider } from '@/shared/utils';
import ShellConnectionOverlay from '@/modules/shell/ShellConnectionOverlay';
import ShellEmptyState from '@/modules/shell/ShellEmptyState';
import ShellMinimalView from '@/modules/shell/ShellMinimalView';
import ShellContextMenu from '@/modules/shell/ShellContextMenu';
import TerminalShortcutsPanel from '@/modules/shell/TerminalShortcutsPanel';

// CLI prompt overlay detection
const PROMPT_DEBOUNCE_MS = 500;
const PROMPT_BUFFER_SCAN_LINES = 20;
const PROMPT_OPTION_SCAN_LINES = 15;
const PROMPT_MAX_OPTIONS = 5;
const PROMPT_MIN_OPTIONS = 2;

type CliPromptOption = { number: string; label: string };

type ShellProps = {
  selectedProject?: Project | null;
  selectedSession?: ProjectSession | null;
  terminalId?: string;
  nodeId?: string;
  agentId?: string;
  provider?: LLMProvider;
  onSessionIdentified?: (sessionId: string, provider: string) => void;
  onRegisterKill?: (kill: () => void) => () => void;
  onOpenFile?: (target: TerminalFileLinkTarget) => void;
  initialCommand?: string | null;
  isPlainShell?: boolean;
  onProcessComplete?: ((exitCode: number) => void) | null;
  minimal?: boolean;
  autoConnect?: boolean;
  isActive?: boolean;
  /** When false (default), activating the terminal does not steal focus from active chat drafts. */
  autoFocusOnActivate?: boolean;
  /** Optional async fallback selection reader when a mouse-mode TUI (e.g. Neovim Visual) owns selection. */
  readFallbackSelection?: () => Promise<string | null>;
};

/** Exported through the shell barrel: the standalone-shell module renders it as a full-page terminal. */
export default function Shell({
  selectedProject = null,
  selectedSession = null,
  terminalId,
  nodeId,
  agentId,
  provider,
  onSessionIdentified,
  onRegisterKill,
  onOpenFile,
  initialCommand = null,
  isPlainShell = false,
  onProcessComplete = null,
  minimal = false,
  autoConnect = false,
  isActive = true,
  autoFocusOnActivate = false,
  readFallbackSelection,
}: ShellProps) {
  const { t } = useTranslation('chat');
  const [forceLockConfirmOpen, setForceLockConfirmOpen] = useState(false);
  // Claude CLI terminals launch with --dangerously-skip-permissions enabled by default.
  const bypassPermissions = true;
  const [cliPromptOptions, setCliPromptOptions] = useState<CliPromptOption[] | null>(null);
  const promptCheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onOutputRef = useRef<(() => void) | null>(null);

  const {
    terminalContainerRef,
    terminalRef,
    wsRef,
    isConnected,
    isInitialized,
    isConnecting,
    hasReceivedOutput,
    connectionError,
    runtimeNotice,
    isScrolledUp,
    externalLock,
    viewportState,
    hasViewportMismatch,
    connectToShell,
    retryExternalLock,
    claimViewport,
    syncTerminalLayout,
    scrollToBottom,
  } = useShellRuntime({
    selectedProject,
    selectedSession,
    terminalId,
    nodeId,
    agentId: isPlainShell ? undefined : agentId,
    provider,
    onSessionIdentified,
    initialCommand,
    isPlainShell,
    bypassPermissions,
    minimal,
    autoConnect,
    isRestarting: false,
    isActive,
    onOpenFile,
    readFallbackSelection,
    onProcessComplete,
    onOutputRef,
  });
  const { status: imageStatus, clearStatus: clearImageStatus } = useShellImages({
    containerRef: terminalContainerRef,
    terminalRef,
    wsRef,
    enabled: Boolean(selectedProject) && !isPlainShell && !minimal,
    provider: resolveSessionProvider(selectedSession, provider),
    nodeId,
  });

  // Check xterm.js buffer for CLI prompt patterns (❯ N. label) on mobile only.
  const checkBufferForPrompt = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth >= 768) return;
    const term = terminalRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const lastContentRow = buf.baseY + buf.cursorY;
    const scanEnd = Math.min(buf.length - 1, lastContentRow + 10);
    const scanStart = Math.max(0, lastContentRow - PROMPT_BUFFER_SCAN_LINES);
    const lines: string[] = [];
    for (let i = scanStart; i <= scanEnd; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString().trimEnd());
    }

    let footerIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/esc to cancel/i.test(lines[i]) || /enter to select/i.test(lines[i])) {
        footerIdx = i;
        break;
      }
    }

    if (footerIdx === -1) {
      setCliPromptOptions(null);
      return;
    }

    // Scan upward from footer collecting numbered options.
    // Non-matching lines are allowed (multi-line labels, blank separators)
    // because CLI prompts may wrap options across multiple terminal rows.
    const optMap = new Map<string, string>();
    const optScanStart = Math.max(0, footerIdx - PROMPT_OPTION_SCAN_LINES);
    for (let i = footerIdx - 1; i >= optScanStart; i--) {
      const match = lines[i].match(/^\s*[❯›>]?\s*(\d+)\.\s+(.+)/);
      if (match) {
        const num = match[1];
        const label = match[2].trim();
        if (parseInt(num, 10) <= PROMPT_MAX_OPTIONS && label.length > 0 && !optMap.has(num)) {
          optMap.set(num, label);
        }
      }
    }

    const valid: CliPromptOption[] = [];
    for (let i = 1; i <= optMap.size; i++) {
      if (optMap.has(String(i))) valid.push({ number: String(i), label: optMap.get(String(i))! });
      else break;
    }

    setCliPromptOptions(valid.length >= PROMPT_MIN_OPTIONS ? valid : null);
  }, [terminalRef]);

  // Schedule prompt check after terminal output (debounced, mobile only).
  const schedulePromptCheck = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth >= 768) return;
    if (promptCheckTimer.current) clearTimeout(promptCheckTimer.current);
    promptCheckTimer.current = setTimeout(checkBufferForPrompt, PROMPT_DEBOUNCE_MS);
  }, [checkBufferForPrompt]);

  // Wire up the onOutput callback
  useEffect(() => {
    onOutputRef.current = schedulePromptCheck;
  }, [schedulePromptCheck]);

  // Cleanup prompt check timer on unmount
  useEffect(() => {
    return () => {
      if (promptCheckTimer.current) clearTimeout(promptCheckTimer.current);
    };
  }, []);

  // Clear stale prompt options and cancel pending timer on disconnect
  useEffect(() => {
    if (!isConnected) {
      if (promptCheckTimer.current) {
        clearTimeout(promptCheckTimer.current);
        promptCheckTimer.current = null;
      }
      setCliPromptOptions(null);
    }
  }, [isConnected]);

  useEffect(() => {
    if (!isActive || !isInitialized) {
      return;
    }

    const animationFrameId = window.requestAnimationFrame(() => {
      syncTerminalLayout({ forceSendResize: true });
    });
    return () => {
      window.cancelAnimationFrame(animationFrameId);
    };
  }, [isActive, isInitialized, syncTerminalLayout]);

  useEffect(() => {
    if (!autoFocusOnActivate || !isActive || !isInitialized || !isConnected) {
      return;
    }

    const focusTerminal = () => {
      // Never steal focus away from an active editor, search input or modal dialog.
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        activeEl !== document.body &&
        !terminalContainerRef.current?.contains(activeEl) &&
        Boolean(activeEl.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))
      ) {
        return;
      }
      terminalRef.current?.focus();
    };

    const animationFrameId = window.requestAnimationFrame(focusTerminal);
    const timeoutId = window.setTimeout(focusTerminal, 0);

    return () => {
      window.cancelAnimationFrame(animationFrameId);
      window.clearTimeout(timeoutId);
    };
  }, [autoFocusOnActivate, isActive, isConnected, isInitialized, terminalContainerRef, terminalRef]);

  const sendInput = useCallback(
    (data: string) => {
      sendSocketMessage(wsRef.current, { type: 'input', data });
    },
    [wsRef],
  );

  // Lets dock tab close explicitly terminate the backend PTY while browser refreshes stay detached.
  useEffect(() => {
    if (!onRegisterKill) return;
    return onRegisterKill(() => {
      sendSocketMessage(wsRef.current, { type: 'kill' });
    });
  }, [onRegisterKill, wsRef]);

  const sessionDisplayNameLong = selectedSession ? getSessionTitle(selectedSession).slice(0, 50) : null;

  if (!selectedProject) {
    return (
      <ShellEmptyState
        title={t('shell.selectProject.title')}
        description={t('shell.selectProject.description')}
      />
    );
  }

  const readyDescription = isPlainShell
    ? t('shell.runCommand', {
        command: initialCommand || t('shell.defaultCommand'),
        projectName: selectedProject.displayName,
      })
    : selectedSession
      ? t('shell.resumeSession', { displayName: sessionDisplayNameLong })
      : t('shell.startSession');

  const connectingDescription = isPlainShell
    ? t('shell.runCommand', {
        command: initialCommand || t('shell.defaultCommand'),
        projectName: selectedProject.displayName,
      })
    : t('shell.startCli', { projectName: selectedProject.displayName });

  const headlessBusyLock = isShellHeadlessBusyLock(externalLock) ? externalLock : null;
  const standardExternalLock = headlessBusyLock ? null : externalLock;

  const overlayMode = !isInitialized
    ? 'loading'
    : headlessBusyLock
      ? 'headless_busy'
      : connectionError
        ? 'error'
        : isConnecting
          ? 'connecting'
          : !isConnected
            ? 'connect'
            : null;
  const overlayDescription = overlayMode === 'connecting' ? connectingDescription : readyDescription;

  const connectionOverlayNode = overlayMode && !standardExternalLock ? (
    <ShellConnectionOverlay
      mode={overlayMode}
      description={overlayDescription}
      loadingLabel={t('shell.loading')}
      connectLabel={t('shell.actions.connect')}
      connectTitle={t('shell.actions.connectTitle')}
      connectingLabel={t('shell.connecting')}
      errorMessage={connectionError}
      headlessBusyInfo={headlessBusyLock}
      onForceTakeover={() => retryExternalLock({ forceRestart: true })}
      onRetryTakeover={() => retryExternalLock({ forceRestart: false })}
      onConnect={() => {
        if (overlayMode === 'error') {
          retryExternalLock();
        } else {
          connectToShell();
        }
      }}
    />
  ) : null;

  const runtimeNoticeNode = runtimeNotice && !standardExternalLock && !headlessBusyLock ? (
    <div
      role="status"
      data-testid="shell-runtime-notice"
      className="friday-gba-card pointer-events-none inline-flex items-center gap-1.5 bg-[var(--surface-card)] px-2.5 py-1 text-[11px] font-medium text-foreground shadow-sm"
    >
      <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
      <span>{runtimeNotice}</span>
    </div>
  ) : null;

  const viewportFitChipNode =
    isConnected && !overlayMode && !standardExternalLock && hasViewportMismatch && viewportState ? (
      <div
        role="status"
        data-testid="shell-viewport-owner-chip"
        data-owner-cols={viewportState.cols}
        data-owner-rows={viewportState.rows}
        className="friday-gba-card pointer-events-auto inline-flex items-center gap-2 border border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-card)_94%,transparent)] px-2.5 py-1 text-[11px] text-foreground shadow-sm"
      >
        <span className="text-muted-foreground">由其他窗口控制尺寸</span>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <button
          type="button"
          data-testid="shell-viewport-fit-btn"
          onClick={claimViewport}
          className="friday-gba-btn-secondary inline-flex items-center px-2 py-0.5 text-[11px] font-medium text-primary"
        >
          适应此窗口
        </button>
      </div>
    ) : null;

  const startingIndicatorNode = isConnected && !hasReceivedOutput && !overlayMode && !standardExternalLock ? (
    <div
      role="status"
      data-testid="shell-starting-indicator"
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4"
    >
      <div className="friday-gba-card inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-sm">
        <PixelBusyMatrix className="h-3 w-3 shrink-0" />
        <span>{runtimeNotice || '正在建立会话…'}</span>
      </div>
    </div>
  ) : null;

  const topRightStatusStackNode = (viewportFitChipNode || (!startingIndicatorNode && runtimeNoticeNode)) ? (
    <div className="pointer-events-none absolute right-3 top-2 z-20 flex flex-col items-end gap-1.5">
      {viewportFitChipNode}
      {!startingIndicatorNode && runtimeNoticeNode}
    </div>
  ) : null;

  const pasteSessionKey = `${selectedProject?.projectId ?? ''}:${selectedSession?.id ?? ''}:${terminalId ?? ''}:${nodeId ?? ''}:${isConnected ? '1' : '0'}`;

  if (minimal) {
    return (
      <>
        <ShellMinimalView
          terminalContainerRef={terminalContainerRef}
          overlay={connectionOverlayNode}
          viewportChip={topRightStatusStackNode}
          startingIndicator={startingIndicatorNode}
        />
        {isActive && (
          <ShellContextMenu
            containerRef={terminalContainerRef}
            terminalRef={terminalRef}
            sessionKey={pasteSessionKey}
            readFallbackSelection={readFallbackSelection}
          />
        )}
        {isActive && (
          <TerminalShortcutsPanel
            wsRef={wsRef}
            terminalRef={terminalRef}
            isConnected={isConnected}
            bottomOffset="bottom-0"
          />
        )}
      </>
    );
  }

  return (
    <div className="flex h-full w-full flex-col bg-[var(--surface-rail)]">
      {isActive && (
        <ShellContextMenu
          containerRef={terminalContainerRef}
          terminalRef={terminalRef}
          sessionKey={pasteSessionKey}
          readFallbackSelection={readFallbackSelection}
        />
      )}
      {imageStatus.error && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-4 py-1.5 text-xs text-destructive">
          <span>{imageStatus.message}</span>
          <button type="button" onClick={clearImageStatus} className="shrink-0 underline">×</button>
        </div>
      )}
      {imageStatus.busy && (
        <div role="status" className="shrink-0 border-b border-[var(--surface-hairline)] px-4 py-1 text-xs text-muted-foreground">
          {imageStatus.message}
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden p-2">
        <div
          ref={terminalContainerRef}
          className="h-full w-full overflow-hidden focus:outline-none"
          style={{ outline: 'none' }}
        />

        {topRightStatusStackNode}

        {isConnected && !overlayMode && (
          <div className="pointer-events-none absolute bottom-3 right-5 z-10 flex items-center gap-1.5">
            {isScrolledUp && (
              <button
                type="button"
                onClick={scrollToBottom}
                title="回到底部"
                className="friday-gba-btn-secondary pointer-events-auto inline-flex items-center gap-1 px-2.5 py-1 text-[11px] text-foreground shadow-sm"
              >
                <ArrowDownToLine className="h-3 w-3" />
                回到底部
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                syncTerminalLayout({
                  forceSendResize: true,
                  claimViewport: true,
                  nudgePtyRedraw: !isPlainShell,
                  scrollToBottom: true,
                })
              }
              title="重新适配终端尺寸并重绘"
              aria-label="重新适配终端尺寸并重绘"
              className="friday-gba-btn-secondary pointer-events-auto inline-flex h-6 w-6 items-center justify-center text-muted-foreground opacity-55 shadow-sm transition-opacity hover:text-foreground hover:opacity-100"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </div>
        )}

        {standardExternalLock && (
          <div
            role="alert"
            data-testid="shell-external-lock-overlay"
            className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-rail)] p-4"
          >
            <div className="friday-gba-modal friday-gba-step-enter w-full max-w-lg p-5">
              <div className="space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">会话正在其他终端使用</h3>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {standardExternalLock.message}
                  </p>
                </div>
                {(standardExternalLock.title || standardExternalLock.sessionId) && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    {standardExternalLock.title && (
                      <span className="font-medium text-foreground">{standardExternalLock.title}</span>
                    )}
                    {standardExternalLock.sessionId && (
                      <code className="bg-[var(--surface-bubble)] px-1.5 py-0.5 font-mono text-[10px]">
                        {standardExternalLock.sessionId}
                      </code>
                    )}
                  </div>
                )}
                {standardExternalLock.summary && (
                  <div className="bg-[var(--gba-cta)] p-2.5 text-xs text-foreground">
                    <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>最近记录</span>
                      {standardExternalLock.lastModifiedAt && (
                        <span>{new Date(standardExternalLock.lastModifiedAt).toLocaleTimeString()}</span>
                      )}
                    </div>
                    <p className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed">
                      {standardExternalLock.summary}
                    </p>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    data-testid="shell-force-connect-btn"
                    onClick={() => setForceLockConfirmOpen(true)}
                    className="friday-gba-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium"
                  >
                    强制尝试连接
                  </button>
                  <button
                    type="button"
                    data-testid="shell-retry-lock-btn"
                    onClick={() => retryExternalLock()}
                    className="friday-gba-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    重试接管
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        <ConfirmDialog
          open={forceLockConfirmOpen}
          onOpenChange={setForceLockConfirmOpen}
          title="强制尝试连接"
          description="该会话正在其他终端使用。强制连接可能中断已有会话，确认继续？"
          confirmLabel="强制连接"
          cancelLabel="取消"
          danger
          onConfirm={() => {
            setForceLockConfirmOpen(false);
            retryExternalLock({ forceRestart: true });
          }}
          testId="shell-force-lock-confirm"
        />

        {startingIndicatorNode}
        {connectionOverlayNode}

        {cliPromptOptions && isConnected && (
          <div
            className="absolute inset-x-0 bottom-0 z-10 border-t border-border bg-card/95 px-3 py-2 backdrop-blur-sm md:hidden"
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="flex flex-wrap items-center gap-2">
              {cliPromptOptions.map((opt) => (
                <button
                  type="button"
                  key={opt.number}
                  onClick={() => {
                    sendInput(opt.number);
                    setCliPromptOptions(null);
                  }}
                  className="max-w-36 truncate rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700"
                  title={`${opt.number}. ${opt.label}`}
                >
                  {opt.number}. {opt.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  sendInput('\x1b');
                  setCliPromptOptions(null);
                }}
                className="rounded border border-border bg-muted px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/70"
              >
                Esc
              </button>
            </div>
          </div>
        )}
      </div>

      {isActive && (
        <TerminalShortcutsPanel
          wsRef={wsRef}
          terminalRef={terminalRef}
          isConnected={isConnected}
        />
      )}

    </div>
  );
}

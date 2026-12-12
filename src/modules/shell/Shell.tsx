import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowDownToLine, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import '@xterm/xterm/css/xterm.css';
import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import { useShellRuntime } from '@/modules/shell/hooks/useShellRuntime';
import { useShellImages } from '@/modules/shell/hooks/useShellImages';
import { sendSocketMessage } from '@/modules/shell/utils/socket';
import type { TerminalFileLinkTarget } from '@/modules/shell/utils/terminalLinks';
import { getSessionTitle, resolveSessionProvider } from '@/shared/utils';
import { readUserPreference } from '@/shared/userSettings';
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
};

/** Exported through the shell barrel: the standalone-shell module renders it as a full-page terminal. */
export default function Shell({
  selectedProject = null,
  selectedSession = null,
  terminalId,
  nodeId,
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
}: ShellProps) {
  const { t } = useTranslation('chat');
  // Keep the persisted Claude permission setting for this CLI launch.
  const [bypassPermissions] = useState(
    () => Boolean(readUserPreference<{ skipPermissions?: boolean }>('claudePermissions', {}).skipPermissions),
  );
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
    isScrolledUp,
    externalLock,
    connectToShell,
    retryExternalLock,
    syncTerminalLayout,
    scrollToBottom,
  } = useShellRuntime({
    selectedProject,
    selectedSession,
    terminalId,
    nodeId,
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
    if (!isActive || !isInitialized || !isConnected) {
      return;
    }

    const focusTerminal = () => {
      // Never steal focus away from an active editor, search input or modal dialog.
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        activeEl !== document.body &&
        !terminalContainerRef.current?.contains(activeEl) &&
        Boolean(activeEl.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], .cm-editor, .vditor'))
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
  }, [isActive, isConnected, isInitialized, terminalContainerRef, terminalRef]);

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

  const overlayMode = !isInitialized
    ? 'loading'
    : connectionError
      ? 'error'
      : isConnecting
        ? 'connecting'
        : !isConnected
          ? 'connect'
          : null;
  const overlayDescription = overlayMode === 'connecting' ? connectingDescription : readyDescription;

  const connectionOverlayNode = overlayMode && !externalLock ? (
    <ShellConnectionOverlay
      mode={overlayMode}
      description={overlayDescription}
      loadingLabel={t('shell.loading')}
      connectLabel={t('shell.actions.connect')}
      connectTitle={t('shell.actions.connectTitle')}
      connectingLabel={t('shell.connecting')}
      errorMessage={connectionError}
      onConnect={() => {
        if (overlayMode === 'error') {
          retryExternalLock();
        } else {
          connectToShell();
        }
      }}
    />
  ) : null;

  const startingIndicatorNode = isConnected && !hasReceivedOutput && !overlayMode && !externalLock ? (
    <div
      role="status"
      data-testid="shell-starting-indicator"
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4"
    >
      <div className="inline-flex items-center gap-2 rounded-md border border-border/70 bg-card/90 px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-sm backdrop-blur-sm">
        <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" aria-hidden="true" />
        <span>正在启动终端会话…</span>
      </div>
    </div>
  ) : null;

  if (minimal) {
    return (
      <>
        <ShellMinimalView
          terminalContainerRef={terminalContainerRef}
          overlay={connectionOverlayNode}
          startingIndicator={startingIndicatorNode}
        />
        {isActive && <ShellContextMenu containerRef={terminalContainerRef} terminalRef={terminalRef} />}
        <TerminalShortcutsPanel
          wsRef={wsRef}
          terminalRef={terminalRef}
          isConnected={isConnected}
          bottomOffset="bottom-0"
        />
      </>
    );
  }

  return (
    <div className="flex h-full w-full flex-col bg-card">
      {isActive && <ShellContextMenu containerRef={terminalContainerRef} terminalRef={terminalRef} />}
      {imageStatus.error && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-1.5 text-xs text-destructive">
          <span>{imageStatus.message}</span>
          <button type="button" onClick={clearImageStatus} className="shrink-0 underline">×</button>
        </div>
      )}
      {imageStatus.busy && (
        <div role="status" className="shrink-0 border-b border-border px-4 py-1 text-xs text-muted-foreground">
          {imageStatus.message}
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden p-2">
        <div
          ref={terminalContainerRef}
          className="h-full w-full overflow-hidden focus:outline-none"
          style={{ outline: 'none' }}
        />

        {isConnected && !overlayMode && (
          <div className="pointer-events-none absolute bottom-3 right-5 z-10 flex items-center gap-1.5">
            {isScrolledUp && (
              <button
                type="button"
                onClick={scrollToBottom}
                title="回到底部"
                className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border/80 bg-card/90 px-2.5 py-1 text-[11px] text-foreground shadow-sm backdrop-blur-sm transition-colors hover:border-primary/50 hover:bg-accent"
              >
                <ArrowDownToLine className="h-3 w-3" />
                回到底部
              </button>
            )}
            <button
              type="button"
              onClick={() => syncTerminalLayout({ forceSendResize: true, nudgePtyRedraw: !isPlainShell, scrollToBottom: true })}
              title="重新适配终端尺寸并重绘"
              aria-label="重新适配终端尺寸并重绘"
              className="pointer-events-auto inline-flex h-6 w-6 items-center justify-center rounded-full border border-border/60 bg-card/75 text-muted-foreground opacity-45 shadow-sm backdrop-blur-sm transition-all hover:border-primary/50 hover:bg-accent hover:text-foreground hover:opacity-100"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </div>
        )}

        {externalLock && (
          <div
            role="alert"
            className="absolute inset-0 z-20 flex items-center justify-center bg-background/90 p-4 backdrop-blur-sm"
          >
            <div className="w-full max-w-lg rounded-lg border border-amber-500/40 bg-card p-5 shadow-lg">
              <div className="flex items-start gap-3">
                <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-500">
                  <AlertTriangle className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1 space-y-2">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">该会话正在外部运行</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {externalLock.message}
                    </p>
                  </div>
                  {(externalLock.title || externalLock.sessionId) && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {externalLock.title && (
                        <span className="font-medium text-foreground/90">{externalLock.title}</span>
                      )}
                      {externalLock.sessionId && (
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                          {externalLock.sessionId}
                        </code>
                      )}
                    </div>
                  )}
                  {externalLock.summary && (
                    <div className="rounded-md border border-border/70 bg-muted/40 p-2.5">
                      <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                        <span>最新 transcript 摘要</span>
                        {externalLock.lastModifiedAt && (
                          <span>{new Date(externalLock.lastModifiedAt).toLocaleTimeString()}</span>
                        )}
                      </div>
                      <p className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">
                        {externalLock.summary}
                      </p>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => retryExternalLock()}
                      className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      重试接管
                    </button>
                    <button
                      type="button"
                      onClick={() => retryExternalLock({ forceRestart: true })}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      强制尝试连接
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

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

      <TerminalShortcutsPanel
        wsRef={wsRef}
        terminalRef={terminalRef}
        isConnected={isConnected}
      />

    </div>
  );
}
